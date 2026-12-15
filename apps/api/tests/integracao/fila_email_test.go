//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
)

// A fila de e-mails lida por um Postgres de verdade (#364): é ele, e não o banco
// simulado dos testes unitários, que entrega o erro só em rows.Err().

// tipoFilaTeste marca as linhas destes testes em email_outbox.
const tipoFilaTeste = "teste_fila_364"

const destinoFilaTeste = "destino-fila@example.com"

// entregadorFalso falha enquanto recusa for true e conta o que saiu.
type entregadorFalso struct {
	recusa  bool
	saindo  int
	assunto []string
}

func (e *entregadorFalso) Entregar(_ context.Context, r email.SendRequest) (email.Resultado, error) {
	if e.recusa {
		return email.Resultado{}, errors.New("brevo_api: HTTP 503")
	}
	e.saindo++
	e.assunto = append(e.assunto, r.Subject)
	return email.Resultado{Provedor: "brevo_api", MessageID: "m"}, nil
}

// prepararFila grava três e-mails vencidos, "1", "2" e "3", nessa ordem.
func prepararFila(t *testing.T) (*supabase.Client, *email.Outbox, *entregadorFalso, *bytes.Buffer) {
	t.Helper()
	db := abrirBanco(t)
	apagar := func() { executar(t, db, `DELETE FROM email_outbox WHERE tipo = $1`, tipoFilaTeste) }
	apagar()
	t.Cleanup(apagar)

	registro := &bytes.Buffer{}
	e := &entregadorFalso{recusa: true}
	o, err := email.NewOutbox(db.Pool(), e, strings.Repeat("A", 43)+"=", zerolog.New(registro))
	if err != nil {
		t.Fatal(err)
	}
	for i, assunto := range []string{"1", "2", "3"} {
		err := o.Enviar(context.Background(), email.Mensagem{Tipo: tipoFilaTeste, Para: destinoFilaTeste, Assunto: assunto, HTML: "h"})
		if !errors.Is(err, email.ErrEnfileirado) {
			t.Fatalf("esperava o e-mail na fila, veio %v", err)
		}
		// A linha que acabou de entrar é a única com próxima tentativa no futuro.
		executar(t, db, `
			UPDATE email_outbox SET proxima_tentativa_em = now() - interval '1 hour' + $2 * interval '1 minute'
			WHERE tipo = $1 AND proxima_tentativa_em > now()`, tipoFilaTeste, i)
	}
	e.recusa = false
	registro.Reset()
	return db, o, e, registro
}

func idDaFila(t *testing.T, db *supabase.Client, posicao int) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := db.Pool().QueryRow(context.Background(), `
		SELECT id FROM email_outbox WHERE tipo = $1 ORDER BY proxima_tentativa_em OFFSET $2 LIMIT 1`,
		tipoFilaTeste, posicao).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func exigirFilaSemDestino(t *testing.T, registro string) {
	t.Helper()
	for _, proibido := range []string{"@", "destino-fila", "texto-do-banco"} {
		if strings.Contains(registro, proibido) {
			t.Errorf("log traz %q: %s", proibido, registro)
		}
	}
}

// recusarUpdate faz o banco recusar o UPDATE das linhas que atendem à condição.
func recusarUpdate(t *testing.T, db *supabase.Client, condicao string) (liberar func()) {
	t.Helper()
	executar(t, db, `
		CREATE OR REPLACE FUNCTION recusa_fila_364() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RAISE EXCEPTION 'texto-do-banco `+destinoFilaTeste+`' USING ERRCODE = '42501'; END $$`)
	executar(t, db, `
		CREATE TRIGGER recusa_fila_364 BEFORE UPDATE ON email_outbox
		FOR EACH ROW WHEN (`+condicao+`) EXECUTE FUNCTION recusa_fila_364()`)
	liberar = func() { executar(t, db, `DROP FUNCTION IF EXISTS recusa_fila_364() CASCADE`) }
	t.Cleanup(liberar)
	return liberar
}

func TestFilaEmail_LeituraRecusadaVaiParaOLogEAFilaSegue(t *testing.T) {
	db, o, e, registro := prepararFila(t)
	// Uma linha recusada derruba o lote inteiro, e o banco não devolve nenhuma.
	liberar := recusarUpdate(t, db, `OLD.id = '`+idDaFila(t, db, 1).String()+`'`)

	if n := o.Tick(context.Background()); n != 0 || e.saindo != 0 {
		t.Errorf("a leitura foi desfeita pelo banco e saíram %d e-mails", e.saindo)
	}
	for _, quero := range []string{"falha ao ler a fila", `"error":"SQLSTATE 42501"`} {
		if !strings.Contains(registro.String(), quero) {
			t.Errorf("log sem %q: %s", quero, registro)
		}
	}
	exigirFilaSemDestino(t, registro.String())

	liberar()
	if n := o.Tick(context.Background()); n != 3 {
		t.Errorf("com o banco de volta saíram %d, quero 3; log=%s", n, registro)
	}
}

// No commit a recusa chega depois de as linhas já terem sido lidas.
func TestFilaEmail_LeituraRecusadaNoCommitNaoEnvia(t *testing.T) {
	db, o, e, registro := prepararFila(t)
	liberar := recusar(t, db, "email_outbox", "COMMIT", `NEW.id = '`+idDaFila(t, db, 1).String()+`'`)

	for range 3 {
		o.Tick(context.Background())
	}
	if e.saindo != 0 {
		t.Errorf("a leitura foi desfeita pelo banco e saíram %d e-mails", e.saindo)
	}
	if !strings.Contains(registro.String(), `"error":"SQLSTATE 42501"`) {
		t.Errorf("log sem o código do banco: %s", registro)
	}
	exigirFilaSemDestino(t, registro.String())

	liberar()
	if n := o.Tick(context.Background()); n != 3 {
		t.Errorf("com o banco de volta saíram %d, quero 3; log=%s", n, registro)
	}
}

func TestFilaEmail_LinhaIlegivelNaoSeguraOLote(t *testing.T) {
	db, o, e, registro := prepararFila(t)
	ruim := idDaFila(t, db, 1)
	executar(t, db, `ALTER TABLE email_outbox ALTER COLUMN tentativas DROP NOT NULL`)
	t.Cleanup(func() {
		executar(t, db, `DELETE FROM email_outbox WHERE tentativas IS NULL AND tipo = $1`, tipoFilaTeste)
		executar(t, db, `ALTER TABLE email_outbox ALTER COLUMN tentativas SET NOT NULL`)
	})
	executar(t, db, `UPDATE email_outbox SET tentativas = NULL WHERE id = $1`, ruim)

	if n := o.Tick(context.Background()); n != 2 {
		t.Errorf("saíram %d (%v), quero as 2 linhas boas; log=%s", n, e.assunto, registro)
	}
	for _, quero := range []string{`"outbox_id":"` + ruim.String() + `"`, `"coluna":"tentativas"`} {
		if !strings.Contains(registro.String(), quero) {
			t.Errorf("log sem %q: %s", quero, registro)
		}
	}
	exigirFilaSemDestino(t, registro.String())
}

func TestFilaEmail_MarcacaoDaFalhaRecusada(t *testing.T) {
	db, o, e, registro := prepararFila(t)
	e.recusa = true
	// A reserva não mexe em ultimo_erro, então só a marcação é recusada.
	executar(t, db, `UPDATE email_outbox SET ultimo_erro = NULL WHERE tipo = $1`, tipoFilaTeste)
	recusarUpdate(t, db, `NEW.ultimo_erro IS NOT NULL`)
	ids := []uuid.UUID{idDaFila(t, db, 0), idDaFila(t, db, 1), idDaFila(t, db, 2)}

	o.Tick(context.Background())
	for _, id := range ids {
		var achou bool
		for _, linha := range strings.Split(registro.String(), "\n") {
			achou = achou || strings.Contains(linha, id.String()) && strings.Contains(linha, "SQLSTATE 42501")
		}
		if !achou {
			t.Errorf("a recusa da marcação de %s não foi para o log: %s", id, registro)
		}
	}
	exigirFilaSemDestino(t, registro.String())
}
