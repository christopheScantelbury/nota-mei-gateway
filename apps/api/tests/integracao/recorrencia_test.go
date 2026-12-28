//go:build integracao

package integracao

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/recorrencia"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
)

// receitaFalsa faz o papel da SEFIN Nacional: POST /nfse e GET /dps/{id}.
type receitaFalsa struct {
	mu     sync.Mutex
	status int    // resposta do POST
	corpo  string // corpo do POST
	posts  int
	chave  string // o que GET /dps/{id} devolve ("" = 404)
	// corpos são as DPS recebidas; nfse é o XML que GET /nfse/{chave} devolve.
	corpos []string
	nfse   string
}

const (
	respRejeitada = `{"erros":[{"codigo":"E0160","descricao":"Inscrição municipal do prestador inválida"}]}`
	respAceita    = `{"chaveAcesso":"35503081234567890000000000000000000000000000000001"}`
)

func (f *receitaFalsa) responder(status int, corpo string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.status, f.corpo = status, corpo
}

func (f *receitaFalsa) enviados() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.posts
}

func (f *receitaFalsa) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/nfse/") {
		var z bytes.Buffer
		g := gzip.NewWriter(&z)
		_, _ = g.Write([]byte(f.nfse))
		_ = g.Close()
		_, _ = io.WriteString(w, `{"nfseXmlGZipB64":"`+base64.StdEncoding.EncodeToString(z.Bytes())+`"}`)
		return
	}
	if r.Method == http.MethodGet { // consulta da DPS
		if f.chave == "" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = io.WriteString(w, `{"chaveAcesso":"`+f.chave+`"}`)
		return
	}
	f.corpos = append(f.corpos, dpsRecebida(r.Body))
	f.posts++
	w.WriteHeader(f.status)
	_, _ = io.WriteString(w, f.corpo)
}

type certFalso struct{}

func (certFalso) GetCert(context.Context, string) (*tls.Certificate, error) {
	return &tls.Certificate{}, nil
}

type avisoContado struct {
	semCert int
	recusas []string
}

func (a *avisoContado) SendRecorrenciaSemCertificado(context.Context, string, string, string) error {
	a.semCert++
	return nil
}

func (a *avisoContado) SendRecorrenciaRecusada(_ context.Context, _, _, _, competencia, motivo, _ string) error {
	a.recusas = append(a.recusas, competencia+"|"+motivo)
	return nil
}

type cenarioRec struct {
	t       *testing.T
	db      *supabase.Client
	receita *receitaFalsa
	aviso   *avisoContado
	sched   *recorrencia.Scheduler
	adapter *nfse.Adapter
	mei     string
	rec     string
	proxima time.Time
}

const cnpjRec = "11444777000161"

func limparRec(t *testing.T, db *supabase.Client) {
	t.Helper()
	executar(t, db, `DELETE FROM notas_fiscais WHERE empresa_id IN (SELECT id FROM empresas WHERE cnpj = $1)`, cnpjRec)
	executar(t, db, `DELETE FROM clientes WHERE empresa_id IN (SELECT id FROM empresas WHERE cnpj = $1)`, cnpjRec)
	executar(t, db, `DELETE FROM empresas WHERE cnpj = $1`, cnpjRec)
	executar(t, db, `DELETE FROM meis WHERE cnpj = $1`, cnpjRec)
}

func novaRecorrencia(t *testing.T) *cenarioRec {
	t.Helper()
	db := abrirBanco(t)
	limparRec(t, db)
	t.Cleanup(func() { limparRec(t, db) })
	nulo := zerolog.Nop()
	log.Logger, zerolog.DefaultContextLogger = nulo, &nulo

	c := &cenarioRec{t: t, db: db, receita: &receitaFalsa{}, aviso: &avisoContado{}}
	hoje := time.Now()
	c.proxima = time.Date(hoje.Year(), hoje.Month(), 1, 0, 0, 0, 0, time.UTC)

	if err := db.Pool().QueryRow(context.Background(), `
		INSERT INTO meis (cnpj, razao_social, email, municipio_ibge, cert_secret_arn)
		VALUES ($1, 'Empresa de Recorrência', 'recorrencia@example.com', '3550308', 'cert-teste')
		RETURNING id`, cnpjRec).Scan(&c.mei); err != nil {
		t.Fatalf("criar mei: %v", err)
	}
	executar(t, db, `
		INSERT INTO empresas (id, tipo, regime_tributario, cnpj, razao_social, email, municipio_ibge,
		                      cnae, cep, tipo_usuario, cert_secret_arn)
		VALUES ($1, 'MEI', 'SIMPLES_MEI', $2, 'Empresa de Recorrência', 'recorrencia@example.com', '3550308',
		        '6201501', '01310100', 'mei', 'cert-teste')`, c.mei, cnpjRec)
	if err := db.Pool().QueryRow(context.Background(), `
		INSERT INTO nota_recorrencias (mei_id, empresa_id, nome, dia_vencimento, servico, tomador, proxima_emissao)
		VALUES ($1, $1, 'Mensalidade', 1,
		  '{"codigo_nbs":"1.1501.10.00","codigo_tributacao_nacional":"010101","discriminacao":"Serviço de teste","valor":100}',
		  '{"documento":"11222333000181","razao_social":"Cliente de Teste"}', $2)
		RETURNING id`, c.mei, c.proxima).Scan(&c.rec); err != nil {
		t.Fatalf("criar recorrência: %v", err)
	}

	srv := httptest.NewServer(c.receita)
	t.Cleanup(srv.Close)
	c.adapter = nfse.NewAdapter(srv.URL)
	emissor := recorrencia.NewRealEmissor(auth.NewRepository(db), nfse.NewNotaRepository(db),
		document.NewDPSBuilder(), document.NoopSigner{}, certFalso{}, c.adapter)
	c.sched = recorrencia.NewScheduler(recorrencia.NewRepository(db.Pool()), emissor, time.Hour).
		WithAvisoSemCertificado(c.aviso)
	return c
}

func (c *cenarioRec) rodar(vezes int) {
	for i := 0; i < vezes; i++ {
		// faz a espera entre tentativas vencer: cada rodada é "mais tarde".
		_, _ = c.db.Pool().Exec(context.Background(),
			`UPDATE nota_recorrencias SET proxima_tentativa_em = NOW() - interval '1 minute'
			 WHERE id = $1 AND proxima_tentativa_em IS NOT NULL`, c.rec)
		c.sched.Tick(context.Background())
	}
}

// conciliar é o papel do worker: GET /dps/{id} nas notas sem resposta.
func (c *cenarioRec) conciliar() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	nfse.NewDPSReconciler(nfse.NewNotaRepository(c.db), c.adapter, certFalso{}, -time.Minute, time.Hour, 50).Run(ctx)
}

type retrato struct {
	posts, notas, dps, cota int
	status                  string
	proxima                 string
}

func (c *cenarioRec) retrato() retrato {
	c.t.Helper()
	r := retrato{posts: c.receita.enviados()}
	if err := c.db.Pool().QueryRow(context.Background(), `
		SELECT
		  (SELECT COUNT(*) FROM notas_fiscais WHERE empresa_id = $1),
		  COALESCE((SELECT ultimo_dps FROM dps_sequences WHERE empresa_id = $1), 0),
		  COALESCE((SELECT SUM(total_emitidas) FROM emissoes_mensais WHERE empresa_id = $1), 0),
		  COALESCE((SELECT string_agg(status || COALESCE('/' || erro_codigo, ''), ',' ORDER BY created_at)
		              FROM notas_fiscais WHERE empresa_id = $1), ''),
		  (SELECT to_char(proxima_emissao, 'YYYY-MM-DD') FROM nota_recorrencias WHERE id = $2)
	`, c.mei, c.rec).Scan(&r.notas, &r.dps, &r.cota, &r.status, &r.proxima); err != nil {
		c.t.Fatalf("retrato: %v", err)
	}
	return r
}

// Dado errado: uma tentativa, um número de DPS, um aviso, e a data não anda.
func TestRecorrencia_RejeicaoParaDeTentar(t *testing.T) {
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusBadRequest, respRejeitada)
	c.rodar(3)
	r := c.retrato()
	t.Logf("após 3 rodadas: %+v, avisos de recusa=%v", r, c.aviso.recusas)
	if r.posts != 1 || r.notas != 1 || r.dps != 1 {
		t.Errorf("POSTs/notas/DPS = %d/%d/%d, quero 1/1/1", r.posts, r.notas, r.dps)
	}
	if r.proxima != c.proxima.Format("2006-01-02") {
		t.Errorf("proxima_emissao = %s, não devia andar", r.proxima)
	}
	if len(c.aviso.recusas) != 1 {
		t.Errorf("avisos de recusa = %d, quero 1", len(c.aviso.recusas))
	}
}

// Fora do ar (5xx) e resposta que ninguém entende: a competência não pode ser
// dada como emitida, e tem que haver nova tentativa depois.
func TestRecorrencia_SemRespostaNaoPerdeACompetencia(t *testing.T) {
	casos := map[string]struct {
		status int
		corpo  string
	}{
		"fora do ar":            {http.StatusServiceUnavailable, "indisponivel"},
		"resposta desconhecida": {http.StatusForbidden, "<html>bloqueado</html>"},
		"201 sem chave":         {http.StatusCreated, `{}`},
	}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			c := novaRecorrencia(t)
			c.receita.responder(caso.status, caso.corpo)
			c.rodar(1)
			r := c.retrato()
			t.Logf("após a 1ª rodada: %+v", r)
			if r.proxima != c.proxima.Format("2006-01-02") {
				t.Errorf("proxima_emissao = %s: avançou sem a nota ter saído", r.proxima)
			}

			c.rodar(2) // ainda sem saber o que a Receita fez: nada de novo envio
			if r2 := c.retrato(); r2.notas != 1 {
				t.Errorf("notas com a anterior sem resposta = %d, quero 1", r2.notas)
			}

			c.conciliar() // a Receita não tem a DPS
			antes := c.receita.enviados()
			c.receita.responder(http.StatusCreated, respAceita)
			c.rodar(3)
			r = c.retrato()
			t.Logf("depois de conciliar e a Receita voltar: %+v", r)
			if c.receita.enviados() != antes+1 {
				t.Errorf("reenvios = %d, quero 1", c.receita.enviados()-antes)
			}
			if r.dps != 1 {
				t.Errorf("números de DPS = %d: o reenvio tem que usar o mesmo número", r.dps)
			}
			if r.status != "ERRO_TEMPORARIO/NAO_RECEBIDA,AUTORIZADA" {
				t.Errorf("notas = %s", r.status)
			}
			if r.proxima == c.proxima.Format("2006-01-02") {
				t.Errorf("proxima_emissao não avançou depois de autorizar")
			}
		})
	}
}

// A Receita aceita e a resposta se perde: uma nota só, e a data anda.
func TestRecorrencia_AceitaMasRespostaPerdida(t *testing.T) {
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusForbidden, "<html>gateway</html>")
	c.receita.chave = "35503081234567890000000000000000000000000000000001"
	c.rodar(2)
	c.receita.nfse = c.receita.corpos[0] // a NFS-e traz o dhEmi da DPS enviada
	c.conciliar()
	c.rodar(3)
	r := c.retrato()
	if r.posts != 1 || r.notas != 1 || r.status != "AUTORIZADA" || r.proxima == c.proxima.Format("2006-01-02") {
		t.Errorf("retrato = %+v, quero 1 POST, 1 nota AUTORIZADA e data adiante", r)
	}
}

// A nota saiu mas a data não andou (queda ou falha no banco): não emite outra.
func TestRecorrencia_DataNaoAvancouNaoReemite(t *testing.T) {
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusCreated, respAceita)
	c.rodar(1)
	executar(t, c.db, `UPDATE nota_recorrencias SET proxima_emissao = $2 WHERE id = $1`, c.rec, c.proxima)
	c.rodar(2)
	if r := c.retrato(); r.posts != 1 || r.notas != 1 || r.proxima == c.proxima.Format("2006-01-02") {
		t.Errorf("retrato = %+v", r)
	}
}

// Recusada: corrigir o dado faz tentar de novo; pedir também; o aviso é um só.
func TestRecorrencia_RetomaQuandoCorrigeOuPede(t *testing.T) {
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusBadRequest, respRejeitada)
	c.rodar(2)

	lista, err := recorrencia.NewRepository(c.db.Pool()).List(context.Background(), recorrencia.Alcance{Empresa: c.mei})
	if err != nil || len(lista) != 1 || lista[0].Estado != "RECUSADA" || lista[0].RecusaCodigo != "E0160" || lista[0].RecusaMotivo == "" {
		t.Fatalf("lista = %+v, %v", lista, err)
	}

	repo := recorrencia.NewRepository(c.db.Pool())
	if err := repo.TentarNovamente(context.Background(), c.rec, recorrencia.Alcance{Empresa: c.mei}); err != nil {
		t.Fatalf("pedir: %v", err)
	}
	c.rodar(2)
	if r := c.retrato(); r.posts != 2 {
		t.Fatalf("depois de pedir: %+v", r)
	}

	executar(t, c.db, `UPDATE empresas SET inscricao_municipal = '123456' WHERE id = $1`, c.mei)
	c.receita.responder(http.StatusCreated, respAceita)
	c.rodar(3)
	r := c.retrato()
	if r.posts != 3 || r.status != "REJEITADA/E0160,REJEITADA/E0160,AUTORIZADA" || r.proxima == c.proxima.Format("2006-01-02") {
		t.Errorf("depois de corrigir: %+v", r)
	}
	if len(c.aviso.recusas) != 1 {
		t.Errorf("avisos = %v, quero 1", c.aviso.recusas)
	}
}

// Fora do ar por dias: para no limite, avisa uma vez.
func TestRecorrencia_LimiteDeTentativas(t *testing.T) {
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusForbidden, "bloqueado")
	for i := 0; i < 12; i++ {
		c.rodar(1)
		c.conciliar()
	}
	r := c.retrato()
	if r.posts != 8 || r.dps != 1 || len(c.aviso.recusas) != 1 {
		t.Errorf("retrato = %+v, avisos %v; quero 8 envios, 1 número, 1 aviso", r, c.aviso.recusas)
	}
}

// A espera cresce: sem o relógio andar, a segunda rodada não reenvia.
func TestRecorrencia_EsperaEntreTentativas(t *testing.T) {
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusForbidden, "bloqueado")
	c.rodar(1)
	c.conciliar()
	c.sched.Tick(context.Background())
	if r := c.retrato(); r.posts != 1 {
		t.Errorf("POSTs = %d, quero 1", r.posts)
	}
}

// Emitiu à mão depois do aviso: a automação não emite a segunda.
func TestRecorrencia_EmitidaAMaoNaoSaiDeNovo(t *testing.T) {
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusBadRequest, respRejeitada)
	c.rodar(1)
	c.notaAvulsa("AUTORIZADA", servicoIgual, 100)
	c.receita.responder(http.StatusCreated, respAceita)
	c.rodar(2) // sem editar nada
	if r := c.retrato(); r.posts != 1 || r.proxima == c.proxima.Format("2006-01-02") {
		t.Errorf("retrato = %+v, quero nenhum envio novo e data adiante", r)
	}
}

// O banco recusa a segunda nota viva da mesma automação e competência.
func TestRecorrencia_IndiceImpedeSegundaNota(t *testing.T) {
	c := novaRecorrencia(t)
	in := nfse.CreateNotaInput{
		EmpresaID: uuid.MustParse(c.mei), NumeroRPS: 1, ValorServico: 100,
		Competencia: c.proxima.Format("2006-01"), RecorrenciaID: c.rec,
	}
	repo := nfse.NewNotaRepository(c.db)
	in.MeiID = in.EmpresaID
	if _, err := repo.Create(context.Background(), in); err != nil {
		t.Fatalf("1ª nota: %v", err)
	}
	if _, err := repo.Create(context.Background(), in); !errors.Is(err, nfse.ErrRecorrenciaDuplicada{}) {
		t.Fatalf("2ª nota: erro = %v", err)
	}
}

func dpsRecebida(corpo io.Reader) string {
	var req struct {
		DPS string `json:"dpsXmlGZipB64"`
	}
	_ = json.NewDecoder(corpo).Decode(&req)
	bruto, _ := base64.StdEncoding.DecodeString(req.DPS)
	g, err := gzip.NewReader(bytes.NewReader(bruto))
	if err != nil {
		return ""
	}
	doc, _ := io.ReadAll(g)
	return string(doc)
}

// semConfirmacao: a nota ficou 8 dias sem resposta e a automação foi recusada.
func semConfirmacao(t *testing.T) *cenarioRec {
	t.Helper()
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusForbidden, "<html>gateway</html>")
	c.rodar(1)
	executar(t, c.db, `UPDATE notas_fiscais SET created_at = NOW() - interval '8 days' WHERE recorrencia_id = $1`, c.rec)
	c.rodar(1)
	if got := c.coluna("recusa_codigo"); got != "SEM_CONFIRMACAO" {
		t.Fatalf("recusa_codigo = %q", got)
	}
	return c
}

func (c *cenarioRec) coluna(nome string) string {
	c.t.Helper()
	var v string
	if err := c.db.Pool().QueryRow(context.Background(),
		`SELECT COALESCE(`+nome+`::text, '') FROM nota_recorrencias WHERE id = $1`, c.rec).Scan(&v); err != nil {
		c.t.Fatalf("ler %s: %v", nome, err)
	}
	return v
}

// pedir é o botão "tentar novamente", com clique duplo.
func (c *cenarioRec) pedir() {
	c.t.Helper()
	repo := recorrencia.NewRepository(c.db.Pool())
	for i := 1; i <= 2; i++ {
		if err := repo.TentarNovamente(context.Background(), c.rec, recorrencia.Alcance{Empresa: c.mei}); err != nil {
			c.t.Fatalf("clique %d: %v", i, err)
		}
	}
}

func (c *cenarioRec) mesmaDPS() {
	c.t.Helper()
	n := len(c.receita.corpos)
	if n < 2 || c.receita.corpos[n-1] != c.receita.corpos[0] || c.receita.corpos[0] == "" {
		c.t.Errorf("o reenvio tem que levar a mesma DPS (%d envios)", n)
	}
}

// A Receita não tinha a nota: o pedido reenvia a mesma DPS e ela é autorizada.
func TestRecorrencia_PedidoSemConfirmacao_ReceitaNaoTinha(t *testing.T) {
	c := semConfirmacao(t)
	c.receita.responder(http.StatusCreated, respAceita)
	c.pedir()
	c.rodar(3)
	r := c.retrato()
	if r.posts != 2 || r.notas != 1 || r.dps != 1 || r.status != "AUTORIZADA" || r.proxima == c.proxima.Format("2006-01-02") {
		t.Errorf("retrato = %+v", r)
	}
	c.mesmaDPS()
}

const respJaExiste = `{"erros":[{"codigo":"E0014","descricao":"DPS já gerou NFS-e"}]}`

// A Receita já tinha: recusa a repetição, e gravamos a nota que ela aceitou.
func TestRecorrencia_PedidoSemConfirmacao_ReceitaJaTinha(t *testing.T) {
	c := semConfirmacao(t)
	c.receita.responder(http.StatusBadRequest, respJaExiste)
	c.receita.chave = "35503081234567890000000000000000000000000000000001"
	c.receita.nfse = c.receita.corpos[0] // mesmo dhEmi: é a nossa
	c.pedir()
	c.rodar(3)
	r := c.retrato()
	if r.posts != 2 || r.notas != 1 || r.dps != 1 || r.status != "AUTORIZADA" || r.proxima == c.proxima.Format("2006-01-02") {
		t.Errorf("retrato = %+v", r)
	}
}

// Respostas que não provam nada: continua sem confirmação, sem número novo, e o
// botão segue valendo.
func TestRecorrencia_PedidoSemConfirmacao_ContinuaEmDuvida(t *testing.T) {
	casos := map[string]struct {
		resposta, nfse string
		posts          int
	}{
		// Depois de E0014 o pedido seguinte só consulta, não envia.
		"número é de outra nota":         {respJaExiste, "<dhEmi>2001-01-01T00:00:00-03:00</dhEmi>", 2},
		"outra recusa, mas a DPS existe": {respRejeitada, "", 3},
	}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			c := semConfirmacao(t)
			c.receita.responder(http.StatusBadRequest, caso.resposta)
			c.receita.chave, c.receita.nfse = chaveTeste, caso.nfse
			c.pedir()
			c.rodar(3)
			c.pedir()
			c.rodar(1)
			r := c.retrato()
			if r.posts != caso.posts || r.notas != 1 || r.dps != 1 || r.proxima != c.proxima.Format("2006-01-02") {
				t.Errorf("retrato = %+v, quero %d envios e nenhum número novo", r, caso.posts)
			}
			if got := c.coluna("recusa_codigo"); got != "SEM_CONFIRMACAO" || len(c.aviso.recusas) != 1 {
				t.Errorf("recusa = %q, avisos = %d", got, len(c.aviso.recusas))
			}
		})
	}
}

// Recusa nova no reenvio e a Receita confirma que não tem a DPS: rejeitada.
func TestRecorrencia_PedidoSemConfirmacao_RecusadaDeVerdade(t *testing.T) {
	c := semConfirmacao(t)
	c.receita.responder(http.StatusBadRequest, respRejeitada)
	c.pedir()
	c.rodar(3)
	if r := c.retrato(); r.posts != 2 || r.status != "REJEITADA/E0160" || c.coluna("recusa_codigo") != "E0160" {
		t.Errorf("retrato = %+v, recusa %q", r, c.coluna("recusa_codigo"))
	}
}

const servicoIgual = `{"codigo_nbs":"1.1501.10.00","codigo_tributacao_nacional":"010101","discriminacao":"Serviço de teste","valor":100}`

func (c *cenarioRec) notaAvulsa(status, servico string, valor float64) {
	c.t.Helper()
	executar(c.t, c.db, `
		INSERT INTO notas_fiscais (mei_id, empresa_id, numero_rps, status, tomador_doc, valor_servico, competencia, dados_emissao)
		VALUES ($1, $1, 900, $2, '11222333000181', $3, $4, jsonb_build_object('servico', $5::jsonb))`,
		c.mei, status, valor, c.proxima.Format("2006-01"), servico)
}

// retomando: uma falha temporária, já confirmada como não recebida.
func retomando(t *testing.T) *cenarioRec {
	t.Helper()
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusForbidden, "bloqueado")
	c.rodar(1)
	c.conciliar()
	c.receita.responder(http.StatusCreated, respAceita)
	return c
}

// Nota avulsa diferente para o mesmo cliente não faz a mensalidade sumir.
func TestRecorrencia_NotaAvulsaDiferenteNaoPula(t *testing.T) {
	casos := map[string]struct {
		status, servico string
		valor           float64
	}{
		"outro valor":   {"AUTORIZADA", servicoIgual, 7000},
		"outro serviço": {"AUTORIZADA", `{"codigo_nbs":"1.1501.10.00","discriminacao":"Hora extra"}`, 100},
		"cancelada":     {"CANCELADA", servicoIgual, 100},
		"rejeitada":     {"REJEITADA", servicoIgual, 100},
	}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			c := retomando(t)
			c.notaAvulsa(caso.status, caso.servico, caso.valor)
			c.rodar(1)
			if n := c.receita.enviados(); n != 2 {
				t.Errorf("envios = %d, quero 2", n)
			}
			if got := c.coluna("recusa_codigo"); got != "" {
				t.Errorf("recusa_codigo = %q", got)
			}
		})
	}
}

// Nota avulsa igual ainda processando: espera. Autorizada, pula e registra.
func TestRecorrencia_NotaAvulsaIgualEsperaEDepoisPula(t *testing.T) {
	c := retomando(t)
	c.notaAvulsa("PROCESSANDO", servicoIgual, 100)
	c.rodar(3)
	data := c.proxima.Format("2006-01-02")
	if r := c.retrato(); r.posts != 1 || r.proxima != data {
		t.Fatalf("processando: %+v, quero esperar", r)
	}
	executar(t, c.db, `UPDATE notas_fiscais SET status = 'AUTORIZADA' WHERE empresa_id = $1 AND numero_rps = 900`, c.mei)
	c.rodar(2)
	if r := c.retrato(); r.posts != 1 || r.proxima == data {
		t.Errorf("autorizada: %+v, quero pular", r)
	}
	if c.coluna("recusa_codigo") != "EMITIDA_A_MAO" || c.coluna("recusa_competencia") != c.proxima.Format("2006-01") ||
		c.coluna("recusa_motivo") == "" || c.coluna("recusada_em") != "" {
		t.Errorf("o pulo não ficou registrado")
	}
	err := recorrencia.NewRepository(c.db.Pool()).TentarNovamente(context.Background(), c.rec, recorrencia.Alcance{Empresa: c.mei})
	if !errors.Is(err, recorrencia.ErrNaoRecusada) {
		t.Errorf("pedir depois do pulo: %v", err)
	}
}

// Nota avulsa igual recusada: a automação segue.
func TestRecorrencia_NotaAvulsaIgualRecusadaSegue(t *testing.T) {
	c := retomando(t)
	c.notaAvulsa("PROCESSANDO", servicoIgual, 100)
	c.rodar(2)
	executar(t, c.db, `UPDATE notas_fiscais SET status = 'REJEITADA' WHERE empresa_id = $1 AND numero_rps = 900`, c.mei)
	c.rodar(2)
	if r := c.retrato(); r.posts != 2 || r.proxima == c.proxima.Format("2006-01-02") {
		t.Errorf("retrato = %+v", r)
	}
}

func (c *cenarioRec) rodarJuntos(n int) {
	var wg sync.WaitGroup
	inicio := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); <-inicio; c.sched.Tick(context.Background()) }()
	}
	close(inicio)
	wg.Wait()
}

// Agendadores ao mesmo tempo, sem a trava do Redis: um envio, uma nota.
func TestRecorrencia_RodadasSimultaneas(t *testing.T) {
	for i := 0; i < 10; i++ {
		c := novaRecorrencia(t)
		c.receita.responder(http.StatusCreated, respAceita)
		c.rodarJuntos(4)
		if r := c.retrato(); r.posts != 1 || r.notas != 1 {
			t.Fatalf("rodada %d: %+v", i, r)
		}
	}
}

func TestRecorrencia_RodadasSimultaneasNoReenvio(t *testing.T) {
	for i := 0; i < 3; i++ {
		c := retomando(t)
		executar(t, c.db, `UPDATE nota_recorrencias SET proxima_tentativa_em = NOW() - interval '1 minute' WHERE id = $1`, c.rec)
		c.rodarJuntos(4)
		if r := c.retrato(); r.posts != 2 || r.dps != 1 || r.status != "ERRO_TEMPORARIO/NAO_RECEBIDA,AUTORIZADA" {
			t.Fatalf("rodada %d: %+v", i, r)
		}
	}
}

// Os campos de controle são do servidor; o painel segue criando, editando,
// pausando e apagando.
func TestRecorrencia_CamposDeControleSaoDoServidor(t *testing.T) {
	c := novaRecorrencia(t)
	c.receita.responder(http.StatusCreated, respAceita)
	c.rodar(1) // deixa uma nota ligada à automação, para o apagar valer

	ctx := context.Background()
	const usuario = "00000000-0000-0000-0000-0000000000a1"
	tx, err := c.db.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }() // nada do que segue fica no banco
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	exec(`INSERT INTO auth.users (id, email) VALUES ($1, 'painel@example.com')`, usuario)
	exec(`UPDATE empresas SET user_id = $1 WHERE id = $2`, usuario, c.mei)
	// Prepara, só nesta transação, a sessão do painel.
	exec(`CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
		AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$`)
	exec(`GRANT USAGE ON SCHEMA public, auth TO authenticated`)
	exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON nota_recorrencias, notas_fiscais TO authenticated`)
	exec(`GRANT SELECT ON empresas TO authenticated`)
	exec(`SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', json_build_object('sub', $1::text)::text, true)`, usuario)
	exec(`SET LOCAL ROLE authenticated`)

	recusado := func(sql string, args ...any) {
		t.Helper()
		sp, err := tx.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = sp.Rollback(ctx) }()
		_, err = sp.Exec(ctx, sql, args...)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "42501" || !strings.Contains(pgErr.Message, "controlado pelo servidor") {
			t.Errorf("%s: erro = %v, quero a recusa do campo de controle", sql, err)
		}
	}
	for coluna, valor := range map[string]string{
		"tentativas": "3", "proxima_tentativa_em": "NOW()", "tentativa_dados": "'x'", "recusada_em": "NOW()",
		"recusa_competencia": "'2026-01'", "recusa_codigo": "'x'", "recusa_motivo": "'x'", "recusa_avisada_competencia": "'2026-01'",
	} {
		recusado(`UPDATE nota_recorrencias SET `+coluna+` = `+valor+` WHERE id = $1`, c.rec)
		recusado(`INSERT INTO nota_recorrencias (mei_id, empresa_id, nome, dia_vencimento, servico, tomador, proxima_emissao, `+coluna+`)
			VALUES ($1, $1, 'x', 1, '{}', '{}', CURRENT_DATE, `+valor+`)`, c.mei)
	}
	recusado(`UPDATE notas_fiscais SET recorrencia_id = NULL WHERE recorrencia_id = $1`, c.rec)

	mudou := func(sql string, args ...any) {
		t.Helper()
		tag, err := tx.Exec(ctx, sql, args...)
		if err != nil || tag.RowsAffected() != 1 {
			t.Fatalf("%s: linhas = %d, erro = %v", sql, tag.RowsAffected(), err)
		}
	}
	var nova string
	if err := tx.QueryRow(ctx, `
		INSERT INTO nota_recorrencias (mei_id, empresa_id, nome, dia_vencimento, servico, tomador, proxima_emissao)
		VALUES ($1, $1, 'Pelo painel', 5, '{}', '{}', CURRENT_DATE) RETURNING id`, c.mei).Scan(&nova); err != nil {
		t.Fatalf("criar: %v", err)
	}
	mudou(`UPDATE nota_recorrencias SET nome = 'Editada', servico = '{"valor":1}', dia_vencimento = 6 WHERE id = $1`, c.rec)
	mudou(`UPDATE nota_recorrencias SET ativo = false WHERE id = $1`, c.rec)
	mudou(`DELETE FROM nota_recorrencias WHERE id = $1`, nova)
	mudou(`DELETE FROM nota_recorrencias WHERE id = $1`, c.rec) // com nota ligada
}

const chaveTeste = "35503081234567890000000000000000000000000000000001"

// E0014 no envio comum, sem a consulta resolver: a nota fica sem confirmação e
// nenhum pedido gera número novo.
func TestRecorrencia_JaExisteSemResolver(t *testing.T) {
	casos := map[string]struct{ chave, nfse string }{
		"consulta não acha":     {"", ""},
		"nfse de outro horário": {chaveTeste, "<dhEmi>2001-01-01T00:00:00-03:00</dhEmi>"},
	}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			c := novaRecorrencia(t)
			c.receita.responder(http.StatusBadRequest, respJaExiste)
			c.receita.chave, c.receita.nfse = caso.chave, caso.nfse
			c.rodar(2)
			c.conciliar() // o worker não pode dar a nota por autorizada
			c.pedir()
			c.rodar(2)
			c.pedir()
			c.rodar(1)
			r := c.retrato()
			if r.dps != 1 || r.notas != 1 || r.status != "ERRO_TEMPORARIO/E0014" || r.proxima != c.proxima.Format("2006-01-02") {
				t.Errorf("retrato = %+v", r)
			}
			if got := c.coluna("recusa_codigo"); got != "SEM_CONFIRMACAO" || len(c.aviso.recusas) != 1 {
				t.Errorf("recusa = %q, avisos = %d", got, len(c.aviso.recusas))
			}
		})
	}
}

// A primeira DPS foi aceita sem sabermos, os dados mudaram e o reenvio voltou
// E0014: a consulta acha a primeira, que é gravada.
func TestRecorrencia_JaExisteEraOEnvioAnterior(t *testing.T) {
	c := retomando(t)
	time.Sleep(1100 * time.Millisecond) // outro dhEmi
	executar(t, c.db, `UPDATE empresas SET inscricao_municipal = '123456' WHERE id = $1`, c.mei)
	c.receita.responder(http.StatusBadRequest, respJaExiste)
	c.receita.chave, c.receita.nfse = chaveTeste, c.receita.corpos[0]
	c.rodar(3)
	r := c.retrato()
	if r.posts != 2 || r.dps != 1 || r.status != "AUTORIZADA,REJEITADA/E0014" || r.proxima == c.proxima.Format("2006-01-02") {
		t.Errorf("retrato = %+v", r)
	}
	// Mesmo que a data não tivesse andado, nada sai de novo.
	executar(t, c.db, `UPDATE nota_recorrencias SET proxima_emissao = $2 WHERE id = $1`, c.rec, c.proxima)
	c.rodar(2)
	if r := c.retrato(); r.posts != 2 || r.dps != 1 {
		t.Errorf("depois de voltar a data: %+v", r)
	}
}

// Nota avulsa igual presa em processamento: espera até o limite, marca e avisa
// uma vez. Se ela se resolver, a automação segue sozinha.
func TestRecorrencia_NotaAvulsaPresa(t *testing.T) {
	casos := map[string]struct {
		desfecho string
		posts    int
	}{"autorizada": {"AUTORIZADA", 1}, "rejeitada": {"REJEITADA", 2}}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			c := retomando(t)
			c.notaAvulsa("PROCESSANDO", servicoIgual, 100)
			c.rodar(12)
			data := c.proxima.Format("2006-01-02")
			if r := c.retrato(); r.posts != 1 || r.proxima != data {
				t.Fatalf("esperando: %+v", r)
			}
			if got := c.coluna("recusa_codigo"); got != "AVULSA_PENDENTE" || c.coluna("recusada_em") == "" || len(c.aviso.recusas) != 1 {
				t.Fatalf("recusa = %q, avisos = %v", got, c.aviso.recusas)
			}
			executar(t, c.db, `UPDATE notas_fiscais SET status = $2 WHERE empresa_id = $1 AND numero_rps = 900`, c.mei, caso.desfecho)
			c.rodar(3)
			if r := c.retrato(); r.posts != caso.posts || r.proxima == data || len(c.aviso.recusas) != 1 {
				t.Errorf("resolvida: %+v, avisos %d", r, len(c.aviso.recusas))
			}
		})
	}
}
