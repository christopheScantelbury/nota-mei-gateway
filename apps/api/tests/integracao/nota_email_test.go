//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/notaemail"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
)

// Envio automático da nota ao tomador (#369) com um Postgres de verdade e um
// provedor de e-mail falso, que responde por HTTP.

const (
	sufixoNotaEmail  = "@nota-email.example.com"
	cnpjNotaEmail    = "99999999999969"
	tomadorNotaEmail = "Tomador Fictício"
)

// provedorFalso recebe os e-mails no lugar do provedor e conta os de cada destino.
type provedorFalso struct {
	mu     sync.Mutex
	fora   bool   // responde 503
	aoSair func() // chamado a cada pedido
	total  map[string]int
}

func (p *provedorFalso) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var corpo struct {
		To string `json:"to"`
	}
	_ = json.NewDecoder(r.Body).Decode(&corpo)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.aoSair != nil {
		p.aoSair()
	}
	if p.fora {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	p.total[corpo.To]++
	_, _ = w.Write([]byte(`{"ok":true,"message_id":"m"}`))
}

func (p *provedorFalso) saiu(destino string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.total[destino]
}

// registroSeguro é um log que várias goroutines podem escrever.
type registroSeguro struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (r *registroSeguro) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.b.Write(p)
}

func (r *registroSeguro) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.b.String()
}

type cenarioNotaEmail struct {
	t        *testing.T
	db       *supabase.Client
	provedor *provedorFalso
	registro *registroSeguro
	servico  *email.Service
	empresa  uuid.UUID
}

func prepararNotaEmail(t *testing.T) *cenarioNotaEmail {
	t.Helper()
	c := &cenarioNotaEmail{
		t: t, db: abrirBanco(t), empresa: uuid.New(), registro: &registroSeguro{},
		provedor: &provedorFalso{total: map[string]int{}},
	}
	apagar := func() {
		const empresas = `(SELECT id FROM empresas WHERE email = $1)`
		dono := "empresa" + sufixoNotaEmail
		executar(t, c.db, `DELETE FROM email_outbox WHERE nota_id IN (SELECT id FROM notas_fiscais WHERE empresa_id IN `+empresas+`)`, dono)
		executar(t, c.db, `DELETE FROM notas_fiscais WHERE empresa_id IN `+empresas, dono)
		executar(t, c.db, `DELETE FROM empresas WHERE email = $1`, dono)
	}
	apagar()
	t.Cleanup(apagar)
	executar(t, c.db, `
		INSERT INTO empresas (id, tipo, regime_tributario, cnpj, razao_social, email, municipio_ibge)
		VALUES ($1, 'ME', 'SIMPLES_NACIONAL', $2, 'Empresa ME', $3, '3550308')
	`, c.empresa, cnpjNotaEmail, "empresa"+sufixoNotaEmail)

	srv := httptest.NewServer(c.provedor)
	t.Cleanup(srv.Close)
	cliente := email.New("", "", "", "", "NotaFácil <noreply@example.com>").WithRelay(srv.URL, "segredo-de-teste")
	l := zerolog.New(c.registro)
	fila, err := email.NewOutbox(c.db.Pool(), cliente, strings.Repeat("A", 43)+"=", l)
	if err != nil {
		t.Fatal(err)
	}
	c.servico = email.NewService(cliente, l).WithOutbox(fila)
	return c
}

func (c *cenarioNotaEmail) dispatcher() *notaemail.Dispatcher {
	return notaemail.New(c.db.Pool(), c.servico, zerolog.New(c.registro))
}

// nota grava uma nota autorizada que espera o envio e devolve o id e o destino.
// A ordem de criação é a ordem da fila.
func (c *cenarioNotaEmail) nota(ordem int) (uuid.UUID, string) {
	c.t.Helper()
	id := uuid.New()
	destino := fmt.Sprintf("tomador-%d%s", ordem, sufixoNotaEmail)
	executar(c.t, c.db, `
		INSERT INTO notas_fiscais (id, empresa_id, numero_rps, status, numero_nfse, tomador_nome, valor_servico,
		                           competencia, emitida_em, updated_at, auto_email_tomador, auto_email_destino)
		VALUES ($1, $2, $3::int, 'AUTORIZADA', $4, $5, 100, '2026-12', now(),
		        now() - interval '1 day' + $3::int * interval '1 second', true, $6)
	`, id, c.empresa, ordem, strings.Repeat("9", 50), tomadorNotaEmail, destino)
	return id, destino
}

func (c *cenarioNotaEmail) marcada(id uuid.UUID) bool {
	c.t.Helper()
	return contar(c.t, c.db, `SELECT count(*) FROM notas_fiscais WHERE id = $1 AND auto_email_enviado_em IS NOT NULL`, id) == 1
}

// exigirMarcaVerdadeira confere que toda nota marcada saiu ou está na fila de e-mails.
func (c *cenarioNotaEmail) exigirMarcaVerdadeira() {
	c.t.Helper()
	if n := contar(c.t, c.db, `
		SELECT count(*) FROM notas_fiscais n
		WHERE n.empresa_id = $1 AND n.auto_email_enviado_em IS NOT NULL
		  AND NOT EXISTS (SELECT 1 FROM email_outbox e WHERE e.nota_id = n.id)`, c.empresa); n != 0 {
		c.t.Errorf("%d notas marcadas como enviadas sem e-mail enviado nem na fila", n)
	}
}

// exigirLog confere que uma linha do log traz todas as partes.
func (c *cenarioNotaEmail) exigirLog(partes ...string) {
	c.t.Helper()
linhas:
	for _, linha := range strings.Split(c.registro.String(), "\n") {
		for _, p := range partes {
			if !strings.Contains(linha, p) {
				continue linhas
			}
		}
		return
	}
	c.t.Errorf("nenhuma linha do log traz %q: %s", partes, c.registro)
}

func (c *cenarioNotaEmail) exigirLogSemDados() {
	c.t.Helper()
	// O valor vai entre aspas, soltas ou escapadas pelo JSON: sem elas, um UUID pode conter 1e400.
	for _, proibido := range []string{"@", "example.com", tomadorNotaEmail, "Empresa ME", "texto-do-banco", `"1e400"`, `\"1e400\"`} {
		if strings.Contains(c.registro.String(), proibido) {
			c.t.Errorf("log traz %q: %s", proibido, c.registro)
		}
	}
}

// recusar faz o banco recusar a operação nas linhas que atendem à condição.
// quando é "BEFORE UPDATE", "BEFORE INSERT" ou "COMMIT": neste último a linha volta no
// RETURNING e a recusa só aparece no fim da transação.
func recusar(t *testing.T, db *supabase.Client, tabela, quando, condicao string) (liberar func()) {
	t.Helper()
	const nome = "recusa_369"
	executar(t, db, `
		CREATE OR REPLACE FUNCTION `+nome+`() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RAISE EXCEPTION 'texto-do-banco tomador@example.com' USING ERRCODE = '42501'; END $$`)
	gatilho := `CREATE TRIGGER ` + nome + ` ` + quando + ` ON ` + tabela
	if quando == "COMMIT" {
		gatilho = `CREATE CONSTRAINT TRIGGER ` + nome + ` AFTER UPDATE ON ` + tabela + ` DEFERRABLE INITIALLY DEFERRED`
	}
	executar(t, db, gatilho+` FOR EACH ROW WHEN (`+condicao+`) EXECUTE FUNCTION `+nome+`()`)
	liberar = func() { executar(t, db, `DROP FUNCTION IF EXISTS `+nome+`() CASCADE`) }
	t.Cleanup(liberar)
	return liberar
}

func TestNotaEmail_LinhaIlegivelFicaSemMarcaENaoSeguraAsOutras(t *testing.T) {
	c := prepararNotaEmail(t)
	_, antes := c.nota(1)
	ruim, destinoRuim := c.nota(2)
	_, depois := c.nota(3)
	// Sem o limite da coluna cabe um valor que não existe em float64.
	executar(t, c.db, `ALTER TABLE notas_fiscais ALTER COLUMN valor_servico TYPE numeric`)
	t.Cleanup(func() {
		executar(t, c.db, `UPDATE notas_fiscais SET valor_servico = 0 WHERE valor_servico > 1e9`)
		executar(t, c.db, `ALTER TABLE notas_fiscais ALTER COLUMN valor_servico TYPE numeric(12,2)`)
	})
	executar(t, c.db, `ALTER TABLE notas_fiscais DISABLE TRIGGER trg_notas_updated_at`)
	t.Cleanup(func() { executar(t, c.db, `ALTER TABLE notas_fiscais ENABLE TRIGGER trg_notas_updated_at`) })
	executar(t, c.db, `UPDATE notas_fiscais SET valor_servico = '1e400' WHERE id = $1`, ruim)

	d := c.dispatcher()
	for range 3 {
		d.Tick(context.Background())
	}
	if c.provedor.saiu(antes) != 1 || c.provedor.saiu(depois) != 1 || c.provedor.saiu(destinoRuim) != 0 {
		t.Errorf("saíram %v, quero um e-mail de cada nota boa", c.provedor.total)
	}
	if c.marcada(ruim) {
		t.Error("a nota que não pôde ser lida ficou marcada como enviada")
	}
	c.exigirMarcaVerdadeira()
	c.exigirLog(ruim.String(), `"coluna":"valor_servico"`)
	if n := strings.Count(c.registro.String(), `"coluna":"valor_servico"`); n != 1 {
		t.Errorf("a nota ilegível foi para o log %d vezes, quero 1", n)
	}
	c.exigirLogSemDados()
}

func TestNotaEmail_MarcaRecusadaNoCommitNaoEnvia(t *testing.T) {
	c := prepararNotaEmail(t)
	_, antes := c.nota(1)
	ruim, destinoRuim := c.nota(2)
	_, depois := c.nota(3)
	liberar := recusar(t, c.db, "notas_fiscais", "COMMIT", `NEW.id = '`+ruim.String()+`'`)

	d := c.dispatcher()
	for range 3 {
		d.Tick(context.Background())
	}
	if c.provedor.saiu(antes) != 1 || c.provedor.saiu(depois) != 1 || c.provedor.saiu(destinoRuim) != 0 {
		t.Errorf("saíram %v, quero um e-mail de cada nota aceita e nenhum da recusada", c.provedor.total)
	}
	if c.marcada(ruim) {
		t.Error("a nota recusada ficou marcada")
	}
	c.exigirMarcaVerdadeira()
	c.exigirLog(ruim.String(), "SQLSTATE 42501")
	c.exigirLogSemDados()

	liberar()
	c.dispatcher().Tick(context.Background())
	if c.provedor.saiu(destinoRuim) != 1 || !c.marcada(ruim) {
		t.Errorf("com o banco de volta a nota devia sair uma vez, saiu %d", c.provedor.saiu(destinoRuim))
	}
}

// O envio não depende de como a conexão manda os parâmetros ao banco.
func TestNotaEmail_QualquerModoDeConsulta(t *testing.T) {
	original := os.Getenv("TEST_DATABASE_URL")
	for _, modo := range []string{"cache_statement", "cache_describe", "describe_exec", "exec", "simple_protocol"} {
		t.Run(modo, func(t *testing.T) {
			banco, err := url.Parse(original)
			if err != nil {
				t.Fatal("TEST_DATABASE_URL inválida")
			}
			q := banco.Query()
			q.Set("default_query_exec_mode", modo)
			banco.RawQuery = q.Encode()
			t.Setenv("TEST_DATABASE_URL", banco.String())

			c := prepararNotaEmail(t)
			ruim, destinoRuim := c.nota(1)
			boa, destino := c.nota(2)
			antiga, destinoAntiga := c.nota(3)
			executar(t, c.db, `UPDATE notas_fiscais SET emitida_em = now() - interval '4 days' WHERE id = $1`, antiga)
			recusar(t, c.db, "notas_fiscais", "BEFORE UPDATE", `NEW.id = '`+ruim.String()+`'`)

			// Depois da recusa, a nota adiada vai na consulta da seguinte.
			c.dispatcher().Tick(context.Background())
			if c.provedor.saiu(destino) != 1 || !c.marcada(boa) {
				t.Errorf("a nota de hoje não saiu: %s", c.registro)
			}
			if c.provedor.saiu(destinoRuim) != 0 || c.provedor.saiu(destinoAntiga) != 0 || c.marcada(antiga) {
				t.Errorf("saíram %v, quero só o da nota de hoje", c.provedor.total)
			}
			c.exigirMarcaVerdadeira()
			c.exigirLogSemDados()
		})
	}
}

func TestNotaEmail_LinhaRecusadaNaoSeguraAsOutras(t *testing.T) {
	c := prepararNotaEmail(t)
	ruim, destinoRuim := c.nota(1)
	_, boa := c.nota(2)
	recusar(t, c.db, "notas_fiscais", "BEFORE UPDATE", `NEW.id = '`+ruim.String()+`'`)

	c.dispatcher().Tick(context.Background())
	if c.provedor.saiu(boa) != 1 || c.provedor.saiu(destinoRuim) != 0 {
		t.Errorf("saíram %v, quero só o da nota que o banco aceitou", c.provedor.total)
	}
	c.exigirMarcaVerdadeira()
	c.exigirLog(ruim.String(), "SQLSTATE 42501")
	c.exigirLogSemDados()
}

// Provedor fora, fila que não grava e banco que recusa desfazer a marca.
func TestNotaEmail_SemFilaNemProvedorFicaSemMarca(t *testing.T) {
	c := prepararNotaEmail(t)
	c.provedor.fora = true
	a, _ := c.nota(1)
	b, _ := c.nota(2)
	executar(t, c.db, `
		CREATE OR REPLACE FUNCTION recusa_desmarcar_369() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RAISE EXCEPTION 'texto-do-banco' USING ERRCODE = '42501'; END $$`)
	t.Cleanup(func() { executar(t, c.db, `DROP FUNCTION IF EXISTS recusa_desmarcar_369() CASCADE`) })
	executar(t, c.db, `
		CREATE TRIGGER recusa_desmarcar_369 BEFORE UPDATE ON notas_fiscais FOR EACH ROW
		WHEN (OLD.auto_email_enviado_em IS NOT NULL AND NEW.auto_email_enviado_em IS NULL)
		EXECUTE FUNCTION recusa_desmarcar_369()`)
	recusar(t, c.db, "email_outbox", "BEFORE INSERT", `NEW.tipo = 'nota_tomador'`)

	c.dispatcher().Tick(context.Background())
	c.exigirMarcaVerdadeira()
	for _, id := range []uuid.UUID{a, b} {
		c.exigirLog(id.String(), "SQLSTATE 42501")
	}
	c.exigirLogSemDados()
}

// A API para (deploy, por exemplo) durante o envio da primeira nota do lote.
func TestNotaEmail_ParadaNoMeioDoLote(t *testing.T) {
	c := prepararNotaEmail(t)
	for i := range 3 {
		c.nota(i + 1)
	}
	ctx, parar := context.WithCancel(context.Background())
	defer parar()
	c.provedor.fora, c.provedor.aoSair = true, parar

	c.dispatcher().Tick(ctx)
	c.exigirMarcaVerdadeira()
	c.exigirLogSemDados()
}

func TestNotaEmail_ReplicasNaoRepetemNemPerdem(t *testing.T) {
	const notas, replicas = 400, 4
	c := prepararNotaEmail(t)
	destinos := map[string]bool{} // destino → recusada no commit
	for i := range notas {
		_, destino := c.nota(i)
		destinos[destino] = i%10 == 0
	}
	recusar(t, c.db, "notas_fiscais", "COMMIT", `NEW.numero_rps % 10 = 0`)

	var wg sync.WaitGroup
	for range replicas {
		d := c.dispatcher()
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range notas / 10 {
				d.Tick(context.Background())
			}
		}()
	}
	wg.Wait()
	var repetidos, perdidos, indevidos int
	for destino, recusada := range destinos {
		switch n := c.provedor.saiu(destino); {
		case recusada && n > 0:
			indevidos++
		case !recusada && n == 0:
			perdidos++
		case n > 1:
			repetidos++
		}
	}
	if repetidos+perdidos+indevidos > 0 {
		t.Errorf("%d e-mails repetidos, %d perdidos e %d de notas recusadas no commit", repetidos, perdidos, indevidos)
	}
	c.exigirMarcaVerdadeira()
	c.exigirLogSemDados()
}
