package handler

import (
	"context"
	"errors"
	"strings"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/gofiber/fiber/v2"
	"github.com/rs/zerolog/log"
)

type chaveAtivador interface {
	AtivarChave(ctx context.Context, codigo string) error
	RenovarCodigoAtivacao(ctx context.Context, codigo string, enviar func(email, razaoSocial, novoCodigo string) error) error
}

// AtivacaoHandler ativa a chave de API criada no cadastro de MEI, pelo código do e-mail.
type AtivacaoHandler struct {
	repo     chaveAtivador
	emailSvc *email.Service
}

// NewAtivacaoHandler cria o AtivacaoHandler. Sem e-mail configurado, o reenvio responde 503.
func NewAtivacaoHandler(repo chaveAtivador, emailSvc *email.Service) *AtivacaoHandler {
	return &AtivacaoHandler{repo: repo, emailSvc: emailSvc}
}

// codigoDoCorpo lê {"codigo": "..."}; devolve "" se faltar.
func codigoDoCorpo(c *fiber.Ctx) string {
	var corpo struct {
		Codigo string `json:"codigo"`
	}
	if err := c.BodyParser(&corpo); err != nil {
		return ""
	}
	return strings.TrimSpace(corpo.Codigo)
}

// Ativar — POST /v1/auth/ativar-chave, público. Quem chama é a página aberta pelo
// e-mail, depois que a pessoa confirma.
func (h *AtivacaoHandler) Ativar(c *fiber.Ctx) error {
	codigo := codigoDoCorpo(c)
	if codigo == "" {
		return codigoObrigatorio(c)
	}
	if err := h.repo.AtivarChave(c.UserContext(), codigo); err != nil {
		return erroDeAtivacao(c, err)
	}
	return c.JSON(fiber.Map{"message": "Chave de API ativada. Ela já pode ser usada."})
}

// Reenviar — POST /v1/auth/ativar-chave/reenviar, público. Troca um código vencido por
// outro, enviado ao e-mail do cadastro.
func (h *AtivacaoHandler) Reenviar(c *fiber.Ctx) error {
	codigo := codigoDoCorpo(c)
	if codigo == "" {
		return codigoObrigatorio(c)
	}
	if h.emailSvc == nil || !h.emailSvc.Enabled() {
		return reenvioFalhou(c)
	}
	var falhaEnvio bool
	err := h.repo.RenovarCodigoAtivacao(c.UserContext(), codigo, func(para, razaoSocial, novo string) error {
		err := h.emailSvc.SendAtivacaoChave(c.UserContext(), para, razaoSocial, email.LinkAtivacaoChave(novo))
		if errors.Is(err, email.ErrEnfileirado) {
			return nil // está na fila: vai sair
		}
		falhaEnvio = err != nil
		return err
	})
	if falhaEnvio {
		// Sem o erro: a resposta do provedor pode trazer o e-mail.
		log.Ctx(c.UserContext()).Error().Msg("novo link de ativação não foi enviado")
		return reenvioFalhou(c)
	}
	if err != nil {
		return erroDeAtivacao(c, err)
	}
	return c.JSON(fiber.Map{"message": "Enviamos um novo link para o e-mail do cadastro."})
}

func codigoObrigatorio(c *fiber.Ctx) error {
	return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
		"error":      "VALIDATION_ERROR",
		"message":    "codigo é obrigatório",
		"request_id": c.Locals("request_id"),
	})
}

func reenvioFalhou(c *fiber.Ctx) error {
	return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{
		"error":      "EMAIL_INDISPONIVEL",
		"message":    "Não conseguimos enviar o e-mail agora. Tente de novo em alguns minutos.",
		"request_id": c.Locals("request_id"),
	})
}

func erroDeAtivacao(c *fiber.Ctx, err error) error {
	status, codigo, msg := fiber.StatusInternalServerError, "INTERNAL_ERROR",
		"Não conseguimos concluir agora. Tente de novo em alguns minutos."
	switch {
	case errors.Is(err, auth.ErrCodigoExpirado):
		status, codigo = fiber.StatusGone, "CODIGO_EXPIRADO"
		msg = "Este link venceu. Peça um novo: ele vai para o e-mail do cadastro."
	case errors.Is(err, auth.ErrCodigoInvalido):
		status, codigo = fiber.StatusNotFound, "CODIGO_INVALIDO"
		msg = "Este link não é válido ou já foi usado. Se você já ativou a chave, ela está funcionando."
	case errors.Is(err, auth.ErrCodigoAindaVale):
		status, codigo = fiber.StatusConflict, "CODIGO_AINDA_VALIDO"
		msg = "Este link ainda vale. Use-o para ativar a chave."
	default:
		log.Ctx(c.UserContext()).Error().Err(err).Msg("ativação de chave falhou")
	}
	return c.Status(status).JSON(fiber.Map{
		"error":      codigo,
		"message":    msg,
		"request_id": c.Locals("request_id"),
	})
}
