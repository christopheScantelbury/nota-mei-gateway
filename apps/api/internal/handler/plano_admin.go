package handler

import (
	"context"
	"errors"
	"fmt"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/rs/zerolog/log"
	stripelib "github.com/stripe/stripe-go/v81"
)

// trocaDePlano é o pedido do painel admin já conferido.
type trocaDePlano struct {
	admin     uuid.UUID
	empresaID uuid.UUID
	tipo      string
	plano     *billing.Plano
}

// TrocarPlanoPeloAdmin atende PATCH /v1/auth/admin/empresas/:empresa_id/plano, com a
// sessão do painel e o corpo {conta_id, plano_id}.
//
// Dá à empresa um plano sem cobrança. Quem tem assinatura em aberto não troca por aqui:
// o próximo aviso dela desfaria a troca.
func (h *StripeWebhookHandler) TrocarPlanoPeloAdmin(c *fiber.Ctx) error {
	ctx := c.Context()
	recusar := func(status int, codigo, mensagem string) error {
		return c.Status(status).JSON(fiber.Map{
			"error": codigo, "message": mensagem, "request_id": c.Locals("request_id"),
		})
	}
	falhou := func(etapa string, err error) error {
		log.Ctx(ctx).Error().Err(err).Msg("plano pelo admin: falha ao " + etapa)
		return recusar(fiber.StatusInternalServerError, "DB_ERROR",
			"Não foi possível trocar o plano agora. Nada foi alterado. Tente de novo em instantes.")
	}

	admin, ok := c.Locals("jwt_user_id").(uuid.UUID)
	if !ok {
		return recusar(fiber.StatusUnauthorized, "UNAUTHORIZED", "Sua sessão acabou. Entre de novo.")
	}
	pode, err := h.podeTrocarPlano(ctx, admin)
	if err != nil {
		return falhou("conferir a permissão", err)
	}
	if !pode {
		return recusar(fiber.StatusForbidden, "FORBIDDEN", "Você não tem permissão para trocar planos.")
	}

	var corpo struct {
		ContaID uuid.UUID `json:"conta_id"`
		PlanoID uuid.UUID `json:"plano_id"`
	}
	empresaID, err := uuid.Parse(c.Params("empresa_id"))
	if err != nil || c.BodyParser(&corpo) != nil || corpo.ContaID == uuid.Nil || corpo.PlanoID == uuid.Nil {
		return recusar(fiber.StatusUnprocessableEntity, "VALIDATION_ERROR", "Informe a empresa e o plano.")
	}
	troca := trocaDePlano{admin: admin, empresaID: empresaID}

	// No MEI antigo a empresa tem o id da conta e pode estar sem user_id.
	err = h.db.Pool().QueryRow(ctx, `
		SELECT tipo FROM empresas WHERE id = $1 AND COALESCE(user_id, id) = $2
	`, empresaID, corpo.ContaID).Scan(&troca.tipo)
	if errors.Is(err, pgx.ErrNoRows) {
		return recusar(fiber.StatusNotFound, "NOT_FOUND", "Empresa não encontrada nesta conta.")
	}
	if err != nil {
		return falhou("ler a empresa", err)
	}
	repo := billing.NewRepository(h.db)
	troca.plano, err = repo.GetPlano(ctx, &corpo.PlanoID, troca.tipo)
	if errors.Is(err, pgx.ErrNoRows) {
		return recusar(fiber.StatusNotFound, "NOT_FOUND", "Plano não encontrado ou inativo. Recarregue a página.")
	}
	if err != nil {
		return falhou("ler o plano", err)
	}
	if !troca.plano.Atende(troca.tipo) {
		return recusar(fiber.StatusUnprocessableEntity, "PLANO_DE_OUTRO_TIPO",
			fmt.Sprintf("O plano %s não atende empresa %s.", troca.plano.Nome, troca.tipo))
	}

	// Entre a consulta ao Stripe e a gravação, nenhum aviso de assinatura é processado.
	h.assinaturas.Lock()
	defer h.assinaturas.Unlock()

	aberta, err := repo.FindAssinaturaEmAberto(ctx, empresaID)
	if err != nil {
		log.Ctx(ctx).Error().Err(err).Str("empresa_id", empresaID.String()).Msg("plano pelo admin: falha ao conferir a assinatura")
		return recusar(fiber.StatusBadGateway, "STRIPE_ERROR",
			"Não foi possível conferir a assinatura desta empresa. Nada foi alterado. Tente de novo em instantes.")
	}
	if aberta != nil {
		return recusar(fiber.StatusConflict, "ASSINATURA_EM_ABERTO", explicarEmAberto(aberta.Status)+" Nada foi alterado.")
	}

	var antes string
	err = pgx.BeginFunc(ctx, h.db.Pool(), func(tx pgx.Tx) (err error) {
		antes, err = darPlano(ctx, tx, troca)
		return err
	})
	if err != nil {
		return falhou("gravar o plano", err)
	}
	log.Ctx(ctx).Info().
		Str("admin_id", admin.String()).Str("empresa_id", empresaID.String()).
		Str("antes", antes).Str("depois", troca.plano.Nome).
		Msg("plano trocado pelo admin")

	// Sem o cache limpo, a emissão pode ver o status antigo até ele vencer.
	h.billingGrd.InvalidateEmpresa(ctx, empresaID)
	errCache := h.billingGrd.InvalidateSubscriptionCache(ctx, empresaID)
	if errCache != nil {
		log.Ctx(ctx).Warn().Err(errCache).Str("empresa_id", empresaID.String()).Msg("plano pelo admin: falha ao limpar o cache do status")
	}
	return c.JSON(fiber.Map{"plano": troca.plano.Nome, "vale_agora": errCache == nil})
}

// podeTrocarPlano exige admin ativo com escrita na tela de usuários. O super_admin
// escreve em todas; a permissão de /admin vale para as telas de dentro.
func (h *StripeWebhookHandler) podeTrocarPlano(ctx context.Context, usuario uuid.UUID) (pode bool, err error) {
	err = h.db.Pool().QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM admin_users a
			WHERE a.user_id = $1 AND a.ativo
			  AND (a.role = 'super_admin' OR EXISTS (
				SELECT 1 FROM admin_page_grants g
				WHERE g.user_id = a.user_id AND g.can_write AND g.page_path IN ('/admin', '/admin/usuarios')))
		)
	`, usuario).Scan(&pode)
	return pode, err
}

// darPlano grava o plano sem assinatura na linha do mês e devolve o nome do anterior.
// Plano sem assinatura libera a emissão e se repete nos meses seguintes.
func darPlano(ctx context.Context, tx pgx.Tx, troca trocaDePlano) (antes string, err error) {
	mes, err := billing.LinhaDoMes(ctx, tx, troca.empresaID)
	if err != nil {
		return "", fmt.Errorf("linha do mês: %w", err)
	}
	vinhaDoTrial := billing.IsTrialPlanName(mes.PlanoNome)
	vaiParaTrial := billing.IsTrialPlanName(troca.plano.Nome)
	if vaiParaTrial {
		if err := nfse.ContarPendentes(ctx, tx, mes.ID); err != nil {
			return "", err
		}
	}
	if _, err := tx.Exec(ctx, `
		UPDATE emissoes_mensais
		SET plano_id = $2, stripe_subscription_id = NULL, stripe_subscription_status = NULL,
		    stripe_subscription_item_id = NULL, renovacao_em = NULL
		WHERE id = $1
	`, mes.ID, troca.plano.ID); err != nil {
		return "", fmt.Errorf("gravar o plano: %w", err)
	}

	// A última assinatura gravada passa a ser a de um mês anterior. O Stripe já disse que
	// ela acabou; com o fim gravado, um aviso atrasado dela não mexe mais no plano.
	if _, err := tx.Exec(ctx, `
		UPDATE emissoes_mensais SET stripe_subscription_status = 'canceled'
		WHERE id = (
			SELECT id FROM emissoes_mensais
			WHERE empresa_id = $1 AND stripe_subscription_id <> ''
			ORDER BY competencia DESC LIMIT 1
		) AND COALESCE(stripe_subscription_status, '') NOT IN ('canceled', 'incomplete_expired')
	`, troca.empresaID); err != nil {
		return "", fmt.Errorf("gravar o fim da assinatura anterior: %w", err)
	}

	if !vaiParaTrial {
		if err := encerrarTrialME(ctx, tx, troca.empresaID); err != nil {
			return "", err
		}
		if vinhaDoTrial {
			if err := recalcularCotaAposUpgrade(ctx, tx, troca.empresaID, troca.plano.ID); err != nil {
				return "", err
			}
		}
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO admin_audit_log (user_id, action, target_kind, target_id, before_data, after_data)
		SELECT $1, 'empresa_plan_change', 'empresa', em.empresa_id::text,
		       jsonb_build_object('plano', NULLIF($3::text, ''), 'total_emitidas', $4::int),
		       jsonb_build_object('plano', $5::text, 'total_emitidas', em.total_emitidas, 'competencia', em.competencia)
		FROM emissoes_mensais em WHERE em.id = $2
	`, troca.admin, mes.ID, mes.PlanoNome, mes.TotalEmitidas, troca.plano.Nome); err != nil {
		return "", fmt.Errorf("registrar a troca: %w", err)
	}
	return mes.PlanoNome, nil
}

// explicarEmAberto diz ao admin por que a empresa com esta assinatura não troca de plano
// pelo painel.
func explicarEmAberto(status stripelib.SubscriptionStatus) string {
	switch status {
	case stripelib.SubscriptionStatusActive, stripelib.SubscriptionStatusTrialing:
		return "Esta empresa tem uma assinatura ativa. A próxima atualização da assinatura desfaria a troca feita aqui."
	case stripelib.SubscriptionStatusPastDue, stripelib.SubscriptionStatusUnpaid:
		return "Esta empresa tem uma assinatura com pagamento em atraso. Quando o pagamento entrar, o plano da assinatura voltaria."
	case stripelib.SubscriptionStatusIncomplete:
		return "Esta empresa tem uma assinatura esperando o primeiro pagamento. Se ele não entrar em até um dia, a assinatura expira e a troca fica liberada."
	case stripelib.SubscriptionStatusPaused:
		return "Esta empresa tem uma assinatura pausada. Se ela for retomada, a troca feita aqui seria desfeita."
	}
	return "Esta empresa tem uma assinatura que ainda não foi encerrada. Uma atualização dela desfaria a troca feita aqui."
}
