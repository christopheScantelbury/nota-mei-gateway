//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/rs/zerolog"
)

// Quem reservou uma linha só grava nela enquanto a reserva for a sua (#371). O reenvio
// pelo admin e a reserva de outra réplica tiram a linha de quem estava com ela.

// bancoComPausa roda depoisDaReserva entre a reserva do lote e a primeira linha dele, e
// recusa gravações enquanto fora for true.
type bancoComPausa struct {
	email.OutboxDB
	depoisDaReserva func()
	fora            bool
}

func (b *bancoComPausa) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	rows, err := b.OutboxDB.Query(ctx, sql, args...)
	return linhasComPausa{rows, b}, err
}

func (b *bancoComPausa) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if b.fora {
		return pgconn.CommandTag{}, errors.New("sem conexão")
	}
	return b.OutboxDB.Exec(ctx, sql, args...)
}

type linhasComPausa struct {
	pgx.Rows
	banco *bancoComPausa
}

// Err é a última chamada da fila antes de tratar as linhas lidas.
func (l linhasComPausa) Err() error {
	err := l.Rows.Err()
	if pausa := l.banco.depoisDaReserva; pausa != nil {
		l.banco.depoisDaReserva = nil
		pausa()
	}
	return err
}

func replicaComPausa(t *testing.T, db *supabase.Client, e email.Entregador, registro *bytes.Buffer) (*email.Outbox, *bancoComPausa) {
	t.Helper()
	b := &bancoComPausa{OutboxDB: db.Pool()}
	o, err := email.NewOutbox(b, e, strings.Repeat("A", 43)+"=", zerolog.New(registro))
	if err != nil {
		t.Fatal(err)
	}
	return o, b
}

// reenviarPeloAdmin grava o mesmo que o botão de reenviar em /admin/emails.
func reenviarPeloAdmin(t *testing.T, db *supabase.Client) {
	t.Helper()
	executar(t, db, `UPDATE email_outbox SET status = 'pendente', tentativas = 0,
		proxima_tentativa_em = now(), ultimo_erro = NULL WHERE tipo = $1`, tipoFilaTeste)
}

// exigirReenvioNaFila confere que ninguém mexeu nas linhas depois de reenviarPeloAdmin.
func exigirReenvioNaFila(t *testing.T, db *supabase.Client, registro string) {
	t.Helper()
	if n := contar(t, db, `SELECT count(*) FROM email_outbox WHERE tipo = $1 AND status = 'pendente'
		AND tentativas = 0 AND ultimo_erro IS NULL AND proxima_tentativa_em <= now()`, tipoFilaTeste); n != 3 {
		t.Errorf("%d linhas esperam o reenvio, quero 3; log=%s", n, registro)
	}
	if strings.Contains(registro, "desistiu") {
		t.Errorf("a linha voltou para a fila e o log diz que desistiu: %s", registro)
	}
	exigirFilaSemDestino(t, registro)
}

func fotoDaFila(t *testing.T, db *supabase.Client) string {
	t.Helper()
	var foto string
	if err := db.Pool().QueryRow(context.Background(), `
		SELECT string_agg(to_jsonb(e)::text, ' ' ORDER BY id) FROM email_outbox e WHERE tipo = $1`,
		tipoFilaTeste).Scan(&foto); err != nil {
		t.Fatal(err)
	}
	return foto
}

// O e-mail já saiu e só falta marcar. O admin pede o reenvio entre a reserva e a marcação.
func TestFilaReserva_ReenvioDuranteAMarcacao(t *testing.T) {
	for nome, recusa := range map[string]string{
		"lembrado na memória": recusaTudo,
		"lembrado na linha":   recusaEnviado,
	} {
		t.Run(nome, func(t *testing.T) {
			db, _, e, registro := prepararMarcacao(t)
			o, banco := replicaComPausa(t, db, e, registro)
			liberar := recusarUpdate(t, db, recusa)
			o.Tick(context.Background())
			exigirEnvios(t, e, 3)

			vencerFila(t, db)
			banco.depoisDaReserva = func() {
				liberar()
				reenviarPeloAdmin(t, db)
			}
			o.Tick(context.Background())
			exigirEnvios(t, e, 3)
			exigirReenvioNaFila(t, db, registro.String())

			o.Tick(context.Background())
			exigirEnvios(t, e, 6)
			exigirStatusFila(t, db, "enviado", 3)
		})
	}
}

// O envio falha, e o admin pede o reenvio entre a reserva e a gravação da falha.
func TestFilaReserva_ReenvioDuranteAFalha(t *testing.T) {
	for nome, tentativas := range map[string]int{
		"ainda tem tentativas": 1,
		"última tentativa":     11,
		"passou do limite":     12,
	} {
		t.Run(nome, func(t *testing.T) {
			db, _, e, registro := prepararMarcacao(t)
			o, banco := replicaComPausa(t, db, e, registro)
			executar(t, db, `UPDATE email_outbox SET tentativas = $2 WHERE tipo = $1`, tipoFilaTeste, tentativas)

			e.recusa = true
			banco.depoisDaReserva = func() { reenviarPeloAdmin(t, db) }
			o.Tick(context.Background())
			exigirReenvioNaFila(t, db, registro.String())

			e.recusa = false
			o.Tick(context.Background())
			exigirEnvios(t, e, 3)
			exigirStatusFila(t, db, "enviado", 3)
		})
	}
}

// entregaPresa segura a primeira entrega até solta ser fechado.
type entregaPresa struct {
	*entregadorFalso
	presa         atomic.Bool
	entrou, solta chan struct{}
}

func (e *entregaPresa) Entregar(ctx context.Context, r email.SendRequest) (email.Resultado, error) {
	if e.presa.CompareAndSwap(false, true) {
		close(e.entrou)
		<-e.solta
	}
	return e.entregadorFalso.Entregar(ctx, r)
}

// envioPreso deixa na fila só um e-mail, com Enviar parado no provedor. soltar espera
// Enviar terminar.
func envioPreso(t *testing.T, db *supabase.Client, e *entregadorFalso, registro *bytes.Buffer) (o *email.Outbox, soltar func()) {
	t.Helper()
	executar(t, db, `DELETE FROM email_outbox WHERE tipo = $1`, tipoFilaTeste)
	presa := &entregaPresa{entregadorFalso: e, entrou: make(chan struct{}), solta: make(chan struct{})}
	o, _ = replicaComPausa(t, db, presa, registro)
	fim := make(chan struct{})
	go func() {
		defer close(fim)
		_ = o.Enviar(context.Background(), email.Mensagem{Tipo: tipoFilaTeste, Para: destinoFilaTeste, Assunto: "4", HTML: "h"})
	}()
	<-presa.entrou
	return o, func() {
		close(presa.solta)
		<-fim
	}
}

// A reserva antiga e a nova têm tentativas = 1: a antiga não mexe na linha.
func TestFilaReserva_MesmoNumeroDeTentativas(t *testing.T) {
	for nome, falha := range map[string]bool{"a antiga entrega": false, "a antiga falha": true} {
		t.Run(nome, func(t *testing.T) {
			db, _, e, registro := prepararMarcacao(t)
			_, soltar := envioPreso(t, db, e, registro)
			reenviarPeloAdmin(t, db)

			nova := &entregadorFalso{}
			outra, banco := replicaComPausa(t, db, nova, registro)
			banco.depoisDaReserva = func() {
				if n := contar(t, db, `SELECT tentativas FROM email_outbox WHERE tipo = $1`, tipoFilaTeste); n != 1 {
					t.Fatalf("a nova reserva tem tentativas = %d, quero 1", n)
				}
				antes := fotoDaFila(t, db)
				e.recusa = falha
				soltar()
				if depois := fotoDaFila(t, db); depois != antes {
					t.Errorf("a reserva antiga alterou a linha:\n%s\n%s", antes, depois)
				}
			}
			outra.Tick(context.Background())
			exigirEnvios(t, nova, 1)
			exigirStatusFila(t, db, "enviado", 1)
			exigirFilaSemDestino(t, registro.String())
		})
	}
}

// O fim da reserva antiga não apaga da memória a entrega feita pela nova.
func TestFilaReserva_AntigaNaoApagaALembrancaDaNova(t *testing.T) {
	db, _, e, registro := prepararMarcacao(t)
	o, soltar := envioPreso(t, db, e, registro)
	reenviarPeloAdmin(t, db)
	liberar := recusarUpdate(t, db, recusaTudo)
	o.Tick(context.Background())
	exigirEnvios(t, e, 1)
	soltar()
	exigirEnvios(t, e, 2)

	liberar()
	vencerFila(t, db)
	o.Tick(context.Background())
	exigirEnvios(t, e, 2)
	exigirStatusFila(t, db, "enviado", 1)
}

// Uma réplica lembra de uma entrega sem marcar, o admin pede o reenvio e outra réplica
// tenta e falha até o contador passar o da lembrança.
func TestFilaReserva_LembrancaDeAntesDoReenvio(t *testing.T) {
	for nome, semConexao := range map[string]bool{
		"a marcação se repete antes do lote":  false,
		"a marcação só pode ser feita depois": true,
	} {
		t.Run(nome, func(t *testing.T) {
			db, _, e, registro := prepararMarcacao(t)
			o, banco := replicaComPausa(t, db, e, registro)
			liberar := recusarUpdate(t, db, recusaTudo)
			o.Tick(context.Background())
			exigirEnvios(t, e, 3)
			liberar()
			reenviarPeloAdmin(t, db)

			outra := outraReplica(t, db, &entregadorFalso{recusa: true}, registro)
			for range 3 {
				outra.Tick(context.Background())
				vencerFila(t, db)
			}
			if n := contar(t, db, `SELECT count(*) FROM email_outbox WHERE tipo = $1 AND tentativas = 3`, tipoFilaTeste); n != 3 {
				t.Fatalf("%d linhas com 3 tentativas, quero 3", n)
			}

			banco.fora = semConexao
			banco.depoisDaReserva = func() { banco.fora = false }
			o.Tick(context.Background())
			exigirEnvios(t, e, 6)
			exigirStatusFila(t, db, "enviado", 3)
			exigirFilaSemDestino(t, registro.String())
		})
	}
}

// O banco volta antes de a reserva vencer: quem entregou marca, e a outra réplica não
// encontra mais nada para enviar.
func TestFilaReserva_RecusaPassageiraComDuasReplicas(t *testing.T) {
	db, o, e, registro := prepararMarcacao(t)
	liberar := recusarUpdate(t, db, recusaTudo)
	o.Tick(context.Background())
	exigirEnvios(t, e, 3)
	o.Tick(context.Background())
	exigirStatusFila(t, db, "pendente", 3)

	liberar()
	o.Tick(context.Background())
	vencerFila(t, db)
	outraReplica(t, db, e, registro).Tick(context.Background())
	exigirEnvios(t, e, 3)
	exigirStatusFila(t, db, "enviado", 3)
	exigirFilaSemDestino(t, registro.String())
}
