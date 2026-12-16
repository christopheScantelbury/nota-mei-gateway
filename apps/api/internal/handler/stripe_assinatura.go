package handler

import (
	"context"
	"errors"
	"fmt"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/rs/zerolog/log"
	stripelib "github.com/stripe/stripe-go/v81"
)

// sincronizarAssinatura deixa o plano da empresa igual ao que está no Stripe agora.
//
// O evento só diz qual assinatura mudou; o estado é lido na hora. Assim um evento
// atrasado não traz de volta um estado antigo, e a ordem de chegada não importa.
//
// Só a assinatura atual da empresa mexe no plano. Para as outras, devolve nil e nada
// é gravado.
func (h *StripeWebhookHandler) sincronizarAssinatura(ctx context.Context, subID string) (*stripelib.Subscription, error) {
	h.assinaturas.Lock()
	defer h.assinaturas.Unlock()

	sub, err := billing.BuscarAssinatura(ctx, subID)
	if err != nil {
		return nil, fmt.Errorf("ler assinatura no Stripe: %w", err)
	}
	empresaID, err := h.empresaDaAssinatura(ctx, sub)
	if err != nil {
		return nil, err
	}
	if empresaID == uuid.Nil {
		log.Ctx(ctx).Warn().Str("sub_id", sub.ID).Msg("assinatura sem empresa nos dados, plano não atualizado")
		return nil, nil
	}

	repo := billing.NewRepository(h.db)
	atual, err := repo.FindAssinaturaAtual(ctx, empresaID)
	if err != nil {
		return nil, err
	}
	vale, err := assinaturaVale(ctx, atual, sub)
	if err != nil {
		return nil, err
	}
	if !vale {
		log.Ctx(ctx).Info().Str("sub_id", sub.ID).Str("status", string(sub.Status)).Str("atual", atual.ID).
			Msg("evento não é da assinatura atual da empresa, plano mantido")
		return nil, nil
	}

	planoID, err := h.planoDaAssinatura(ctx, repo, empresaID, atual, sub)
	if err != nil {
		return nil, err
	}
	// Tudo ou nada: se uma gravação falha, o Stripe reenvia o evento e o reenvio ainda
	// encontra a empresa no Trial, com a cota por recalcular.
	err = pgx.BeginFunc(ctx, h.db.Pool(), func(tx pgx.Tx) error {
		vinhaDoTrial, err := estaEmTrial(ctx, tx, empresaID)
		if err != nil {
			return err
		}
		if err := gravarAssinatura(ctx, tx, empresaID, sub, planoID); err != nil {
			return err
		}
		if err := encerrarTrialME(ctx, tx, empresaID); err != nil {
			return err
		}
		if !vinhaDoTrial {
			return nil
		}
		return recalcularCotaAposUpgrade(ctx, tx, empresaID, planoID)
	})
	if err != nil {
		return nil, fmt.Errorf("gravar a assinatura da empresa: %w", err)
	}
	if h.billingGrd != nil {
		h.billingGrd.InvalidateEmpresa(ctx, empresaID)
		if err := h.billingGrd.InvalidateSubscriptionCache(ctx, empresaID); err != nil {
			log.Ctx(ctx).Warn().Err(err).Str("empresa_id", empresaID.String()).Msg("assinatura: falha ao limpar o cache do status")
		}
	}
	return sub, nil
}

// encerrarTrialME tira a ME/EPP com plano da liberação do trial.
func encerrarTrialME(ctx context.Context, tx pgx.Tx, empresaID uuid.UUID) error {
	_, err := tx.Exec(ctx, `
		UPDATE empresas SET trial_me = false, updated_at = NOW() WHERE id = $1 AND tipo <> 'MEI' AND trial_me
	`, empresaID)
	if err != nil {
		return fmt.Errorf("encerrar o trial da empresa: %w", err)
	}
	return nil
}

// assinaturaVale decide se a assinatura do evento é, ou passa a ser, a atual da empresa.
func assinaturaVale(ctx context.Context, atual billing.AssinaturaAtual, sub *stripelib.Subscription) (bool, error) {
	// Primeiro pagamento não concluído: a empresa continua com o que tinha.
	if sub.Status == stripelib.SubscriptionStatusIncomplete {
		return false, nil
	}
	if atual.ID == sub.ID {
		// O fim já foi gravado. Repetir apagaria um plano dado à empresa depois dele.
		return !atual.Encerrada() || billing.AssinaturaCobra(sub.Status), nil
	}
	if !billing.AssinaturaCobra(sub.Status) {
		return false, nil
	}
	if atual.ID == "" || atual.Encerrada() {
		return true, nil
	}
	// O aviso do fim da atual pode ainda não ter chegado, então vale o que o Stripe diz.
	// Se as duas cobram, fica a mais nova.
	outra, err := billing.BuscarAssinatura(ctx, atual.ID)
	if billing.AssinaturaNaoExiste(err) {
		return true, nil
	}
	if err != nil {
		return false, fmt.Errorf("ler a assinatura atual no Stripe: %w", err)
	}
	return !billing.AssinaturaCobra(outra.Status) || sub.Created > outra.Created, nil
}

// empresaDaAssinatura usa os dados gravados pelo checkout. Assinatura sem esses dados ainda
// pode estar gravada numa empresa. uuid.Nil quer dizer que nenhuma foi achada.
func (h *StripeWebhookHandler) empresaDaAssinatura(ctx context.Context, sub *stripelib.Subscription) (uuid.UUID, error) {
	if dono := billing.DonoDaAssinatura(sub); dono != "" {
		id, err := uuid.Parse(dono)
		if err != nil {
			return uuid.Nil, fmt.Errorf("empresa inválida nos dados da assinatura: %w", err)
		}
		return id, nil
	}
	var id uuid.UUID
	err := h.db.Pool().QueryRow(ctx, `
		SELECT empresa_id FROM emissoes_mensais WHERE stripe_subscription_id = $1 ORDER BY competencia DESC LIMIT 1
	`, sub.ID).Scan(&id)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, fmt.Errorf("achar a empresa da assinatura: %w", err)
	}
	return id, nil
}

// planoDaAssinatura devolve o plano que a empresa passa a ter, ou uuid.Nil para manter
// o que está gravado. Assinatura encerrada volta ao Trial do tipo da empresa.
//
// O preço vem primeiro porque muda quando o plano é trocado no Stripe; os dados do
// checkout continuam os da contratação e só servem quando o preço não está no banco.
func (h *StripeWebhookHandler) planoDaAssinatura(
	ctx context.Context, repo *billing.Repository, empresaID uuid.UUID, atual billing.AssinaturaAtual, sub *stripelib.Subscription,
) (uuid.UUID, error) {
	if !billing.AssinaturaCobra(sub.Status) {
		tipo, err := repo.FindTipoEmpresa(ctx, empresaID)
		if err != nil {
			return uuid.Nil, err
		}
		trial, err := repo.GetPlano(ctx, nil, tipo)
		if errors.Is(err, pgx.ErrNoRows) {
			log.Ctx(ctx).Warn().Str("sub_id", sub.ID).Str("tipo_empresa", tipo).
				Msg("assinatura encerrada, mas não há plano Trial para o tipo; plano mantido")
			return uuid.Nil, nil
		}
		if err != nil {
			return uuid.Nil, err
		}
		return trial.ID, nil
	}

	var precos []string
	if sub.Items != nil {
		for _, item := range sub.Items.Data {
			if item.Price != nil {
				precos = append(precos, item.Price.ID)
			}
		}
	}
	var plano uuid.UUID
	err := h.db.Pool().QueryRow(ctx, `
		SELECT id FROM planos WHERE stripe_price_id = ANY($1) AND ativo LIMIT 1
	`, precos).Scan(&plano)
	if err == nil {
		return plano, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, fmt.Errorf("achar o plano pelo preço: %w", err)
	}
	if atual.ID == sub.ID && atual.PlanoPago != uuid.Nil {
		log.Ctx(ctx).Warn().Str("sub_id", sub.ID).Strs("precos", precos).
			Msg("preço da assinatura não está em nenhum plano ativo; plano mantido")
		return atual.PlanoPago, nil
	}
	plano, _ = uuid.Parse(sub.Metadata["plano_id"])
	if plano == uuid.Nil {
		log.Ctx(ctx).Warn().Str("sub_id", sub.ID).Strs("precos", precos).Msg("assinatura sem plano conhecido")
	}
	return plano, nil
}

// gravarAssinatura põe a assinatura na linha do mês, criando a linha se faltar. O
// contador de notas não muda. Sem plano, fica o que estiver gravado.
func gravarAssinatura(
	ctx context.Context, tx pgx.Tx, empresaID uuid.UUID, sub *stripelib.Subscription, planoID uuid.UUID,
) error {
	tag, err := tx.Exec(ctx, `
		INSERT INTO emissoes_mensais (
			mei_id, empresa_id, competencia, total_emitidas,
			stripe_subscription_id, stripe_subscription_status, plano_id)
		SELECT (SELECT id FROM meis WHERE id = e.id), e.id, to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'), 0,
		       $2, $3, $4
		FROM empresas e WHERE e.id = $1
		ON CONFLICT (empresa_id, competencia) DO UPDATE
		SET stripe_subscription_id     = EXCLUDED.stripe_subscription_id,
		    stripe_subscription_status = EXCLUDED.stripe_subscription_status,
		    plano_id                   = COALESCE(EXCLUDED.plano_id, emissoes_mensais.plano_id)
	`, empresaID, sub.ID, string(sub.Status), uuid.NullUUID{UUID: planoID, Valid: planoID != uuid.Nil})
	if err != nil {
		return fmt.Errorf("linha do mês: %w", err)
	}
	if tag.RowsAffected() == 0 {
		log.Ctx(ctx).Warn().Str("sub_id", sub.ID).Str("empresa_id", empresaID.String()).
			Msg("a empresa da assinatura não existe mais, plano não gravado")
	}
	return nil
}
