// Package notaemail envia a NFS-e autorizada ao e-mail do tomador (#274).
//
// A nota é marcada na criação (notas_fiscais.auto_email_tomador +
// auto_email_destino) — pela emissão do dashboard (opção marcada por padrão),
// pela API (enviar_email_tomador=true) ou por uma recorrência com a opção de
// e-mail ligada. O Dispatcher roda em loop e envia assim que a nota estiver
// AUTORIZADA, não importa por qual caminho ela chegou lá (resposta síncrona,
// poller ou reconciliação).
//
// Cada nota tem uma transação própria, que grava o e-mail na fila (email_outbox) e
// preenche auto_email_enviado_em. Os dois valem juntos ou nenhum vale (#369): nota
// marcada sempre tem o e-mail na fila, que cuida da entrega e do reenvio. O e-mail só
// sai depois do commit, e o FOR UPDATE SKIP LOCKED impede que duas réplicas da API
// peguem a mesma nota.
package notaemail

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/rs/zerolog"
)

// DB é o subconjunto de *pgxpool.Pool usado aqui.
type DB interface {
	Begin(ctx context.Context) (pgx.Tx, error)
}

// Sender é o subconjunto de *email.Service usado aqui.
type Sender interface {
	TemFila() bool
	EnfileirarNotaParaTomador(ctx context.Context, db email.Gravador, toEmail string, p email.NotaTomadorParams) (entregarAgora func(context.Context) bool, err error)
}

// janela é por quanto tempo depois de emitida a nota ainda sai por e-mail.
const janela = 3 * 24 * time.Hour

// Dispatcher envia os e-mails pendentes periodicamente.
type Dispatcher struct {
	db       DB
	sender   Sender
	interval time.Duration
	lote     int
	log      zerolog.Logger
	agora    func() time.Time

	// adiadas são as notas que não puderam ser lidas ou gravadas. Elas saem da
	// consulta por 1, 2, 4… até 60 min, para não ocupar o lugar das outras.
	adiadas map[uuid.UUID]*adiada
}

type adiada struct {
	desde, ate time.Time
	falhas     int
	motivo     string
}

// New cria o Dispatcher (intervalo padrão de 1 minuto, lote de 20 notas).
func New(db DB, sender Sender, logger zerolog.Logger) *Dispatcher {
	return &Dispatcher{
		db:       db,
		sender:   sender,
		interval: time.Minute,
		lote:     20,
		log:      logger.With().Str("component", "nota_email_dispatcher").Logger(),
		agora:    time.Now,
		adiadas:  map[uuid.UUID]*adiada{},
	}
}

// Run bloqueia até ctx ser cancelado. Chamar em goroutine.
func (d *Dispatcher) Run(ctx context.Context) {
	if d.sender == nil || !d.sender.TemFila() {
		d.log.Warn().Msg("fila de e-mails desligada — envio automático da nota ao tomador desligado")
		return
	}
	d.log.Info().Dur("interval", d.interval).Msg("envio automático de notas ao tomador iniciado")
	t := time.NewTicker(d.interval)
	defer t.Stop()
	for {
		d.Tick(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Tick passa para a fila de e-mails até um lote de notas pendentes e tenta entregar
// cada uma na hora. Devolve quantas foram para a fila.
func (d *Dispatcher) Tick(ctx context.Context) int {
	enfileiradas := 0
	for range d.lote {
		id, entregarAgora, err := d.enfileirar(ctx)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return enfileiradas
		case err != nil:
			if !d.adiar(id, err) {
				return enfileiradas
			}
			continue
		}
		enfileiradas++
		delete(d.adiadas, id)
		if entregarAgora(ctx) {
			d.log.Info().Str("nota_id", id.String()).Msg("nota enviada ao tomador por e-mail")
		} else {
			d.log.Warn().Str("nota_id", id.String()).Msg("e-mail da nota ao tomador não saiu agora — na fila para reenvio")
		}
	}
	return enfileiradas
}

// enfileirar pega a próxima nota pendente, grava o e-mail dela na fila e a marca como
// enviada, tudo numa transação. Sem nota pendente, o erro é pgx.ErrNoRows. O id vem
// preenchido também no erro, quando a nota chegou a ser lida.
func (d *Dispatcher) enfileirar(ctx context.Context) (id uuid.UUID, entregarAgora func(context.Context) bool, err error) {
	tx, err := d.db.Begin(ctx)
	if err != nil {
		return id, nil, err
	}
	// Depois do commit não faz nada. Se falhar, a conexão cai e o banco desfaz tudo.
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		destino string
		valor   *float64
		p       email.NotaTomadorParams
	)
	// O Scan de QueryRow já devolve o erro de execução (rows.Err).
	if err := tx.QueryRow(ctx, `
		SELECT n.id, n.auto_email_destino, n.numero_nfse, n.valor_servico,
		       COALESCE(n.tomador_nome, ''),
		       COALESCE((SELECT razao_social FROM empresas WHERE id = n.empresa_id), '')
		  FROM notas_fiscais n
		 WHERE n.auto_email_tomador
		   AND n.auto_email_enviado_em IS NULL
		   AND n.status = 'AUTORIZADA'
		   AND COALESCE(n.numero_nfse, '') <> ''
		   AND COALESCE(n.auto_email_destino, '') <> ''
		   AND COALESCE(n.emitida_em, n.updated_at) > now() - $1::interval
		   AND n.id <> ALL($2::uuid[])
		 ORDER BY n.updated_at
		 LIMIT 1
		   FOR UPDATE OF n SKIP LOCKED
	`, fmt.Sprintf("%d seconds", int(janela.Seconds())), d.foraDaConsulta()).Scan(&id, &destino, &p.ChaveAcesso, &valor, &p.TomadorNome, &p.PrestadorNome); err != nil {
		return id, nil, err
	}
	p.NotaID = &id
	if valor != nil {
		p.ValorServico = email.FormatBRL(*valor)
	}
	if len(p.ChaveAcesso) == 50 {
		p.ConsultaURL = "https://www.nfse.gov.br/consultapublica?chaveAcesso=" + p.ChaveAcesso
	}

	if entregarAgora, err = d.sender.EnfileirarNotaParaTomador(ctx, tx, destino, p); err != nil {
		return id, nil, err
	}
	if _, err := tx.Exec(ctx, `UPDATE notas_fiscais SET auto_email_enviado_em = now() WHERE id = $1`, id); err != nil {
		return id, nil, err
	}
	return id, entregarAgora, tx.Commit(ctx)
}

// foraDaConsulta devolve as notas adiadas que ainda não devem ser tentadas e esquece as
// que já passaram da janela de envio. Vão como texto, que passa em qualquer modo de
// consulta da conexão.
func (d *Dispatcher) foraDaConsulta() []string {
	ids := []string{}
	for id, a := range d.adiadas {
		switch agora := d.agora(); {
		case agora.Sub(a.desde) > janela:
			delete(d.adiadas, id)
		case agora.Before(a.ate):
			ids = append(ids, id.String())
		}
	}
	return ids
}

// adiar registra a falha e diz se vale seguir com as outras notas do lote. A nota
// continua sem marca no banco. Cada motivo vai uma vez para o log por nota.
func (d *Dispatcher) adiar(id uuid.UUID, err error) (seguir bool) {
	var (
		leitura pgx.ScanArgError
		banco   *pgconn.PgError
	)
	ilegivel := errors.As(err, &leitura)
	if id == uuid.Nil || !ilegivel && !errors.As(err, &banco) {
		// Consulta recusada ou conexão perdida: as outras notas falhariam igual.
		ev := d.log.Error().Err(email.ErroBanco(err))
		if id != uuid.Nil {
			ev = ev.Str("nota_id", id.String())
		}
		ev.Msg("falha ao buscar notas para envio ao tomador")
		return false
	}

	a := d.adiadas[id]
	if a == nil {
		a = &adiada{desde: d.agora()}
		d.adiadas[id] = a
	}
	a.ate = d.agora().Add(min(time.Minute<<min(a.falhas, 6), time.Hour))
	a.falhas++
	motivo, ev := leitura.FieldName, d.log.Error().Str("nota_id", id.String())
	if ilegivel {
		ev = ev.Str("coluna", leitura.FieldName)
	} else {
		motivo = email.ErroBanco(err).Error()
		ev = ev.Str("error", motivo)
	}
	if motivo != a.motivo {
		a.motivo = motivo
		ev.Msg("nota não pôde ir para a fila de e-mail — segue pendente e será tentada de novo")
	}
	return true
}
