package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/config"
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

// handleSubscription updates the emissoes_mensais row with Stripe subscription
// data — INCLUDING the new plano_id when the user upgrades/downgrades.
//
// Reads from sub.Metadata (set by the checkout endpoint):
//   - mei_id      → MEI legacy owner (also used as empresa_id under ARCH-03)
//   - empresa_id  → ME/EPP empresa owner
//   - plano_id    → uuid of the plan the user is moving to (preferred)
//
// Fallback: when plano_id metadata is missing, we resolve it by looking up
// planos.stripe_price_id against the first subscription item's price.id.
//
// Side effects:
//   - UPDATE emissoes_mensais SET plano_id, stripe_subscription_id/status
//   - UPDATE empresas SET trial_me=false (if owner is ME/EPP)
//   - Invalidate BillingGuard cache (MEI or empresa scope)
func (h *StripeWebhookHandler) handleSubscription(ctx context.Context, event stripelib.Event) error {
	var sub stripelib.Subscription
	if err := json.Unmarshal(event.Data.Raw, &sub); err != nil {
		return err
	}

	// Resolve owner: empresa_id wins over mei_id (ME/EPP path).
	meiIDStr := sub.Metadata["mei_id"]
	empresaIDStr := sub.Metadata["empresa_id"]
	if meiIDStr == "" && empresaIDStr == "" {
		log.Ctx(ctx).Warn().Str("sub_id", sub.ID).
			Msg("subscription missing mei_id/empresa_id metadata — cannot update plan")
		return nil
	}

	// Resolve plano_id: metadata first, then via stripe_price_id of the sub item.
	planoID, _ := uuid.Parse(sub.Metadata["plano_id"]) // zero UUID if missing/invalid
	if planoID == uuid.Nil && len(sub.Items.Data) > 0 && sub.Items.Data[0].Price != nil {
		priceID := sub.Items.Data[0].Price.ID
		var pid uuid.UUID
		row := h.db.Pool().QueryRow(ctx, `
			SELECT id FROM planos WHERE stripe_price_id = $1 AND ativo = true LIMIT 1
		`, priceID)
		if err := row.Scan(&pid); err == nil {
			planoID = pid
		} else {
			log.Ctx(ctx).Warn().Str("sub_id", sub.ID).Str("price_id", priceID).
				Msg("subscription: cannot resolve plano_id from stripe_price_id")
		}
	}

	// Downgrade pra Trial quando subscription é cancelada (user cancelou pelo
	// Stripe Customer Portal ou Stripe expirou subscription com falha de
	// pagamento). Resolve o Trial pelo tipo da empresa.
	if string(sub.Status) == "canceled" {
		tipoEmpresa := "MEI"
		if empresaIDStr != "" {
			var t string
			if err := h.db.Pool().QueryRow(ctx, `
				SELECT tipo FROM empresas WHERE id = $1
			`, empresaIDStr).Scan(&t); err == nil && t != "" {
				tipoEmpresa = t
			}
		}
		var trialID uuid.UUID
		err := h.db.Pool().QueryRow(ctx, `
			SELECT id FROM planos
			WHERE nome ILIKE 'Trial%'
			  AND ativo = true
			  AND (tipo_empresa = $1 OR tipo_empresa = 'ALL')
			ORDER BY emissoes_limite DESC
			LIMIT 1
		`, tipoEmpresa).Scan(&trialID)
		if err == nil {
			planoID = trialID
			log.Ctx(ctx).Info().
				Str("sub_id", sub.ID).
				Str("tipo_empresa", tipoEmpresa).
				Str("trial_plano_id", trialID.String()).
				Msg("subscription canceled — downgrading owner to Trial")
		} else {
			log.Ctx(ctx).Warn().Err(err).
				Str("sub_id", sub.ID).
				Str("tipo_empresa", tipoEmpresa).
				Msg("subscription canceled but Trial plano not found — keeping current plano_id")
		}
	}

	// Build UPDATE — only set plano_id when we resolved it (avoid wiping a
	// good plan because metadata was missing).
	if empresaIDStr != "" {
		empresaID, err := uuid.Parse(empresaIDStr)
		if err != nil {
			return fmt.Errorf("invalid empresa_id: %w", err)
		}
		vinhaDoTrial := h.estaEmTrial(ctx, ownerKindEmpresa, empresaID)
		if err := h.updateSubscriptionByOwner(ctx, ownerKindEmpresa, empresaID, sub.ID, string(sub.Status), planoID); err != nil {
			return err
		}
		if vinhaDoTrial {
			h.recalcularCotaAposUpgrade(ctx, ownerKindEmpresa, empresaID, string(sub.Status), planoID)
		}
		// ME/EPP that paid → no more trial_me bypass.
		if _, err := h.db.Pool().Exec(ctx, `
			UPDATE empresas SET trial_me = false, updated_at = NOW() WHERE id = $1
		`, empresaID); err != nil {
			log.Ctx(ctx).Warn().Err(err).Str("empresa_id", empresaID.String()).
				Msg("subscription: could not unset trial_me")
		}
		if h.billingGrd != nil {
			h.billingGrd.InvalidateEmpresa(ctx, empresaID)
		}
		return nil
	}

	// MEI legacy path.
	meiID, err := uuid.Parse(meiIDStr)
	if err != nil {
		return fmt.Errorf("invalid mei_id: %w", err)
	}
	vinhaDoTrial := h.estaEmTrial(ctx, ownerKindMEI, meiID)
	if err := h.updateSubscriptionByOwner(ctx, ownerKindMEI, meiID, sub.ID, string(sub.Status), planoID); err != nil {
		return err
	}
	if vinhaDoTrial {
		h.recalcularCotaAposUpgrade(ctx, ownerKindMEI, meiID, string(sub.Status), planoID)
	}
	if h.billingGrd != nil {
		if cerr := h.billingGrd.InvalidateSubscriptionCache(ctx, meiID); cerr != nil {
			log.Ctx(ctx).Warn().Err(cerr).Str("mei_id", meiID.String()).
				Msg("failed to invalidate billing stripe-status cache")
		}
	}
	return nil
}

// estaEmTrial informa se o dono está hoje num plano Trial (antes de o
// webhook trocar o plano). ME/EPP também contam pelo bypass trial_me.
func (h *StripeWebhookHandler) estaEmTrial(ctx context.Context, kind ownerKind, ownerID uuid.UUID) bool {
	ownerCol := "mei_id"
	if kind == ownerKindEmpresa {
		ownerCol = "empresa_id"
	}
	var trial bool
	err := h.db.Pool().QueryRow(ctx, fmt.Sprintf(`
		SELECT COALESCE((
			SELECT p.nome ILIKE 'Trial%%'
			FROM emissoes_mensais em JOIN planos p ON p.id = em.plano_id
			WHERE em.%s = $1
			  AND em.competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
			LIMIT 1
		), true)
		OR COALESCE((SELECT trial_me FROM empresas WHERE id = $1), false)
	`, ownerCol), ownerID).Scan(&trial)
	if err != nil {
		log.Ctx(ctx).Warn().Err(err).Str("owner_id", ownerID.String()).Msg("subscription: não foi possível ler o plano atual")
		return false
	}
	return trial
}

// recalcularCotaAposUpgrade (#257): no trial toda tentativa consome cota
// (rejeitada, erro, processando); no plano pago só nota autorizada conta.
// Ao sair do trial para um plano pago, o contador do mês passa a refletir só
// as notas autorizadas — as tentativas do trial não podem comer a cota paga.
// Só diminui o contador, nunca aumenta.
func (h *StripeWebhookHandler) recalcularCotaAposUpgrade(
	ctx context.Context, kind ownerKind, ownerID uuid.UUID, subStatus string, planoID uuid.UUID,
) {
	if subStatus != "active" && subStatus != "trialing" {
		return
	}
	if planoID != uuid.Nil {
		var nome string
		if err := h.db.Pool().QueryRow(ctx, `SELECT nome FROM planos WHERE id = $1`, planoID).Scan(&nome); err != nil ||
			billing.IsTrialPlanName(nome) {
			return
		}
	}
	ownerCol := "mei_id"
	if kind == ownerKindEmpresa {
		ownerCol = "empresa_id"
	}
	var antes, depois int
	err := h.db.Pool().QueryRow(ctx, fmt.Sprintf(`
		WITH autorizadas AS (
			SELECT count(*)::int AS n FROM notas_fiscais
			WHERE (empresa_id = $1 OR mei_id = $1)
			  AND status IN ('AUTORIZADA', 'CANCELADA')
			  AND to_char(COALESCE(emitida_em, created_at) AT TIME ZONE 'UTC', 'YYYY-MM')
			      = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
		), antes AS (
			SELECT id, total_emitidas FROM emissoes_mensais
			WHERE %s = $1 AND competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
			FOR UPDATE
		)
		UPDATE emissoes_mensais em
		   SET total_emitidas = LEAST(antes.total_emitidas, (SELECT n FROM autorizadas))
		  FROM antes
		 WHERE em.id = antes.id
		RETURNING antes.total_emitidas, em.total_emitidas
	`, ownerCol), ownerID).Scan(&antes, &depois)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			log.Ctx(ctx).Warn().Err(err).Str("owner_id", ownerID.String()).Msg("subscription: falha ao recalcular cota após upgrade")
		}
		return
	}
	if antes != depois {
		log.Ctx(ctx).Info().Str("owner_id", ownerID.String()).Int("antes", antes).Int("depois", depois).
			Msg("cota do mês recalculada após sair do trial (tentativas do trial não contam no plano pago)")
	}
}

type ownerKind int

const (
	ownerKindMEI ownerKind = iota
	ownerKindEmpresa
)

// updateSubscriptionByOwner upserts the current-month emissoes_mensais row
// with subscription state. When planoID != Nil it also moves the plan;
// otherwise the existing plan stays.
func (h *StripeWebhookHandler) updateSubscriptionByOwner(
	ctx context.Context,
	kind ownerKind,
	ownerID uuid.UUID,
	subID, subStatus string,
	planoID uuid.UUID,
) error {
	ownerCol := "mei_id"
	if kind == ownerKindEmpresa {
		ownerCol = "empresa_id"
	}

	// 2-step: try UPDATE first (keeps total_emitidas intact). If 0 rows
	// affected, INSERT a fresh row for this competência.
	planoUpdate := ""
	planoUpsertCol := ""
	planoUpsertVal := "DEFAULT"
	args := []interface{}{subID, subStatus, ownerID}
	if planoID != uuid.Nil {
		planoUpdate = ", plano_id = $4"
		planoUpsertCol = ", plano_id"
		planoUpsertVal = "$4"
		args = append(args, planoID)
	}

	tag, err := h.db.Pool().Exec(ctx, fmt.Sprintf(`
		UPDATE emissoes_mensais
		SET stripe_subscription_id     = $1,
		    stripe_subscription_status = $2%s
		WHERE %s = $3
		  AND competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
	`, planoUpdate, ownerCol), args...)
	if err != nil {
		return fmt.Errorf("update emissoes_mensais (%s): %w", ownerCol, err)
	}

	if tag.RowsAffected() == 0 {
		// Row doesn't exist yet for this competência — INSERT it.
		// For MEI legacy, the empresa_id mirrors mei_id (ARCH-03 invariant).
		insertCols := ownerCol
		insertVals := "$3"
		if kind == ownerKindMEI {
			insertCols = "mei_id, empresa_id"
			insertVals = "$3, $3"
		}
		_, err = h.db.Pool().Exec(ctx, fmt.Sprintf(`
			INSERT INTO emissoes_mensais (%s, competencia, stripe_subscription_id, stripe_subscription_status%s, total_emitidas)
			VALUES (%s, to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'), $1, $2, %s, 0)
			ON CONFLICT DO NOTHING
		`, insertCols, planoUpsertCol, insertVals, planoUpsertVal), args...)
		if err != nil {
			return fmt.Errorf("insert emissoes_mensais (%s): %w", ownerCol, err)
		}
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

// handleInvoicePaid ensures the subscription status is active when an
// invoice is paid (covers initial payment and renewals).
func (h *StripeWebhookHandler) handleInvoicePaid(ctx context.Context, event stripelib.Event) error {
	inv, err := parseInvoiceEvent(event.Data.Raw)
	if err != nil {
		return err
	}
	if inv.SubscriptionID == "" {
		return nil
	}
	// emissoes_mensais não tem coluna updated_at.
	_, err = h.db.Pool().Exec(ctx, `
		UPDATE emissoes_mensais
		SET stripe_subscription_status = 'active'
		WHERE stripe_subscription_id = $1
		  AND competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
	`, inv.SubscriptionID)
	if err != nil {
		return err
	}
	h.invalidateCacheBySubscriptionID(ctx, inv.SubscriptionID)
	return nil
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

// handleInvoicePaymentFailed marks the subscription as past_due so the
// BillingGuard can block new emissions until payment is resolved.
func (h *StripeWebhookHandler) handleInvoicePaymentFailed(ctx context.Context, event stripelib.Event) error {
	inv, err := parseInvoiceEvent(event.Data.Raw)
	if err != nil {
		return err
	}
	if inv.SubscriptionID == "" {
		return nil
	}
	// emissoes_mensais não tem coluna updated_at.
	_, err = h.db.Pool().Exec(ctx, `
		UPDATE emissoes_mensais
		SET stripe_subscription_status = 'past_due'
		WHERE stripe_subscription_id = $1
		  AND competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
	`, inv.SubscriptionID)
	if err != nil {
		return err
	}
	h.invalidateCacheBySubscriptionID(ctx, inv.SubscriptionID)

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

// invalidateCacheBySubscriptionID looks up the owner (MEI or empresa) for a
// given Stripe subscription ID and invalidates their billing cache.
// Errors are logged but do not fail the webhook — the cache TTL is fallback.
func (h *StripeWebhookHandler) invalidateCacheBySubscriptionID(ctx context.Context, subID string) {
	if h.billingGrd == nil {
		return
	}
	row := h.db.Pool().QueryRow(ctx, `
		SELECT mei_id, empresa_id FROM emissoes_mensais
		WHERE stripe_subscription_id = $1
		LIMIT 1
	`, subID)
	var meiID, empresaID *uuid.UUID
	if err := row.Scan(&meiID, &empresaID); err != nil {
		return // subscription not yet in DB or already cleaned up
	}
	// Empresa path takes precedence (ME/EPP). For MEI legacy both are equal.
	if empresaID != nil {
		h.billingGrd.InvalidateEmpresa(ctx, *empresaID)
	}
	if meiID != nil {
		if err := h.billingGrd.InvalidateSubscriptionCache(ctx, *meiID); err != nil {
			log.Ctx(ctx).Warn().Err(err).Str("sub_id", subID).
				Msg("failed to invalidate billing stripe-status cache")
		}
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
