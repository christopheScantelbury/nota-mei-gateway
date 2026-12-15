package handler

import (
	"fmt"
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
// body is resolved against the planos table, which gives the price and the company
// type the plan is for; a plan of another type is refused before calling Stripe.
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

	// Preço, id e tipo do plano vêm da tabela planos.
	plano, err := h.billingRepo.FindPlanoBySlug(c.Context(), body.Plano)
	if err != nil {
		log.Ctx(c.Context()).Error().Err(err).Str("plano", body.Plano).Msg("checkout: plano lookup error")
		return internalError(c, "não foi possível conferir o plano agora; tente de novo em instantes")
	}
	priceID := ""
	if plano != nil {
		if plano.StripePriceID != nil {
			priceID = *plano.StripePriceID
		}
		if priceID == "" {
			priceID = h.precoReserva(body.Plano)
		}
	}
	if priceID == "" {
		return validationError(c, "plano inválido ou indisponível para checkout: "+body.Plano)
	}

	var empresaID uuid.UUID
	if empresa != nil {
		empresaID = empresa.ID
	} else {
		empresaID = mei.ID
	}
	tipoEmpresa, err := h.billingRepo.FindTipoEmpresa(c.Context(), empresaID)
	if err != nil {
		log.Ctx(c.Context()).Error().Err(err).Str("empresa_id", empresaID.String()).Msg("checkout: company type lookup error")
		return internalError(c, "não foi possível conferir a empresa agora; tente de novo em instantes")
	}
	if !plano.Atende(tipoEmpresa) {
		certo := "ME"
		if tipoEmpresa == "MEI" {
			certo = "MEI"
		}
		return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
			"error":      "PLANO_DE_OUTRO_TIPO",
			"message":    fmt.Sprintf("O plano %s não atende empresa %s. Escolha um plano de %s. Nada foi cobrado.", plano.Nome, tipoEmpresa, certo),
			"request_id": c.Locals("request_id"),
		})
	}

	// Trocar de plano por aqui criaria uma segunda cobrança, então quem já assina não
	// abre outro checkout. Sem conseguir conferir, também não abre.
	assinatura, err := h.billingRepo.FindAssinaturaQueCobra(c.Context(), empresaID)
	if err != nil {
		log.Ctx(c.Context()).Error().Err(err).Str("empresa_id", empresaID.String()).Msg("checkout: subscription lookup error")
		return internalError(c, "não foi possível conferir a assinatura agora; tente de novo em instantes")
	}
	if assinatura != nil {
		return c.Status(fiber.StatusConflict).JSON(fiber.Map{
			"error":      "ASSINATURA_ATIVA",
			"message":    h.explicarAssinatura(assinatura),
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

	// O mesmo cliente que o portal abre, para a assinatura nova aparecer lá.
	clienteID, err := h.billingRepo.FindStripeCustomer(c.Context(), empresaID)
	if err != nil {
		log.Ctx(c.Context()).Error().Err(err).Str("empresa_id", empresaID.String()).Msg("checkout: stripe customer lookup error")
		return internalError(c, "não foi possível conferir a empresa agora; tente de novo em instantes")
	}
	switch {
	case clienteID != "":
		params.Customer = stripelib.String(clienteID)
	case empresa != nil:
		params.CustomerEmail = stripelib.String(empresa.Email)
	default:
		params.CustomerEmail = stripelib.String(mei.Email)
	}

	// O webhook lê estes dados em dois lugares: na sessão, para guardar o cliente do
	// Stripe, e na assinatura, para ativar o plano da empresa.
	dados := map[string]string{
		"plano_slug":   body.Plano,
		"plano_nome":   plano.Nome,
		"plano_id":     plano.ID.String(),
		"tipo_empresa": tipoEmpresa,
	}
	if tipoEmpresa == "MEI" && mei != nil {
		dados["mei_id"] = empresaID.String()
	} else {
		dados["empresa_id"] = empresaID.String()
	}
	params.Metadata = dados
	params.SubscriptionData = &stripelib.CheckoutSessionSubscriptionDataParams{Metadata: dados}

	s, err := checkoutsession.New(params)
	if err != nil {
		log.Ctx(c.Context()).Error().Err(err).
			Str("empresa_id", empresaID.String()).
			Str("plano", body.Plano).
			Str("price_id", priceID).
			Msg("stripe checkout error")
		return internalError(c, "erro ao criar sessão de checkout")
	}

	return c.JSON(fiber.Map{"url": s.URL})
}

// horaDeBrasilia serve para escrever a data como o cliente vê.
var horaDeBrasilia = time.FixedZone("BRT", -3*60*60)

// explicarAssinatura diz por que o checkout não abriu e o que a empresa pode fazer.
func (h *BillingHandler) explicarAssinatura(sub *stripelib.Subscription) string {
	switch {
	case sub.Status == stripelib.SubscriptionStatusPastDue || sub.Status == stripelib.SubscriptionStatusUnpaid:
		return "A empresa já tem uma assinatura, com pagamento em atraso. Regularize em " + h.siteURL +
			"/billing. Para trocar de plano, fale com o suporte. Nada foi cobrado agora."
	case sub.CancelAt != 0:
		return fmt.Sprintf("A assinatura atual foi cancelada e vale até %s. Depois dessa data você pode contratar "+
			"outro plano. Se precisar trocar antes, fale com o suporte. Nada foi cobrado agora.",
			time.Unix(sub.CancelAt, 0).In(horaDeBrasilia).Format("02/01/2006"))
	default:
		return "A empresa já tem uma assinatura. Para trocar de plano, fale com o suporte. Nada foi cobrado agora."
	}
}

// precoReserva devolve o preço configurado no ambiente, usado só quando o plano está
// no banco sem preço.
func (h *BillingHandler) precoReserva(plano string) string {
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
