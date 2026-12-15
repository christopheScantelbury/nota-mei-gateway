package auth

import (
	"context"
	"errors"

	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Uma conta do painel pode ter várias empresas (#341). Estas regras dizem por
// qual delas uma requisição com login responde. A chave de API já pertence a uma
// empresa e não passa por aqui.

var (
	// errSemEscolha: a conta tem várias empresas e nenhuma está ativa no painel.
	errSemEscolha = errors.New("conta com várias empresas e nenhuma escolhida")
	// errEmpresaNaoInformada: a conta tem várias empresas, e o pedido de emitir ou
	// de guardar certificado não diz por qual delas.
	errEmpresaNaoInformada = errors.New("conta com várias empresas e pedido sem empresa")
	// errEmpresaAlheia: a empresa pedida não é da conta.
	errEmpresaAlheia = errors.New("empresa não pertence ao usuário")
	// errNotaNaoEncontrada: a nota não existe ou é de empresa de outra conta.
	errNotaNaoEncontrada = errors.New("nota não encontrada para o usuário")
)

// escolhaEmpresa devolve o id da empresa que responde pela requisição, ou
// uuid.Nil quando nenhuma empresa aponta para o usuário (cadastro antigo).
type escolhaEmpresa func(c *fiber.Ctx, repo *Repository, userID uuid.UUID) (uuid.UUID, error)

// empresaDoPainel segue a regra do painel (lib/empresa.ts): com uma empresa, é
// ela; com várias, é a que a pessoa escolheu. Nunca escolhe uma em silêncio.
// Para emitir nota e guardar certificado, vale empresaUnica.
func empresaDoPainel(c *fiber.Ctx, repo *Repository, userID uuid.UUID) (uuid.UUID, error) {
	empresas, ativa, err := repo.empresasDoUsuario(c.Context(), userID)
	switch {
	case err != nil:
		return uuid.Nil, err
	case len(empresas) == 0:
		return uuid.Nil, nil
	case len(empresas) == 1:
		return empresas[0], nil
	case ativa == uuid.Nil:
		return uuid.Nil, errSemEscolha
	}
	return ativa, nil
}

// empresaUnica serve para emitir nota e guardar certificado sem a empresa no
// caminho: só responde quando a conta não tem escolha a fazer. A empresa ativa
// gravada não vale aqui, porque pode ter mudado em outra aba e não ser a que a
// pessoa está vendo; nota e certificado no CNPJ errado não têm volta simples.
func empresaUnica(c *fiber.Ctx, repo *Repository, userID uuid.UUID) (uuid.UUID, error) {
	empresas, _, err := repo.empresasDoUsuario(c.Context(), userID)
	switch {
	case err != nil:
		return uuid.Nil, err
	case len(empresas) == 0:
		return uuid.Nil, nil
	case len(empresas) > 1:
		return uuid.Nil, errEmpresaNaoInformada
	}
	return empresas[0], nil
}

// empresaDaRota usa o :empresa_id do caminho, desde que seja da própria conta.
func empresaDaRota(c *fiber.Ctx, repo *Repository, userID uuid.UUID) (uuid.UUID, error) {
	pedida, err := uuid.Parse(c.Params("empresa_id"))
	if err != nil {
		return uuid.Nil, errEmpresaAlheia
	}
	empresas, _, err := repo.empresasDoUsuario(c.Context(), userID)
	if err != nil {
		return uuid.Nil, err
	}
	for _, id := range empresas {
		if id == pedida {
			return id, nil
		}
	}
	return uuid.Nil, errEmpresaAlheia
}

// empresaDaNota usa a empresa que emitiu a nota do :id, para consultar, baixar,
// enviar ou cancelar sem depender da empresa ativa no momento.
func empresaDaNota(c *fiber.Ctx, repo *Repository, userID uuid.UUID) (uuid.UUID, error) {
	notaID, err := uuid.Parse(c.Params("id"))
	if err != nil {
		return uuid.Nil, errNotaNaoEncontrada
	}
	return repo.empresaDaNota(c.Context(), notaID, userID)
}

// empresasDoUsuario lista as empresas da conta e diz qual está ativa no painel
// (uuid.Nil se nenhuma). A policy de user_preferences não confere de quem é a
// empresa gravada, então a ativa só vale quando está entre as da conta.
func (r *Repository) empresasDoUsuario(ctx context.Context, userID uuid.UUID) (ids []uuid.UUID, ativa uuid.UUID, err error) {
	rows, err := r.db.Pool().Query(ctx, `
		SELECT e.id, COALESCE(p.empresa_id = e.id, false)
		FROM empresas e
		LEFT JOIN user_preferences p ON p.user_id = e.user_id
		WHERE e.user_id = $1
		ORDER BY e.created_at, e.id
	`, userID)
	if err != nil {
		return nil, uuid.Nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		var escolhida bool
		if err := rows.Scan(&id, &escolhida); err != nil {
			return nil, uuid.Nil, err
		}
		ids = append(ids, id)
		if escolhida {
			ativa = id
		}
	}
	return ids, ativa, rows.Err()
}

// empresaDaNota devolve a empresa emissora da nota, se ela for da conta. O
// segundo lado do OR cobre o MEI antigo, com empresas.user_id ainda vazio.
func (r *Repository) empresaDaNota(ctx context.Context, notaID, userID uuid.UUID) (uuid.UUID, error) {
	var id uuid.UUID
	err := r.db.Pool().QueryRow(ctx, `
		SELECT e.id
		FROM notas_fiscais n
		JOIN empresas e ON e.id = n.empresa_id
		WHERE n.id = $1
		  AND (e.user_id = $2 OR (e.user_id IS NULL AND e.id = $2))
	`, notaID, userID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, errNotaNaoEncontrada
	}
	return id, err
}
