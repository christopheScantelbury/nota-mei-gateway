package billing

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// SituacaoAssinatura diz se a empresa pode emitir nota.
type SituacaoAssinatura struct {
	Status    string // status do Stripe; vazio: sem assinatura (Trial ou cortesia)
	Bloqueada bool
}

// ConferirAssinatura é a regra da assinatura. Vale para todo caminho que emite nota:
// emissão, substituição e nota automática.
//
// Lê o status do cache e, sem cache, da linha mais recente da empresa até o mês atual.
// Só consulta: não cria a linha do mês nem mexe no contador. guard nil = sem cache.
func (r *Repository) ConferirAssinatura(ctx context.Context, guard *Guard, empresaID uuid.UUID) (SituacaoAssinatura, error) {
	status, emCache := guard.GetCachedSubscriptionStatus(ctx, empresaID)
	if !emCache {
		err := r.db.Pool().QueryRow(ctx, `
			SELECT COALESCE(stripe_subscription_status, '')
			FROM emissoes_mensais
			WHERE empresa_id = $1
			  AND competencia <= to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
			ORDER BY competencia DESC
			LIMIT 1
		`, empresaID).Scan(&status)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return SituacaoAssinatura{}, fmt.Errorf("ConferirAssinatura: %w", err)
		}
		_ = guard.CacheSubscriptionStatus(ctx, empresaID, status) // sem cache, lê do banco na próxima
	}
	return SituacaoAssinatura{Status: status, Bloqueada: BlockedSubscriptionStatuses[status]}, nil
}
