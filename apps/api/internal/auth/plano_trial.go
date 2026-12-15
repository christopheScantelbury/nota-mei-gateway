package auth

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// ErrSemPlanoTrialMEI indica que a tabela planos não tem nenhum trial ativo e
// gratuito que sirva para MEI. É erro de configuração do catálogo, não do cliente.
var ErrSemPlanoTrialMEI = errors.New("nenhum plano trial gratuito ativo para MEI na tabela planos")

// ErrSemPlanoTrialEmpresa é o mesmo erro de catálogo, no cadastro de ME e EPP.
var ErrSemPlanoTrialEmpresa = errors.New("nenhum plano trial gratuito ativo para ME/EPP na tabela planos")

// consultaLinha é o pedaço de pgx.Tx que as buscas de plano trial usam.
type consultaLinha interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// buscarPlanoTrialMEI devolve o id do plano trial ativo e gratuito para MEI.
//
// Não depende de um nome fixo (#326): em produção o trial ativo é 'Trial MEI' e
// o antigo 'Trial' está inativo; num banco criado só pelas migrations existe
// apenas o 'Trial', com tipo_empresa nulo (NULL = MEI legado).
//
// O nome não garante que o plano é grátis, e o cadastro grava o plano sem criar
// cobrança. Por isso só vale trial com mensalidade zero e sem preço por nota
// excedente (zero ou nulo). Mensalidade nula não prova que é grátis e fica de
// fora. stripe_price_id e stripe_product_id não entram no critério: em produção o
// trial gratuito tem os dois preenchidos.
//
// Com mais de um candidato, vale o 'Trial MEI', depois o tipo mais específico. O
// id fecha o desempate porque o UNIQUE(nome) das migrations não existe em produção.
func buscarPlanoTrialMEI(ctx context.Context, q consultaLinha) (uuid.UUID, error) {
	var id uuid.UUID
	err := q.QueryRow(ctx, `
		SELECT id
		FROM planos
		WHERE ativo = true
		  AND nome ILIKE 'Trial%'
		  AND (tipo_empresa IN ('MEI', 'ALL') OR tipo_empresa IS NULL)
		  AND preco_mensal_brl = 0
		  AND COALESCE(preco_excedente_brl, 0) = 0
		ORDER BY (nome = 'Trial MEI') DESC,
		         CASE tipo_empresa WHEN 'MEI' THEN 0 WHEN 'ALL' THEN 1 ELSE 2 END,
		         emissoes_limite DESC,
		         nome,
		         id
		LIMIT 1
	`).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, ErrSemPlanoTrialMEI
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("buscar plano trial de MEI: %w", err)
	}
	return id, nil
}

// buscarPlanoTrialEmpresa devolve o id do plano trial ativo para ME ou EPP.
//
// O 'Trial ME' continua valendo para os dois tipos enquanto estiver ativo. Se for
// renomeado ou desativado, o cadastro segue com outro trial de ME, depois com o do
// próprio tipo (só a EPP chega ao 'Trial EPP') e depois com um de tipo ALL (#328).
// Dar o 'Trial EPP' à EPP desde o começo é decisão de produto, não deste código.
//
// Plano com mensalidade ou excedente maior que zero fica de fora, porque o
// cadastro não cria cobrança. Aqui preço nulo vale, ao contrário do MEI: é como as
// migrations criam o 'Trial ME' e o 'Trial EPP'. Trial de MEI e trial sem tipo
// (legado de MEI) não servem.
func buscarPlanoTrialEmpresa(ctx context.Context, q consultaLinha, tipo string) (uuid.UUID, error) {
	var id uuid.UUID
	err := q.QueryRow(ctx, `
		SELECT id
		FROM planos
		WHERE ativo = true
		  AND nome ILIKE 'Trial%'
		  AND tipo_empresa IN ('ME', 'ALL', $1)
		  AND COALESCE(preco_mensal_brl, 0) = 0
		  AND COALESCE(preco_excedente_brl, 0) = 0
		ORDER BY (nome = 'Trial ME') DESC,
		         CASE tipo_empresa WHEN 'ME' THEN 0 WHEN 'ALL' THEN 2 ELSE 1 END,
		         emissoes_limite DESC,
		         nome,
		         id
		LIMIT 1
	`, tipo).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, ErrSemPlanoTrialEmpresa
	}
	if err != nil {
		return uuid.Nil, fmt.Errorf("buscar plano trial de %s: %w", tipo, err)
	}
	return id, nil
}
