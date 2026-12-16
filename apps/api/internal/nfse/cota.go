package nfse

import (
	"context"
	"fmt"
	"slices"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Cota do mês (#391). O limite é conferido em emissoes_mensais.total_emitidas, o mesmo
// número que o painel mostra:
//   - Trial: toda tentativa que vira nota conta, na gravação da nota;
//   - plano pago: só nota autorizada conta, na autorização. A que ainda espera a
//     Receita pode ser autorizada e por isso ocupa uma vaga até a resposta.
//
// Gravar a nota e conferir o limite acontecem com a linha do mês travada. Assim,
// pedidos simultâneos não passam do limite.

// CotaEsgotada é devolvido quando a empresa não pode emitir mais notas no mês.
type CotaEsgotada struct {
	billing.ErrPlanLimitReached
	Aguardando int // notas sem resposta da Receita que ocupam vaga
}

type cotaDoMes struct {
	trial      bool
	status     string // da assinatura no Stripe
	limite     int
	total      int
	aguardando int
}

func (c cotaDoMes) conferir() error {
	if c.total+c.aguardando < c.limite {
		return nil
	}
	return CotaEsgotada{
		ErrPlanLimitReached: billing.ErrPlanLimitReached{Limite: c.limite, Emitidas: c.total},
		Aguardando:          c.aguardando,
	}
}

// tentativaJaContou diz se uma nota já tinha contado quando foi gravada; c é o mês da
// gravação. Isso vale no Trial, menos quando ele veio do fim de uma assinatura: a nota
// é do plano pago, que só conta na autorização. Quem sai do Trial no meio do mês tem o
// contador refeito só com as autorizadas, e a que ainda espera conta depois.
func (c cotaDoMes) tentativaJaContou() bool {
	return c.trial && !slices.Contains(StatusDoFimDaAssinatura, c.status)
}

// StatusDoFimDaAssinatura são os status em que o Trial veio do fim de uma assinatura.
var StatusDoFimDaAssinatura = []string{"canceled", "unpaid", "incomplete_expired", "paused"}

// aguardaReceita é a nota (n) que a Receita ainda pode autorizar.
const aguardaReceita = `n.numero_nfse IS NULL AND (n.status = 'PROCESSANDO'
	OR (n.status = 'ERRO_TEMPORARIO' AND COALESCE(n.erro_codigo, '') IN ('', '` + ErroCodigoAguardandoReceita + `', 'STUCK')))`

// lerCota lê a linha do mês. Com travar, a linha fica presa até o fim da transação.
//
// São duas consultas de propósito: a segunda só roda com a linha já travada e, por
// isso, enxerga o plano e as notas gravados por quem estava com ela antes.
func lerCota(ctx context.Context, q billing.Consultas, linhaDoMes uuid.UUID, travar bool) (cotaDoMes, error) {
	var (
		c         cotaDoMes
		empresaID uuid.UUID
		planoID   *uuid.UUID
		nome      string
	)
	trava := ""
	if travar {
		trava = "FOR UPDATE"
	}
	err := q.QueryRow(ctx, `
		SELECT empresa_id, plano_id, COALESCE(total_emitidas, 0), COALESCE(stripe_subscription_status, '')
		FROM emissoes_mensais WHERE id = $1 `+trava, linhaDoMes).Scan(&empresaID, &planoID, &c.total, &c.status)
	if err != nil {
		return c, fmt.Errorf("ler a linha do mês: %w", err)
	}
	// As notas que aguardam são as que o DPSReconciler ainda consulta (FindParaReconciliar).
	err = q.QueryRow(ctx, `
		SELECT COALESCE(p.nome, ''), COALESCE(p.emissoes_limite, 5),
		       (SELECT COUNT(*) FROM notas_fiscais n
		        WHERE n.empresa_id = $2 AND `+aguardaReceita+`
		          AND n.created_at > NOW() - INTERVAL '7 days')
		FROM (SELECT $1::uuid AS id) escolhido LEFT JOIN planos p ON p.id = escolhido.id
	`, planoID, empresaID).Scan(&nome, &c.limite, &c.aguardando)
	if err != nil {
		return c, fmt.Errorf("ler o plano e as notas pendentes: %w", err)
	}
	c.trial = billing.IsTrialPlanName(nome)
	if c.trial {
		c.aguardando = 0 // já estão em total
	}
	return c, nil
}

// ConferirCota recusa cedo quem já está no limite, antes de gastar um número de DPS.
// Quem decide de fato é CreateNaCota.
func (r *NotaRepository) ConferirCota(ctx context.Context, linhaDoMes uuid.UUID) error {
	c, err := lerCota(ctx, r.db.Pool(), linhaDoMes, false)
	if err != nil {
		return err
	}
	return c.conferir()
}

// CreateNaCota grava a nota se ela couber no limite do mês; senão, devolve
// CotaEsgotada. Com semLimite a nota entra sempre, e no Trial continua contando.
func (r *NotaRepository) CreateNaCota(ctx context.Context, in CreateNotaInput, linhaDoMes uuid.UUID, semLimite bool) (*Nota, error) {
	var id uuid.UUID
	err := pgx.BeginFunc(ctx, r.db.Pool(), func(tx pgx.Tx) error {
		c, err := lerCota(ctx, tx, linhaDoMes, true)
		if err != nil {
			return err
		}
		if !semLimite {
			if err := c.conferir(); err != nil {
				return err
			}
		}
		if id, err = inserirNota(ctx, tx, in); err != nil {
			return err
		}
		if !c.trial {
			return nil
		}
		_, err = contarNota(ctx, tx, linhaDoMes)
		return err
	})
	if err != nil {
		return nil, err
	}
	return r.carregarCriada(ctx, id, in)
}

// Autorizacao é o resultado de AutorizarNaCota.
type Autorizacao struct {
	Mudou  bool // false quando a nota já tinha sido finalizada por outro caminho
	Contou bool // a nota gastou uma vaga agora
	Total  int  // notas contadas no mês, se Contou
}

// AutorizarNaCota marca a nota como AUTORIZADA e a conta no mês corrente, se ela ainda
// não contou. As duas coisas valem juntas ou nenhuma vale.
func (r *NotaRepository) AutorizarNaCota(ctx context.Context, notaID uuid.UUID, numeroNFSe, codVerificacao, xmlRetorno string) (Autorizacao, error) {
	var a Autorizacao
	err := pgx.BeginFunc(ctx, r.db.Pool(), func(tx pgx.Tx) error {
		a = Autorizacao{}
		tag, err := tx.Exec(ctx, autorizarSQL, numeroNFSe, codVerificacao, xmlRetorno, notaID)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		a.Mudou = true

		// A nota pode ter sido gravada no mês anterior, com outro plano.
		var (
			empresaID       uuid.UUID
			linhaDaGravacao *uuid.UUID
		)
		err = tx.QueryRow(ctx, `
			SELECT n.empresa_id, gravacao.id
			FROM notas_fiscais n
			LEFT JOIN emissoes_mensais gravacao ON gravacao.empresa_id = n.empresa_id
			 AND gravacao.competencia = to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM')
			WHERE n.id = $1
		`, notaID).Scan(&empresaID, &linhaDaGravacao)
		if err != nil {
			return fmt.Errorf("ler o mês da nota: %w", err)
		}
		// A autorização pode chegar antes da primeira emissão e da renovação do mês.
		mes, err := billing.LinhaDoMes(ctx, tx, empresaID)
		if err != nil {
			return fmt.Errorf("linha do mês: %w", err)
		}
		if linhaDaGravacao == nil {
			linhaDaGravacao = &mes.ID
		}
		c, err := lerCota(ctx, tx, *linhaDaGravacao, true)
		if err != nil || c.tentativaJaContou() {
			return err
		}
		a.Contou = true
		a.Total, err = contarNota(ctx, tx, mes.ID)
		return err
	})
	if err != nil {
		return Autorizacao{}, err
	}
	return a, nil
}

func contarNota(ctx context.Context, tx pgx.Tx, linhaDoMes uuid.UUID) (total int, err error) {
	err = tx.QueryRow(ctx, `
		UPDATE emissoes_mensais SET total_emitidas = COALESCE(total_emitidas, 0) + 1 WHERE id = $1
		RETURNING total_emitidas
	`, linhaDoMes).Scan(&total)
	if err != nil {
		return 0, fmt.Errorf("contar a nota no mês: %w", err)
	}
	return total, nil
}

// ContarPendentes soma ao mês as notas dele que ainda esperam a Receita. É para a linha
// que está virando Trial sem vir do fim de uma assinatura: dali em diante a autorização
// trata toda nota do mês como já contada (tentativaJaContou). Se elas já contaram, não
// muda nada. A linha fica travada até o fim da transação.
func ContarPendentes(ctx context.Context, tx pgx.Tx, linhaDoMes uuid.UUID) error {
	c, err := lerCota(ctx, tx, linhaDoMes, true)
	if err != nil || c.tentativaJaContou() {
		return err
	}
	_, err = tx.Exec(ctx, `
		UPDATE emissoes_mensais em SET total_emitidas = COALESCE(em.total_emitidas, 0) + (
			SELECT COUNT(*) FROM notas_fiscais n
			WHERE n.empresa_id = em.empresa_id
			  AND to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM') = em.competencia
			  AND `+aguardaReceita+`)
		WHERE em.id = $1
	`, linhaDoMes)
	if err != nil {
		return fmt.Errorf("contar as notas pendentes do mês: %w", err)
	}
	return nil
}
