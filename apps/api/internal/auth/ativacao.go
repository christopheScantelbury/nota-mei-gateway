package auth

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// A chave criada no cadastro de MEI nasce pendente: só envia o primeiro certificado
// da conta. O e-mail de boas-vindas traz um código que a ativa; o banco guarda só o
// hash do código, que vale por ValidadeAtivacao e uma vez só.

// ValidadeAtivacao é o prazo do código enviado por e-mail.
const ValidadeAtivacao = 7 * 24 * time.Hour

var (
	// ErrCodigoInvalido indica que o código não existe, já foi usado ou é de uma chave revogada.
	ErrCodigoInvalido = errors.New("código de ativação inválido ou já usado")
	// ErrCodigoExpirado indica que o código é de uma chave ainda pendente, mas passou do prazo.
	ErrCodigoExpirado = errors.New("código de ativação vencido")
	// ErrCodigoAindaVale indica que pediram outro código com o atual dentro do prazo.
	ErrCodigoAindaVale = errors.New("código de ativação ainda dentro da validade")
)

// gerarCodigoAtivacao devolve o código (que só vai no e-mail) e o hash que fica no banco.
func gerarCodigoAtivacao() (codigo, hash string, err error) {
	buf := make([]byte, 32)
	if _, err = rand.Read(buf); err != nil {
		return "", "", err
	}
	codigo = hex.EncodeToString(buf)
	return codigo, HashKey(codigo), nil
}

// AtivarChave ativa a chave pendente dona do código e consome o código.
// Devolve ErrCodigoExpirado ou ErrCodigoInvalido quando não há o que ativar.
func (r *Repository) AtivarChave(ctx context.Context, codigo string) error {
	hash := HashKey(codigo)
	tag, err := r.db.Pool().Exec(ctx, `
		UPDATE api_keys
		SET pendente = false, ativacao_hash = NULL, ativacao_expira_em = NULL
		WHERE ativacao_hash = $1
		  AND pendente
		  AND revoked_at IS NULL
		  AND ativacao_expira_em > now()
	`, hash)
	if err != nil {
		return err
	}
	if tag.RowsAffected() > 0 {
		return nil
	}

	var pendente bool
	err = r.db.Pool().QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM api_keys
			WHERE ativacao_hash = $1 AND pendente AND revoked_at IS NULL
		)
	`, hash).Scan(&pendente)
	if err != nil {
		return err
	}
	if pendente {
		return ErrCodigoExpirado
	}
	return ErrCodigoInvalido
}

// RenovarCodigoAtivacao troca um código vencido por outro e o entrega a enviar, com
// o e-mail do cadastro. A troca só é gravada se enviar der certo; se falhar, o código
// anterior continua servindo para pedir de novo.
func (r *Repository) RenovarCodigoAtivacao(
	ctx context.Context,
	codigo string,
	enviar func(email, razaoSocial, novoCodigo string) error,
) error {
	tx, err := r.db.Pool().Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		keyID              uuid.UUID
		email, razaoSocial string
		vencido            bool
	)
	err = tx.QueryRow(ctx, `
		SELECT k.id, m.email, m.razao_social, k.ativacao_expira_em <= now()
		FROM api_keys k
		JOIN meis m ON m.id = k.mei_id
		WHERE k.ativacao_hash = $1 AND k.pendente AND k.revoked_at IS NULL
		FOR UPDATE OF k
	`, HashKey(codigo)).Scan(&keyID, &email, &razaoSocial, &vencido)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrCodigoInvalido
	}
	if err != nil {
		return err
	}
	if !vencido {
		return ErrCodigoAindaVale
	}

	novo, hash, err := gerarCodigoAtivacao()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE api_keys
		SET ativacao_hash = $1, ativacao_expira_em = now() + $2 * interval '1 second'
		WHERE id = $3
	`, hash, int64(ValidadeAtivacao.Seconds()), keyID); err != nil {
		return err
	}
	if err := enviar(email, razaoSocial, novo); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// SavePrimeiroCertSecretARN grava a referência do certificado só se a conta ainda não
// tem nenhuma, em meis ou em empresas. Devolve false, sem gravar, quando já tem.
func (r *Repository) SavePrimeiroCertSecretARN(ctx context.Context, meiID uuid.UUID, arn string) (bool, error) {
	tag, err := r.db.Pool().Exec(ctx, `
		UPDATE meis
		SET cert_secret_arn = $1, updated_at = NOW()
		WHERE id = $2
		  AND COALESCE(cert_secret_arn, '') = ''
		  AND NOT EXISTS (
			SELECT 1 FROM empresas e
			WHERE e.id = $2 AND COALESCE(e.cert_secret_arn, '') <> ''
		  )
	`, arn, meiID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}
