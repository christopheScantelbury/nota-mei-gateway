//go:build integracao

package integracao

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/recorrencia"
	"github.com/google/uuid"
)

// sefinFalsa autoriza toda nota e devolve o XML e o PDF dela. Também faz o papel do
// assinador, para anotar com qual certificado cada nota foi assinada.
type sefinFalsa struct {
	url string

	mu        sync.Mutex
	notas     int
	assinadas []*x509.Certificate
}

func novaSefinFalsa(t *testing.T) *sefinFalsa {
	t.Helper()
	f := &sefinFalsa{}
	nota := func(w http.ResponseWriter, status int, chave string) {
		var doc bytes.Buffer
		gz := gzip.NewWriter(&doc)
		_, _ = io.WriteString(gz, `<NFSe><chave>`+chave+`</chave></NFSe>`)
		_ = gz.Close()
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"chaveAcesso": chave, "nfseXmlGZipB64": base64.StdEncoding.EncodeToString(doc.Bytes()),
		})
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		chave, consulta := strings.CutPrefix(r.URL.Path, "/nfse/")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/nfse":
			f.mu.Lock()
			f.notas++
			n := f.notas
			f.mu.Unlock()
			nota(w, http.StatusCreated, fmt.Sprintf("%050d", n))
		case r.Method == http.MethodGet && consulta:
			nota(w, http.StatusOK, chave)
		case strings.HasPrefix(r.URL.Path, "/danfse/"):
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = io.WriteString(w, "%PDF-1.4 teste")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	f.url = srv.URL
	return f
}

func (f *sefinFalsa) Sign(_ context.Context, doc []byte, c *tls.Certificate) ([]byte, error) {
	titular, err := x509.ParseCertificate(c.Certificate[0])
	if err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.assinadas = append(f.assinadas, titular)
	return doc, nil
}

// validadeAssinada é a validade do certificado que assinou a última nota.
func (f *sefinFalsa) validadeAssinada(t *testing.T) time.Time {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.assinadas) == 0 {
		t.Fatal("nenhuma nota foi assinada")
	}
	return f.assinadas[len(f.assinadas)-1].NotAfter
}

// certificado confere que meis e empresas apontam para o mesmo certificado, com a mesma
// validade, e devolve os dois. ref fica vazia se a conta não tem certificado.
func (s *cenarioChave) certificado(t *testing.T, conta uuid.UUID) (ref string, validade time.Time) {
	t.Helper()
	var refs [2]string
	var validades [2]*time.Time
	if err := s.db.Pool().QueryRow(context.Background(), `
		SELECT COALESCE(m.cert_secret_arn, ''), m.cert_valid_until, COALESCE(e.cert_secret_arn, ''), e.cert_valid_until
		FROM meis m JOIN empresas e ON e.id = m.id WHERE m.id = $1
	`, conta).Scan(&refs[0], &validades[0], &refs[1], &validades[1]); err != nil {
		t.Fatalf("ler a conta: %v", err)
	}
	if refs[0] != refs[1] {
		t.Errorf("referência em meis = %q e em empresas = %q, quero iguais", refs[0], refs[1])
	}
	if (validades[0] == nil) != (refs[0] == "") || (validades[1] == nil) != (refs[1] == "") {
		t.Errorf("referência e validade não andam juntas: %v %v", refs, validades)
	}
	if validades[0] == nil || validades[1] == nil {
		return refs[0], time.Time{}
	}
	if !validades[0].Equal(*validades[1]) {
		t.Errorf("validade em meis = %v e em empresas = %v, quero iguais", validades[0], validades[1])
	}
	return refs[0], *validades[0]
}

// guardados conta os certificados cifrados da conta.
func (s *cenarioChave) guardados(t *testing.T, conta uuid.UUID) int {
	t.Helper()
	return contar(t, s.db, `SELECT COUNT(*) FROM cert_secrets WHERE ref LIKE '%' || $1 || '%'`, conta.String())
}

func pedidoDeNotaMEI() map[string]any {
	pedido := pedidoDeNota()
	pedido["competencia"] = time.Now().Format("2006-01")
	return pedido
}

// emitir manda uma nota e exige que ela saia autorizada, assinada com o certificado
// que vence em validade.
func (s *cenarioChave) emitir(t *testing.T, credencial string, validade time.Time) (nota string) {
	t.Helper()
	pedido, err := json.Marshal(pedidoDeNotaMEI())
	if err != nil {
		t.Fatal(err)
	}
	status, corpo := s.pedir(t, http.MethodPost, "/v1/nfse", credencial, "application/json", pedido)
	if status != http.StatusCreated || corpo["status"] != "AUTORIZADA" {
		t.Fatalf("emissão = %d %v, quero 201 AUTORIZADA", status, corpo)
	}
	if v := s.sefin.validadeAssinada(t); !v.Equal(validade) {
		t.Errorf("a nota foi assinada com o certificado que vence em %v, quero o que vence em %v", v, validade)
	}
	nota, _ = corpo["nota_id"].(string)
	return nota
}

// baixar devolve o corpo bruto de um GET, que no XML e no PDF não é JSON.
func (s *cenarioChave) baixar(t *testing.T, rota, credencial string) string {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, rota, nil)
	req.Header.Set("Authorization", "Bearer "+credencial)
	resp, err := s.app.Test(req, 30000)
	if err != nil {
		t.Fatalf("GET %s: %v", rota, err)
	}
	defer func() { _ = resp.Body.Close() }()
	corpo, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Errorf("GET %s = %d %s, quero 200", rota, resp.StatusCode, corpo)
	}
	return string(corpo)
}

// Do cadastro à nota: o MEI se cadastra, envia o certificado, ativa a chave e emite pela
// conta, pela chave e pela recorrência; consulta e baixa a nota; renova e emite de novo.
func TestCertificadoDoMEI_DoCadastroAEmissao(t *testing.T) {
	s := novoCenarioChave(t)
	conta, chave, codigo := s.cadastro(t)
	if status, corpo := s.enviarCert(t, chave, pfxDeTeste(t, cnpjTeste, 24*time.Hour)); status != http.StatusCreated {
		t.Fatalf("certificado = %d %v, quero 201", status, corpo)
	}
	if status, erro := s.ativar(t, codigo); status != http.StatusOK {
		t.Fatalf("ativar = %d %v", status, erro)
	}
	primeira, validade := s.certificado(t, conta)

	recorrente := func() {
		t.Helper()
		_, err := recorrencia.NewRealEmissor(s.repo, nfse.NewNotaRepository(s.db), document.NewDPSBuilder(),
			s.sefin, s.certs, nfse.NewAdapter(s.sefin.url)).EmitirNota(context.Background(), conta.String(), pedidoDeNotaMEI())
		if err != nil {
			t.Errorf("nota recorrente: %v", err)
		}
		if v := s.sefin.validadeAssinada(t); !v.Equal(validade) {
			t.Errorf("a recorrência assinou com o certificado que vence em %v, quero o que vence em %v", v, validade)
		}
	}

	s.emitir(t, conta.String(), validade)
	nota := s.emitir(t, chave, validade)
	recorrente()
	if n := contar(t, s.db, `SELECT COUNT(*) FROM notas_fiscais WHERE empresa_id = $1 AND status = 'AUTORIZADA'`, conta); n != 3 {
		t.Errorf("notas autorizadas = %d, quero 3", n)
	}

	for _, credencial := range []string{conta.String(), chave} {
		if corpo := s.baixar(t, "/v1/nfse/"+nota, credencial); !strings.Contains(corpo, "AUTORIZADA") {
			t.Errorf("consulta da nota: %s", corpo)
		}
		if corpo := s.baixar(t, "/v1/nfse/"+nota+"/pdf", credencial); !strings.HasPrefix(corpo, "%PDF") {
			t.Errorf("PDF da nota: %.80s", corpo)
		}
		// Sem cópia guardada, o XML vem da Receita com o certificado da conta.
		executar(t, s.db, `UPDATE notas_fiscais SET xml_retorno = NULL, nfse_xml_key = NULL WHERE id = $1`, nota)
		if corpo := s.baixar(t, "/v1/nfse/"+nota+"/xml", credencial); !strings.Contains(corpo, "<NFSe>") {
			t.Errorf("XML da nota: %.80s", corpo)
		}
	}

	if status, corpo := s.enviarCert(t, conta.String(), pfxDeTeste(t, cnpjTeste, 48*time.Hour)); status != http.StatusOK {
		t.Fatalf("renovar = %d %v, quero 200", status, corpo)
	}
	renovada, novaValidade := s.certificado(t, conta)
	if renovada == primeira || !novaValidade.After(validade) {
		t.Errorf("a renovação não trocou o certificado: %q até %v", renovada, novaValidade)
	}
	if n := s.guardados(t, conta); n != 1 {
		t.Errorf("certificados guardados = %d, quero só o novo", n)
	}
	validade = novaValidade
	s.emitir(t, conta.String(), validade)
	s.emitir(t, chave, validade)
	recorrente()
}

// Se a gravação falha no meio, a conta continua como estava: sem certificado no primeiro
// envio, com o anterior na renovação.
func TestCertificado_GravaNasDuasTabelasOuEmNenhuma(t *testing.T) {
	s := novoCenarioChave(t)
	conta, _, _ := s.cadastro(t)
	removerFalha := func() {
		executar(t, s.db, `DROP TRIGGER IF EXISTS falha_de_teste ON empresas`)
		executar(t, s.db, `DROP FUNCTION IF EXISTS falha_de_teste()`)
	}
	removerFalha()
	t.Cleanup(removerFalha)
	comFalha := func(f func()) {
		executar(t, s.db, `CREATE FUNCTION falha_de_teste() RETURNS trigger LANGUAGE plpgsql AS
			$$ BEGIN RAISE EXCEPTION 'falha de teste'; END $$`)
		executar(t, s.db, `CREATE TRIGGER falha_de_teste BEFORE UPDATE OF cert_secret_arn ON empresas
			FOR EACH ROW EXECUTE FUNCTION falha_de_teste()`)
		f()
		removerFalha()
	}
	enviar := func(validade time.Duration) int {
		status, _ := s.enviarCert(t, conta.String(), pfxDeTeste(t, cnpjTeste, validade))
		return status
	}

	comFalha(func() {
		if status := enviar(24 * time.Hour); status != http.StatusInternalServerError {
			t.Errorf("primeiro envio com falha = %d, quero 500", status)
		}
	})
	if ref, _ := s.certificado(t, conta); ref != "" || s.guardados(t, conta) != 0 {
		t.Errorf("sobrou certificado do envio que falhou: conta=%q guardados=%d", ref, s.guardados(t, conta))
	}

	if status := enviar(24 * time.Hour); status != http.StatusCreated {
		t.Fatalf("primeiro envio = %d, quero 201", status)
	}
	ref, validade := s.certificado(t, conta)
	comFalha(func() {
		if status := enviar(48 * time.Hour); status != http.StatusInternalServerError {
			t.Errorf("renovação com falha = %d, quero 500", status)
		}
	})
	if r, v := s.certificado(t, conta); r != ref || !v.Equal(validade) || s.guardados(t, conta) != 1 {
		t.Errorf("a renovação que falhou mexeu na conta: %q até %v, %d guardados", r, v, s.guardados(t, conta))
	}
	s.emitir(t, conta.String(), validade)
}

// O certificado tem de ser da empresa: matriz e filial servem uma à outra.
func TestCertificado_Titular(t *testing.T) {
	s := novoCenarioChave(t)
	conta, _, _ := s.cadastro(t)
	const filial, outraEmpresa = "99999999000272", "11222333000181"

	recusado := func(caso, nome, codigo string) {
		t.Helper()
		antes, _ := s.certificado(t, conta)
		guardados := s.guardados(t, conta)
		status, corpo := s.enviarCert(t, conta.String(), pfxCom(t, nome, 24*time.Hour))
		if status != http.StatusUnprocessableEntity || corpo["error"] != codigo {
			t.Errorf("%s = %d %v, quero 422 %s", caso, status, corpo, codigo)
		}
		if texto, _ := corpo["message"].(string); !strings.Contains(texto, "e-CNPJ A1 da empresa MEI de Integração") {
			t.Errorf("%s: a mensagem não diz qual certificado enviar: %q", caso, texto)
		}
		if depois, _ := s.certificado(t, conta); depois != antes || s.guardados(t, conta) != guardados {
			t.Errorf("%s: o certificado recusado mexeu na conta", caso)
		}
	}
	for _, quer := range []int{http.StatusCreated, http.StatusOK} { // primeiro envio e renovação
		recusado("outra empresa", "OUTRA EMPRESA:"+outraEmpresa, "CERTIFICADO_DE_OUTRO_CNPJ")
		recusado("pessoa física", "FULANO DE TAL:12345678909", "CERTIFICADO_SEM_CNPJ")
		if status, corpo := s.enviarCert(t, conta.String(), pfxDeTeste(t, filial, 24*time.Hour)); status != quer {
			t.Errorf("certificado da filial = %d %v, quero %d", status, corpo, quer)
		}
	}
}

// Par de chave incompatível e certificado vencido ou de outro CNPJ são recusados sem mexer
// na conta: no cadastro, com a chave ainda não ativada, e depois, pela conta e pela chave.
// Com mais de um certificado da mesma chave no arquivo, vale o de validade mais longa. No
// último dia de validade, o certificado ainda é aceito.
func TestCertificado_ArquivoRecusado(t *testing.T) {
	s := novoCenarioChave(t)
	conta, chave, codigo := s.cadastro(t)
	dia := func(validade time.Duration) string {
		return time.Now().Add(validade).In(time.FixedZone("BRT", -3*60*60)).Format("02/01/2006")
	}
	recusados := func(momento string, credenciais ...string) {
		t.Helper()
		antes, validade := s.certificado(t, conta)
		guardados := s.guardados(t, conta)
		const vencido = -48 * time.Hour
		for _, credencial := range credenciais {
			for _, c := range []struct {
				codigo, texto string
				pfx           []byte
			}{
				{"INVALID_CERTIFICATE", "O arquivo está inválido ou incompleto", pfxParTrocado(t, cnpjTeste)},
				{"CERTIFICADO_VENCIDO", "Este certificado venceu em " + dia(vencido), pfxDeTeste(t, cnpjTeste, vencido)},
				{"CERTIFICADO_VENCIDO", "Este certificado venceu em " + dia(vencido),
					pfxMesmaChave(t, certDaChave{cnpjTeste, vencido - 24*time.Hour}, certDaChave{cnpjTeste, vencido})},
				{"CERTIFICADO_DE_OUTRO_CNPJ", "Este certificado é de outro CNPJ",
					pfxMesmaChave(t, certDaChave{cnpjTeste, 24 * time.Hour}, certDaChave{"11222333000181", 48 * time.Hour})},
			} {
				status, corpo := s.enviarCert(t, credencial, c.pfx)
				if status != http.StatusUnprocessableEntity || corpo["error"] != c.codigo {
					t.Errorf("%s: %d %v, quero 422 %s", momento, status, corpo, c.codigo)
				}
				if texto, _ := corpo["message"].(string); !strings.HasPrefix(texto, c.texto) {
					t.Errorf("%s: mensagem = %q, quero que comece com %q", momento, texto, c.texto)
				}
			}
		}
		if ref, v := s.certificado(t, conta); ref != antes || !v.Equal(validade) || s.guardados(t, conta) != guardados {
			t.Errorf("%s: a recusa mexeu na conta: %q até %v, %d guardados", momento, ref, v, s.guardados(t, conta))
		}
	}

	recusados("no cadastro", chave, conta.String())
	if status, corpo := s.enviarCert(t, chave, pfxDeTeste(t, cnpjTeste, 5*time.Minute)); status != http.StatusCreated {
		t.Fatalf("certificado no último dia = %d %v, quero 201", status, corpo)
	}
	if status, erro := s.ativar(t, codigo); status != http.StatusOK {
		t.Fatalf("ativar = %d %v", status, erro)
	}
	recusados("com certificado ativo", chave, conta.String())
	_, validade := s.certificado(t, conta)
	s.emitir(t, conta.String(), validade)

	anterior := certDaChave{cnpjTeste, -24 * time.Hour}
	for i, pfx := range [][]byte{
		pfxMesmaChave(t, anterior, certDaChave{cnpjTeste, 24 * time.Hour}),
		pfxMesmaChave(t, certDaChave{cnpjTeste, 48 * time.Hour}, anterior),
	} {
		if status, corpo := s.enviarCert(t, conta.String(), pfx); status != http.StatusOK {
			t.Fatalf("renovação com os dois certificados (%d) = %d %v, quero 200", i, status, corpo)
		}
		_, nova := s.certificado(t, conta)
		if !nova.After(validade) {
			t.Errorf("renovação com os dois certificados (%d): validade %v, quero a do novo", i, nova)
		}
		validade = nova
		s.emitir(t, conta.String(), validade)
	}
}
