package auth

import (
	"errors"
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/rs/zerolog/log"
)

// HybridMiddleware accepts EITHER an `sk_…` API key OR a Supabase Auth JWT in
// the Authorization header, and resolves the same fiber locals as the regular
// API key middleware (auth.GetMEI / auth.GetEmpresa).
//
// Use it on endpoints that need to be callable from both:
//   - B2B integrations (API key — long-lived, sk_live_/sk_test_)
//   - The Nota Fácil dashboard (Supabase Auth session — short-lived JWT)
//
// Detection is by prefix: tokens starting with `sk_` are tried as API keys;
// everything else is validated as a JWT. JWTs are forwarded to Supabase Auth
// for verification.
//
// Depois do login, a empresa é a ativa no painel (empresaDoPainel). As locals são
// as mesmas nos dois caminhos, então o handler não precisa saber qual foi usado.
func HybridMiddleware(repo *Repository, supabaseURL, serviceRoleKey string) fiber.Handler {
	return hibrido(repo, supabaseURL, serviceRoleKey, Middleware(repo), empresaDoPainel)
}

// HybridEmpresaUnicaMiddleware é o HybridMiddleware das rotas que emitem nota ou
// guardam certificado sem dizer a empresa: com login, conta com várias empresas
// recebe 409 mesmo com uma delas ativa (empresaUnica).
func HybridEmpresaUnicaMiddleware(repo *Repository, supabaseURL, serviceRoleKey string) fiber.Handler {
	return hibrido(repo, supabaseURL, serviceRoleKey, Middleware(repo), empresaUnica)
}

// HybridNotaMiddleware é o HybridMiddleware das rotas de uma nota (:id): com
// login, responde a empresa que emitiu a nota, mesmo que outra esteja ativa.
func HybridNotaMiddleware(repo *Repository, supabaseURL, serviceRoleKey string) fiber.Handler {
	return hibrido(repo, supabaseURL, serviceRoleKey, Middleware(repo), empresaDaNota)
}

// SessaoEmpresaMiddleware atende as rotas /v1/empresas/:empresa_id/…, em que o
// painel diz por qual empresa quer agir. Só aceita login: a chave de API já
// pertence a uma empresa.
func SessaoEmpresaMiddleware(repo *Repository, supabaseURL, serviceRoleKey string) fiber.Handler {
	recusarChave := func(c *fiber.Ctx) error {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
			"error":      "FORBIDDEN",
			"message":    "esta rota é só do painel. Com chave de API, use /v1/nfse ou /v1/auth/certificate: a chave já define a empresa.",
			"request_id": c.Locals("request_id"),
		})
	}
	return hibrido(repo, supabaseURL, serviceRoleKey, recusarChave, empresaDaRota)
}

func hibrido(repo *Repository, supabaseURL, serviceRoleKey string, comChave fiber.Handler, escolher escolhaEmpresa) fiber.Handler {
	return func(c *fiber.Ctx) error {
		authHeader := c.Get("Authorization")
		if !strings.HasPrefix(authHeader, "Bearer ") {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error":      "INVALID_AUTH",
				"message":    "Authorization: Bearer <key|jwt> header is required",
				"request_id": c.Locals("request_id"),
			})
		}
		token := strings.TrimPrefix(authHeader, "Bearer ")

		// Route by prefix. API keys always start with `sk_` (sk_live_ / sk_test_).
		if strings.HasPrefix(token, "sk_") {
			return comChave(c)
		}

		// JWT path — validate against Supabase Auth.
		if supabaseURL == "" || serviceRoleKey == "" {
			log.Ctx(c.UserContext()).Error().Msg("hybrid auth: JWT path requires SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY")
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
				"error":      "INTERNAL_ERROR",
				"message":    "JWT auth not configured",
				"request_id": c.Locals("request_id"),
			})
		}
		userID, err := validateJWT(c.Context(), supabaseURL, serviceRoleKey, token)
		if err != nil {
			log.Ctx(c.UserContext()).Warn().Err(err).Msg("hybrid auth: JWT validation failed")
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error":      "INVALID_JWT",
				"message":    "Invalid or expired session",
				"request_id": c.Locals("request_id"),
			})
		}

		empresaID, err := escolher(c, repo, userID)
		if err != nil {
			return recusarEscolha(c, userID, err)
		}
		// Cadastro antigo: nenhuma empresa aponta para o usuário, e a conta usa o
		// próprio id dele (ARCH-03).
		if empresaID == uuid.Nil {
			empresaID = userID
		}

		// Se a empresa tem linha em meis, vale a MEI: o painel lê de lá o
		// certificado e a validade, e o upload grava na tabela da local que
		// estiver aqui. RegisterMEI usa o mesmo id nas duas tabelas.
		mei, errM := repo.FindMEI(c.Context(), empresaID)
		if errM == nil {
			c.Locals(localsMEI, mei)
			return c.Next()
		}
		empresa, errE := repo.FindEmpresa(c.Context(), empresaID)
		if errE == nil {
			c.Locals(localsEmpresa, empresa)
			return c.Next()
		}

		log.Ctx(c.UserContext()).Error().
			Str("user_id", userID.String()).
			Err(errM).
			AnErr("empresa_err", errE).
			Msg("hybrid auth: user has no MEI/Empresa row")
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
			"error": "NO_ACCOUNT",
			"message": "Sua sessão é válida mas nenhuma empresa está vinculada a este e-mail. " +
				"Se você acabou de se cadastrar, a vinculação pode levar alguns segundos — recarregue. " +
				"Persistindo, contate o suporte com o request_id.",
			"request_id": c.Locals("request_id"),
		})
	}
}

// recusarEscolha responde quando não dá para saber, ou não é permitido usar, a
// empresa da requisição. Nenhum handler roda depois disso.
func recusarEscolha(c *fiber.Ctx, userID uuid.UUID, err error) error {
	status, codigo, mensagem := fiber.StatusInternalServerError, "INTERNAL_ERROR", "erro ao consultar as empresas da conta"
	switch {
	case errors.Is(err, errSemEscolha):
		status, codigo = fiber.StatusConflict, "EMPRESA_NAO_SELECIONADA"
		mensagem = "Sua conta tem mais de uma empresa. Escolha no painel por qual delas quer continuar."
	case errors.Is(err, errEmpresaNaoInformada):
		// Mesmo código e texto do painel (lib/empresa-da-acao.ts): a tela já sabe mostrar.
		status, codigo = fiber.StatusConflict, "EMPRESA_NAO_INFORMADA"
		mensagem = "Sua conta tem mais de uma empresa. Recarregue a página e confira por qual delas quer continuar. Nada foi enviado."
	case errors.Is(err, errEmpresaAlheia):
		log.Ctx(c.UserContext()).Warn().Str("user_id", userID.String()).Msg("hybrid auth: empresa de outra conta recusada")
		status, codigo, mensagem = fiber.StatusForbidden, "EMPRESA_NAO_AUTORIZADA", "Esta empresa não pertence à sua conta."
	case errors.Is(err, errNotaNaoEncontrada):
		status, codigo, mensagem = fiber.StatusNotFound, "NOT_FOUND", "recurso não encontrado"
	default:
		log.Ctx(c.UserContext()).Error().Err(err).Str("user_id", userID.String()).Msg("hybrid auth: falha ao resolver a empresa")
	}
	return c.Status(status).JSON(fiber.Map{
		"error":      codigo,
		"message":    mensagem,
		"request_id": c.Locals("request_id"),
	})
}
