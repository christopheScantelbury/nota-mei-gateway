//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/big"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/cert"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
	pkcs12 "software.sslmate.com/src/go-pkcs12"
)

const senhaPFX = "senha-de-teste"

// pfxDeTeste gera um certificado A1 autoassinado com o CNPJ no nome, como os da
// ICP-Brasil ("NOME:CNPJ").
func pfxDeTeste(t *testing.T, cnpj string, validade time.Duration) []byte {
	t.Helper()
	return pfxCom(t, "EMPRESA DE TESTE:"+cnpj, validade)
}

func pfxCom(t *testing.T, nome string, validade time.Duration) []byte {
	t.Helper()
	chave, folha := certCom(t, nome, validade)
	return pfxDe(t, chave, folha)
}

// pfxParTrocado é um arquivo em que a chave privada é a de outro certificado.
func pfxParTrocado(t *testing.T, cnpj string) []byte {
	t.Helper()
	nome := "EMPRESA DE TESTE:" + cnpj
	_, folha := certCom(t, nome, 48*time.Hour)
	outra, _ := certCom(t, nome, 48*time.Hour)
	return pfxDe(t, outra, folha)
}

// pfxReemitido traz dois certificados diferentes da mesma chave.
func pfxReemitido(t *testing.T, cnpj string) []byte {
	t.Helper()
	chave, atual := certCom(t, "EMPRESA DE TESTE:"+cnpj, 48*time.Hour)
	modelo := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: atual.Subject,
		NotBefore: time.Now().Add(-72 * time.Hour), NotAfter: time.Now().Add(24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, modelo, modelo, &chave.PublicKey, chave)
	if err != nil {
		t.Fatal(err)
	}
	anterior, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pfx, err := pkcs12.Modern.Encode(chave, atual, []*x509.Certificate{anterior}, senhaPFX)
	if err != nil {
		t.Fatal(err)
	}
	return pfx
}

func certCom(t *testing.T, nome string, validade time.Duration) (*rsa.PrivateKey, *x509.Certificate) {
	t.Helper()
	chave, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	modelo := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: nome},
		NotBefore:    time.Now().Add(-72 * time.Hour),
		NotAfter:     time.Now().Add(validade),
	}
	der, err := x509.CreateCertificate(rand.Reader, modelo, modelo, &chave.PublicKey, chave)
	if err != nil {
		t.Fatal(err)
	}
	folha, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return chave, folha
}

func pfxDe(t *testing.T, chave *rsa.PrivateKey, folha *x509.Certificate) []byte {
	t.Helper()
	pfx, err := pkcs12.Modern.Encode(chave, folha, nil, senhaPFX)
	if err != nil {
		t.Fatal(err)
	}
	return pfx
}

// correio guarda os e-mails que a API mandaria. Com falhar ligado, recusa o envio.
type correio struct {
	svc       *email.Service
	mensagens chan map[string]string
	falhar    atomic.Bool
}

func novoCorreio(t *testing.T) *correio {
	t.Helper()
	c := &correio{mensagens: make(chan map[string]string, 10)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c.falhar.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		var m map[string]string
		_ = json.NewDecoder(r.Body).Decode(&m)
		c.mensagens <- m
		_, _ = w.Write([]byte(`{"message_id":"1"}`))
	}))
	t.Cleanup(srv.Close)
	c.svc = email.NewService(email.New("", "", "", "", "Teste <teste@example.com>").WithRelay(srv.URL, "segredo"), zerolog.Nop())
	return c
}

var linkNoEmail = regexp.MustCompile(`href="[^"]*/ativar-chave#codigo=([0-9a-f]{64})"`)

// codigo espera o próximo e-mail e devolve o código do botão.
func (c *correio) codigo(t *testing.T) string {
	t.Helper()
	select {
	case m := <-c.mensagens:
		if m["to"] != emailTeste {
			t.Errorf("e-mail enviado para %q, quero o do cadastro", m["to"])
		}
		if strings.Contains(m["html"], "sk_live_") {
			t.Error("o e-mail leva a chave de API")
		}
		achado := linkNoEmail.FindStringSubmatch(m["html"])
		if achado == nil {
			t.Fatal("o e-mail não tem o botão de ativação")
		}
		return achado[1]
	case <-time.After(10 * time.Second):
		t.Fatal("o e-mail não chegou")
		return ""
	}
}

// cenarioChave é a API com banco, Auth e correio de teste, montada como em cmd/server.
type cenarioChave struct {
	db      *supabase.Client
	repo    *auth.Repository
	certs   *cert.DBProvider
	correio *correio
	sefin   *sefinFalsa
	app     *fiber.App
}

// Uma rota de cada grupo protegido da API.
var rotasProtegidas = [][2]string{
	{http.MethodPost, "/v1/nfse"},
	{http.MethodGet, "/v1/nfse"},
	{http.MethodDelete, "/v1/nfse/" + uuid.Nil.String()},
	{http.MethodGet, "/v1/nfse/" + uuid.Nil.String() + "/pdf"},
	{http.MethodGet, "/v1/recorrencias"},
	{http.MethodPost, "/v1/templates"},
	{http.MethodGet, "/v1/billing/usage"},
	{http.MethodPost, "/v1/billing/checkout"},
}

func novoCenarioChave(t *testing.T) *cenarioChave {
	t.Helper()
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	a := novoAuthFalso(t, db)

	chave := make([]byte, 32)
	if _, err := rand.Read(chave); err != nil {
		t.Fatal(err)
	}
	certs, err := cert.NewDBProvider(db.Pool(), base64.StdEncoding.EncodeToString(chave))
	if err != nil {
		t.Fatal(err)
	}
	s := &cenarioChave{db: db, repo: novoRepositorio(db, a), certs: certs, correio: novoCorreio(t), sefin: novaSefinFalsa(t), app: fiber.New()}

	ativacao := handler.NewAtivacaoHandler(s.repo, s.correio.svc)
	s.app.Post("/v1/auth/register", handler.NewRegisterHandler(s.repo).WithEmailService(s.correio.svc).Register)
	s.app.Post("/v1/auth/ativar-chave", ativacao.Ativar)
	s.app.Post("/v1/auth/ativar-chave/reenviar", ativacao.Reenviar)
	v1 := handler.RegistrarRotasNFSe(s.app, handler.RotasNFSe{
		Auth:        s.repo,
		SupabaseURL: a.srv.URL,
		ServiceKey:  "chave-de-teste",
		RateLimit:   func(c *fiber.Ctx) error { return c.Next() },
		NFSe: handler.NewNFSeHandler(
			nfse.NewNotaRepository(db), nfse.NewAdapter(s.sefin.url),
			document.NewBuilder(), document.NewDPSBuilder(), s.sefin, certs,
			billing.NewRepository(db), nil, nil, "http://localhost", "segredo-de-teste",
		).WithAuthRepo(s.repo),
		Certificado: handler.NewCertificateHandler(certs, s.repo),
	})
	// Estas rotas são ligadas no main, no grupo devolvido acima.
	for _, rota := range []string{"/recorrencias", "/templates", "/billing/usage", "/billing/checkout"} {
		v1.All(rota, func(c *fiber.Ctx) error { return c.SendStatus(fiber.StatusNoContent) })
	}
	return s
}

func (s *cenarioChave) pedir(t *testing.T, metodo, rota, credencial, tipo string, corpo []byte) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(metodo, rota, bytes.NewReader(corpo))
	req.Header.Set("Content-Type", tipo)
	if credencial != "" {
		req.Header.Set("Authorization", "Bearer "+credencial)
	}
	resp, err := s.app.Test(req, 30000)
	if err != nil {
		t.Fatalf("%s %s: %v", metodo, rota, err)
	}
	defer func() { _ = resp.Body.Close() }()
	bruto, _ := io.ReadAll(resp.Body)
	var saida map[string]any
	_ = json.Unmarshal(bruto, &saida)
	return resp.StatusCode, saida
}

// cadastro faz o cadastro pelo endpoint público e devolve a conta, a chave e o
// código que foi no e-mail.
func (s *cenarioChave) cadastro(t *testing.T) (conta uuid.UUID, chave, codigo string) {
	t.Helper()
	status, corpo := s.pedir(t, http.MethodPost, "/v1/auth/register", "", "application/json", []byte(
		`{"cnpj":"`+cnpjTeste+`","razao_social":"MEI de Integração","email":"`+emailTeste+`","municipio_ibge":"3550308"}`))
	if status != http.StatusCreated {
		t.Fatalf("cadastro = %d %v", status, corpo)
	}
	if corpo["api_key_pendente"] != true {
		t.Errorf("api_key_pendente = %v, quero true", corpo["api_key_pendente"])
	}
	chave, _ = corpo["api_key"].(string)
	codigo = s.correio.codigo(t)
	for campo, valor := range corpo {
		if texto, ok := valor.(string); ok && strings.Contains(texto, codigo) {
			t.Errorf("o código de ativação saiu na resposta do cadastro, em %q", campo)
		}
	}
	id, _ := corpo["mei_id"].(string)
	return uuid.MustParse(id), chave, codigo
}

func (s *cenarioChave) enviarCert(t *testing.T, credencial string, pfx []byte) (int, map[string]any) {
	t.Helper()
	var corpo bytes.Buffer
	form := multipart.NewWriter(&corpo)
	arquivo, _ := form.CreateFormFile("certificado", "a1.pfx")
	_, _ = arquivo.Write(pfx)
	_ = form.WriteField("senha_certificado", senhaPFX)
	_ = form.Close()
	return s.pedir(t, http.MethodPost, "/v1/auth/certificate", credencial, form.FormDataContentType(), corpo.Bytes())
}

func (s *cenarioChave) ativar(t *testing.T, codigo string) (int, any) {
	t.Helper()
	status, corpo := s.pedir(t, http.MethodPost, "/v1/auth/ativar-chave", "", "application/json", []byte(`{"codigo":"`+codigo+`"}`))
	return status, corpo["error"]
}

func (s *cenarioChave) reenviar(t *testing.T, codigo string) (int, any) {
	t.Helper()
	status, corpo := s.pedir(t, http.MethodPost, "/v1/auth/ativar-chave/reenviar", "", "application/json", []byte(`{"codigo":"`+codigo+`"}`))
	return status, corpo["error"]
}

func (s *cenarioChave) exigirRecusada(t *testing.T, chave string) {
	t.Helper()
	for _, r := range rotasProtegidas {
		status, corpo := s.pedir(t, r[0], r[1], chave, "application/json", []byte(`{}`))
		if status != http.StatusForbidden || corpo["error"] != "API_KEY_PENDENTE" {
			t.Errorf("%s %s = %d %v, quero 403 API_KEY_PENDENTE", r[0], r[1], status, corpo["error"])
		}
		if texto, _ := corpo["message"].(string); !strings.Contains(texto, "Ativar chave de API") {
			t.Errorf("%s %s: a mensagem não explica como ativar: %q", r[0], r[1], texto)
		}
	}
}

// exigirAceita confere que a autenticação deixou passar: o pedido vazio pode até ser
// recusado pela rota (422) ou não achar a nota (404).
func (s *cenarioChave) exigirAceita(t *testing.T, credencial string) {
	t.Helper()
	for _, r := range rotasProtegidas {
		status, corpo := s.pedir(t, r[0], r[1], credencial, "application/json", []byte(`{}`))
		switch status {
		case http.StatusUnauthorized, http.StatusForbidden, http.StatusInternalServerError:
			t.Errorf("%s %s = %d %v, quero que a credencial seja aceita", r[0], r[1], status, corpo)
		}
	}
}

func (s *cenarioChave) vencerCodigo(t *testing.T, conta uuid.UUID) {
	t.Helper()
	executar(t, s.db, `UPDATE api_keys SET ativacao_expira_em = now() - interval '1 minute' WHERE mei_id = $1`, conta)
}

func TestChaveDoCadastro_PendenteAteAtivar(t *testing.T) {
	s := novoCenarioChave(t)
	conta, chave, codigo := s.cadastro(t)

	// No banco fica só o hash do código.
	if n := contar(t, s.db, `SELECT COUNT(*) FROM api_keys
		WHERE mei_id = $1 AND pendente AND ativacao_hash = $2
		  AND ativacao_expira_em BETWEEN now() + interval '6 days' AND now() + interval '8 days'`,
		conta, auth.HashKey(codigo)); n != 1 {
		t.Fatalf("chaves pendentes com o hash do código = %d, quero 1", n)
	}
	if n := contar(t, s.db, `SELECT COUNT(*) FROM api_keys k WHERE mei_id = $1 AND to_jsonb(k)::text LIKE '%' || $2 || '%'`,
		conta, codigo); n != 0 {
		t.Error("o código está em claro no banco")
	}
	s.exigirRecusada(t, chave)

	// A sessão da dona funciona sem ativar, e usá-la não ativa a chave.
	s.exigirAceita(t, conta.String())
	s.exigirRecusada(t, chave)

	if status, erro := s.ativar(t, strings.Repeat("0", 64)); status != http.StatusNotFound || erro != "CODIGO_INVALIDO" {
		t.Errorf("código inexistente = %d %v, quero 404 CODIGO_INVALIDO", status, erro)
	}
	s.exigirRecusada(t, chave)

	if status, erro := s.ativar(t, codigo); status != http.StatusOK {
		t.Fatalf("ativar = %d %v, quero 200", status, erro)
	}
	s.exigirAceita(t, chave)
	if status, erro := s.ativar(t, codigo); status != http.StatusNotFound || erro != "CODIGO_INVALIDO" {
		t.Errorf("segundo uso do código = %d %v, quero 404 CODIGO_INVALIDO", status, erro)
	}
	if n := contar(t, s.db, `SELECT COUNT(*) FROM api_keys WHERE mei_id = $1 AND ativacao_hash IS NOT NULL`, conta); n != 0 {
		t.Error("o código usado continua no banco")
	}
}

func TestChavePendente_SoEnviaOPrimeiroCertificado(t *testing.T) {
	s := novoCenarioChave(t)
	conta, chave, codigo := s.cadastro(t)
	pfx := func() []byte { return pfxDeTeste(t, cnpjTeste, 24*time.Hour) }
	guardados := func() int {
		return contar(t, s.db, `SELECT COUNT(*) FROM cert_secrets WHERE ref LIKE '%' || $1 || '%'`, conta.String())
	}
	referencia := func() (ref, versao string) {
		err := s.db.Pool().QueryRow(context.Background(), `
			SELECT c.ref, md5(to_jsonb(c)::text) FROM meis m JOIN cert_secrets c ON c.ref = m.cert_secret_arn
			WHERE m.id = $1`, conta).Scan(&ref, &versao)
		if err != nil {
			t.Fatalf("ler certificado: %v", err)
		}
		return ref, versao
	}

	// Arquivo inválido não gasta o primeiro envio.
	if status, corpo := s.enviarCert(t, chave, []byte("não é um PFX")); status != http.StatusUnprocessableEntity {
		t.Errorf("arquivo inválido = %d %v, quero 422", status, corpo)
	}
	if status, corpo := s.enviarCert(t, chave, pfx()); status != http.StatusCreated {
		t.Fatalf("primeiro certificado = %d %v, quero 201", status, corpo)
	}
	ref, versao := referencia()

	if status, corpo := s.enviarCert(t, chave, pfx()); status != http.StatusForbidden || corpo["error"] != "API_KEY_PENDENTE" {
		t.Errorf("segundo certificado = %d %v, quero 403 API_KEY_PENDENTE", status, corpo)
	}
	if r, v := referencia(); r != ref || v != versao || guardados() != 1 {
		t.Error("o certificado guardado mudou com a chave pendente")
	}

	// Depois de ativada, a mesma chave renova o certificado.
	if status, erro := s.ativar(t, codigo); status != http.StatusOK {
		t.Fatalf("ativar = %d %v", status, erro)
	}
	if status, corpo := s.enviarCert(t, chave, pfx()); status != http.StatusOK {
		t.Errorf("renovar com a chave ativa = %d %v, quero 200", status, corpo)
	}
	if _, v := referencia(); v == versao {
		t.Error("a renovação não trocou o certificado")
	}
}

// Certificado que só está em empresas também conta como já enviado, e o arquivo
// recusado não fica guardado.
func TestChavePendente_CertificadoSoEmEmpresas(t *testing.T) {
	s := novoCenarioChave(t)
	conta, chave, _ := s.cadastro(t)
	executar(t, s.db, `UPDATE empresas SET cert_secret_arn = 'referencia-existente' WHERE id = $1`, conta)

	status, corpo := s.enviarCert(t, chave, pfxDeTeste(t, cnpjTeste, 24*time.Hour))
	if status != http.StatusForbidden || corpo["error"] != "API_KEY_PENDENTE" {
		t.Errorf("certificado = %d %v, quero 403 API_KEY_PENDENTE", status, corpo)
	}
	if n := contar(t, s.db, `SELECT COUNT(*) FROM cert_secrets WHERE ref LIKE '%' || $1 || '%'`, conta.String()); n != 0 {
		t.Errorf("sobraram %d certificados sem uso", n)
	}
	if n := contar(t, s.db, `SELECT COUNT(*) FROM meis WHERE id = $1 AND COALESCE(cert_secret_arn, '') <> ''`, conta); n != 0 {
		t.Error("a referência foi gravada em meis")
	}
}

func TestCodigoDeAtivacao_Vencido(t *testing.T) {
	s := novoCenarioChave(t)
	conta, chave, codigo := s.cadastro(t)

	// Dentro do prazo não há o que reenviar.
	if status, erro := s.reenviar(t, codigo); status != http.StatusConflict || erro != "CODIGO_AINDA_VALIDO" {
		t.Errorf("reenviar com o código valendo = %d %v, quero 409 CODIGO_AINDA_VALIDO", status, erro)
	}

	s.vencerCodigo(t, conta)
	if status, erro := s.ativar(t, codigo); status != http.StatusGone || erro != "CODIGO_EXPIRADO" {
		t.Errorf("código vencido = %d %v, quero 410 CODIGO_EXPIRADO", status, erro)
	}
	s.exigirRecusada(t, chave)

	// Se o e-mail não sai, o código vencido continua servindo para pedir de novo.
	s.correio.falhar.Store(true)
	if status, erro := s.reenviar(t, codigo); status != http.StatusServiceUnavailable || erro != "EMAIL_INDISPONIVEL" {
		t.Errorf("reenviar sem correio = %d %v, quero 503 EMAIL_INDISPONIVEL", status, erro)
	}
	s.correio.falhar.Store(false)
	if status, erro := s.reenviar(t, codigo); status != http.StatusOK {
		t.Fatalf("reenviar = %d %v, quero 200", status, erro)
	}
	novo := s.correio.codigo(t)
	if novo == codigo {
		t.Fatal("o novo link repete o código vencido")
	}
	if status, erro := s.reenviar(t, codigo); status != http.StatusNotFound || erro != "CODIGO_INVALIDO" {
		t.Errorf("reenviar com o código trocado = %d %v, quero 404 CODIGO_INVALIDO", status, erro)
	}
	if status, erro := s.ativar(t, novo); status != http.StatusOK {
		t.Fatalf("ativar com o novo código = %d %v, quero 200", status, erro)
	}
	s.exigirAceita(t, chave)
}

func TestCodigoDeAtivacao_ChaveRevogada(t *testing.T) {
	s := novoCenarioChave(t)
	conta, _, codigo := s.cadastro(t)
	executar(t, s.db, `UPDATE api_keys SET revoked_at = now() WHERE mei_id = $1`, conta)
	if status, erro := s.ativar(t, codigo); status != http.StatusNotFound || erro != "CODIGO_INVALIDO" {
		t.Errorf("chave revogada = %d %v, quero 404 CODIGO_INVALIDO", status, erro)
	}
	s.vencerCodigo(t, conta)
	if status, erro := s.reenviar(t, codigo); status != http.StatusNotFound || erro != "CODIGO_INVALIDO" {
		t.Errorf("reenviar com a chave revogada = %d %v, quero 404 CODIGO_INVALIDO", status, erro)
	}
}

// Chave gravada sem as colunas novas, como as que já existem e as criadas no painel.
func TestChaveSemPendencia_SegueAtiva(t *testing.T) {
	s := novoCenarioChave(t)
	conta, _, _ := s.cadastro(t)
	chave := "sk_live_" + strings.Repeat("a", 64)
	executar(t, s.db, `INSERT INTO api_keys (mei_id, empresa_id, key_hash, key_prefix, label) VALUES ($1, $1, $2, $3, 'painel')`,
		conta, auth.HashKey(chave), auth.PrefixOf(chave))
	s.exigirAceita(t, chave)
	for _, quer := range []int{http.StatusCreated, http.StatusOK} {
		if status, corpo := s.enviarCert(t, chave, pfxDeTeste(t, cnpjTeste, 24*time.Hour)); status != quer {
			t.Errorf("certificado com a chave ativa = %d %v, quero %d", status, corpo, quer)
		}
	}
}
