//go:build integracao

package integracao

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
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
	if r.Method == http.MethodGet { // consulta da DPS
		if f.chave == "" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = io.WriteString(w, `{"chaveAcesso":"`+f.chave+`"}`)
		return
	}
	_, _ = io.Copy(io.Discard, r.Body)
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

func (a *avisoContado) SendRecorrenciaRecusada(_ context.Context, _, _, _, competencia, motivo string, _ bool) error {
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

	lista, err := recorrencia.NewRepository(c.db.Pool()).List(context.Background(), c.mei)
	if err != nil || len(lista) != 1 || lista[0].Estado != "RECUSADA" || lista[0].RecusaCodigo != "E0160" || lista[0].RecusaMotivo == "" {
		t.Fatalf("lista = %+v, %v", lista, err)
	}

	repo := recorrencia.NewRepository(c.db.Pool())
	if err := repo.TentarNovamente(context.Background(), c.rec, c.mei); err != nil {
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
	executar(t, c.db, `
		INSERT INTO notas_fiscais (mei_id, empresa_id, numero_rps, status, tomador_doc, valor_servico, competencia)
		VALUES ($1, $1, 900, 'AUTORIZADA', '11222333000181', 100, $2)`,
		c.mei, c.proxima.Format("2006-01"))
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
