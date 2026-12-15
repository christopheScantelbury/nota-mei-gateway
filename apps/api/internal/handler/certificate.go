package handler

import (
	"context"
	"errors"
	"io"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/cert"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/rs/zerolog/log"
)

// certManager guarda o certificado cifrado e devolve a referência dele.
// Satisfeito por cert.CertProvider; nos testes, por um falso.
type certManager interface {
	StoreCert(ctx context.Context, name string, pfxData []byte, password string) (string, error)
}

// certSaver grava a referência na conta. Satisfeito por *auth.Repository.
type certSaver interface {
	SalvarCertificado(ctx context.Context, contaID uuid.UUID, ref string, validoAte time.Time, soPrimeiro bool) (trocadas []string, err error)
}

// certApagador é opcional: apaga um certificado guardado que nenhuma conta usa.
type certApagador interface {
	DeleteCert(ctx context.Context, ref string) error
}

// CertificateHandler handles POST /v1/auth/certificate.
type CertificateHandler struct {
	certProvider certManager
	saver        certSaver
}

// NewCertificateHandler creates a CertificateHandler.
func NewCertificateHandler(cp certManager, saver certSaver) *CertificateHandler {
	return &CertificateHandler{certProvider: cp, saver: saver}
}

// Renew handles POST /v1/auth/certificate.
//
// Expects multipart/form-data with:
//   - certificado       — PFX/P12 file (binary)
//   - senha_certificado — plaintext password for the PFX
//
// Vale para MEI e para ME/EPP. O certificado tem de ser da empresa que o recebe (matriz
// ou filial), e o anterior só deixa de valer quando o novo está gravado.
func (h *CertificateHandler) Renew(c *fiber.Ctx) error {
	mei := auth.GetMEI(c)
	empresa := auth.GetEmpresa(c)
	if mei == nil && empresa == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
			"error":      "INVALID_API_KEY",
			"message":    "Não autenticado",
			"request_id": c.Locals("request_id"),
		})
	}

	// ── 1. Parse multipart form ──────────────────────────────────────────────
	form, err := c.MultipartForm()
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error":      "VALIDATION_ERROR",
			"message":    "Requisição deve ser multipart/form-data",
			"request_id": c.Locals("request_id"),
		})
	}

	// Password field.
	passwords := form.Value["senha_certificado"]
	if len(passwords) == 0 || passwords[0] == "" {
		return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
			"error":      "VALIDATION_ERROR",
			"message":    "A senha do certificado (senha_certificado) é obrigatória",
			"request_id": c.Locals("request_id"),
		})
	}
	password := passwords[0]

	// Certificate file.
	files := form.File["certificado"]
	if len(files) == 0 {
		return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
			"error":      "VALIDATION_ERROR",
			"message":    "Certificado é obrigatório",
			"request_id": c.Locals("request_id"),
		})
	}
	fh := files[0]
	if fh.Size > 10<<20 { // 10 MB guard
		return c.Status(fiber.StatusRequestEntityTooLarge).JSON(fiber.Map{
			"error":      "VALIDATION_ERROR",
			"message":    "Certificado excede o tamanho máximo de 10 MB",
			"request_id": c.Locals("request_id"),
		})
	}

	f, err := fh.Open()
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error":      "INTERNAL_ERROR",
			"message":    "Não foi possível ler o arquivo",
			"request_id": c.Locals("request_id"),
		})
	}
	defer func() { _ = f.Close() }()

	pfxData, err := io.ReadAll(f)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error":      "INTERNAL_ERROR",
			"message":    "Não foi possível ler o arquivo",
			"request_id": c.Locals("request_id"),
		})
	}

	// ── 2. Conta que recebe o certificado ────────────────────────────────────
	var (
		contaID             uuid.UUID
		cnpj, nome, prefixo string
		refAtual            *string
	)
	if empresa != nil {
		contaID, cnpj, nome, refAtual, prefixo = empresa.ID, empresa.CNPJ, empresa.RazaoSocial, empresa.CertSecretARN, "nota-mei-gateway/me/"
	} else {
		contaID, cnpj, nome, refAtual, prefixo = mei.ID, mei.CNPJ, mei.RazaoSocial, mei.CertSecretARN, "nota-mei-gateway/certs/"
	}

	// Chave ainda não ativada só envia o primeiro certificado da conta.
	pendente := false
	if key := auth.GetAPIKey(c); key != nil {
		pendente = key.Pendente
	}
	if pendente && (empresa != nil || (refAtual != nil && *refAtual != "")) {
		return auth.RecusarChavePendente(c)
	}

	// ── 3. Conferir o certificado ─────────────────────────────────────────────
	a1, err := cert.LerA1(pfxData, password)
	if errors.Is(err, cert.ErrChaveSemCertificado) {
		return recusarCertificado(c, "INVALID_CERTIFICATE",
			"O arquivo está inválido ou incompleto: a chave privada não corresponde ao certificado. "+
				"Exporte de novo o e-CNPJ A1 com a chave privada e envie outra vez")
	}
	if errors.Is(err, cert.ErrMaisDeUmCertificado) {
		return recusarCertificado(c, "INVALID_CERTIFICATE",
			"O arquivo traz mais de um certificado com a mesma chave. "+
				"Exporte só o e-CNPJ A1 atual, com a chave privada, e envie outra vez")
	}
	if err != nil {
		return recusarArquivo(c, contaID, err)
	}
	if a1.CNPJ == "" {
		return recusarCertificado(c, "CERTIFICADO_SEM_CNPJ",
			"Este certificado não traz um CNPJ. Envie o e-CNPJ A1 da empresa "+nome)
	}
	if !cert.MesmaEmpresa(a1.CNPJ, cnpj) {
		return recusarCertificado(c, "CERTIFICADO_DE_OUTRO_CNPJ",
			"Este certificado é de outro CNPJ. Envie o e-CNPJ A1 da empresa "+nome+" (matriz ou filial)")
	}
	if a1.Vencido(time.Now()) {
		return recusarCertificado(c, "CERTIFICADO_VENCIDO",
			"Este certificado venceu em "+a1.ValidoAte.In(horaDeBrasilia).Format("02/01/2006")+
				". Envie um e-CNPJ A1 da empresa "+nome+" que esteja dentro da validade")
	}

	// ── 4. Guardar e trocar ──────────────────────────────────────────────────
	// Cada envio tem referência própria: o certificado em uso fica intacto se o novo
	// não chegar a ser gravado na conta.
	ref, err := h.certProvider.StoreCert(c.Context(), prefixo+contaID.String()+"/"+uuid.NewString(), pfxData, password)
	if err != nil {
		if isCertParseError(err) {
			return recusarArquivo(c, contaID, err)
		}
		log.Ctx(c.Context()).Error().Err(err).Str("conta_id", contaID.String()).Msg("certificado não foi guardado")
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error":      "INTERNAL_ERROR",
			"message":    "Não foi possível armazenar o certificado",
			"request_id": c.Locals("request_id"),
		})
	}

	trocadas, err := h.saver.SalvarCertificado(c.Context(), contaID, ref, a1.ValidoAte, pendente)
	if err != nil {
		h.apagarCert(c.Context(), ref)
		if errors.Is(err, auth.ErrCertificadoJaEnviado) {
			return auth.RecusarChavePendente(c)
		}
		log.Ctx(c.Context()).Error().Err(err).Str("conta_id", contaID.String()).Msg("certificado não foi gravado na conta")
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error":      "INTERNAL_ERROR",
			"message":    "Não foi possível salvar o certificado; tente novamente",
			"request_id": c.Locals("request_id"),
		})
	}
	for _, antiga := range trocadas {
		h.apagarCert(c.Context(), antiga)
	}

	log.Ctx(c.Context()).Info().Str("conta_id", contaID.String()).Bool("renovacao", len(trocadas) > 0).
		Msg("certificado A1 gravado")
	if len(trocadas) > 0 {
		return c.JSON(fiber.Map{"mensagem": "Certificado atualizado com sucesso"})
	}
	return c.Status(fiber.StatusCreated).JSON(fiber.Map{"mensagem": "Certificado cadastrado com sucesso"})
}

// horaDeBrasilia é fixa porque o Brasil não tem horário de verão desde 2019.
var horaDeBrasilia = time.FixedZone("BRT", -3*60*60)

// recusarArquivo responde que o arquivo não abriu. O erro técnico fica só no log.
func recusarArquivo(c *fiber.Ctx, contaID uuid.UUID, err error) error {
	log.Ctx(c.UserContext()).Warn().Err(err).Str("conta_id", contaID.String()).Msg("arquivo do certificado não abriu")
	return recusarCertificado(c, "INVALID_CERTIFICATE",
		"Certificado inválido ou senha incorreta. Confira a senha e se o arquivo é o e-CNPJ A1 (.pfx) com a chave privada")
}

func recusarCertificado(c *fiber.Ctx, codigo, mensagem string) error {
	return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
		"error":      codigo,
		"message":    mensagem,
		"request_id": c.Locals("request_id"),
	})
}

// apagarCert remove um certificado guardado que a conta não usa. Falha só vai para o
// log: ninguém aponta para ele.
func (h *CertificateHandler) apagarCert(ctx context.Context, ref string) {
	apagador, ok := h.certProvider.(certApagador)
	if !ok {
		return
	}
	if err := apagador.DeleteCert(ctx, ref); err != nil {
		log.Ctx(ctx).Warn().Err(err).Str("ref", ref).Msg("certificado sem uso não foi apagado")
	}
}

// isCertParseError returns true for errors that indicate the PFX data or
// password are invalid (as opposed to an AWS API error).
func isCertParseError(err error) bool {
	msg := err.Error()
	for _, s := range []string{
		"decode PKCS12",
		"parse PFX",
		"certificate private key must be RSA",
		"pkcs12",
	} {
		if len(msg) >= len(s) {
			for i := 0; i <= len(msg)-len(s); i++ {
				if msg[i:i+len(s)] == s {
					return true
				}
			}
		}
	}
	return false
}
