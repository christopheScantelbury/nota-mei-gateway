package notaemail

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/rs/zerolog"
)

// O que depende do Postgres (transação, recusa no commit, réplicas) está em
// tests/integracao/nota_email_test.go.

type notaFalsa struct {
	id      uuid.UUID
	destino string
	leitura error // o que o Scan devolve depois de ler o id
	gravar  error // o que o UPDATE devolve
	marcada bool
}

// fakeDB devolve as notas na ordem, como a consulta de verdade.
type fakeDB struct {
	notas     []*notaFalsa
	erro      error // o que Begin devolve
	consultas int
}

func (f *fakeDB) Begin(context.Context) (pgx.Tx, error) {
	f.consultas++
	if f.erro != nil {
		return nil, f.erro
	}
	return &fakeTx{db: f}, nil
}

type fakeTx struct {
	pgx.Tx
	db   *fakeDB
	nota *notaFalsa
}

func (t *fakeTx) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	if !strings.Contains(sql, "SKIP LOCKED") {
		return linha{erro: errors.New("consulta sem SKIP LOCKED")}
	}
	for _, n := range t.db.notas {
		if !n.marcada && !slices.Contains(args[1].([]string), n.id.String()) {
			t.nota = n
			return linha{nota: n}
		}
	}
	return linha{erro: pgx.ErrNoRows}
}

func (t *fakeTx) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, t.nota.gravar
}

func (t *fakeTx) Commit(context.Context) error   { t.nota.marcada = true; return nil }
func (t *fakeTx) Rollback(context.Context) error { return nil }

type linha struct {
	nota *notaFalsa
	erro error
}

func (l linha) Scan(dest ...any) error {
	if l.erro != nil {
		return l.erro
	}
	*(dest[0].(*uuid.UUID)) = l.nota.id
	if l.nota.leitura != nil {
		return l.nota.leitura
	}
	v := 3500.0
	*(dest[1].(*string)) = l.nota.destino
	*(dest[2].(*string)) = strings.Repeat("1", 50)
	*(dest[3].(**float64)) = &v
	*(dest[4].(*string)) = "Cliente LTDA"
	*(dest[5].(*string)) = "Prestador ME"
	return nil
}

type fakeSender struct {
	semFila bool
	enviado []email.NotaTomadorParams
	destino []string
}

func (s *fakeSender) TemFila() bool { return !s.semFila }

func (s *fakeSender) EnfileirarNotaParaTomador(_ context.Context, _ email.Gravador, to string, p email.NotaTomadorParams) (func(context.Context) bool, error) {
	return func(context.Context) bool {
		s.destino = append(s.destino, to)
		s.enviado = append(s.enviado, p)
		return true
	}, nil
}

func TestTick_EnviaComLinkOficial(t *testing.T) {
	db := &fakeDB{notas: []*notaFalsa{{id: uuid.New(), destino: "financeiro@example.com"}}}
	s := &fakeSender{}
	d := New(db, s, zerolog.Nop())

	if n := d.Tick(context.Background()); n != 1 {
		t.Fatalf("esperava 1 envio, veio %d", n)
	}
	p := s.enviado[0]
	if s.destino[0] != "financeiro@example.com" || p.PrestadorNome != "Prestador ME" || p.TomadorNome != "Cliente LTDA" {
		t.Fatalf("parâmetros errados: %+v", p)
	}
	if p.NotaID == nil || *p.NotaID != db.notas[0].id {
		t.Fatalf("o e-mail na fila precisa trazer o id da nota: %v", p.NotaID)
	}
	if p.ValorServico != "3.500,00" {
		t.Fatalf("valor formatado errado: %q", p.ValorServico)
	}
	if !strings.HasPrefix(p.ConsultaURL, "https://www.nfse.gov.br/consultapublica?chaveAcesso=") {
		t.Fatalf("link de consulta errado: %q", p.ConsultaURL)
	}
	if d.Tick(context.Background()) != 0 {
		t.Fatal("nota já enviada não pode sair de novo")
	}
}

func TestTick_RespeitaOLote(t *testing.T) {
	db := &fakeDB{}
	for range 25 {
		db.notas = append(db.notas, &notaFalsa{id: uuid.New()})
	}
	d := New(db, &fakeSender{}, zerolog.Nop())
	if a, b := d.Tick(context.Background()), d.Tick(context.Background()); a != 20 || b != 5 {
		t.Fatalf("saíram %d e %d, quero 20 e 5", a, b)
	}
}

// Uma nota que nunca dá certo é tentada de novo cada vez mais tarde, com uma linha de
// log por motivo, e as outras saem no mesmo ciclo.
func TestTick_NotaComFalhaEsperaCadaVezMaisEVaiUmaVezParaOLog(t *testing.T) {
	ruim := &notaFalsa{id: uuid.New(), leitura: pgx.ScanArgError{ColumnIndex: 3, FieldName: "valor_servico", Err: errors.New("texto da linha")}}
	db := &fakeDB{notas: []*notaFalsa{ruim, {id: uuid.New()}, {id: uuid.New()}}}
	var registro bytes.Buffer
	d := New(db, &fakeSender{}, zerolog.New(&registro))
	agora := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	d.agora = func() time.Time { return agora }

	if n := d.Tick(context.Background()); n != 2 {
		t.Fatalf("saíram %d, quero as 2 notas boas", n)
	}
	var esperas []time.Duration
	for range 8 {
		a := d.adiadas[ruim.id]
		esperas = append(esperas, a.ate.Sub(agora))
		agora = a.ate
		d.Tick(context.Background())
	}
	m := time.Minute
	if quero := []time.Duration{m, 2 * m, 4 * m, 8 * m, 16 * m, 32 * m, 60 * m, 60 * m}; !slices.Equal(esperas, quero) {
		t.Errorf("esperas %v, quero %v", esperas, quero)
	}
	if n := strings.Count(registro.String(), ruim.id.String()); n != 1 {
		t.Errorf("a nota foi para o log %d vezes, quero 1: %s", n, &registro)
	}

	// Motivo novo volta ao log, e a nota sai quando o problema acaba.
	ruim.leitura, ruim.gravar = nil, &pgconn.PgError{Code: "42501", Message: "texto da linha"}
	agora = agora.Add(time.Hour)
	d.Tick(context.Background())
	if !strings.Contains(registro.String(), "SQLSTATE 42501") || strings.Contains(registro.String(), "texto da linha") {
		t.Errorf("log sem o código ou com o texto do banco: %s", &registro)
	}
	ruim.gravar = nil
	agora = agora.Add(time.Hour)
	if n := d.Tick(context.Background()); n != 1 || len(d.adiadas) != 0 {
		t.Errorf("a nota devia sair e deixar de ser adiada: saíram %d, adiadas %d", n, len(d.adiadas))
	}
}

func TestTick_EsqueceNotaForaDaJanela(t *testing.T) {
	ruim := &notaFalsa{id: uuid.New(), gravar: &pgconn.PgError{Code: "42501"}}
	db := &fakeDB{notas: []*notaFalsa{ruim}}
	d := New(db, &fakeSender{}, zerolog.Nop())
	agora := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	d.agora = func() time.Time { return agora }
	d.Tick(context.Background())

	db.notas, agora = nil, agora.Add(janela+time.Second)
	d.Tick(context.Background())
	if len(d.adiadas) != 0 {
		t.Fatal("a nota já não pode sair e continua na memória")
	}
}

func TestTick_ConexaoPerdidaEncerraOCiclo(t *testing.T) {
	ruim := &notaFalsa{id: uuid.New(), gravar: errors.New("conexão perdida com destino@example.com")}
	db := &fakeDB{notas: []*notaFalsa{ruim, {id: uuid.New()}}}
	var registro bytes.Buffer
	d := New(db, &fakeSender{}, zerolog.New(&registro))
	if n := d.Tick(context.Background()); n != 0 || db.consultas != 1 {
		t.Errorf("sem banco não adianta seguir: saíram %d em %d consultas", n, db.consultas)
	}
	if !strings.Contains(registro.String(), ruim.id.String()) || strings.Contains(registro.String(), "@") {
		t.Errorf("log sem o id da nota ou com o texto cru: %s", &registro)
	}

	db.erro, db.consultas = errors.New("banco fora"), 0
	if n := d.Tick(context.Background()); n != 0 || db.consultas != 1 {
		t.Errorf("saíram %d em %d consultas", n, db.consultas)
	}
}

func TestRun_SemFilaNaoFazNada(t *testing.T) {
	db := &fakeDB{}
	d := New(db, &fakeSender{semFila: true}, zerolog.Nop())
	d.Run(context.Background()) // retorna na hora
	if db.consultas != 0 {
		t.Fatal("sem a fila de e-mails não deveria consultar notas")
	}
}
