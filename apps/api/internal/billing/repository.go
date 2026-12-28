// Package billing implements the BillingGuard that enforces monthly emission limits.
package billing

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Plano holds the billing plan data for a MEI or ME/EPP empresa.
type Plano struct {
	ID               uuid.UUID
	Nome             string
	TipoEmpresa      *string // nil = legado MEI
	EmissoesLimite   int
	PrecMensalBRL    float64
	PrecExcedenteBRL float64
	StripePriceID    *string
}

// Atende diz se uma empresa deste tipo pode contratar o plano: ALL serve a todos, a
// EPP contrata os planos de ME e o plano sem tipo é de MEI (catálogo antigo).
func (p *Plano) Atende(tipoEmpresa string) bool {
	tipo := "MEI"
	if p.TipoEmpresa != nil {
		tipo = *p.TipoEmpresa
	}
	return tipo == "ALL" || tipo == tipoEmpresa || (tipo == "ME" && tipoEmpresa == "EPP")
}

// EmpresaBillingInfo holds the minimum empresa data needed by BillingGuard.Check.
type EmpresaBillingInfo struct {
	TrialMe bool
	Tipo    string // "MEI" | "ME" | "EPP"
}

// EmissaoMensal holds the MEI's monthly emission record.
type EmissaoMensal struct {
	ID              uuid.UUID
	MeiID           uuid.UUID
	PlanoID         *uuid.UUID
	PlanoNome       string // populated via LEFT JOIN planos — usado pra detectar trial
	PlanoLimite     int    // notas por mês; sem plano, o mesmo padrão de auth.FindEmpresa
	Competencia     string
	TotalEmitidas   int
	StripeSubID     *string
	StripeSubStatus *string
	StripeSubItemID *string // metered billing item for overage reporting
}

// IsTrialPlanName retorna true quando o plano é o trial gratuito (MEI/ME/EPP).
// Em trial, QUALQUER tentativa de emissão consome cota — autorizada, rejeitada
// ou cancelada — pra evitar abuso de "tenta várias vezes ajustando o payload".
// Em planos pagos só nota AUTORIZADA conta.
func IsTrialPlanName(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	return n == "" || strings.HasPrefix(n, "trial")
}

// Repository handles billing-related database operations.
type Repository struct {
	db *supabase.Client
}

// NewRepository creates a billing Repository.
func NewRepository(db *supabase.Client) *Repository {
	return &Repository{db: db}
}

// linhaIncompleta é a linha do mês (em) sem plano e sem outra assinatura. Linha com plano,
// ou com uma assinatura diferente da anterior, já foi preenchida por alguém e não muda.
const linhaIncompleta = `(em.plano_id IS NULL AND (
	em.stripe_subscription_id IS NULL OR em.stripe_subscription_id = EXCLUDED.stripe_subscription_id))`

// completarLinha preenche só o que falta na linha do mês. O contador fica como está.
const completarLinha = `
	mei_id   = COALESCE(em.mei_id, EXCLUDED.mei_id),
	plano_id = CASE WHEN ` + linhaIncompleta + `
	           THEN EXCLUDED.plano_id ELSE em.plano_id END,
	stripe_subscription_id = CASE WHEN ` + linhaIncompleta + `
	           THEN EXCLUDED.stripe_subscription_id ELSE em.stripe_subscription_id END,
	stripe_subscription_status = CASE WHEN ` + linhaIncompleta + `
	           THEN COALESCE(em.stripe_subscription_status, EXCLUDED.stripe_subscription_status)
	           ELSE em.stripe_subscription_status END,
	stripe_subscription_item_id = CASE WHEN ` + linhaIncompleta + `
	           THEN COALESCE(em.stripe_subscription_item_id, EXCLUDED.stripe_subscription_item_id)
	           ELSE em.stripe_subscription_item_id END`

// GetOrCreateEmissaoMensalEmpresa devolve a linha do mês atual da empresa (MEI, ME ou EPP).
//
// Se a linha ainda não existe, nasce com o plano e os dados de cobrança do último mês da
// empresa: na virada, a primeira nota pode sair antes de RenewMonth. Sem mês anterior, a
// linha nasce sem plano, que vale como Trial.
//
// É uma instrução só, então pedidos ao mesmo tempo criam uma linha só (SCALE-01). O DO UPDATE
// também faz o RETURNING devolver a linha que já existia.
func (r *Repository) GetOrCreateEmissaoMensalEmpresa(ctx context.Context, empresaID uuid.UUID) (*EmissaoMensal, error) {
	row := r.db.Pool().QueryRow(ctx, `
		WITH mes AS (
			SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM') AS atual
		), upserted AS (
			INSERT INTO emissoes_mensais AS em (
				mei_id, empresa_id, plano_id, competencia, total_emitidas,
				stripe_subscription_id, stripe_subscription_status, stripe_subscription_item_id
			)
			SELECT
				(SELECT m.id FROM meis m WHERE m.id = $1), $1, ult.plano_id, mes.atual, 0,
				ult.stripe_subscription_id, ult.stripe_subscription_status, ult.stripe_subscription_item_id
			FROM mes
			LEFT JOIN LATERAL (
				SELECT a.plano_id, a.stripe_subscription_id,
				       a.stripe_subscription_status, a.stripe_subscription_item_id
				FROM emissoes_mensais a
				WHERE a.empresa_id = $1 AND a.competencia < mes.atual
				ORDER BY a.competencia DESC
				LIMIT 1
			) ult ON true
			ON CONFLICT (empresa_id, competencia) DO UPDATE SET `+completarLinha+`
			RETURNING id, empresa_id, plano_id, competencia, total_emitidas,
			          stripe_subscription_id, stripe_subscription_status,
			          stripe_subscription_item_id
		)
		SELECT u.id, u.empresa_id, u.plano_id, COALESCE(p.nome, '') AS plano_nome,
		       COALESCE(p.emissoes_limite, 5) AS plano_limite,
		       u.competencia, u.total_emitidas,
		       u.stripe_subscription_id, u.stripe_subscription_status,
		       u.stripe_subscription_item_id
		FROM upserted u
		LEFT JOIN planos p ON p.id = u.plano_id
	`, empresaID)

	var em EmissaoMensal
	if err := row.Scan(
		&em.ID, &em.MeiID, &em.PlanoID, &em.PlanoNome, &em.PlanoLimite,
		&em.Competencia, &em.TotalEmitidas,
		&em.StripeSubID, &em.StripeSubStatus, &em.StripeSubItemID,
	); err != nil {
		return nil, err
	}
	return &em, nil
}

// RenewMonth creates the emissoes_mensais row for the given competencia for
// every owner (MEI and ME/EPP) that has a previous row, carrying forward the
// plan AND the Stripe subscription fields from its most recent competência.
// A row that already exists without a plan gets the same fields; its counter and
// any row already filled in stay as they are (see completarLinha).
// Returns the number of rows created or completed.
//
// Antes só percorria `meis`: empresas ME/EPP nunca eram renovadas e, na virada
// do mês, a primeira emissão criava a linha sem plano → Trial (limite 5) até
// o aniversário da assinatura no Stripe. E sem stripe_subscription_id na linha
// nova, invoice.paid/payment_failed (que filtram por ele na competência atual)
// não atualizavam nada e o metered billing perdia o subscription_item.
//
// Fonte = última linha por empresa_id (MEI tem empresa_id == mei_id, ARCH-03).
// WHERE EXISTS (empresas) mantém a proteção do #256: um dono órfão é ignorado
// em vez de violar a FK e derrubar a renovação de todo mundo.
func (r *Repository) RenewMonth(ctx context.Context, competencia string) (int, error) {
	tag, err := r.db.Pool().Exec(ctx, `
		INSERT INTO emissoes_mensais AS em (
			mei_id, empresa_id, plano_id, competencia, total_emitidas,
			stripe_subscription_id, stripe_subscription_status, stripe_subscription_item_id
		)
		SELECT
			COALESCE(last.mei_id, (SELECT m.id FROM meis m WHERE m.id = last.empresa_id)),
			last.empresa_id, last.plano_id, $1, 0,
			last.stripe_subscription_id, last.stripe_subscription_status, last.stripe_subscription_item_id
		FROM (
			SELECT DISTINCT ON (a.empresa_id)
			       a.mei_id, a.empresa_id, a.plano_id,
			       a.stripe_subscription_id, a.stripe_subscription_status, a.stripe_subscription_item_id
			FROM emissoes_mensais a
			WHERE a.empresa_id IS NOT NULL
			  AND a.competencia < $1
			ORDER BY a.empresa_id, a.competencia DESC
		) last
		WHERE EXISTS (SELECT 1 FROM empresas e WHERE e.id = last.empresa_id)
		  AND (last.mei_id IS NULL OR EXISTS (SELECT 1 FROM meis m WHERE m.id = last.mei_id))
		ON CONFLICT (empresa_id, competencia) DO UPDATE SET `+completarLinha+`
		WHERE (em.mei_id IS NULL AND EXCLUDED.mei_id IS NOT NULL)
		   OR (`+linhaIncompleta+` AND (EXCLUDED.plano_id IS NOT NULL
		       OR EXCLUDED.stripe_subscription_id IS DISTINCT FROM em.stripe_subscription_id))
	`, competencia)
	if err != nil {
		return 0, err
	}
	return int(tag.RowsAffected()), nil
}

// IncrementEmitidas atomically increments the MEI's monthly emission counter.
func (r *Repository) IncrementEmitidas(ctx context.Context, meiID uuid.UUID) (int, error) {
	row := r.db.Pool().QueryRow(ctx, `
		UPDATE emissoes_mensais
		SET total_emitidas = total_emitidas + 1
		WHERE mei_id = $1
		  AND competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
		RETURNING total_emitidas
	`, meiID)

	var total int
	if err := row.Scan(&total); err != nil {
		return 0, err
	}
	return total, nil
}

// IncrementEmitidasEmpresa atomically increments the ME/EPP monthly emission counter.
// Uses empresa_id column (guaranteed NOT NULL for all rows after ARCH-03).
func (r *Repository) IncrementEmitidasEmpresa(ctx context.Context, empresaID uuid.UUID) (int, error) {
	row := r.db.Pool().QueryRow(ctx, `
		UPDATE emissoes_mensais
		SET total_emitidas = total_emitidas + 1
		WHERE empresa_id = $1
		  AND competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
		RETURNING total_emitidas
	`, empresaID)

	var total int
	if err := row.Scan(&total); err != nil {
		return 0, err
	}
	return total, nil
}

// GetEmpresaBillingInfo returns the trial status and tipo for a given empresa.
// Called by BillingGuard.Check to determine whether the trial bypass applies.
func (r *Repository) GetEmpresaBillingInfo(ctx context.Context, empresaID uuid.UUID) (*EmpresaBillingInfo, error) {
	var info EmpresaBillingInfo
	err := r.db.Pool().QueryRow(ctx,
		`SELECT trial_me, tipo FROM empresas WHERE id = $1`,
		empresaID,
	).Scan(&info.TrialMe, &info.Tipo)
	if err != nil {
		return nil, fmt.Errorf("GetEmpresaBillingInfo: %w", err)
	}
	return &info, nil
}

// FindStripeCustomer devolve o cliente do Stripe da empresa, ou "" quando ela
// ainda não assinou. O id da empresa de um MEI é o mesmo nas duas tabelas; a
// assinatura feita como MEI fica em meis e a feita como ME/EPP, em empresas.
// Por isso a tabela do tipo atual vem primeiro e a outra só completa.
func (r *Repository) FindStripeCustomer(ctx context.Context, empresaID uuid.UUID) (string, error) {
	var cliente string
	err := r.db.Pool().QueryRow(ctx, `
		SELECT COALESCE(
			CASE WHEN e.tipo <> 'MEI' THEN NULLIF(e.stripe_customer_id, '') END,
			NULLIF(m.stripe_customer_id, ''),
			NULLIF(e.stripe_customer_id, ''),
			'')
		FROM (SELECT $1::uuid AS id) alvo
		LEFT JOIN empresas e ON e.id = alvo.id
		LEFT JOIN meis     m ON m.id = alvo.id
	`, empresaID).Scan(&cliente)
	if err != nil {
		return "", fmt.Errorf("FindStripeCustomer: %w", err)
	}
	return cliente, nil
}

// GetPlano returns the active plan for a given plan ID.
// If planoID is nil, falls back to the Trial plan for the given tipoEmpresa
// (e.g. "Trial ME" for tipo="ME").
func (r *Repository) GetPlano(ctx context.Context, planoID *uuid.UUID, tipoEmpresa string) (*Plano, error) {
	var p Plano
	var err error

	if planoID != nil {
		err = r.db.Pool().QueryRow(ctx, `
			SELECT id, nome, tipo_empresa, emissoes_limite,
			       COALESCE(preco_mensal_brl, 0),
			       COALESCE(preco_excedente_brl, 0),
			       stripe_price_id
			FROM planos
			WHERE id = $1 AND ativo = true
		`, *planoID).Scan(
			&p.ID, &p.Nome, &p.TipoEmpresa, &p.EmissoesLimite,
			&p.PrecMensalBRL, &p.PrecExcedenteBRL, &p.StripePriceID,
		)
	} else {
		// Fallback: buscar plano Trial do tipo da empresa
		err = r.db.Pool().QueryRow(ctx, `
			SELECT id, nome, tipo_empresa, emissoes_limite,
			       COALESCE(preco_mensal_brl, 0),
			       COALESCE(preco_excedente_brl, 0),
			       stripe_price_id
			FROM planos
			WHERE ativo = true
			  AND (tipo_empresa = $1 OR tipo_empresa = 'ALL')
			  AND nome ILIKE 'Trial%'
			ORDER BY emissoes_limite DESC
			LIMIT 1
		`, tipoEmpresa).Scan(
			&p.ID, &p.Nome, &p.TipoEmpresa, &p.EmissoesLimite,
			&p.PrecMensalBRL, &p.PrecExcedenteBRL, &p.StripePriceID,
		)
	}
	if err != nil {
		return nil, fmt.Errorf("GetPlano(tipo=%s): %w", tipoEmpresa, err)
	}
	return &p, nil
}

// slugToPlanoNome maps the frontend slug (sent in POST /v1/billing/checkout body)
// to the canonical plan name stored in the planos table.
//
// MEI: trial-mei, avulso, mensal, plus, premium
// ME/EPP: trial-me, start, pro, business
// Legacy keys (starter/basic) accepted for backward compatibility.
func slugToPlanoNome(slug string) string {
	switch strings.ToLower(strings.TrimSpace(slug)) {
	case "trial-mei", "trial_mei":
		return "Trial MEI"
	case "avulso":
		return "Avulso MEI"
	case "mensal", "mei-mensal":
		return "MEI Mensal"
	case "plus", "mei-plus":
		return "MEI Plus"
	case "premium", "mei-premium":
		return "MEI Premium"
	case "trial-me", "trial_me":
		return "Trial ME"
	case "start", "me-start":
		return "ME Start"
	case "pro", "me-pro":
		return "ME Pro"
	case "business", "me-business":
		return "ME Business"
	// Legacy keys (pre-2026-06)
	case "starter":
		return "ME Start"
	case "basic":
		return "MEI Plus"
	}
	return ""
}

// FindPlanoBySlug busca na tabela planos o plano ativo que corresponde ao slug do
// checkout. Devolve nil, sem erro, quando o slug não existe ou o plano não está no banco.
func (r *Repository) FindPlanoBySlug(ctx context.Context, slug string) (*Plano, error) {
	nome := slugToPlanoNome(slug)
	if nome == "" {
		return nil, nil
	}
	var p Plano
	err := r.db.Pool().QueryRow(ctx, `
		SELECT id, nome, tipo_empresa, stripe_price_id
		FROM planos
		WHERE nome = $1 AND ativo = true
		LIMIT 1
	`, nome).Scan(&p.ID, &p.Nome, &p.TipoEmpresa, &p.StripePriceID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("FindPlanoBySlug(%s): %w", slug, err)
	}
	return &p, nil
}

// FindTipoEmpresa devolve o tipo atual da empresa (MEI, ME ou EPP). Quem migrou de
// MEI para ME continua com a chave antiga, então o tipo vem sempre do cadastro. Sem
// linha em empresas é o MEI antigo.
func (r *Repository) FindTipoEmpresa(ctx context.Context, empresaID uuid.UUID) (string, error) {
	var tipo string
	err := r.db.Pool().QueryRow(ctx, `SELECT tipo FROM empresas WHERE id = $1`, empresaID).Scan(&tipo)
	if errors.Is(err, pgx.ErrNoRows) {
		return "MEI", nil
	}
	if err != nil {
		return "", fmt.Errorf("FindTipoEmpresa: %w", err)
	}
	return tipo, nil
}
