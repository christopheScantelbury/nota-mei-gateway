package auth

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// ErrSemPlanoTrialMEI indica que a tabela planos não tem nenhum trial ativo que
// sirva para MEI. É erro de configuração do catálogo, não do cliente.
var ErrSemPlanoTrialMEI = errors.New("nenhum plano trial ativo para MEI na tabela planos")

// consultaLinha é o pedaço de pgx.Tx que buscarPlanoTrialMEI usa.
type consultaLinha interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// buscarPlanoTrialMEI devolve o id do plano trial ativo para MEI.
//
// Não depende de um nome fixo (#326): em produção o trial ativo é 'Trial MEI' e
// o antigo 'Trial' está inativo; num banco criado só pelas migrations existe
// apenas o 'Trial', com tipo_empresa nulo (NULL = MEI legado). O critério é o do
// fallback de billing.GetPlano, mais o tipo nulo. Com mais de um candidato, vale
// o 'Trial MEI', depois o tipo mais específico. O id fecha o desempate porque o
// UNIQUE(nome) das migrations não existe em produção.
func buscarPlanoTrialMEI(ctx context.Context, q consultaLinha) (uuid.UUID, error) {
	var id uuid.UUID
	err := q.QueryRow(ctx, `
		SELECT id
		FROM planos
		WHERE ativo = true
		  AND nome ILIKE 'Trial%'
		  AND (tipo_empresa IN ('MEI', 'ALL') OR tipo_empresa IS NULL)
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
