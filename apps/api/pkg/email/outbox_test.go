package email

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/rs/zerolog"
)

// ── fakes ────────────────────────────────────────────────────────────────────

type linhaOutbox struct {
	tipo, status, erro, provedor string
	tentativas                   int
	conteudo                     []byte
	vencida                      bool
	reserva, anterior            *time.Time // nil é a reserva do INSERT
}

// daReserva repete a condição do banco: a linha ainda é de quem a reservou.
func (l *linhaOutbox) daReserva(r *time.Time) bool {
	if l.status != "pendente" || (l.reserva == nil) != (r == nil) {
		return false
	}
	return r == nil || r.Equal(*l.reserva)
}

type fakeOutboxDB struct {
	linhas      map[uuid.UUID]*linhaOutbox
	falhaInsert bool
	erroDe      func(sql string) error // nil: o banco responde
	erroNoFim   error                  // o que rows.Err() devolve, como o pgx faz quando a execução é recusada
	semTipo     uuid.UUID              // esta linha volta com tipo nulo, que não cabe em string
	reservas    int
}

// novaReserva devolve um proxima_tentativa_em que nenhuma outra gravação usou.
func (f *fakeOutboxDB) novaReserva() *time.Time {
	f.reservas++
	r := time.Date(2026, 1, 1, 0, 0, f.reservas, 0, time.UTC)
	return &r
}

func (f *fakeOutboxDB) QueryRow(context.Context, string, ...any) pgx.Row { return nil }

func (f *fakeOutboxDB) Exec(_ context.Context, sql string, a ...any) (pgconn.CommandTag, error) {
	if f.erroDe != nil {
		if err := f.erroDe(sql); err != nil {
			return pgconn.CommandTag{}, err
		}
	}
	if strings.Contains(sql, "INSERT INTO email_outbox") {
		if f.falhaInsert {
			return pgconn.CommandTag{}, errors.New("db fora")
		}
		f.linhas[a[0].(uuid.UUID)] = &linhaOutbox{tipo: a[1].(string), status: "pendente", tentativas: 1, conteudo: a[3].([]byte)}
		return pgconn.NewCommandTag("INSERT 0 1"), nil
	}
	l := f.linhas[a[0].(uuid.UUID)]
	if !l.daReserva(a[1].(*time.Time)) {
		return pgconn.NewCommandTag("UPDATE 0"), nil
	}
	switch {
	case strings.Contains(sql, "status = 'enviado'"):
		l.status, l.provedor = "enviado", a[2].(string)
	case strings.Contains(sql, "status = 'falhou'"):
		l.status, l.erro = "falhou", a[2].(string)
	case strings.Contains(sql, "ultimo_erro = $3, provedor = $4"):
		l.erro = a[2].(string)
	case strings.Contains(sql, "ultimo_erro = $3, proxima_tentativa_em"):
		l.erro, l.vencida, l.reserva = a[2].(string), false, f.novaReserva()
	}
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

// fakeOutboxRows entrega as linhas como o Postgres: valores em binário e colunas
// descritas.
type fakeOutboxRows struct {
	pgx.Rows
	ids []uuid.UUID
	db  *fakeOutboxDB
	i   int
}

func (r *fakeOutboxRows) Next() bool { r.i++; return r.i <= len(r.ids) }
func (r *fakeOutboxRows) Close()     {}
func (r *fakeOutboxRows) Err() error { return r.db.erroNoFim }

func (r *fakeOutboxRows) FieldDescriptions() []pgconn.FieldDescription {
	return []pgconn.FieldDescription{
		{Name: "id", DataTypeOID: pgtype.UUIDOID, Format: pgtype.BinaryFormatCode},
		{Name: "tipo", DataTypeOID: pgtype.VarcharOID, Format: pgtype.BinaryFormatCode},
		{Name: "tentativas", DataTypeOID: pgtype.Int4OID, Format: pgtype.BinaryFormatCode},
		{Name: "conteudo", DataTypeOID: pgtype.ByteaOID, Format: pgtype.BinaryFormatCode},
		{Name: "entregue", DataTypeOID: pgtype.BoolOID, Format: pgtype.BinaryFormatCode},
		{Name: "reserva", DataTypeOID: pgtype.TimestamptzOID, Format: pgtype.BinaryFormatCode},
		{Name: "anterior", DataTypeOID: pgtype.TimestamptzOID, Format: pgtype.BinaryFormatCode},
	}
}

func instante(em *time.Time) []byte {
	if em == nil {
		return nil
	}
	b, _ := pgtype.NewMap().Encode(pgtype.TimestamptzOID, pgtype.BinaryFormatCode, *em, nil)
	return b
}

func (r *fakeOutboxRows) RawValues() [][]byte {
	id := r.ids[r.i-1]
	l := r.db.linhas[id]
	entregue := []byte{0}
	if l.erro == jaEntregue {
		entregue[0] = 1
	}
	v := [][]byte{id[:], []byte(l.tipo), binary.BigEndian.AppendUint32(nil, uint32(l.tentativas)), l.conteudo, entregue,
		instante(l.reserva), instante(l.anterior)}
	if id == r.db.semTipo {
		v[1] = nil
	}
	return v
}

func (f *fakeOutboxDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	if f.erroDe != nil {
		if err := f.erroDe(sql); err != nil {
			return nil, err
		}
	}
	var ids []uuid.UUID
	for id, l := range f.linhas {
		if l.status == "pendente" && l.vencida {
			l.tentativas++
			l.vencida = false
			l.anterior, l.reserva = l.reserva, f.novaReserva()
			ids = append(ids, id)
		}
	}
	return &fakeOutboxRows{ids: ids, db: f}, nil
}

func (f *fakeOutboxDB) vencerTodas() {
	for _, l := range f.linhas {
		l.vencida = true
	}
}

type fakeEntregador struct {
	falhas    int // quantas chamadas seguidas falham
	entregues []SendRequest
}

func (e *fakeEntregador) Entregar(_ context.Context, r SendRequest) (Resultado, error) {
	if e.falhas > 0 {
		e.falhas--
		return Resultado{}, errors.New("brevo_api: HTTP 401")
	}
	e.entregues = append(e.entregues, r)
	return Resultado{Provedor: "brevo_api", MessageID: "m1"}, nil
}

func chave() string {
	k := make([]byte, 32)
	_, _ = rand.Read(k)
	return base64.StdEncoding.EncodeToString(k)
}

func novaFila(t *testing.T, e Entregador) (*Outbox, *fakeOutboxDB) {
	t.Helper()
	db := &fakeOutboxDB{linhas: map[uuid.UUID]*linhaOutbox{}}
	o, err := NewOutbox(db, e, chave(), zerolog.Nop())
	if err != nil {
		t.Fatal(err)
	}
	return o, db
}

var msg = Mensagem{Tipo: "boas_vindas", Para: "dono@empresa.com", Assunto: "Bem-vindo", HTML: "<p>sua chave sk_live_SEGREDO</p>"}

// ── testes ───────────────────────────────────────────────────────────────────

func TestOutbox_EntregaNaHora(t *testing.T) {
	e := &fakeEntregador{}
	o, db := novaFila(t, e)
	if err := o.Enviar(context.Background(), msg); err != nil {
		t.Fatalf("esperava entrega, veio %v", err)
	}
	for _, l := range db.linhas {
		if l.status != "enviado" || l.provedor != "brevo_api" {
			t.Fatalf("linha não marcada como enviada: %+v", l)
		}
		if bytes.Contains(l.conteudo, []byte("sk_live_SEGREDO")) || bytes.Contains(l.conteudo, []byte("dono@empresa.com")) {
			t.Fatal("conteúdo gravado em claro — chave de API/e-mail vazaria no banco")
		}
	}
}

func TestOutbox_FalhaFicaNaFilaEReenvia(t *testing.T) {
	e := &fakeEntregador{falhas: 2}
	o, db := novaFila(t, e)
	if err := o.Enviar(context.Background(), msg); !errors.Is(err, ErrEnfileirado) {
		t.Fatalf("esperava ErrEnfileirado, veio %v", err)
	}
	db.vencerTodas()
	if n := o.Tick(context.Background()); n != 0 {
		t.Fatalf("2ª tentativa ainda falha, saíram %d", n)
	}
	db.vencerTodas()
	if n := o.Tick(context.Background()); n != 1 {
		t.Fatalf("3ª tentativa deveria entregar, saíram %d", n)
	}
	if len(e.entregues) != 1 || e.entregues[0].To[0] != "dono@empresa.com" || !strings.Contains(e.entregues[0].HTML, "sk_live_SEGREDO") {
		t.Fatalf("reenvio com conteúdo errado: %+v", e.entregues)
	}
}

func TestOutbox_DesisteDepoisDoMaximo(t *testing.T) {
	e := &fakeEntregador{falhas: 100}
	o, db := novaFila(t, e)
	o.MaxTentativas = 3
	_ = o.Enviar(context.Background(), msg)
	for i := 0; i < 5; i++ {
		db.vencerTodas()
		o.Tick(context.Background())
	}
	for _, l := range db.linhas {
		if l.status != "falhou" || l.erro == "" {
			t.Fatalf("depois de 3 tentativas devia ficar 'falhou' com o erro: %+v", l)
		}
	}
}

// O e-mail saiu, o banco recusou tudo, e depois o admin pediu o reenvio: só esse pedido
// faz o e-mail sair de novo.
func TestOutbox_ReenvioPeloAdminDepoisDaRecusa(t *testing.T) {
	for nome, recusado := range map[string]string{
		"lembra na linha":   "status = 'enviado'",
		"lembra na memória": "UPDATE email_outbox",
	} {
		t.Run(nome, func(t *testing.T) {
			e := &fakeEntregador{}
			o, db := novaFila(t, e)
			db.erroDe = func(sql string) error {
				if strings.Contains(sql, recusado) && !strings.Contains(sql, "WITH alvo") {
					return errors.New("db fora")
				}
				return nil
			}
			if err := o.Enviar(context.Background(), msg); err != nil {
				t.Fatal(err)
			}
			db.vencerTodas()
			if n := o.Tick(context.Background()); n != 0 || len(e.entregues) != 1 {
				t.Fatalf("o e-mail saiu %d vezes, quero 1", len(e.entregues))
			}
			for _, l := range db.linhas {
				l.tentativas, l.erro, l.vencida, l.reserva = 0, "", true, db.novaReserva()
			}
			db.erroDe = nil
			if n := o.Tick(context.Background()); n != 1 || len(e.entregues) != 2 {
				t.Fatalf("depois do reenvio saíram %d, quero 2", len(e.entregues))
			}
			for _, l := range db.linhas {
				if l.status != "enviado" {
					t.Errorf("linha %+v, quero enviado", l)
				}
			}
		})
	}
}

func TestOutbox_SemBancoEnviaDireto(t *testing.T) {
	e := &fakeEntregador{}
	o, db := novaFila(t, e)
	db.falhaInsert = true
	if err := o.Enviar(context.Background(), msg); err != nil {
		t.Fatalf("sem banco devia entregar direto, veio %v", err)
	}
	if len(e.entregues) != 1 {
		t.Fatal("não entregou")
	}
}

func TestOutbox_ChaveMestraInvalida(t *testing.T) {
	if _, err := NewOutbox(&fakeOutboxDB{}, &fakeEntregador{}, "curta", zerolog.Nop()); err == nil {
		t.Fatal("chave inválida deveria ser recusada")
	}
}

// ── fallback de provedor ─────────────────────────────────────────────────────

func TestClient_APIFalhaCaiNoSMTP(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"message":"unrecognised IP address"}`))
	}))
	defer api.Close()

	c := New("smtp.invalido.test", "587", "user", "xsmtpsib-x", "NotaFácil <noreply@emitirnotafacil.com.br>").WithAPIKey("xkeysib-y")
	c.apiURL = api.URL
	var portas []string
	c.dial = func(_ context.Context, addr string) (net.Conn, error) {
		portas = append(portas, addr)
		return nil, errors.New("conexão recusada")
	}
	_, err := c.Entregar(context.Background(), SendRequest{To: []string{"a@b.com"}, Subject: "s", HTML: "h"})
	if err == nil {
		t.Fatal("os dois provedores falharam — devia dar erro")
	}
	if !strings.Contains(err.Error(), "brevo_api") || !strings.Contains(err.Error(), "brevo_smtp") {
		t.Fatalf("erro devia citar os dois provedores: %v", err)
	}
	if len(portas) != 2 || !strings.HasSuffix(portas[0], ":587") || !strings.HasSuffix(portas[1], ":2525") {
		t.Fatalf("SMTP devia tentar 587 e depois 2525, tentou %v", portas)
	}
}

func TestClient_CompatSMTPPassComChaveDeAPI(t *testing.T) {
	c := New("smtp-relay.brevo.com", "587", "user", "xkeysib-antiga", "x <x@y.com>")
	if !c.apiEnabled() || c.smtpEnabled() {
		t.Fatal("SMTP_PASS xkeysib- deve virar chave da API (compat) e não ser usada no SMTP")
	}
}

func TestClient_APIFalhaCaiNoRelay(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer api.Close()
	var auth, corpo string
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		b := new(bytes.Buffer)
		_, _ = b.ReadFrom(r.Body)
		corpo = b.String()
		_, _ = w.Write([]byte(`{"ok":true,"message_id":"<r1>"}`))
	}))
	defer relay.Close()

	c := New("", "", "", "", "x <x@y.com>").WithAPIKey("xkeysib-y").WithRelay(relay.URL, "segredo")
	c.apiURL = api.URL
	r, err := c.Entregar(context.Background(), SendRequest{To: []string{"Fulano <a@b.com>"}, Subject: "s", HTML: "<p>h</p>"})
	if err != nil || r.Provedor != "relay_smtp" || r.MessageID != "<r1>" {
		t.Fatalf("esperava entrega pelo relay, veio %+v %v", r, err)
	}
	if auth != "Bearer segredo" || !strings.Contains(corpo, `"to":"a@b.com"`) {
		t.Fatalf("relay chamado errado: auth=%q corpo=%s", auth, corpo)
	}
}
