package auth

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// ErrCertificadoJaEnviado indica que a conta já tinha certificado e o envio só valia
// como primeiro.
var ErrCertificadoJaEnviado = errors.New("a conta já tem certificado")

// SalvarCertificado grava a referência e a validade do certificado em todas as linhas da
// conta, ou em nenhuma: o MEI tem uma em meis e outra em empresas, com o mesmo id, e cada
// parte do sistema lê uma delas. ME e EPP só têm a de empresas.
//
// Com soPrimeiro, devolve ErrCertificadoJaEnviado se alguma das linhas já tem certificado.
// trocadas são as referências que a conta usava antes; vazio no primeiro envio.
func (r *Repository) SalvarCertificado(ctx context.Context, contaID uuid.UUID, ref string, validoAte time.Time, soPrimeiro bool) (trocadas []string, err error) {
	tx, err := r.db.Pool().Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	linhas := 0
	for _, tabela := range []string{"meis", "empresas"} {
		var atual string
		err := tx.QueryRow(ctx, `
			SELECT COALESCE(cert_secret_arn, '') FROM `+tabela+` WHERE id = $1 FOR NO KEY UPDATE
		`, contaID).Scan(&atual)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		linhas++
		if atual != "" && !slices.Contains(trocadas, atual) {
			trocadas = append(trocadas, atual)
		}
		if _, err := tx.Exec(ctx, `
			UPDATE `+tabela+`
			SET cert_secret_arn = $1, cert_valid_until = $2, updated_at = NOW()
			WHERE id = $3
		`, ref, validoAte, contaID); err != nil {
			return nil, err
		}
	}
	if linhas == 0 {
		return nil, pgx.ErrNoRows
	}
	if soPrimeiro && len(trocadas) > 0 {
		return nil, ErrCertificadoJaEnviado
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return trocadas, nil
}
