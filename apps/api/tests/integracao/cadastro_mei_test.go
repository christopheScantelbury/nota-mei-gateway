//go:build integracao

// Package integracao roda as consultas de verdade num Postgres local com as
// migrations do repositório aplicadas. Os testes unitários usam stub do
// repositório e não enxergam erro de SQL nem de catálogo (#326).
//
// Como rodar (o banco precisa ser local e descartável, porque os testes mudam a
// tabela planos):
//
//	TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/integracao \
//	  go test -v -tags=integracao ./tests/integracao/
package integracao

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

// Dados fictícios: CNPJ que não existe e domínio reservado para exemplos.
const (
	cnpjTeste  = "99999999999999"
	emailTeste = "cadastro-integracao@example.com"
)

// abrirBanco conecta no banco de teste. Falha (não pula) sem a variável, para o
// CI nunca ficar verde sem rodar, e recusa qualquer host que não seja local.
func abrirBanco(t *testing.T) *supabase.Client {
	t.Helper()
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Fatal("defina TEST_DATABASE_URL com um Postgres local que tenha as migrations aplicadas")
	}
	cfg, err := pgx.ParseConfig(url)
	if err != nil {
		t.Fatalf("TEST_DATABASE_URL inválida")
	}
	if cfg.Host != "localhost" && cfg.Host != "127.0.0.1" {
		t.Fatalf("TEST_DATABASE_URL precisa apontar para localhost: estes testes alteram a tabela planos")
	}
	db, err := supabase.New(context.Background(), url, supabase.PoolConfig{MaxConns: 5, MinConns: 1})
	if err != nil {
		t.Fatalf("conectar no banco de teste: %v", err)
	}
	t.Cleanup(db.Close)
	return db
}

func executar(t *testing.T, db *supabase.Client, sql string, args ...any) {
	t.Helper()
	if _, err := db.Pool().Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("preparar banco: %v", err)
	}
}

func contar(t *testing.T, db *supabase.Client, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := db.Pool().QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatalf("contar: %v", err)
	}
	return n
}

// limpar apaga o que os testes criam e devolve planos ao estado das migrations.
func limpar(t *testing.T, db *supabase.Client) {
	t.Helper()
	for _, cnpj := range []string{cnpjTeste, auth.SeedCNPJ} {
		executar(t, db, `DELETE FROM cert_secrets WHERE ref LIKE '%' || (SELECT id FROM empresas WHERE cnpj = $1) || '%'`, cnpj)
		executar(t, db, `DELETE FROM notas_fiscais WHERE empresa_id IN (SELECT id FROM empresas WHERE cnpj = $1)`, cnpj)
		executar(t, db, `DELETE FROM api_keys WHERE empresa_id IN (SELECT id FROM empresas WHERE cnpj = $1)`, cnpj)
		executar(t, db, `DELETE FROM emissoes_mensais WHERE empresa_id IN (SELECT id FROM empresas WHERE cnpj = $1)`, cnpj)
		executar(t, db, `DELETE FROM empresas WHERE cnpj = $1`, cnpj)
		executar(t, db, `DELETE FROM meis WHERE cnpj = $1`, cnpj)
	}
	executar(t, db, `DELETE FROM auth.users WHERE email = $1`, emailTeste)
	executar(t, db, `DELETE FROM planos WHERE nome = 'Trial MEI' OR nome LIKE 'Trial de teste%'`)
	executar(t, db, `UPDATE planos SET ativo = true WHERE nome IN ('Trial', 'Trial ME', 'Trial EPP')`)
}

// Estados da tabela planos que importam para o cadastro.

// bancoDoZero: só as migrations. Existe 'Trial' ativo, com tipo_empresa nulo.
func bancoDoZero(*testing.T, *supabase.Client) {}

// comoProducao: 'Trial' inativo e 'Trial MEI' ativo, grátis e com price e product
// do Stripe preenchidos (valores fictícios).
func comoProducao(t *testing.T, db *supabase.Client) {
	t.Helper()
	criarTrialMEI(t, db, "0.00", "0.0000")
	executar(t, db, `UPDATE planos SET ativo = false WHERE nome = 'Trial'`)
}

// doisAtivos: 'Trial' (limite 20) e 'Trial MEI' (limite 5), os dois ativos.
func doisAtivos(t *testing.T, db *supabase.Client) {
	t.Helper()
	criarTrialMEI(t, db, "0.00", "0.0000")
}

// trialMEIPagoETrialGratis: o 'Trial MEI' ganharia no desempate, mas é pago.
func trialMEIPagoETrialGratis(t *testing.T, db *supabase.Client) {
	t.Helper()
	criarTrialMEI(t, db, "19.90", "0.0000")
}

// semTrialMEI: sobram ativos só os trials de ME e EPP, que não servem para MEI.
func semTrialMEI(t *testing.T, db *supabase.Client) {
	t.Helper()
	executar(t, db, `UPDATE planos SET ativo = false WHERE nome = 'Trial'`)
}

// criarTrialMEI insere um 'Trial MEI' ativo. Preço nil grava NULL.
func criarTrialMEI(t *testing.T, db *supabase.Client, mensal, excedente any) {
	t.Helper()
	executar(t, db, `
		INSERT INTO planos (nome, tipo_empresa, emissoes_limite, preco_mensal_brl, preco_excedente_brl,
		                    stripe_price_id, stripe_product_id, ativo)
		VALUES ('Trial MEI', 'MEI', 5, $1, $2, 'price_ficticio', 'prod_ficticio', true)
	`, mensal, excedente)
}

// authFalso faz o papel do Supabase Auth: grava e apaga em auth.users de
// verdade, numa conexão separada da transação do cadastro. Assim a FK
// empresas.user_id vale, e um DELETE antes do rollback travaria como em produção.
type authFalso struct {
	srv      *httptest.Server
	criadas  atomic.Int32
	apagadas atomic.Int32
	// pedidosApagar conta os DELETE. Os primeiros falhasAoApagar respondem 500, com
	// o e-mail no corpo da resposta; com travaAoApagar, nenhum responde.
	pedidosApagar  atomic.Int32
	falhasAoApagar atomic.Int32
	travaAoApagar  atomic.Bool
}

func novoAuthFalso(t *testing.T, db *supabase.Client) *authFalso {
	t.Helper()
	a := &authFalso{}
	a.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		const base = "/auth/v1/admin/users"
		switch {
		case r.Method == http.MethodPost && r.URL.Path == base:
			var corpo struct {
				Email     string         `json:"email"`
				Metadados map[string]any `json:"user_metadata"`
			}
			_ = json.NewDecoder(r.Body).Decode(&corpo)
			id := uuid.New()
			tag, err := db.Pool().Exec(r.Context(), `
				INSERT INTO auth.users (id, email, raw_user_meta_data)
				SELECT $1, $2::text, $3
				WHERE NOT EXISTS (SELECT 1 FROM auth.users WHERE email = $2::text)
			`, id, corpo.Email, corpo.Metadados)
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			if tag.RowsAffected() == 0 {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"code":422,"error_code":"email_exists"}`))
				return
			}
			a.criadas.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]string{"id": id.String()})
		// Sessão: o token de teste é o próprio id da conta (ver sessao).
		case r.Method == http.MethodGet && r.URL.Path == "/auth/v1/user":
			id, email := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), ""
			err := db.Pool().QueryRow(r.Context(), `SELECT email FROM auth.users WHERE id::text = $1`, id).Scan(&email)
			if err != nil {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id": id, "email": email})
		case r.Method == http.MethodDelete && a.travaAoApagar.Load():
			a.pedidosApagar.Add(1)
			<-r.Context().Done()
		case r.Method == http.MethodDelete && a.pedidosApagar.Add(1) <= a.falhasAoApagar.Load():
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"code":500,"error_code":"unexpected_failure","msg":"falha ao apagar ` + emailTeste + `"}`))
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, base+"/"):
			id := strings.TrimPrefix(r.URL.Path, base+"/")
			if _, err := db.Pool().Exec(r.Context(), `DELETE FROM auth.users WHERE id = $1`, id); err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			a.apagadas.Add(1)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(a.srv.Close)
	return a
}

func novoRepositorio(db *supabase.Client, a *authFalso) *auth.Repository {
	return auth.NewRepository(db).
		WithAuthAdmin(supabase.NewAuthAdminClient(a.srv.URL, "chave-de-teste", 5*time.Second))
}

// cadastrar faz POST /v1/auth/register com o handler e o repositório reais e
// devolve status, corpo e o que foi para o log.
func cadastrar(t *testing.T, repo *auth.Repository, produto string) (int, map[string]any, string) {
	t.Helper()

	var registro bytes.Buffer
	anterior, anteriorCtx := log.Logger, zerolog.DefaultContextLogger
	log.Logger = zerolog.New(&registro)
	zerolog.DefaultContextLogger = &log.Logger
	defer func() { log.Logger, zerolog.DefaultContextLogger = anterior, anteriorCtx }()

	app := fiber.New()
	app.Post("/v1/auth/register", handler.NewRegisterHandler(repo).Register)

	corpo, _ := json.Marshal(map[string]string{
		"cnpj":           cnpjTeste,
		"razao_social":   "MEI de Integração",
		"email":          emailTeste,
		"municipio_ibge": "3550308",
		"produto":        produto,
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/auth/register", bytes.NewReader(corpo))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 15000)
	if err != nil {
		t.Fatalf("POST /v1/auth/register: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	bruto, _ := io.ReadAll(resp.Body)
	var saida map[string]any
	_ = json.Unmarshal(bruto, &saida)
	return resp.StatusCode, saida, registro.String()
}

// exigirNadaGravado confere que a falha não deixou linha nem conta órfã.
func exigirNadaGravado(t *testing.T, db *supabase.Client, a *authFalso) {
	t.Helper()
	if c, d := a.criadas.Load(), a.apagadas.Load(); c != 1 || d != 1 {
		t.Errorf("Supabase Auth: criadas=%d apagadas=%d, quero 1 e 1", c, d)
	}
	if n := contar(t, db, `SELECT COUNT(*) FROM auth.users WHERE email = $1`, emailTeste); n != 0 {
		t.Errorf("sobraram %d contas órfãs em auth.users", n)
	}
	if n := contar(t, db, `SELECT COUNT(*) FROM empresas WHERE email = $1`, emailTeste); n != 0 {
		t.Errorf("sobraram %d linhas em empresas", n)
	}
	if n := contar(t, db, `SELECT COUNT(*) FROM meis WHERE email = $1`, emailTeste); n != 0 {
		t.Errorf("sobraram %d linhas em meis", n)
	}
}

func TestCadastroMEI_UsaOTrialAtivo(t *testing.T) {
	casos := []struct {
		nome      string
		preparar  func(*testing.T, *supabase.Client)
		querPlano string
	}{
		{"como producao: Trial inativo e Trial MEI ativo", comoProducao, "Trial MEI"},
		{"banco do zero: so Trial, com tipo nulo", bancoDoZero, "Trial"},
		{"os dois ativos: prefere Trial MEI", doisAtivos, "Trial MEI"},
		{"Trial MEI pago e Trial gratis: vale o gratis", trialMEIPagoETrialGratis, "Trial"},
	}
	for _, caso := range casos {
		for _, produto := range []string{"mei", "gateway"} {
			t.Run(caso.nome+"/"+produto, func(t *testing.T) {
				db := abrirBanco(t)
				limpar(t, db)
				t.Cleanup(func() { limpar(t, db) })
				caso.preparar(t, db)
				a := novoAuthFalso(t, db)

				status, corpo, registro := cadastrar(t, novoRepositorio(db, a), produto)
				if status != http.StatusCreated {
					t.Fatalf("status = %d, quero 201; corpo=%v; log=%s", status, corpo, registro)
				}

				var plano, tipoUsuario string
				err := db.Pool().QueryRow(context.Background(), `
					SELECT p.nome, e.tipo_usuario
					FROM emissoes_mensais em
					JOIN planos p   ON p.id = em.plano_id
					JOIN empresas e ON e.id = em.empresa_id
					WHERE e.cnpj = $1 AND em.mei_id = e.id
				`, cnpjTeste).Scan(&plano, &tipoUsuario)
				if err != nil {
					t.Fatalf("ler cota do mês: %v", err)
				}
				if plano != caso.querPlano {
					t.Errorf("plano = %q, quero %q", plano, caso.querPlano)
				}
				if tipoUsuario != produto {
					t.Errorf("tipo_usuario = %q, quero %q", tipoUsuario, produto)
				}
				if c, d := a.criadas.Load(), a.apagadas.Load(); c != 1 || d != 0 {
					t.Errorf("Supabase Auth: criadas=%d apagadas=%d, quero 1 e 0", c, d)
				}

				// A chave devolvida tem de abrir a conta recém-criada.
				chave, _ := corpo["api_key"].(string)
				if _, err := auth.NewRepository(db).FindByHash(context.Background(), auth.HashKey(chave)); err != nil {
					t.Errorf("api_key devolvida não autentica: %v", err)
				}
			})
		}
	}
}

// Sem trial para MEI, os trials de ME e EPP não servem de quebra-galho, o log diz
// o motivo e a conta criada no Supabase Auth é apagada.
func TestCadastroMEI_SemTrialAtivo(t *testing.T) {
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	semTrialMEI(t, db)
	exigirRecusaPorFaltaDeTrial(t, db)
}

// O nome 'Trial MEI' não basta: plano com preço, ou sem preço definido, não pode
// ser dado de graça no cadastro.
func TestCadastroMEI_RecusaTrialNaoGratuito(t *testing.T) {
	casos := []struct {
		nome              string
		mensal, excedente any
	}{
		{"mensalidade maior que zero", "19.90", "0.0000"},
		{"excedente maior que zero", "0.00", "0.5000"},
		{"mensalidade nula", nil, "0.0000"},
		{"mensalidade e excedente nulos", nil, nil},
	}
	for _, caso := range casos {
		t.Run(caso.nome, func(t *testing.T) {
			db := abrirBanco(t)
			limpar(t, db)
			t.Cleanup(func() { limpar(t, db) })
			semTrialMEI(t, db)
			criarTrialMEI(t, db, caso.mensal, caso.excedente)
			exigirRecusaPorFaltaDeTrial(t, db)
		})
	}
}

// exigirRecusaPorFaltaDeTrial tenta o cadastro e confere o 500 com
// ErrSemPlanoTrialMEI no log, sem linha gravada nem conta órfã.
func exigirRecusaPorFaltaDeTrial(t *testing.T, db *supabase.Client) {
	t.Helper()
	a := novoAuthFalso(t, db)

	status, _, registro := cadastrar(t, novoRepositorio(db, a), "mei")
	if status != http.StatusInternalServerError {
		t.Errorf("status = %d, quero 500", status)
	}
	if !strings.Contains(registro, auth.ErrSemPlanoTrialMEI.Error()) {
		t.Errorf("o log não diz o motivo: %s", registro)
	}
	if strings.Contains(registro, "no rows in result set") {
		t.Errorf("o log ainda traz o erro cru do banco: %s", registro)
	}
	exigirNadaGravado(t, db, a)
}

// Falha em outro ponto da transação (CNPJ repetido) também apaga a conta.
func TestCadastroMEI_FalhaNaTransacaoApagaContaNoAuth(t *testing.T) {
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	comoProducao(t, db)
	executar(t, db, `
		INSERT INTO meis (cnpj, razao_social, email, municipio_ibge)
		VALUES ($1, 'MEI já cadastrado', 'outro-integracao@example.com', '3550308')
	`, cnpjTeste)
	a := novoAuthFalso(t, db)

	status, _, registro := cadastrar(t, novoRepositorio(db, a), "mei")
	if status != http.StatusConflict {
		t.Errorf("status = %d, quero 409; log=%s", status, registro)
	}
	exigirNadaGravado(t, db, a)
}

func TestSeeder_UsaOTrialAtivo(t *testing.T) {
	casos := []struct {
		nome      string
		preparar  func(*testing.T, *supabase.Client)
		querPlano string
	}{
		{"como producao", comoProducao, "Trial MEI"},
		{"banco do zero", bancoDoZero, "Trial"},
	}
	for _, caso := range casos {
		t.Run(caso.nome, func(t *testing.T) {
			db := abrirBanco(t)
			limpar(t, db)
			t.Cleanup(func() { limpar(t, db) })
			caso.preparar(t, db)

			res, err := auth.NewSeeder(db).Seed(context.Background())
			if err != nil {
				t.Fatalf("Seed: %v", err)
			}
			mei, err := auth.NewRepository(db).FindMEI(context.Background(), res.MeiID)
			if err != nil {
				t.Fatalf("FindMEI: %v", err)
			}
			if mei.PlanoNome != caso.querPlano {
				t.Errorf("plano = %q, quero %q", mei.PlanoNome, caso.querPlano)
			}
		})
	}

	t.Run("sem trial ativo", func(t *testing.T) {
		db := abrirBanco(t)
		limpar(t, db)
		t.Cleanup(func() { limpar(t, db) })
		semTrialMEI(t, db)

		if _, err := auth.NewSeeder(db).Seed(context.Background()); !errors.Is(err, auth.ErrSemPlanoTrialMEI) {
			t.Errorf("erro = %v, quero ErrSemPlanoTrialMEI", err)
		}
	})
}
