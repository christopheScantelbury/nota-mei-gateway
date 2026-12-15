//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
)

// E-mail entregue que o banco recusa marcar como enviado (#371): a marcação é que se
// repete, e não o e-mail.

const (
	recusaEnviado   = `NEW.status = 'enviado'`
	recusaResultado = recusaEnviado + ` OR NEW.status = 'pendente' AND NEW.ultimo_erro IS NOT NULL`
	recusaTudo      = `NEW.status <> 'pendente' OR NEW.ultimo_erro IS NOT NULL`
)

// prepararMarcacao é a fila de prepararFila sem o erro da primeira tentativa e com um
// relógio que vencerFila adianta.
func prepararMarcacao(t *testing.T) (*supabase.Client, *email.Outbox, *entregadorFalso, *bytes.Buffer) {
	t.Helper()
	relogioAdiantavel(t)
	db, o, e, registro := prepararFila(t)
	executar(t, db, `UPDATE email_outbox SET ultimo_erro = NULL WHERE tipo = $1`, tipoFilaTeste)
	return db, o, e, registro
}

// outraReplica é uma fila nova no mesmo banco, como em outra réplica ou depois de
// reiniciar a API.
func outraReplica(t *testing.T, db *supabase.Client, e *entregadorFalso, registro *bytes.Buffer) *email.Outbox {
	t.Helper()
	o, err := email.NewOutbox(db.Pool(), e, strings.Repeat("A", 43)+"=", zerolog.New(registro))
	if err != nil {
		t.Fatal(err)
	}
	return o
}

// relogioAdiantavel troca o now() das conexões que o teste abrir daqui em diante. A fila
// compara o proxima_tentativa_em que gravou, então o teste não pode mexer na coluna para
// fazer o tempo passar. created_at segue o relógio do Postgres: só vale chamar Enviar
// antes de adiantar.
func relogioAdiantavel(t *testing.T) {
	t.Helper()
	db := abrirBanco(t)
	apagar := func() { executar(t, db, `DROP SCHEMA IF EXISTS relogio_371 CASCADE`) }
	apagar()
	t.Cleanup(apagar)
	executar(t, db, `CREATE SCHEMA relogio_371`)
	executar(t, db, `CREATE TABLE relogio_371.relogio AS SELECT interval '0' AS adianto`)
	executar(t, db, `CREATE FUNCTION relogio_371.now() RETURNS timestamptz LANGUAGE sql STABLE AS
		$$ SELECT pg_catalog.now() + adianto FROM relogio_371.relogio $$`)

	banco, err := url.Parse(os.Getenv("TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal("TEST_DATABASE_URL inválida")
	}
	q := banco.Query()
	q.Set("search_path", "relogio_371,pg_catalog,public")
	banco.RawQuery = q.Encode()
	t.Setenv("TEST_DATABASE_URL", banco.String())
}

// vencerFila adianta o relógio: as linhas pendentes podem ser lidas de novo.
func vencerFila(t *testing.T, db *supabase.Client) {
	t.Helper()
	executar(t, db, `UPDATE relogio_371.relogio SET adianto = adianto + interval '2 hours'`)
}

func exigirStatusFila(t *testing.T, db *supabase.Client, status string, quero int) {
	t.Helper()
	if n := contar(t, db, `SELECT count(*) FROM email_outbox WHERE tipo = $1 AND status = $2`, tipoFilaTeste, status); n != quero {
		t.Errorf("%d linhas com status %q, quero %d", n, status, quero)
	}
}

func exigirEnvios(t *testing.T, e *entregadorFalso, quero int) {
	t.Helper()
	if e.saindo != quero {
		t.Errorf("saíram %d e-mails (%v), quero %d", e.saindo, e.assunto, quero)
	}
}

func exigirLinhaDoLog(t *testing.T, registro string, partes ...string) {
	t.Helper()
linhas:
	for _, linha := range strings.Split(registro, "\n") {
		for _, p := range partes {
			if !strings.Contains(linha, p) {
				continue linhas
			}
		}
		return
	}
	t.Errorf("nenhuma linha do log traz %q: %s", partes, registro)
}

func TestFilaMarcacao_RecusaPassageiraNaoRepeteOEmail(t *testing.T) {
	for nome, condicao := range map[string]string{
		"recusa só o enviado":         recusaEnviado,
		"recusa qualquer resultado":   recusaResultado,
		"recusa também a desistência": recusaTudo,
	} {
		t.Run(nome, func(t *testing.T) {
			db, o, e, registro := prepararMarcacao(t)
			liberar := recusarUpdate(t, db, condicao)
			for range 3 {
				o.Tick(context.Background())
				vencerFila(t, db)
			}
			exigirEnvios(t, e, 3)
			exigirLinhaDoLog(t, registro.String(), idDaFila(t, db, 0).String(), "SQLSTATE 42501")

			liberar()
			vencerFila(t, db)
			o.Tick(context.Background())
			exigirEnvios(t, e, 3)
			exigirStatusFila(t, db, "enviado", 3)
			exigirFilaSemDestino(t, registro.String())
		})
	}
}

// O e-mail sai na primeira tentativa, a de Enviar, e o banco recusa tudo até essa reserva,
// a do INSERT, vencer. A lembrança passa dela para a reserva do Tick.
func TestFilaMarcacao_PrimeiraEntregaRecusadaAteAReservaVencer(t *testing.T) {
	db, o, e, registro := prepararMarcacao(t)
	executar(t, db, `DELETE FROM email_outbox WHERE tipo = $1`, tipoFilaTeste)
	liberar := recusarUpdate(t, db, recusaTudo)
	if err := o.Enviar(context.Background(), email.Mensagem{Tipo: tipoFilaTeste, Para: destinoFilaTeste, Assunto: "4", HTML: "h"}); err != nil {
		t.Fatal(err)
	}
	exigirEnvios(t, e, 1)
	exigirStatusFila(t, db, "pendente", 1)

	for range 2 {
		vencerFila(t, db)
		o.Tick(context.Background())
		exigirEnvios(t, e, 1)
	}
	if n := contar(t, db, `SELECT tentativas FROM email_outbox WHERE tipo = $1`, tipoFilaTeste); n != 3 {
		t.Errorf("a linha tem %d tentativas, quero 3: a de Enviar e as dos dois ciclos", n)
	}

	liberar()
	o.Tick(context.Background())
	exigirEnvios(t, e, 1)
	exigirStatusFila(t, db, "enviado", 1)
	exigirFilaSemDestino(t, registro.String())
}

// Quem entregou saiu do ar antes de conseguir marcar.
func TestFilaMarcacao_OutraReplicaSabeQueJaSaiu(t *testing.T) {
	db, o, e, registro := prepararMarcacao(t)
	liberar := recusarUpdate(t, db, recusaEnviado)
	o.Tick(context.Background())
	exigirEnvios(t, e, 3)

	outra := outraReplica(t, db, e, registro)
	vencerFila(t, db)
	outra.Tick(context.Background())
	exigirEnvios(t, e, 3)

	liberar()
	vencerFila(t, db)
	outra.Tick(context.Background())
	exigirEnvios(t, e, 3)
	exigirStatusFila(t, db, "enviado", 3)
	if n := contar(t, db, `SELECT count(*) FROM email_outbox WHERE tipo = $1 AND provedor = 'brevo_api' AND message_id = 'm' AND ultimo_erro IS NULL`, tipoFilaTeste); n != 3 {
		t.Errorf("%d linhas com o provedor e o id da entrega, quero 3", n)
	}
	exigirFilaSemDestino(t, registro.String())
}

// Recusa permanente no pior caso: o banco não guarda nem que o e-mail já saiu, e cada
// ciclo é de uma réplica nova.
func TestFilaMarcacao_RecusaPermanenteParaNoLimite(t *testing.T) {
	db, o, e, registro := prepararMarcacao(t)
	ids := []uuid.UUID{idDaFila(t, db, 0), idDaFila(t, db, 1), idDaFila(t, db, 2)}
	recusarUpdate(t, db, recusaResultado)
	for range o.MaxTentativas + 4 {
		vencerFila(t, db)
		outraReplica(t, db, e, registro).Tick(context.Background())
	}
	for _, assunto := range []string{"1", "2", "3"} {
		var n int
		for _, a := range e.assunto {
			if a == assunto {
				n++
			}
		}
		if n > o.MaxTentativas {
			t.Errorf("o e-mail %s saiu %d vezes, o limite é %d", assunto, n, o.MaxTentativas)
		}
	}
	exigirStatusFila(t, db, "falhou", 3)
	for _, id := range ids {
		exigirLinhaDoLog(t, registro.String(), id.String(), "desistiu", `"motivo":"`)
	}
	exigirFilaSemDestino(t, registro.String())
}

// Sem reiniciar, o e-mail sai uma vez só e a linha para no limite.
func TestFilaMarcacao_RecusaPermanenteNaMesmaReplica(t *testing.T) {
	db, o, e, registro := prepararMarcacao(t)
	id := idDaFila(t, db, 0)
	recusarUpdate(t, db, recusaEnviado)
	for range o.MaxTentativas + 4 {
		vencerFila(t, db)
		o.Tick(context.Background())
	}
	exigirEnvios(t, e, 3)
	exigirStatusFila(t, db, "falhou", 3)
	exigirLinhaDoLog(t, registro.String(), id.String(), "desistiu", "SQLSTATE 42501")
	exigirFilaSemDestino(t, registro.String())
}

func TestFilaMarcacao_LinhaQueJaPassouDoLimiteNaoSai(t *testing.T) {
	db, o, e, registro := prepararMarcacao(t)
	id := idDaFila(t, db, 0)
	executar(t, db, `UPDATE email_outbox SET tentativas = 20 WHERE tipo = $1`, tipoFilaTeste)
	liberar := recusarUpdate(t, db, recusaTudo)

	o.Tick(context.Background())
	exigirEnvios(t, e, 0)
	exigirStatusFila(t, db, "pendente", 3)
	if strings.Contains(registro.String(), "desistiu") {
		t.Errorf("a linha segue pendente e o log diz que desistiu: %s", registro)
	}
	exigirLinhaDoLog(t, registro.String(), id.String(), "SQLSTATE 42501", `"motivo":"`)

	liberar()
	vencerFila(t, db)
	o.Tick(context.Background())
	exigirEnvios(t, e, 0)
	exigirStatusFila(t, db, "falhou", 3)
	exigirLinhaDoLog(t, registro.String(), id.String(), "desistiu", `"motivo":"`)
	exigirFilaSemDestino(t, registro.String())
}

// O envio falha na última tentativa e o banco recusa a desistência.
func TestFilaMarcacao_DesistenciaRecusadaSeguePendente(t *testing.T) {
	db, o, e, registro := prepararMarcacao(t)
	e.recusa = true
	executar(t, db, `UPDATE email_outbox SET tentativas = $2 WHERE tipo = $1`, tipoFilaTeste, o.MaxTentativas-1)
	recusarUpdate(t, db, recusaTudo)

	o.Tick(context.Background())
	exigirStatusFila(t, db, "pendente", 3)
	if strings.Contains(registro.String(), "desistiu") {
		t.Errorf("a linha segue pendente e o log diz que desistiu: %s", registro)
	}
	exigirLinhaDoLog(t, registro.String(), idDaFila(t, db, 0).String(), "SQLSTATE 42501", "HTTP 503")
	exigirFilaSemDestino(t, registro.String())
}

// A API para logo depois de o provedor aceitar o e-mail.
func TestFilaMarcacao_ParadaDepoisDaEntregaAindaMarca(t *testing.T) {
	db, _, e, registro := prepararMarcacao(t)
	ctx, parar := context.WithCancel(context.Background())
	defer parar()
	o, err := email.NewOutbox(db.Pool(), entregaEPara{e, parar}, strings.Repeat("A", 43)+"=", zerolog.New(registro))
	if err != nil {
		t.Fatal(err)
	}
	_ = o.Enviar(ctx, email.Mensagem{Tipo: tipoFilaTeste, Para: destinoFilaTeste, Assunto: "4", HTML: "h"})
	exigirEnvios(t, e, 1)
	exigirStatusFila(t, db, "enviado", 1)
}

type entregaEPara struct {
	*entregadorFalso
	parar func()
}

func (e entregaEPara) Entregar(ctx context.Context, r email.SendRequest) (email.Resultado, error) {
	defer e.parar()
	return e.entregadorFalso.Entregar(ctx, r)
}
