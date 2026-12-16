package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/config"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/rs/zerolog/log"
	stripelib "github.com/stripe/stripe-go/v81"
	"github.com/stripe/stripe-go/v81/webhook"
)

// StripeWebhookHandler handles POST /v1/webhooks/stripe.
type StripeWebhookHandler struct {
	secret     string
	db         *supabase.Client
	billingGrd *billing.Guard // optional — invalidates subscription cache on events
	emailSvc   *email.Service // optional — sends transactional emails
	siteURL    string         // endereço do site, para os links dos e-mails

	// Uma assinatura por vez: o estado é lido no Stripe e gravado em seguida, e dois
	// eventos juntos poderiam gravar o estado velho por último. Vale para uma réplica
	// da API; com mais de uma, trocar por trava no banco.
	assinaturas sync.Mutex
}

// NewStripeWebhookHandler creates a handler that validates Stripe events
// using the given webhook signing secret.
func NewStripeWebhookHandler(secret string, db *supabase.Client) *StripeWebhookHandler {
	return &StripeWebhookHandler{secret: secret, db: db, siteURL: config.DefaultSiteURL}
}

// WithBillingGuard sets the BillingGuard so the webhook handler can invalidate
// the Stripe subscription-status cache whenever a subscription event fires.
// This ensures NFSe requests always see fresh subscription state within one
// request cycle after a Stripe event arrives.
func (h *StripeWebhookHandler) WithBillingGuard(g *billing.Guard) *StripeWebhookHandler {
	h.billingGrd = g
	return h
}

// WithEmailService attaches an email.Service so transactional emails are sent
// on billing events (e.g. invoice.payment_failed).
func (h *StripeWebhookHandler) WithEmailService(svc *email.Service) *StripeWebhookHandler {
	h.emailSvc = svc
	return h
}

// WithSiteURL define o endereço do site usado nos links dos e-mails.
func (h *StripeWebhookHandler) WithSiteURL(siteURL string) *StripeWebhookHandler {
	h.siteURL = siteURL
	return h
}

// Handle validates the Stripe signature, deduplicates the event,
// and dispatches to the appropriate processor.
func (h *StripeWebhookHandler) Handle(c *fiber.Ctx) error {
	payload := c.Body()
	sig := c.Get("Stripe-Signature")

	// A conta Stripe envia eventos na versão padrão dela (2026-03-25.dahlia) e o
	// stripe-go v81 espera o train "acacia". Com ConstructEvent puro TODO evento
	// era recusado como "invalid signature" (400) — nenhum webhook foi processado
	// em produção até 2026-11-03. A assinatura continua sendo validada; os campos
	// lidos pelos handlers abaixo existem nas duas versões (ver
	// invoiceSubscriptionID para a única mudança de formato que nos afeta).
	event, err := webhook.ConstructEventWithOptions(payload, sig, h.secret, webhook.ConstructEventOptions{
		IgnoreAPIVersionMismatch: true,
	})
	if err != nil {
		log.Ctx(c.Context()).Warn().Err(err).Msg("stripe webhook signature invalid")
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error": "invalid signature",
		})
	}

	ctx := c.Context()

	// Idempotency: skip already-processed events.
	if processed, _ := h.isProcessed(ctx, event.ID); processed {
		return c.SendStatus(fiber.StatusOK)
	}

	var processingErr error
	switch event.Type {
	case "checkout.session.completed":
		processingErr = h.handleCheckoutCompleted(ctx, event)
	case "customer.subscription.created",
		"customer.subscription.updated",
		"customer.subscription.deleted":
		processingErr = h.handleSubscription(ctx, event)
	case "invoice.paid":
		processingErr = h.handleInvoicePaid(ctx, event)
	case "invoice.payment_failed":
		processingErr = h.handleInvoicePaymentFailed(ctx, event)
	case "price.updated", "price.deleted":
		// #238 — Detecta mudanças externas (admin editou direto no Dashboard)
		// e sincroniza nosso banco. Nãoreverte o estado, só reflete.
		processingErr = h.handlePriceExternal(ctx, event)
	case "product.updated":
		processingErr = h.handleProductExternal(ctx, event)
	default:
		// Acknowledge unhandled events — Stripe will not retry.
	}

	if processingErr != nil {
		log.Ctx(ctx).Error().Err(processingErr).
			Str("event_id", event.ID).Str("type", string(event.Type)).
			Msg("stripe webhook processing failed")
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "processing error"})
	}

	_ = h.markProcessed(ctx, event.ID, string(event.Type))
	return c.SendStatus(fiber.StatusOK)
}

// handleSubscription trata criação, mudança e fim de assinatura.
func (h *StripeWebhookHandler) handleSubscription(ctx context.Context, event stripelib.Event) error {
	var v struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(event.Data.Raw, &v); err != nil {
		return err
	}
	_, err := h.sincronizarAssinatura(ctx, v.ID)
	return err
}

// estaEmTrial informa se a linha do mês ainda está no Trial, ou sem plano, que a emissão
// trata como Trial. Vale o plano da linha, e não trial_me: é por ele que a emissão decide
// se a tentativa conta. A linha fica presa até o fim da transação.
func estaEmTrial(ctx context.Context, tx pgx.Tx, empresaID uuid.UUID) (bool, error) {
	var plano string
	err := tx.QueryRow(ctx, `
		SELECT COALESCE(p.nome, '')
		FROM emissoes_mensais em LEFT JOIN planos p ON p.id = em.plano_id
		WHERE em.empresa_id = $1
		  AND em.competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
		FOR UPDATE OF em
	`, empresaID).Scan(&plano)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("ler o plano do mês: %w", err)
	}
	return billing.IsTrialPlanName(plano), nil
}

// recalcularCotaAposUpgrade (#257): no trial toda tentativa consome cota
// (rejeitada, erro, processando); no plano pago só nota autorizada conta.
// Ao sair do trial para um plano pago, o contador do mês passa a refletir só
// as notas autorizadas — as tentativas do trial não podem comer a cota paga.
// Só diminui o contador, nunca aumenta. Quem continua no trial fica como está.
// A nota que já contou num mês anterior, quando foi gravada no Trial, não conta de
// novo aqui: é a mesma regra da autorização (tentativaJaContou, em nfse).
func recalcularCotaAposUpgrade(ctx context.Context, tx pgx.Tx, empresaID, planoID uuid.UUID) error {
	var nome string
	err := tx.QueryRow(ctx, `SELECT nome FROM planos WHERE id = $1`, planoID).Scan(&nome)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("ler o nome do plano: %w", err)
	}
	if billing.IsTrialPlanName(nome) {
		return nil
	}
	var antes, depois int
	err = tx.QueryRow(ctx, `
		WITH autorizadas AS (
			SELECT count(*)::int AS n FROM notas_fiscais nf
			WHERE (nf.empresa_id = $1 OR nf.mei_id = $1)
			  AND nf.status IN ('AUTORIZADA', 'CANCELADA')
			  AND to_char(COALESCE(nf.emitida_em, nf.created_at) AT TIME ZONE 'UTC', 'YYYY-MM')
			      = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
			  AND NOT EXISTS (
				SELECT 1 FROM emissoes_mensais gravacao LEFT JOIN planos p ON p.id = gravacao.plano_id
				WHERE gravacao.empresa_id = $1
				  AND gravacao.competencia = to_char(nf.created_at AT TIME ZONE 'UTC', 'YYYY-MM')
				  AND gravacao.competencia < to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
				  AND COALESCE(p.nome, 'Trial') ILIKE 'Trial%'
				  AND COALESCE(gravacao.stripe_subscription_status, '') <> ALL($2)
			  )
		), antes AS (
			SELECT id, total_emitidas FROM emissoes_mensais
			WHERE empresa_id = $1 AND competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
			FOR UPDATE
		)
		UPDATE emissoes_mensais em
		   SET total_emitidas = LEAST(antes.total_emitidas, (SELECT n FROM autorizadas))
		  FROM antes
		 WHERE em.id = antes.id
		RETURNING antes.total_emitidas, em.total_emitidas
	`, empresaID, nfse.StatusDoFimDaAssinatura).Scan(&antes, &depois)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("recalcular a cota do mês: %w", err)
	}
	if antes != depois {
		log.Ctx(ctx).Info().Str("empresa_id", empresaID.String()).Int("antes", antes).Int("depois", depois).
			Msg("cota do mês recalculada após sair do trial (tentativas do trial não contam no plano pago)")
	}
	return nil
}

// handleCheckoutCompleted fires when a Stripe Checkout Session completes.
// It persists stripe_customer_id on the owner row (meis OR empresas) so
// future portal/checkout calls reuse the same customer instead of creating
// duplicates in Stripe.
func (h *StripeWebhookHandler) handleCheckoutCompleted(ctx context.Context, event stripelib.Event) error {
	var session stripelib.CheckoutSession
	if err := json.Unmarshal(event.Data.Raw, &session); err != nil {
		return err
	}
	if session.Customer == nil {
		return nil
	}
	customerID := session.Customer.ID

	// Prefer empresa_id (new ME/EPP path); fallback to mei_id.
	if empresaIDStr, ok := session.Metadata["empresa_id"]; ok && empresaIDStr != "" {
		empresaID, err := uuid.Parse(empresaIDStr)
		if err != nil {
			return fmt.Errorf("invalid empresa_id in checkout metadata: %w", err)
		}
		_, err = h.db.Pool().Exec(ctx, `
			UPDATE empresas
			SET stripe_customer_id = $1, updated_at = NOW()
			WHERE id = $2
		`, customerID, empresaID)
		return err
	}

	if meiIDStr, ok := session.Metadata["mei_id"]; ok && meiIDStr != "" {
		meiID, err := uuid.Parse(meiIDStr)
		if err != nil {
			return fmt.Errorf("invalid mei_id in checkout metadata: %w", err)
		}
		_, err = h.db.Pool().Exec(ctx, `
			UPDATE meis
			SET stripe_customer_id = $1, updated_at = NOW()
			WHERE id = $2
		`, customerID, meiID)
		return err
	}

	log.Ctx(ctx).Warn().Str("session_id", session.ID).
		Msg("checkout.session.completed: missing both mei_id and empresa_id metadata")
	return nil
}

// handleInvoicePaid atualiza a assinatura quando uma fatura é paga (primeiro
// pagamento e renovações).
func (h *StripeWebhookHandler) handleInvoicePaid(ctx context.Context, event stripelib.Event) error {
	inv, err := parseInvoiceEvent(event.Data.Raw)
	if err != nil {
		return err
	}
	if inv.SubscriptionID == "" {
		return nil
	}
	_, err = h.sincronizarAssinatura(ctx, inv.SubscriptionID)
	return err
}

// invoiceEvent é o recorte da invoice que os handlers usam.
type invoiceEvent struct {
	SubscriptionID string
	AmountDue      int64
}

// parseInvoiceEvent lê a assinatura da invoice nos dois formatos da API:
//   - até 2025-02-24.acacia: campo "subscription" (string ou objeto expandido)
//   - a partir de 2025-03-31.basil (inclui dahlia, versão da conta):
//     "parent.subscription_details.subscription"
//
// stripelib.Invoice (v81) só conhece o formato antigo — no dahlia
// inv.Subscription vinha sempre nil e invoice.paid/payment_failed viravam no-op.
func parseInvoiceEvent(raw []byte) (invoiceEvent, error) {
	var v struct {
		Subscription json.RawMessage `json:"subscription"`
		AmountDue    int64           `json:"amount_due"`
		Parent       *struct {
			SubscriptionDetails *struct {
				Subscription json.RawMessage `json:"subscription"`
			} `json:"subscription_details"`
		} `json:"parent"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return invoiceEvent{}, err
	}
	out := invoiceEvent{AmountDue: v.AmountDue, SubscriptionID: expandableID(v.Subscription)}
	if out.SubscriptionID == "" && v.Parent != nil && v.Parent.SubscriptionDetails != nil {
		out.SubscriptionID = expandableID(v.Parent.SubscriptionDetails.Subscription)
	}
	return out, nil
}

// expandableID aceita um campo expansível do Stripe: "sub_123", {"id":"sub_123"} ou null.
func expandableID(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var o struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &o); err == nil {
		return o.ID
	}
	return ""
}

// handleInvoicePaymentFailed atualiza a assinatura e avisa a empresa por e-mail. O
// aviso só sai quando a fatura é da assinatura atual e o pagamento continua pendente:
// num evento atrasado, o Stripe pode já ter recebido.
func (h *StripeWebhookHandler) handleInvoicePaymentFailed(ctx context.Context, event stripelib.Event) error {
	inv, err := parseInvoiceEvent(event.Data.Raw)
	if err != nil {
		return err
	}
	if inv.SubscriptionID == "" {
		return nil
	}
	sub, err := h.sincronizarAssinatura(ctx, inv.SubscriptionID)
	if err != nil {
		return err
	}
	if sub == nil || !billing.AssinaturaEmAtraso(sub.Status) {
		return nil
	}

	// O aviso sai em segundo plano: e-mail fora do ar não pode fazer o Stripe reenviar o evento.
	if h.emailSvc != nil {
		go func(baseCtx context.Context) { //nolint:contextcheck
			ctx2, cancel := context.WithTimeout(baseCtx, 10*time.Second)
			defer cancel()
			h.avisarPagamentoRecusado(ctx2, inv)
		}(context.WithoutCancel(ctx))
	}

	return nil
}

// avisarPagamentoRecusado manda o e-mail para a empresa dona da assinatura. O
// botão leva à página de plano do painel: o endereço do portal do Stripe só vale
// por alguns minutos e não serve para e-mail.
func (h *StripeWebhookHandler) avisarPagamentoRecusado(ctx context.Context, inv invoiceEvent) {
	var para, planoNome string
	p := email.PagamentoFalhouParams{
		ValorBRL:  email.FormatBRL(float64(inv.AmountDue) / 100), // o Stripe manda centavos
		PainelURL: h.siteURL + "/billing",
	}
	err := h.db.Pool().QueryRow(ctx, `
		SELECT e.email, e.razao_social, e.cnpj, COALESCE(p.nome, ''),
		       EXISTS (SELECT 1 FROM empresas o WHERE o.user_id = e.user_id AND o.id <> e.id)
		FROM emissoes_mensais em
		JOIN empresas e ON e.id = em.empresa_id
		LEFT JOIN planos p ON p.id = em.plano_id
		WHERE em.stripe_subscription_id = $1
		ORDER BY em.competencia DESC
		LIMIT 1
	`, inv.SubscriptionID).Scan(&para, &p.RazaoSocial, &p.CNPJ, &planoNome, &p.VariasEmpresas)
	if err != nil {
		log.Ctx(ctx).Warn().Err(err).Str("sub_id", inv.SubscriptionID).
			Msg("stripe webhook: could not fetch owner for payment-failed email")
		return
	}
	// Trial não é cobrado: se aparece aqui, o plano da assinatura não foi gravado.
	if !billing.IsTrialPlanName(planoNome) {
		p.PlanoNome = planoNome
	}
	if err := h.emailSvc.SendPagamentoFalhou(ctx, para, p); err != nil {
		log.Ctx(ctx).Warn().Err(err).Msg("email pagamento-falhou falhou")
	}
}

func (h *StripeWebhookHandler) isProcessed(ctx context.Context, eventID string) (bool, error) {
	row := h.db.Pool().QueryRow(ctx, `
		SELECT 1 FROM stripe_events WHERE stripe_event_id = $1
	`, eventID)
	var v int
	if err := row.Scan(&v); err != nil {
		return false, nil
	}
	return true, nil
}

func (h *StripeWebhookHandler) markProcessed(ctx context.Context, eventID, tipo string) error {
	_, err := h.db.Pool().Exec(ctx, `
		INSERT INTO stripe_events (stripe_event_id, tipo)
		VALUES ($1, $2)
		ON CONFLICT (stripe_event_id) DO NOTHING
	`, eventID, tipo)
	return err
}

// handlePriceExternal sincroniza nosso banco quando admin edita preço direto
// no Stripe Dashboard. #238.
//
// Eventos:
//   - price.updated  → atualiza unit_amount + active no plano vinculado.
//   - price.deleted  → marca plano.ativo=false.
//
// Match via planos.stripe_price_id = price.ID. Se não bate, ignora (price
// pode ser de outro produto fora do nosso catálogo).
func (h *StripeWebhookHandler) handlePriceExternal(ctx context.Context, event stripelib.Event) error {
	var price stripelib.Price
	if err := json.Unmarshal(event.Data.Raw, &price); err != nil {
		return err
	}
	if price.ID == "" {
		return nil
	}

	// Tenta achar plano pelo stripe_price_id.
	var planoID uuid.UUID
	var oldAmount int64
	err := h.db.Pool().QueryRow(ctx, `
		SELECT id, COALESCE((preco_mensal_brl * 100)::bigint, 0)
		FROM planos
		WHERE stripe_price_id = $1
		LIMIT 1
	`, price.ID).Scan(&planoID, &oldAmount)
	if err != nil {
		log.Ctx(ctx).Debug().Str("price_id", price.ID).Str("event", string(event.Type)).
			Msg("price external — no matching plano, ignoring")
		return nil
	}

	if event.Type == "price.deleted" {
		_, err := h.db.Pool().Exec(ctx, `
			UPDATE planos SET ativo = false, updated_at = NOW() WHERE id = $1
		`, planoID)
		if err == nil {
			h.logPlanoChange(ctx, planoID, "ativo", "true", "false", "none", price.ID, "external: price.deleted")
		}
		return err
	}

	// price.updated → sincroniza unit_amount + active.
	newAmount := price.UnitAmount
	newActive := price.Active

	if newAmount != oldAmount {
		_, err := h.db.Pool().Exec(ctx, `
			UPDATE planos
			SET preco_mensal_brl = $1::numeric / 100, ativo = $2, updated_at = NOW(),
			    stripe_sync_at = NOW(), stripe_sync_error = NULL
			WHERE id = $3
		`, newAmount, newActive, planoID)
		if err != nil {
			return err
		}
		h.logPlanoChange(ctx, planoID, "preco_mensal_brl",
			fmt.Sprintf("%.2f", float64(oldAmount)/100),
			fmt.Sprintf("%.2f", float64(newAmount)/100),
			"none", price.ID, "external: price.updated")
	}
	return nil
}

// handleProductExternal sincroniza nome/description do produto Stripe.
func (h *StripeWebhookHandler) handleProductExternal(ctx context.Context, event stripelib.Event) error {
	var product stripelib.Product
	if err := json.Unmarshal(event.Data.Raw, &product); err != nil {
		return err
	}
	if product.ID == "" {
		return nil
	}

	var planoID uuid.UUID
	var oldNome, oldDesc string
	err := h.db.Pool().QueryRow(ctx, `
		SELECT id, nome, COALESCE(descricao_curta, '')
		FROM planos WHERE stripe_product_id = $1 LIMIT 1
	`, product.ID).Scan(&planoID, &oldNome, &oldDesc)
	if err != nil {
		return nil // produto não vinculado
	}

	newNome := product.Name
	newDesc := product.Description

	if newNome != oldNome || newDesc != oldDesc {
		_, err := h.db.Pool().Exec(ctx, `
			UPDATE planos
			SET nome = $1, descricao_curta = NULLIF($2, ''),
			    updated_at = NOW(),
			    stripe_sync_at = NOW(), stripe_sync_error = NULL
			WHERE id = $3
		`, newNome, newDesc, planoID)
		if err != nil {
			return err
		}
		if newNome != oldNome {
			h.logPlanoChange(ctx, planoID, "nome", oldNome, newNome, "none", product.ID, "external: product.updated")
		}
		if newDesc != oldDesc {
			h.logPlanoChange(ctx, planoID, "descricao_curta", oldDesc, newDesc, "none", product.ID, "external: product.updated")
		}
	}
	return nil
}

// logPlanoChange grava em planos_history. Falha não-fatal.
func (h *StripeWebhookHandler) logPlanoChange(
	ctx context.Context,
	planoID uuid.UUID,
	campo, valorAntigo, valorNovo, stripeAction, stripeRef, notes string,
) {
	_, err := h.db.Pool().Exec(ctx, `
		INSERT INTO planos_history (plano_id, campo, valor_antigo, valor_novo, stripe_action, stripe_ref, notes)
		VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), $7)
	`, planoID, campo, valorAntigo, valorNovo, stripeAction, stripeRef, notes)
	if err != nil {
		log.Ctx(ctx).Warn().Err(err).Str("plano_id", planoID.String()).
			Msg("planos_history insert failed")
	}
}
