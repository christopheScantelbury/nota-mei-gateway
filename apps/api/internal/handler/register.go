package handler

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	supabasepkg "github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/rs/zerolog/log"
)

var cnpjRe = regexp.MustCompile(`^\d{14}$`)

type meiRegistrar interface {
	RegisterMEI(ctx context.Context, p auth.RegisterMEIParams) (*auth.RegisterMEIResult, error)
}

type cnpjChecker interface {
	Validate(ctx context.Context, cnpj string) error
}

// RegisterHandler handles POST /v1/auth/register.
type RegisterHandler struct {
	repo          meiRegistrar
	cnpjValidator cnpjChecker
	emailSvc      *email.Service
}

// NewRegisterHandler creates a RegisterHandler.
func NewRegisterHandler(repo meiRegistrar) *RegisterHandler {
	return &RegisterHandler{repo: repo}
}

// WithCNPJValidator adds CNPJ check-digit and MEI verification to the handler.
func (h *RegisterHandler) WithCNPJValidator(v cnpjChecker) *RegisterHandler {
	h.cnpjValidator = v
	return h
}

// WithEmailService attaches an email.Service so a welcome email is sent after
// successful registration.
func (h *RegisterHandler) WithEmailService(svc *email.Service) *RegisterHandler {
	h.emailSvc = svc
	return h
}

type registerRequest struct {
	CNPJ          string `json:"cnpj"`
	RazaoSocial   string `json:"razao_social"`
	Email         string `json:"email"`
	MunicipioIBGE string `json:"municipio_ibge"`
	Produto       string `json:"produto"` // "mei" | "gateway" — optional, defaults to "gateway"
}

// Textos que a tela de cadastro mostra como vieram, iguais para MEI, ME e EPP.
const (
	msgCadastroFalhou   = "Não conseguimos concluir seu cadastro agora. Tente de novo em alguns minutos. Se continuar, fale com o suporte."
	msgCadastroRepetido = "CNPJ ou e-mail já cadastrado. Tente fazer login."
)

func cadastroFalhou(c *fiber.Ctx) error {
	return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
		"error":      "INTERNAL_ERROR",
		"message":    msgCadastroFalhou,
		"request_id": c.Locals("request_id"),
	})
}

func cadastroRepetido(c *fiber.Ctx) error {
	return c.Status(fiber.StatusConflict).JSON(fiber.Map{
		"error":      "CONFLICT",
		"message":    msgCadastroRepetido,
		"request_id": c.Locals("request_id"),
	})
}

// Register handles POST /v1/auth/register — public, no Bearer token required.
func (h *RegisterHandler) Register(c *fiber.Ctx) error {
	var req registerRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
			"error":      "VALIDATION_ERROR",
			"message":    "corpo da requisição inválido",
			"request_id": c.Locals("request_id"),
		})
	}

	// Normalise CNPJ — accept formatted (XX.XXX.XXX/XXXX-XX) or raw digits.
	req.CNPJ = strings.NewReplacer(".", "", "/", "", "-", "").Replace(req.CNPJ)

	type fieldErr struct {
		Field   string `json:"field"`
		Message string `json:"message"`
	}
	var fields []fieldErr

	if !cnpjRe.MatchString(req.CNPJ) {
		fields = append(fields, fieldErr{"cnpj", "deve conter 14 dígitos numéricos"})
	}
	if strings.TrimSpace(req.RazaoSocial) == "" {
		fields = append(fields, fieldErr{"razao_social", "obrigatório"})
	}
	if strings.TrimSpace(req.Email) == "" {
		fields = append(fields, fieldErr{"email", "obrigatório"})
	}
	if len(req.MunicipioIBGE) != 7 || !regexp.MustCompile(`^\d{7}$`).MatchString(req.MunicipioIBGE) {
		fields = append(fields, fieldErr{"municipio_ibge", "deve conter 7 dígitos numéricos"})
	}
	if len(fields) > 0 {
		return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
			"error":      "VALIDATION_ERROR",
			"message":    "campos inválidos",
			"fields":     fields,
			"request_id": c.Locals("request_id"),
		})
	}

	// CNPJ check-digit + MEI verification (with Redis cache + RF API).
	if h.cnpjValidator != nil {
		if err := h.cnpjValidator.Validate(c.UserContext(), req.CNPJ); err != nil {
			switch {
			case errors.Is(err, auth.ErrInvalidCNPJ):
				return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
					"error":      "INVALID_CNPJ",
					"message":    "CNPJ inválido",
					"request_id": c.Locals("request_id"),
				})
			case errors.Is(err, auth.ErrNotMEI):
				return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
					"error":      "NOT_MEI",
					"message":    "CNPJ não pertence a um MEI",
					"request_id": c.Locals("request_id"),
				})
			case errors.Is(err, auth.ErrCNPJNotFound):
				// CNPJ estruturalmente válido (DV ok) mas ausente da base pública —
				// tipicamente empresa recém-aberta ainda não indexada. NÃO bloqueia:
				// sem isso, o cadastro morria aqui no `default` com 500. A emissão
				// exige cert A1 do próprio CNPJ, então um número falso não passa lá.
				log.Ctx(c.UserContext()).Warn().
					Msg("CNPJ não indexado na base pública — cadastro MEI prossegue")
			default:
				log.Ctx(c.UserContext()).Error().Err(err).Msg("cnpj validation error")
				return cadastroFalhou(c)
			}
		}
	}

	result, err := h.repo.RegisterMEI(c.UserContext(), auth.RegisterMEIParams{
		CNPJ:          req.CNPJ,
		RazaoSocial:   strings.TrimSpace(req.RazaoSocial),
		Email:         strings.TrimSpace(strings.ToLower(req.Email)),
		MunicipioIBGE: req.MunicipioIBGE,
		TipoUsuario:   req.Produto,
	})
	if err != nil {
		// ErrUserExists: email already in auth.users (Supabase Auth constraint).
		if errors.Is(err, supabasepkg.ErrUserExists) {
			return cadastroRepetido(c)
		}
		// 23505: unique constraint violation on cnpj or email in meis/empresas tables.
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return cadastroRepetido(c)
		}
		log.Ctx(c.UserContext()).Error().
			Err(err).
			Str("municipio_ibge", req.MunicipioIBGE).
			Msg("register MEI failed")
		return cadastroFalhou(c)
	}

	// Fire welcome email in background — failure must not block the response.
	if h.emailSvc != nil {
		reqEmail := strings.TrimSpace(strings.ToLower(req.Email))
		razaoSocial := strings.TrimSpace(req.RazaoSocial)
		link := email.LinkAtivacaoChave(result.CodigoAtivacao)
		cnpj := req.CNPJ
		logger := log.Ctx(c.UserContext())
		go func() {
			ctx2, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := h.emailSvc.SendBoasVindas(ctx2, reqEmail, razaoSocial, cnpj, link); err != nil {
				// Sem o erro: a resposta do provedor pode trazer o e-mail.
				logger.Warn().Str("mei_id", result.MeiID.String()).Msg("email boas-vindas falhou")
			}
		}()
	}

	return c.Status(fiber.StatusCreated).JSON(fiber.Map{
		"mei_id":           result.MeiID,
		"api_key":          result.APIKey,
		"api_key_pendente": true,
		"plano":            "Trial",
		"message": "MEI cadastrado com sucesso. Guarde sua api_key: ela não será exibida novamente. " +
			"Para usá-la na API, abra o e-mail que enviamos e clique em \"Ativar chave de API\". " +
			"Até lá, ela só envia o primeiro certificado.",
	})
}
