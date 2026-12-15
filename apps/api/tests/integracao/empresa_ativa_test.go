//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
)

// Em conta com várias empresas, a nota tem de sair pela empresa que a tela mostra
// (#341): o painel diz qual é no caminho, e pedido sem empresa é recusado. Os testes passam pela autenticação, pelo handler e pelo banco de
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
	mu       sync.Mutex
	arns     []string
	envios   []string // destino de cada certificado enviado, na ordem
	apagados []string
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

// StoreCert guarda o primeiro certificado de uma empresa; o nome pedido traz o id
// dela e vira o endereço. UpdateCert troca um que já existe.
func (f *cofreFalso) StoreCert(_ context.Context, nome string, _ []byte, _ string) (string, error) {
	f.anotarEnvio("arn:novo:" + nome)
	return "arn:novo:" + nome, nil
}

func (f *cofreFalso) UpdateCert(_ context.Context, arn string, _ []byte, _ string) error {
	f.anotarEnvio(arn)
	return nil
}

func (f *cofreFalso) DeleteCert(_ context.Context, arn string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.apagados = append(f.apagados, arn)
	return nil
}

func (f *cofreFalso) anotarEnvio(destino string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.envios = append(f.envios, destino)
}

func (f *cofreFalso) enviados() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.envios...)
}

// cenario é uma API completa com banco próprio para o teste.
type cenario struct {
	t     *testing.T
	db    *supabase.Client
	app   *fiber.App
	cofre *cofreFalso

	mu       sync.Mutex
	eventos  []string // chaves canceladas na Receita falsa
	assuntos []string // assuntos dos e-mails enviados
}

func (c *cenario) ultimo(lista *[]string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(*lista) == 0 {
		return ""
	}
	return (*lista)[len(*lista)-1]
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

	receita := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/eventos"):
			c.mu.Lock()
			c.eventos = append(c.eventos, strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/nfse/"), "/eventos"))
			c.mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{}`)
		case strings.HasPrefix(r.URL.Path, "/danfse/"):
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = io.WriteString(w, "%PDF-1.4 teste")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(receita.Close)

	correio := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		var msg struct {
			Subject string `json:"subject"`
		}
		_ = json.NewDecoder(r.Body).Decode(&msg)
		c.mu.Lock()
		c.assuntos = append(c.assuntos, msg.Subject)
		c.mu.Unlock()
	}))
	t.Cleanup(correio.Close)

	authRepo := auth.NewRepository(db)
	emails := email.NewService(
		email.New("", "", "", "", "Teste <teste@example.com>").WithRelay(correio.URL, "segredo-de-teste"), zerolog.Nop())
	notas := handler.NewNFSeHandler(
		nfse.NewNotaRepository(db), nfse.NewAdapter(receita.URL),
		document.NewBuilder(), document.NewDPSBuilder(), document.NoopSigner{}, c.cofre,
		billing.NewRepository(db), nil, nil, "http://localhost", "segredo-de-teste",
	).WithAuthRepo(authRepo).WithEmailService(emails).WithDevMode()

	handler.RegistrarRotasNFSe(c.app, handler.RotasNFSe{
		Auth:        authRepo,
		SupabaseURL: supabaseAuth.URL,
		ServiceKey:  "chave-de-teste",
		RateLimit:   func(ctx *fiber.Ctx) error { return ctx.Next() },
		NFSe:        notas,
		Certificado: handler.NewCertificateHandler(c.cofre, authRepo),
	})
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
	return c.enviar(metodo, caminho, token, "application/json", leitor)
}

func (c *cenario) enviar(metodo, caminho, token, tipo string, corpo io.Reader) (int, string) {
	c.t.Helper()
	req := httptest.NewRequest(metodo, caminho, corpo)
	req.Header.Set("Content-Type", tipo)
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

// exigirRecusaSemEmpresa confere o 409 do pedido que não diz a empresa e que nada
// foi assinado, gravado nem guardado no cofre.
func (c *cenario) exigirRecusaSemEmpresa(status int, corpo string, notasAntes, enviosAntes int) {
	c.t.Helper()
	if status != http.StatusConflict || !strings.Contains(corpo, "EMPRESA_NAO_INFORMADA") {
		c.t.Errorf("status = %d, quero 409 EMPRESA_NAO_INFORMADA; corpo=%s", status, corpo)
	}
	if !strings.Contains(corpo, "Recarregue a página e confira") {
		c.t.Errorf("a recusa não pede para recarregar e conferir a empresa: %s", corpo)
	}
	if n := c.totalDeNotas(); n != notasAntes {
		c.t.Errorf("o pedido sem empresa gravou %d nota(s)", n-notasAntes)
	}
	if n := len(c.cofre.enviados()); n != enviosAntes {
		c.t.Errorf("o pedido sem empresa gravou %d certificado(s) no cofre", n-enviosAntes)
	}
}

// Login com várias empresas e pedido que não diz qual: a empresa ativa gravada
// pode ter mudado em outra aba, então ela não serve para emitir nem para guardar
// certificado. É o caso do painel antigo falando com a API nova.
func TestEmpresaAtiva_PedidoSemEmpresaERecusado(t *testing.T) {
	casos := []struct {
		nome     string
		preparar func(c *cenario, usuario uuid.UUID)
	}{
		{"duas ME, com a B ativa", func(c *cenario, usuario uuid.UUID) {
			c.novaME(usuario, "Empresa A", "99999999999901")
			c.ativar(usuario, c.novaME(usuario, "Empresa B", "99999999999902"))
		}},
		{"MEI e ME, com a ME ativa", func(c *cenario, usuario uuid.UUID) {
			c.novoMEI(usuario, "Empresa MEI", "99999999999903")
			c.ativar(usuario, c.novaME(usuario, "Empresa ME", "99999999999904"))
		}},
		{"MEI e ME, com a MEI ativa", func(c *cenario, usuario uuid.UUID) {
			c.ativar(usuario, c.novoMEI(usuario, "Empresa MEI", "99999999999903"))
			c.novaME(usuario, "Empresa ME", "99999999999904")
		}},
		{"duas ME, sem nenhuma ativa", func(c *cenario, usuario uuid.UUID) {
			c.novaME(usuario, "Empresa A", "99999999999901")
			c.novaME(usuario, "Empresa B", "99999999999902")
		}},
	}
	for _, caso := range casos {
		t.Run("nota/"+caso.nome, func(t *testing.T) {
			c := novoCenario(t)
			usuario := c.novoUsuario("sem-empresa")
			caso.preparar(c, usuario)

			status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
			c.exigirRecusaSemEmpresa(status, corpo, 0, 0)
			if arn := c.cofre.ultimo(); arn != "" {
				t.Errorf("abriu o certificado %q", arn)
			}
		})
		t.Run("certificado/"+caso.nome, func(t *testing.T) {
			c := novoCenario(t)
			usuario := c.novoUsuario("sem-empresa")
			caso.preparar(c, usuario)

			status, corpo := c.enviarCertificado("/v1/auth/certificate", sessaoDe(usuario), "99999999999901")
			c.exigirRecusaSemEmpresa(status, corpo, 0, 0)
		})
	}
}

// exigirCertificadoEm envia um certificado pela rota sem empresa e confere que ele foi
// guardado uma vez e que a empresa passou a usá-lo.
func (c *cenario) exigirCertificadoEm(token string, e empresaTeste) {
	c.t.Helper()
	antes := len(c.cofre.enviados())
	status, corpo := c.enviarCertificado("/v1/auth/certificate", token, e.cnpj)
	if status != http.StatusCreated && status != http.StatusOK {
		c.t.Fatalf("certificado: status = %d, quero 200 ou 201; corpo=%s", status, corpo)
	}
	envios := c.cofre.enviados()
	if len(envios) != antes+1 {
		c.t.Fatalf("o envio guardou %d certificados, quero 1", len(envios)-antes)
	}
	if n := contar(c.t, c.db, `SELECT COUNT(*) FROM empresas WHERE id = $1 AND cert_secret_arn = $2`, e.id, envios[antes]); n != 1 {
		c.t.Errorf("%q não usa o certificado enviado", e.nome)
	}
}

// O painel conta uma empresa e usa a rota sem empresa; a segunda aparece antes de
// a API resolver o pedido. A API não pode adivinhar qual a tela mostrava.
func TestEmpresaAtiva_SegundaEmpresaEntreOPainelEAAPI(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("corrida")
	a := c.novaME(usuario, "Empresa A", "99999999999901")
	c.ativar(usuario, a)

	status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
	c.exigirNotaDe(status, corpo, a)
	c.exigirCertificadoEm(sessaoDe(usuario), a)
	notas, envios := c.totalDeNotas(), len(c.cofre.enviados())

	c.ativar(usuario, c.novaME(usuario, "Empresa B", "99999999999902"))

	status, corpo = c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
	c.exigirRecusaSemEmpresa(status, corpo, notas, envios)
	status, corpo = c.enviarCertificado("/v1/auth/certificate", sessaoDe(usuario), "99999999999901")
	c.exigirRecusaSemEmpresa(status, corpo, notas, envios)

	// A recusa não tranca a conta: com a empresa no caminho, a nota sai.
	status, corpo = c.chamar(http.MethodPost, "/v1/empresas/"+a.id.String()+"/nfse", sessaoDe(usuario), pedidoDeNota())
	if status != http.StatusAccepted {
		t.Errorf("emitir dizendo a empresa: status = %d, quero 202; corpo=%s", status, corpo)
	}
}

// Só emitir e enviar certificado exigem a empresa. Sem escolha gravada, a lista
// continua pedindo a escolha no painel.
func TestEmpresaAtiva_ListaSemEscolhaPedeParaEscolher(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("sem-escolha")
	c.novaME(usuario, "Empresa A", "99999999999901")
	c.novaME(usuario, "Empresa B", "99999999999902")

	status, corpo := c.chamar(http.MethodGet, "/v1/nfse", sessaoDe(usuario), nil)
	if status != http.StatusConflict || !strings.Contains(corpo, "EMPRESA_NAO_SELECIONADA") {
		t.Errorf("status = %d, quero 409 EMPRESA_NAO_SELECIONADA; corpo=%s", status, corpo)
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
		c.exigirCertificadoEm(sessaoDe(usuario), me)
	})
	t.Run("MEI", func(t *testing.T) {
		c := novoCenario(t)
		usuario := c.novoUsuario("um-mei")
		mei := c.novoMEI(usuario, "Empresa MEI", "99999999999903")
		status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
		c.exigirNotaDe(status, corpo, mei)
		c.exigirCertificadoEm(sessaoDe(usuario), mei)
	})
	t.Run("MEI antigo, sem user_id na empresa", func(t *testing.T) {
		c := novoCenario(t)
		usuario := c.novoUsuario("mei-antigo")
		mei := c.novoMEI(usuario, "Empresa MEI", "99999999999903")
		executar(t, c.db, `UPDATE empresas SET user_id = NULL WHERE id = $1`, mei.id)
		status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessaoDe(usuario), pedidoDeNota())
		c.exigirNotaDe(status, corpo, mei)
		c.exigirCertificadoEm(sessaoDe(usuario), mei)
	})
}

// Critérios 1 a 3: o painel manda a empresa que a tela mostrava. Ela vale mesmo
// que outra aba já tenha trocado a empresa ativa.
func TestEmpresaAtiva_EmpresaNoCaminho(t *testing.T) {
	exigir := func(t *testing.T, c *cenario, usuario uuid.UUID, ativa, daTela empresaTeste) {
		t.Helper()
		c.ativar(usuario, ativa)
		status, corpo := c.chamar(http.MethodPost, "/v1/empresas/"+daTela.id.String()+"/nfse", sessaoDe(usuario), pedidoDeNota())
		c.exigirNotaDe(status, corpo, daTela)
	}
	t.Run("duas ME", func(t *testing.T) {
		c := novoCenario(t)
		usuario := c.novoUsuario("duas-mes")
		a := c.novaME(usuario, "Empresa A", "99999999999901")
		b := c.novaME(usuario, "Empresa B", "99999999999902")
		exigir(t, c, usuario, b, b)
		exigir(t, c, usuario, a, a)
		exigir(t, c, usuario, a, b)
	})
	t.Run("MEI e ME", func(t *testing.T) {
		c := novoCenario(t)
		usuario := c.novoUsuario("mei-e-me")
		mei := c.novoMEI(usuario, "Empresa MEI", "99999999999903")
		me := c.novaME(usuario, "Empresa ME", "99999999999904")
		exigir(t, c, usuario, me, me)
		exigir(t, c, usuario, mei, mei)
		exigir(t, c, usuario, mei, me)
		exigir(t, c, usuario, me, mei)
	})
}

// autorizada grava uma nota já autorizada e devolve o id e a chave de acesso.
func (c *cenario) autorizada(e empresaTeste) (uuid.UUID, string) {
	c.t.Helper()
	id := uuid.New()
	chave := strings.Repeat("9", 36) + e.cnpj
	executar(c.t, c.db, `
		INSERT INTO notas_fiscais (id, empresa_id, numero_rps, status, numero_nfse, xml_retorno,
		                           tomador_doc, tomador_nome, valor_servico, competencia, emitida_em)
		VALUES ($1, $2, 1, 'AUTORIZADA', $3, $4, '12345678909', 'Tomador Fictício', 100, '2026-12', NOW())
	`, id, e.id, chave, "<NFSe><infNFSe><nome>"+e.nome+"</nome></infNFSe></NFSe>")
	return id, chave
}

func (c *cenario) statusDaNota(id uuid.UUID) string {
	c.t.Helper()
	var s string
	if err := c.db.Pool().QueryRow(context.Background(), `SELECT status FROM notas_fiscais WHERE id = $1`, id).Scan(&s); err != nil {
		c.t.Fatalf("ler a nota: %v", err)
	}
	return s
}

// Critério 4: as ações da nota usam a empresa que a emitiu, não a ativa.
func TestEmpresaAtiva_AcoesNaNotaDeOutraEmpresaDaConta(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("acoes")
	ativa := c.novoMEI(usuario, "Empresa MEI", "99999999999903")
	outra := c.novaME(usuario, "Empresa ME", "99999999999904")

	// Com a outra empresa ativa, sem nenhuma ativa, e nos dois sentidos MEI/ME.
	casos := []struct {
		nome   string
		ativar func()
		dona   empresaTeste
	}{
		{"nota da ME com a MEI ativa", func() { c.ativar(usuario, ativa) }, outra},
		{"nota da MEI com a ME ativa", func() { c.ativar(usuario, outra) }, ativa},
		{"sem empresa ativa", func() { executar(t, c.db, `DELETE FROM user_preferences WHERE user_id = $1`, usuario) }, outra},
	}
	for _, caso := range casos {
		t.Run(caso.nome, func(t *testing.T) {
			c.t = t
			caso.ativar()
			nota, chave := c.autorizada(caso.dona)
			caminho, sessao := "/v1/nfse/"+nota.String(), sessaoDe(usuario)

			if status, corpo := c.chamar(http.MethodGet, caminho, sessao, nil); status != http.StatusOK || !strings.Contains(corpo, nota.String()) {
				t.Errorf("consultar: status = %d; corpo=%s", status, corpo)
			}
			if status, corpo := c.chamar(http.MethodGet, caminho+"/xml", sessao, nil); status != http.StatusOK || !strings.Contains(corpo, caso.dona.nome) {
				t.Errorf("baixar XML: status = %d; corpo=%s", status, corpo)
			}
			if status, corpo := c.chamar(http.MethodGet, caminho+"/pdf", sessao, nil); status != http.StatusOK || !strings.HasPrefix(corpo, "%PDF") {
				t.Errorf("baixar PDF: status = %d", status)
			}
			if status, corpo := c.chamar(http.MethodPost, caminho+"/email", sessao, map[string]string{"email": "tomador@example.com"}); status != http.StatusOK {
				t.Errorf("enviar e-mail: status = %d; corpo=%s", status, corpo)
			} else if assunto := c.ultimo(&c.assuntos); !strings.Contains(assunto, caso.dona.nome) {
				t.Errorf("assunto do e-mail = %q, quero o nome de %q", assunto, caso.dona.nome)
			}
			if status, corpo := c.chamar(http.MethodDelete, caminho, sessao, nil); status != http.StatusOK {
				t.Fatalf("cancelar: status = %d; corpo=%s", status, corpo)
			}
			if s := c.statusDaNota(nota); s != "CANCELADA" {
				t.Errorf("status da nota = %q, quero CANCELADA", s)
			}
			if arn := c.cofre.ultimo(); arn != caso.dona.arn {
				t.Errorf("cancelou com o certificado %q, quero %q", arn, caso.dona.arn)
			}
			if ultima := c.ultimo(&c.eventos); ultima != chave {
				t.Errorf("cancelou a chave %q, quero %q", ultima, chave)
			}
		})
	}
}

// Critério 5: nada de uma conta é alcançável pela sessão de outra.
func TestEmpresaAtiva_IsolamentoEntreContas(t *testing.T) {
	c := novoCenario(t)
	vitima := c.novoUsuario("vitima")
	alheia := c.novaME(vitima, "Empresa Alheia", "99999999999905")
	notaAlheia, _ := c.autorizada(alheia)

	curioso := c.novoUsuario("curioso")
	propria := c.novaME(curioso, "Empresa Própria", "99999999999906")
	sessao := sessaoDe(curioso)
	antes := c.totalDeNotas()

	t.Run("empresa alheia no caminho", func(t *testing.T) {
		status, corpo := c.chamar(http.MethodPost, "/v1/empresas/"+alheia.id.String()+"/nfse", sessao, pedidoDeNota())
		if status != http.StatusForbidden || !strings.Contains(corpo, "EMPRESA_NAO_AUTORIZADA") {
			t.Errorf("status = %d, quero 403 EMPRESA_NAO_AUTORIZADA; corpo=%s", status, corpo)
		}
		if strings.Contains(corpo, alheia.nome) || strings.Contains(corpo, alheia.cnpj) {
			t.Errorf("a recusa mostra dados da empresa alheia: %s", corpo)
		}
	})
	t.Run("certificado em empresa alheia", func(t *testing.T) {
		if status, corpo := c.enviarCertificado("/v1/empresas/"+alheia.id.String()+"/certificate", sessao, alheia.cnpj); status != http.StatusForbidden {
			t.Errorf("status = %d, quero 403; corpo=%s", status, corpo)
		}
	})
	t.Run("ações na nota alheia", func(t *testing.T) {
		caminho := "/v1/nfse/" + notaAlheia.String()
		for _, r := range []struct{ metodo, caminho string }{
			{http.MethodGet, caminho}, {http.MethodDelete, caminho}, {http.MethodGet, caminho + "/xml"},
			{http.MethodGet, caminho + "/pdf"}, {http.MethodPost, caminho + "/email"}, {http.MethodPost, caminho + "/substituir"},
		} {
			if status, corpo := c.chamar(r.metodo, r.caminho, sessao, pedidoDeNota()); status != http.StatusNotFound {
				t.Errorf("%s %s: status = %d, quero 404; corpo=%s", r.metodo, r.caminho, status, corpo)
			}
		}
		if s := c.statusDaNota(notaAlheia); s != "AUTORIZADA" {
			t.Errorf("a nota alheia mudou para %q", s)
		}
	})
	t.Run("empresa alheia gravada como ativa, conta com uma empresa", func(t *testing.T) {
		c.ativar(curioso, alheia)
		status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessao, pedidoDeNota())
		c.exigirNotaDe(status, corpo, propria)
	})
	t.Run("empresa alheia gravada como ativa, conta com várias", func(t *testing.T) {
		c.novaME(curioso, "Segunda Própria", "99999999999907")
		status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessao, pedidoDeNota())
		if status != http.StatusConflict {
			t.Errorf("status = %d, quero 409; corpo=%s", status, corpo)
		}
	})
	if n := c.totalDeNotas(); n != antes+1 {
		t.Errorf("as tentativas gravaram %d nota(s), quero só a da empresa própria", n-antes)
	}
}

// enviarCertificado manda um certificado do CNPJ informado.
func (c *cenario) enviarCertificado(caminho, token, cnpj string) (int, string) {
	c.t.Helper()
	return c.enviarPFX(caminho, token, pfxDeTeste(c.t, cnpj, 24*time.Hour))
}

func (c *cenario) enviarPFX(caminho, token string, pfx []byte) (int, string) {
	c.t.Helper()
	var corpo bytes.Buffer
	form := multipart.NewWriter(&corpo)
	_ = form.WriteField("senha_certificado", senhaPFX)
	arquivo, err := form.CreateFormFile("certificado", "teste.pfx")
	if err != nil {
		c.t.Fatalf("montar formulário: %v", err)
	}
	_, _ = arquivo.Write(pfx)
	_ = form.Close()
	return c.enviar(http.MethodPost, caminho, token, form.FormDataContentType(), &corpo)
}

// O certificado vai para a empresa escolhida, e cada uma assina com o dela. Trocado de
// empresa, ele assinaria nota de um CNPJ com o certificado de outro.
func TestEmpresaAtiva_CertificadoNaEmpresaEscolhida(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("certificado")
	mei := c.novoMEI(usuario, "Empresa MEI", "99999999999903")
	me := c.novaME(usuario, "Empresa ME", "88888888888804")
	executar(t, c.db, `UPDATE empresas SET cert_secret_arn = NULL WHERE id IN ($1, $2)`, mei.id, me.id)
	c.ativar(usuario, mei)
	rota := func(e empresaTeste, fim string) string { return "/v1/empresas/" + e.id.String() + fim }
	// referencias: a da MEI em meis, a da MEI em empresas e a da ME.
	referencias := func() (meis, empresas, daME string) {
		if err := c.db.Pool().QueryRow(context.Background(), `
			SELECT COALESCE(m.cert_secret_arn, ''), COALESCE(e.cert_secret_arn, ''), COALESCE(me.cert_secret_arn, '')
			FROM meis m JOIN empresas e ON e.id = m.id, empresas me WHERE m.id = $1 AND me.id = $2
		`, mei.id, me.id).Scan(&meis, &empresas, &daME); err != nil {
			t.Fatal(err)
		}
		return meis, empresas, daME
	}

	status, corpo := c.enviarCertificado(rota(me, "/certificate"), sessaoDe(usuario), mei.cnpj)
	if status != http.StatusUnprocessableEntity || !strings.Contains(corpo, "CERTIFICADO_DE_OUTRO_CNPJ") {
		t.Errorf("certificado da MEI na ME: status = %d, quero 422 CERTIFICADO_DE_OUTRO_CNPJ; corpo=%s", status, corpo)
	}
	if status, corpo := c.enviarCertificado(rota(me, "/certificate"), sessaoDe(usuario), me.cnpj); status != http.StatusCreated {
		t.Fatalf("certificado da ME: status = %d, quero 201; corpo=%s", status, corpo)
	}
	meis, empresas, daME := referencias()
	if daME == "" || meis != "" || empresas != "" {
		t.Errorf("depois do envio na ME: meis=%q empresas=%q ME=%q, quero só a ME", meis, empresas, daME)
	}
	if status, corpo := c.enviarCertificado(rota(mei, "/certificate"), sessaoDe(usuario), mei.cnpj); status != http.StatusCreated {
		t.Fatalf("certificado da MEI: status = %d, quero 201; corpo=%s", status, corpo)
	}
	meis, empresas, daMEDepois := referencias()
	if meis == "" || meis != empresas || daMEDepois != daME {
		t.Errorf("depois do envio na MEI: meis=%q empresas=%q ME=%q, quero a MEI igual nas duas tabelas e a ME como estava", meis, empresas, daMEDepois)
	}

	mei.arn, me.arn = meis, daME
	for _, e := range []empresaTeste{mei, me} {
		status, corpo := c.chamar(http.MethodPost, rota(e, "/nfse"), sessaoDe(usuario), pedidoDeNota())
		c.exigirNotaDe(status, corpo, e)
	}
}

// Par de chave incompatível e certificado vencido são recusados para MEI, ME e EPP, nas
// duas rotas de envio, sem mexer no que a empresa já tem.
func TestEmpresaAtiva_CertificadoRecusado(t *testing.T) {
	c := novoCenario(t)
	contaMEI, contaME, contaEPP := c.novoUsuario("recusado-mei"), c.novoUsuario("recusado-me"), c.novoUsuario("recusado-epp")
	const atual = "arn:teste:atual"
	for tipo, conta := range map[string]struct {
		usuario uuid.UUID
		empresa empresaTeste
	}{
		"MEI": {contaMEI, c.novoMEI(contaMEI, "Empresa MEI", "99999999999903")},
		"ME":  {contaME, c.novaME(contaME, "Empresa ME", "88888888888804")},
		"EPP": {contaEPP, c.inserirEmpresa(uuid.New(), contaEPP, "EPP", "LUCRO_PRESUMIDO", "Empresa EPP", "99999999999905")},
	} {
		e := conta.empresa
		for _, ref := range []any{nil, atual} {
			executar(t, c.db, `UPDATE empresas SET cert_secret_arn = $2 WHERE id = $1`, e.id, ref)
			executar(t, c.db, `UPDATE meis SET cert_secret_arn = $2 WHERE id = $1`, e.id, ref)
			for _, rota := range []string{"/v1/auth/certificate", "/v1/empresas/" + e.id.String() + "/certificate"} {
				for codigo, pfx := range map[string][]byte{
					"INVALID_CERTIFICATE": pfxParTrocado(t, e.cnpj),
					"CERTIFICADO_VENCIDO": pfxDeTeste(t, e.cnpj, -time.Minute),
				} {
					status, corpo := c.enviarPFX(rota, sessaoDe(conta.usuario), pfx)
					if status != http.StatusUnprocessableEntity || !strings.Contains(corpo, codigo) {
						t.Errorf("%s, atual=%v, %s: status = %d, quero 422 %s; corpo=%s", tipo, ref, rota, status, codigo, corpo)
					}
				}
			}
			if n := contar(t, c.db, `SELECT COUNT(*) FROM (
					SELECT cert_secret_arn FROM empresas WHERE id = $1 UNION ALL SELECT cert_secret_arn FROM meis WHERE id = $1
				) l WHERE l.cert_secret_arn IS DISTINCT FROM $2`, e.id, ref); n != 0 {
				t.Errorf("%s, atual=%v: a recusa mudou o certificado da conta", tipo, ref)
			}
		}
	}
	if enviados, apagados := c.cofre.enviados(), c.cofre.apagados; len(enviados)+len(apagados) != 0 {
		t.Errorf("guardados = %v e apagados = %v, quero nenhum", enviados, apagados)
	}
}

// Critério 7: a chave de API emite pela empresa dela, qualquer que seja a ativa.
func TestEmpresaAtiva_ChaveDeAPINaoMuda(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("chave")
	a := c.novaME(usuario, "Empresa A", "99999999999901")
	b := c.novaME(usuario, "Empresa B", "99999999999902")
	c.ativar(usuario, b)

	chave, hash, err := auth.GenerateKey(true)
	if err != nil {
		t.Fatalf("gerar chave: %v", err)
	}
	executar(t, c.db, `INSERT INTO api_keys (empresa_id, key_hash, key_prefix, label) VALUES ($1, $2, $3, 'teste')`,
		a.id, hash, auth.PrefixOf(chave))

	status, corpo := c.chamar(http.MethodPost, "/v1/nfse", chave, pedidoDeNota())
	c.exigirNotaDe(status, corpo, a)
	c.exigirCertificadoEm(chave, a)

	notaA, _ := c.autorizada(a)
	if status, corpo := c.chamar(http.MethodGet, "/v1/nfse/"+notaA.String(), chave, nil); status != http.StatusOK {
		t.Errorf("consultar nota própria: status = %d; corpo=%s", status, corpo)
	}
	notaB, _ := c.autorizada(b)
	if status, _ := c.chamar(http.MethodGet, "/v1/nfse/"+notaB.String(), chave, nil); status != http.StatusNotFound {
		t.Errorf("a chave da empresa A leu nota da B: status = %d, quero 404", status)
	}
	if status, _ := c.chamar(http.MethodPost, "/v1/empresas/"+b.id.String()+"/nfse", chave, pedidoDeNota()); status != http.StatusForbidden {
		t.Errorf("chave na rota do painel: status = %d, quero 403", status)
	}
}

// A lista acompanha a empresa ativa.
func TestEmpresaAtiva_ListaDaEmpresaAtiva(t *testing.T) {
	c := novoCenario(t)
	usuario := c.novoUsuario("lista")
	a := c.novaME(usuario, "Empresa A", "99999999999901")
	b := c.novaME(usuario, "Empresa B", "99999999999902")
	notaA, _ := c.autorizada(a)
	notaB, _ := c.autorizada(b)

	c.ativar(usuario, b)
	status, corpo := c.chamar(http.MethodGet, "/v1/nfse", sessaoDe(usuario), nil)
	if status != http.StatusOK || !strings.Contains(corpo, notaB.String()) || strings.Contains(corpo, notaA.String()) {
		t.Errorf("status = %d, quero só a nota da empresa B; corpo=%s", status, corpo)
	}
}
