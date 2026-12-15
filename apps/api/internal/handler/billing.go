package handler

import (
	"math"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	stripeClient "github.com/christopheScantelbury/nota-mei-gateway/api/pkg/stripe"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/rs/zerolog/log"
	stripelib "github.com/stripe/stripe-go/v81"
	portalsession "github.com/stripe/stripe-go/v81/billingportal/session"
	checkoutsession "github.com/stripe/stripe-go/v81/checkout/session"
)

// BillingHandler handles billing-related endpoints.
type BillingHandler struct {
	stripe        *stripeClient.Client
	billingRepo   *billing.Repository
	priceStarter  string
	priceBasic    string
	pricePro      string
	priceBusiness string
	siteURL       string // endereço do site, para onde o Stripe devolve o cliente
}

// NewBillingHandler creates a BillingHandler.
func NewBillingHandler(
	sc *stripeClient.Client,
	repo *billing.Repository,
	priceStarter, priceBasic, pricePro, priceBusiness string,
	siteURL string,
) *BillingHandler {
	return &BillingHandler{
		stripe:        sc,
		billingRepo:   repo,
		priceStarter:  priceStarter,
		priceBasic:    priceBasic,
		pricePro:      pricePro,
		priceBusiness: priceBusiness,
		siteURL:       siteURL,
	}
}

// GetUsage handles GET /v1/billing/usage.
// ME-51: returns trial:true for ME/EPP companies still on the trial plan.
func (h *BillingHandler) GetUsage(c *fiber.Ctx) error {
	mei := auth.GetMEI(c)
	empresa := auth.GetEmpresa(c)

	if mei == nil && empresa == nil {
		return internalError(c, "nenhuma empresa autenticada no contexto")
	}

	var utilizadas, limite int
	var planoNome string
	var precExcedente float64
	var trial bool

	if empresa != nil {
		utilizadas = empresa.TotalEmitidas
		limite = empresa.PlanoLimite
		planoNome = empresa.PlanoNome
		precExcedente = empresa.PlanoPrecExcedente
		trial = empresa.TrialMe
	} else {
		utilizadas = mei.TotalEmitidas
		limite = mei.PlanoLimite
		planoNome = mei.PlanoNome
		precExcedente = mei.PlanoPrecExcedente
	}

	disponiveis := max(0, limite-utilizadas)
	excedente := math.Max(0, float64(utilizadas-limite)) * precExcedente

	now := time.Now().UTC()
	renovacaoEm := time.Date(now.Year(), now.Month()+1, 1, 0, 0, 0, 0, time.UTC)

	resp := fiber.Map{
		"plano":                    planoNome,
		"emissoes_limite":          limite,
		"emissoes_utilizadas":      utilizadas,
		"emissoes_disponiveis":     disponiveis,
		"renovacao_em":             renovacaoEm.Format(time.RFC3339),
		"excedente_estimado_reais": math.Round(excedente*100) / 100,
	}
	if trial {
		resp["trial"] = true
		resp["trial_info"] = "acesso trial — plano comercial disponível em breve"
	}
	return c.JSON(resp)
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// GetPortal handles GET /v1/billing/portal — creates a Stripe Customer Portal session
// for the company of the API key (MEI, ME or EPP).
func (h *BillingHandler) GetPortal(c *fiber.Ctx) error {
	var empresaID uuid.UUID
	if mei := auth.GetMEI(c); mei != nil {
		empresaID = mei.ID
	} else if empresa := auth.GetEmpresa(c); empresa != nil {
		empresaID = empresa.ID
	} else {
		return internalError(c, "nenhuma empresa autenticada no contexto")
	}

	clienteID, err := h.billingRepo.FindStripeCustomer(c.Context(), empresaID)
	if err != nil {
		log.Ctx(c.Context()).Error().Err(err).Str("empresa_id", empresaID.String()).Msg("stripe customer lookup error")
		return internalError(c, "erro ao buscar a assinatura da empresa")
	}
	if clienteID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error":   "NO_STRIPE_CUSTOMER",
			"message": "a empresa ainda não tem uma assinatura ativa",
		})
	}

	params := &stripelib.BillingPortalSessionParams{
		Customer:  stripelib.String(clienteID),
		ReturnURL: stripelib.String(h.siteURL + "/billing"),
	}
	s, err := portalsession.New(params)
	if err != nil {
		log.Ctx(c.Context()).Error().Err(err).Str("empresa_id", empresaID.String()).Msg("stripe portal error")
		return internalError(c, "erro ao criar portal de cobrança")
	}

	return c.JSON(fiber.Map{"url": s.URL})
}

// CreateCheckout handles POST /v1/billing/checkout — creates a Stripe Checkout Session.
//
// Accepts both MEI and Empresa (ME/EPP) contexts. The plan slug in the request
// body is resolved against the planos table to fetch the current stripe_price_id
// — this keeps the handler in sync with the catalog without env-var updates.
//
// Accepted slugs (frontend → planos.nome):
//
//	MEI:    trial-mei, avulso, mensal, plus, premium
//	ME/EPP: trial-me, start, pro, business
//	Legacy: starter (→ ME Start), basic (→ MEI Plus)
func (h *BillingHandler) CreateCheckout(c *fiber.Ctx) error {
	mei := auth.GetMEI(c)
	empresa := auth.GetEmpresa(c)
	if mei == nil && empresa == nil {
		return internalError(c, "nenhuma empresa autenticada no contexto")
	}

	var body struct {
		Plano string `json:"plano"`
	}
	if err := c.BodyParser(&body); err != nil {
		return validationError(c, "corpo inválido")
	}

	// Resolve slug → stripe_price_id via DB (single source of truth).
	priceID, planoNome, err := h.billingRepo.FindStripePriceBySlug(c.Context(), body.Plano)
	if err != nil {
		// Fallback: legacy env-var lookup (only if DB lookup hits an unexpected error).
		log.Ctx(c.Context()).Warn().Err(err).Str("plano", body.Plano).Msg("FindStripePriceBySlug failed, fallback to env vars")
		priceID = h.priceForPlanoLegacy(body.Plano)
	}
	if priceID == "" {
		return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
			"error":      "VALIDATION_ERROR",
			"message":    "plano inválido ou indisponível para checkout: " + body.Plano,
			"request_id": c.Locals("request_id"),
		})
	}

	params := &stripelib.CheckoutSessionParams{
		Mode: stripelib.String(string(stripelib.CheckoutSessionModeSubscription)),
		LineItems: []*stripelib.CheckoutSessionLineItemParams{
			{Price: stripelib.String(priceID), Quantity: stripelib.Int64(1)},
		},
		SuccessURL: stripelib.String(h.siteURL + "/billing/sucesso?session_id={CHECKOUT_SESSION_ID}"),
		CancelURL:  stripelib.String(h.siteURL + "/billing/cancelado"),
	}

	// Customer + metadata: prefer empresa when present, else MEI.
	if empresa != nil {
		if empresa.StripeCustomerID != nil {
			params.Customer = stripelib.String(*empresa.StripeCustomerID)
		} else {
			params.CustomerEmail = stripelib.String(empresa.Email)
		}
		params.AddMetadata("empresa_id", empresa.ID.String())
		params.AddMetadata("tipo_empresa", empresa.Tipo)
	} else {
		if mei.StripeCustomerID != nil {
			params.Customer = stripelib.String(*mei.StripeCustomerID)
		} else {
			params.CustomerEmail = stripelib.String(mei.Email)
		}
		params.AddMetadata("mei_id", mei.ID.String())
	}
	params.AddMetadata("plano_slug", body.Plano)
	params.AddMetadata("plano_nome", planoNome)

	s, err := checkoutsession.New(params)
	if err != nil {
		ownerID := ""
		if empresa != nil {
			ownerID = empresa.ID.String()
		} else {
			ownerID = mei.ID.String()
		}
		log.Ctx(c.Context()).Error().Err(err).
			Str("owner_id", ownerID).
			Str("plano", body.Plano).
			Str("price_id", priceID).
			Msg("stripe checkout error")
		return internalError(c, "erro ao criar sessão de checkout")
	}

	return c.JSON(fiber.Map{"url": s.URL})
}

// priceForPlanoLegacy is a fallback for the legacy env-var-based price resolution,
// kept only for backward compatibility while DB rows propagate.
func (h *BillingHandler) priceForPlanoLegacy(plano string) string {
	switch plano {
	case "starter":
		return h.priceStarter
	case "basic":
		return h.priceBasic
	case "pro":
		return h.pricePro
	case "business":
		return h.priceBusiness
	default:
		return ""
	}
}
