//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
)

// Em conta com várias empresas, a nota tem de sair pela empresa ativa no painel
// (#341). Os testes passam pela autenticação, pelo handler e pelo banco de
// verdade; só o Supabase Auth, o cofre de certificados e a Receita são falsos.

// Todo e-mail criado aqui termina assim, e limparEmpresaAtiva apaga por ele.
const sufixoEmailEmpresaAtiva = "@empresa-ativa.example.com"

func limparEmpresaAtiva(t *testing.T, db *supabase.Client) {
	t.Helper()
	const empresas = `(SELECT id FROM empresas WHERE email LIKE '%' || $1)`
	executar(t, db, `DELETE FROM notas_fiscais WHERE empresa_id IN `+empresas, sufixoEmailEmpresaAtiva)
	executar(t, db, `DELETE FROM api_keys WHERE empresa_id IN `+empresas, sufixoEmailEmpresaAtiva)
	executar(t, db, `DELETE FROM emissoes_mensais WHERE empresa_id IN `+empresas, sufixoEmailEmpresaAtiva)
	executar(t, db, `DELETE FROM empresas WHERE email LIKE '%' || $1`, sufixoEmailEmpresaAtiva)
	executar(t, db, `DELETE FROM meis WHERE email LIKE '%' || $1`, sufixoEmailEmpresaAtiva)
	executar(t, db, `DELETE FROM auth.users WHERE email LIKE '%' || $1`, sufixoEmailEmpresaAtiva)
}

// cofreFalso devolve sempre um certificado vazio e anota de qual empresa era.
type cofreFalso struct {
	mu   sync.Mutex
	arns []string
}

func (f *cofreFalso) GetCert(_ context.Context, arn string) (*tls.Certificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.arns = append(f.arns, arn)
	return &tls.Certificate{}, nil
}

func (f *cofreFalso) ultimo() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.arns) == 0 {
		return ""
	}
	return f.arns[len(f.arns)-1]
}

// cenario é uma API completa com banco próprio para o teste.
type cenario struct {
	t     *testing.T
	db    *supabase.Client
	app   *fiber.App
	cofre *cofreFalso
}

// sessaoDe é o token de login que o Supabase Auth falso reconhece.
func sessaoDe(usuario uuid.UUID) string { return "sessao-" + usuario.String() }

func novoCenario(t *testing.T) *cenario {
	t.Helper()
	db := abrirBanco(t)
	limparEmpresaAtiva(t, db)
	t.Cleanup(func() { limparEmpresaAtiva(t, db) })

	supabaseAuth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer sessao-")
		if r.URL.Path != "/auth/v1/user" || !ok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"id": id})
	}))
	t.Cleanup(supabaseAuth.Close)

	c := &cenario{t: t, db: db, app: fiber.New(), cofre: &cofreFalso{}}
	authRepo := auth.NewRepository(db)
	notas := handler.NewNFSeHandler(
		nfse.NewNotaRepository(db), nfse.NewAdapter("http://127.0.0.1:1"),
		document.NewBuilder(), document.NewDPSBuilder(), document.NoopSigner{}, c.cofre,
		billing.NewRepository(db), nil, nil, "http://localhost", "segredo-de-teste",
	).WithAuthRepo(authRepo).WithDevMode()

	v1 := c.app.Group("/v1", auth.HybridMiddleware(authRepo, supabaseAuth.URL, "chave-de-teste"))
	v1.Post("/nfse", notas.EmitirNota)
	return c
}

func (c *cenario) novoUsuario(apelido string) uuid.UUID {
	c.t.Helper()
	id := uuid.New()
	executar(c.t, c.db, `INSERT INTO auth.users (id, email) VALUES ($1, $2)`, id, apelido+sufixoEmailEmpresaAtiva)
	return id
}

// empresaTeste identifica a empresa pelo que aparece na nota: CNPJ e certificado.
type empresaTeste struct {
	id   uuid.UUID
	nome string
	cnpj string
	arn  string
}

func (c *cenario) inserirEmpresa(id uuid.UUID, usuario any, tipo, regime, nome, cnpj string) empresaTeste {
	c.t.Helper()
	e := empresaTeste{id: id, nome: nome, cnpj: cnpj, arn: "arn:teste:" + cnpj}
	executar(c.t, c.db, `
		INSERT INTO empresas (id, user_id, tipo, regime_tributario, cnpj, razao_social, email,
		                      municipio_ibge, cnae, cep, inscricao_municipal, cert_secret_arn, trial_me)
		VALUES ($1, $2, $3, $4, $5, $6, $7, '3550308', '6201501', '01310100', '12345', $8, true)
	`, id, usuario, tipo, regime, cnpj, nome, cnpj+sufixoEmailEmpresaAtiva, e.arn)
	return e
}

func (c *cenario) novaME(usuario uuid.UUID, nome, cnpj string) empresaTeste {
	c.t.Helper()
	return c.inserirEmpresa(uuid.New(), usuario, "ME", "SIMPLES_NACIONAL", nome, cnpj)
}

// novoMEI grava a empresa nas duas tabelas com o mesmo id do usuário, como o
// cadastro de MEI faz.
func (c *cenario) novoMEI(usuario uuid.UUID, nome, cnpj string) empresaTeste {
	c.t.Helper()
	executar(c.t, c.db, `
		INSERT INTO meis (id, cnpj, razao_social, email, municipio_ibge)
		VALUES ($1, $2, $3, $4, '3550308')
	`, usuario, cnpj, nome, cnpj+sufixoEmailEmpresaAtiva)
	return c.inserirEmpresa(usuario, usuario, "MEI", "SIMPLES_MEI", nome, cnpj)
}

// ativar faz o que o seletor do painel faz ao trocar de empresa.
func (c *cenario) ativar(usuario uuid.UUID, e empresaTeste) {
	c.t.Helper()
	executar(c.t, c.db, `
		INSERT INTO user_preferences (user_id, empresa_id) VALUES ($1, $2)
		ON CONFLICT (user_id) DO UPDATE SET empresa_id = EXCLUDED.empresa_id, updated_at = NOW()
	`, usuario, e.id)
}

// chamar devolve o status e o corpo da resposta.
func (c *cenario) chamar(metodo, caminho, token string, corpo any) (int, string) {
	c.t.Helper()
	var leitor io.Reader
	if corpo != nil {
		bruto, err := json.Marshal(corpo)
		if err != nil {
			c.t.Fatalf("montar corpo: %v", err)
		}
		leitor = bytes.NewReader(bruto)
	}
	req := httptest.NewRequest(metodo, caminho, leitor)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.app.Test(req, 15000)
	if err != nil {
		c.t.Fatalf("%s %s: %v", metodo, caminho, err)
	}
	defer func() { _ = resp.Body.Close() }()
	bruto, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(bruto)
}

func pedidoDeNota() map[string]any {
	return map[string]any{
		"competencia": "2026-12",
		"servico": map[string]any{
			"codigo_nbs":                 "115022000",
			"codigo_tributacao_nacional": "010701",
			"discriminacao":              "Serviço fictício do teste de integração",
			"valor":                      100.0,
		},
		"tomador": map[string]any{
			"tipo":         "PF",
			"documento":    "12345678909",
			"razao_social": "Tomador Fictício",
		},
	}
}

func (c *cenario) totalDeNotas() int {
	c.t.Helper()
	return contar(c.t, c.db, `
		SELECT COUNT(*) FROM notas_fiscais n JOIN empresas e ON e.id = n.empresa_id
		WHERE e.email LIKE '%' || $1`, sufixoEmailEmpresaAtiva)
}

// exigirNotaDe confere a empresa da nota nos três lugares que importam: a linha
// gravada, o CNPJ do prestador no XML e o certificado que assinou.
func (c *cenario) exigirNotaDe(status int, corpo string, quer empresaTeste) {
	c.t.Helper()
	if status != http.StatusAccepted {
		c.t.Fatalf("emissão: status = %d, quero 202; corpo=%s", status, corpo)
	}
	var saida struct {
		NotaID uuid.UUID `json:"nota_id"`
	}
	if err := json.Unmarshal([]byte(corpo), &saida); err != nil {
		c.t.Fatalf("resposta ilegível: %v; corpo=%s", err, corpo)
	}
	var nome, xmlEnviado string
	if err := c.db.Pool().QueryRow(context.Background(), `
		SELECT e.razao_social, COALESCE(n.xml_enviado, '')
		FROM notas_fiscais n JOIN empresas e ON e.id = n.empresa_id WHERE n.id = $1
	`, saida.NotaID).Scan(&nome, &xmlEnviado); err != nil {
		c.t.Fatalf("ler a nota: %v", err)
	}
	if nome != quer.nome {
		c.t.Errorf("a nota foi gravada em %q, quero %q", nome, quer.nome)
	}
	if !strings.Contains(xmlEnviado, "<CNPJ>"+quer.cnpj+"</CNPJ>") {
		c.t.Errorf("o XML não traz o CNPJ de %q como prestador", quer.nome)
	}
	if arn := c.cofre.ultimo(); arn != quer.arn {
		c.t.Errorf("assinou com o certificado %q, quero %q", arn, quer.arn)
	}
}

// Critérios 1 e 2 da #341: emite pela empresa ativa e, depois da troca, pela outra.
func TestEmpresaAtiva_NotaSaiPelaEmpresaDoPainel(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("duas-mes")
	a := c.novaME(usuario, "Empresa A", "99999999999901")
	b := c.novaME(usuario, "Empresa B", "99999999999902")

	c.ativar(usuario, b)
	status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
	c.exigirNotaDe(status, corpo, b)

	c.ativar(usuario, a)
	status, corpo = c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
	c.exigirNotaDe(status, corpo, a)
}

// Critério 3: quem tem MEI e ME também emite pela escolhida.
func TestEmpresaAtiva_MEIeME(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("mei-e-me")
	mei := c.novoMEI(usuario, "Empresa MEI", "99999999999903")
	me := c.novaME(usuario, "Empresa ME", "99999999999904")

	c.ativar(usuario, me)
	status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
	c.exigirNotaDe(status, corpo, me)

	c.ativar(usuario, mei)
	status, corpo = c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
	c.exigirNotaDe(status, corpo, mei)
}

// Critério 6: sem escolha gravada, a API não decide sozinha.
func TestEmpresaAtiva_SemEscolhaNaoEmite(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("sem-escolha")
	c.novaME(usuario, "Empresa A", "99999999999901")
	c.novaME(usuario, "Empresa B", "99999999999902")

	status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
	if status != http.StatusConflict || !strings.Contains(corpo, "EMPRESA_NAO_SELECIONADA") {
		t.Errorf("status = %d, quero 409 EMPRESA_NAO_SELECIONADA; corpo=%s", status, corpo)
	}
	if n := c.totalDeNotas(); n != 0 {
		t.Errorf("gravou %d nota(s) sem a pessoa escolher a empresa", n)
	}
}

// Critério 7: conta com uma empresa continua como antes, sem precisar de escolha.
func TestEmpresaAtiva_ContaComUmaEmpresa(t *testing.T) {
	t.Run("ME", func(t *testing.T) {
		c := novoCenario(t)
		usuario := c.novoUsuario("uma-me")
		me := c.novaME(usuario, "Empresa Única", "99999999999901")
		status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
		c.exigirNotaDe(status, corpo, me)
	})
	t.Run("MEI", func(t *testing.T) {
		c := novoCenario(t)
		usuario := c.novoUsuario("um-mei")
		mei := c.novoMEI(usuario, "Empresa MEI", "99999999999903")
		status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
		c.exigirNotaDe(status, corpo, mei)
	})
	t.Run("MEI antigo, sem user_id na empresa", func(t *testing.T) {
		c := novoCenario(t)
		usuario := c.novoUsuario("mei-antigo")
		mei := c.novoMEI(usuario, "Empresa MEI", "99999999999903")
		executar(t, c.db, `UPDATE empresas SET user_id = NULL WHERE id = $1`, mei.id)
		status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
		c.exigirNotaDe(status, corpo, mei)
	})
}
