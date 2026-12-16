package billing

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	stripelib "github.com/stripe/stripe-go/v81"
	"github.com/stripe/stripe-go/v81/subscription"
)

// prazoStripe limita cada consulta de assinatura ao Stripe.
const prazoStripe = 10 * time.Second

// AssinaturaCobra diz se a assinatura ainda gera cobrança. `incomplete` fica de fora:
// o primeiro pagamento não foi concluído e ela expira sozinha.
func AssinaturaCobra(status stripelib.SubscriptionStatus) bool {
	switch status {
	case stripelib.SubscriptionStatusActive, stripelib.SubscriptionStatusTrialing,
		stripelib.SubscriptionStatusPastDue, stripelib.SubscriptionStatusUnpaid,
		stripelib.SubscriptionStatusPaused:
		return true
	}
	return false
}

// AssinaturaEmAtraso diz se há cobrança recusada esperando pagamento.
func AssinaturaEmAtraso(status stripelib.SubscriptionStatus) bool {
	return status == stripelib.SubscriptionStatusPastDue || status == stripelib.SubscriptionStatusUnpaid
}

// assinaturaEncerrada diz se a assinatura acabou e não volta mais.
func assinaturaEncerrada(status stripelib.SubscriptionStatus) bool {
	return status == stripelib.SubscriptionStatusCanceled || status == stripelib.SubscriptionStatusIncompleteExpired
}

// BuscarAssinatura lê no Stripe como a assinatura está agora.
func BuscarAssinatura(ctx context.Context, id string) (*stripelib.Subscription, error) {
	ctx, cancelar := context.WithTimeout(ctx, prazoStripe)
	defer cancelar()
	return subscription.Get(id, &stripelib.SubscriptionParams{Params: stripelib.Params{Context: ctx}})
}

// AssinaturaNaoExiste diz se o erro é a resposta do Stripe de que não conhece a assinatura.
func AssinaturaNaoExiste(err error) bool {
	var e *stripelib.Error
	return errors.As(err, &e) && e.Code == stripelib.ErrorCodeResourceMissing
}

// DonoDaAssinatura devolve o id da empresa gravado pelo checkout, ou "". ME e EPP
// vão em empresa_id; o MEI vai em mei_id, que é o mesmo id da empresa dele.
func DonoDaAssinatura(sub *stripelib.Subscription) string {
	if id := sub.Metadata["empresa_id"]; id != "" {
		return id
	}
	return sub.Metadata["mei_id"]
}

// AssinaturaAtual é a última assinatura gravada para a empresa.
type AssinaturaAtual struct {
	ID        string // vazio: a empresa nunca assinou
	Status    stripelib.SubscriptionStatus
	PlanoPago uuid.UUID // zero: nenhum plano, ou o Trial
}

// Encerrada diz se a assinatura atual já acabou.
func (a AssinaturaAtual) Encerrada() bool { return assinaturaEncerrada(a.Status) }

// FindAssinaturaAtual olha todos os meses: a linha do mês novo pode ter nascido sem
// os dados da assinatura.
func (r *Repository) FindAssinaturaAtual(ctx context.Context, empresaID uuid.UUID) (AssinaturaAtual, error) {
	var a AssinaturaAtual
	var plano *uuid.UUID
	err := r.db.Pool().QueryRow(ctx, `
		SELECT em.stripe_subscription_id, COALESCE(em.stripe_subscription_status, ''),
		       CASE WHEN p.nome NOT ILIKE 'Trial%' THEN p.id END
		FROM emissoes_mensais em
		LEFT JOIN planos p ON p.id = em.plano_id
		WHERE em.empresa_id = $1 AND em.stripe_subscription_id <> ''
		ORDER BY em.competencia DESC
		LIMIT 1
	`, empresaID).Scan(&a.ID, &a.Status, &plano)
	if errors.Is(err, pgx.ErrNoRows) {
		return AssinaturaAtual{}, nil
	}
	if err != nil {
		return AssinaturaAtual{}, fmt.Errorf("FindAssinaturaAtual: %w", err)
	}
	if plano != nil {
		a.PlanoPago = *plano
	}
	return a, nil
}

// FindAssinaturaQueCobra procura no Stripe uma assinatura da empresa que ainda gera
// cobrança. nil, sem erro, quer dizer que não há nenhuma. Qualquer falha volta como
// erro, para quem chama não confundir "não sei" com "não tem".
func (r *Repository) FindAssinaturaQueCobra(ctx context.Context, empresaID uuid.UUID) (*stripelib.Subscription, error) {
	atual, err := r.FindAssinaturaAtual(ctx, empresaID)
	if err != nil {
		return nil, err
	}
	var gravadas []string
	if atual.ID != "" && !atual.Encerrada() {
		gravadas = []string{atual.ID}
	}
	return r.procurarAssinatura(ctx, empresaID, gravadas, AssinaturaCobra)
}

// FindAssinaturaEmAberto é a FindAssinaturaQueCobra que também acha a que espera o
// primeiro pagamento. Confere todas as gravadas sem fim, e não só a atual: qualquer uma
// que volte a ter cobrança muda o plano da empresa.
func (r *Repository) FindAssinaturaEmAberto(ctx context.Context, empresaID uuid.UUID) (*stripelib.Subscription, error) {
	var gravadas []string
	err := r.db.Pool().QueryRow(ctx, `
		SELECT COALESCE(array_agg(ultima.id), '{}') FROM (
			SELECT DISTINCT ON (stripe_subscription_id)
			       stripe_subscription_id AS id, COALESCE(stripe_subscription_status, '') AS status
			FROM emissoes_mensais
			WHERE empresa_id = $1 AND stripe_subscription_id <> ''
			ORDER BY stripe_subscription_id, competencia DESC
		) ultima
		WHERE ultima.status NOT IN ('canceled', 'incomplete_expired')
	`, empresaID).Scan(&gravadas)
	if err != nil {
		return nil, fmt.Errorf("FindAssinaturaEmAberto: %w", err)
	}
	return r.procurarAssinatura(ctx, empresaID, gravadas, func(status stripelib.SubscriptionStatus) bool {
		return !assinaturaEncerrada(status)
	})
}

// procurarAssinatura procura no Stripe uma assinatura da empresa com o status que serve:
// nos clientes dela e entre as gravadas, pelo id.
//
// Quem passou de MEI para ME pode ter um cliente do Stripe em cada tabela, então os
// dois contam. Se houver mais de uma assinatura, prefere a que não tem data para acabar.
func (r *Repository) procurarAssinatura(
	ctx context.Context, empresaID uuid.UUID, gravadas []string, serve func(stripelib.SubscriptionStatus) bool,
) (*stripelib.Subscription, error) {
	var doMEI, daEmpresa string
	err := r.db.Pool().QueryRow(ctx, `
		SELECT COALESCE((SELECT stripe_customer_id FROM meis     WHERE id = $1), ''),
		       COALESCE((SELECT stripe_customer_id FROM empresas WHERE id = $1), '')
	`, empresaID).Scan(&doMEI, &daEmpresa)
	if err != nil {
		return nil, fmt.Errorf("ler os clientes do Stripe: %w", err)
	}

	var achada *stripelib.Subscription
	vistas := map[string]bool{}
	conferir := func(sub *stripelib.Subscription) {
		vistas[sub.ID] = true
		dono := DonoDaAssinatura(sub)
		if dono != "" && !strings.EqualFold(dono, empresaID.String()) {
			return // o cliente do Stripe também tem assinatura de outra empresa
		}
		if serve(sub.Status) && (achada == nil || achada.CancelAt != 0) {
			achada = sub
		}
	}

	if daEmpresa == doMEI {
		daEmpresa = ""
	}
	for _, cliente := range []string{doMEI, daEmpresa} {
		if cliente == "" {
			continue
		}
		if err := listarAssinaturas(ctx, cliente, conferir); err != nil {
			return nil, fmt.Errorf("listar assinaturas no Stripe: %w", err)
		}
	}
	for _, id := range gravadas {
		if vistas[id] {
			continue
		}
		sub, err := BuscarAssinatura(ctx, id)
		if AssinaturaNaoExiste(err) {
			continue // o Stripe não cobra o que não conhece
		}
		if err != nil {
			return nil, fmt.Errorf("buscar assinatura no Stripe: %w", err)
		}
		conferir(sub)
	}
	return achada, nil
}

// listarAssinaturas passa por todas as assinaturas não canceladas do cliente.
func listarAssinaturas(ctx context.Context, cliente string, cada func(*stripelib.Subscription)) error {
	ctx, cancelar := context.WithTimeout(ctx, prazoStripe)
	defer cancelar()
	params := &stripelib.SubscriptionListParams{Customer: stripelib.String(cliente)}
	params.Context = ctx
	params.Limit = stripelib.Int64(100)
	lista := subscription.List(params)
	for lista.Next() {
		cada(lista.Subscription())
	}
	return lista.Err()
}
