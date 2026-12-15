//go:build integracao

package integracao

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/google/uuid"
)

// deixarContaOrfa faz um cadastro que falha (CNPJ já usado por outro MEI) com o
// Supabase Auth recusando o DELETE, e depois libera o CNPJ. Devolve o id da conta
// que sobrou e o log da tentativa.
func deixarContaOrfa(t *testing.T, db *supabase.Client, a *authFalso) (uuid.UUID, string) {
	t.Helper()
	executar(t, db, `
		INSERT INTO meis (cnpj, razao_social, email, municipio_ibge)
		VALUES ($1, 'MEI já cadastrado', 'outro-integracao@example.com', '3550308')
	`, cnpjTeste)
	a.recusaApagar.Store(true)

	status, _, registro := cadastrar(t, novoRepositorio(db, a), "mei")
	if status != http.StatusConflict {
		t.Fatalf("preparo: status = %d, quero 409; log=%s", status, registro)
	}
	executar(t, db, `DELETE FROM meis WHERE cnpj = $1`, cnpjTeste)

	var id uuid.UUID
	if err := db.Pool().QueryRow(context.Background(),
		`SELECT id FROM auth.users WHERE email = $1`, emailTeste).Scan(&id); err != nil {
		t.Fatalf("preparo: a conta deveria ter sobrado em auth.users: %v", err)
	}
	return id, registro
}

// O DELETE que falha aparece no log, com o id da conta e sem dado pessoal, nem o
// que vier no corpo da resposta do Supabase.
func TestCadastroMEI_FalhaAoApagarContaVaiParaOLog(t *testing.T) {
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	a := novoAuthFalso(t, db)

	id, registro := deixarContaOrfa(t, db, a)

	if !strings.Contains(registro, `"level":"error"`) || !strings.Contains(registro, id.String()) {
		t.Errorf("a falha ao apagar a conta não foi para o log como erro, com o id: %q", registro)
	}
	if !strings.Contains(registro, "HTTP 500") {
		t.Errorf("o log não diz o que o Supabase respondeu: %q", registro)
	}
	for _, pessoal := range []string{emailTeste, cnpjTeste, "MEI de Integração"} {
		if strings.Contains(registro, pessoal) {
			t.Errorf("dado pessoal no log: %q em %q", pessoal, registro)
		}
	}
}

// Quem ficou com conta e sem cadastro consegue se cadastrar de novo, mesmo com o
// DELETE do Supabase ainda falhando.
func TestCadastroMEI_TentaDeNovoDepoisDaLimpezaFalhar(t *testing.T) {
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	a := novoAuthFalso(t, db)
	id, _ := deixarContaOrfa(t, db, a)

	status, corpo, registro := cadastrar(t, novoRepositorio(db, a), "mei")
	if status != http.StatusCreated {
		t.Fatalf("status = %d, quero 201; corpo=%v; log=%s", status, corpo, registro)
	}
	if n := contar(t, db, `
		SELECT COUNT(*) FROM empresas e JOIN meis m ON m.id = e.id
		WHERE e.id = $1 AND e.user_id = $1 AND e.cnpj = $2
	`, id, cnpjTeste); n != 1 {
		t.Errorf("o cadastro não ficou ligado à conta que já existia")
	}
	chave, _ := corpo["api_key"].(string)
	if _, err := auth.NewRepository(db).FindByHash(context.Background(), auth.HashKey(chave)); err != nil {
		t.Errorf("api_key devolvida não autentica: %v", err)
	}

	// Com o cadastro completo, a mesma conta não serve para um segundo.
	if status, _, _ := cadastrar(t, novoRepositorio(db, a), "mei"); status != http.StatusConflict {
		t.Errorf("segundo cadastro: status = %d, quero 409", status)
	}
}

// Só a conta que o próprio cadastro deixou para trás é reaproveitada. Qualquer
// sinal de uso, ou de outra origem, mantém o 409 e não muda nada.
func TestCadastroMEI_NaoReaproveitaContaDeOutraPessoa(t *testing.T) {
	casos := []struct {
		nome string
		sql  string
	}{
		{"ja entrou no painel", `UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`},
		{"conta sem dados de cadastro", `UPDATE auth.users SET raw_user_meta_data = NULL WHERE id = $1`},
		{"conta de desenvolvedor", `UPDATE auth.users
			SET raw_user_meta_data = raw_user_meta_data || '{"is_dev_account": true}' WHERE id = $1`},
		{"tem empresa ligada", `INSERT INTO empresas (user_id, tipo, regime_tributario, cnpj, razao_social, email, municipio_ibge)
			VALUES ($1, 'ME', 'SIMPLES_NACIONAL', '` + auth.SeedCNPJ + `', 'ME de Integração', 'outra-integracao@example.com', '3550308')`},
		{"tem MEI com o mesmo id", `INSERT INTO meis (id, cnpj, razao_social, email, municipio_ibge)
			VALUES ($1, '` + auth.SeedCNPJ + `', 'MEI antigo', 'outra-integracao@example.com', '3550308')`},
		{"tem chave de API", `INSERT INTO api_keys (user_id, key_hash, key_prefix, label)
			VALUES ($1, 'hash-de-teste-conta-orfa', 'sk_test_', 'default')`},
	}
	for _, caso := range casos {
		t.Run(caso.nome, func(t *testing.T) {
			db := abrirBanco(t)
			limpar(t, db)
			t.Cleanup(func() { limpar(t, db) })
			a := novoAuthFalso(t, db)
			id, _ := deixarContaOrfa(t, db, a)
			executar(t, db, caso.sql, id)
			antes := contar(t, db, `SELECT COUNT(*) FROM api_keys`)

			status, _, registro := cadastrar(t, novoRepositorio(db, a), "mei")
			if status != http.StatusConflict {
				t.Errorf("status = %d, quero 409; log=%s", status, registro)
			}
			if n := contar(t, db, `SELECT COUNT(*) FROM auth.users WHERE id = $1`, id); n != 1 {
				t.Errorf("a conta foi apagada")
			}
			if n := contar(t, db, `SELECT COUNT(*) FROM empresas WHERE id = $1`, id); n != 0 {
				t.Errorf("a conta ganhou um cadastro")
			}
			if n := contar(t, db, `SELECT COUNT(*) FROM api_keys`); n != antes {
				t.Errorf("foi criada chave de API: %d antes, %d depois", antes, n)
			}
		})
	}
}

// Se a nova tentativa também falhar, a conta reaproveitada continua lá: apagá-la
// poderia derrubar um cadastro concorrente do mesmo e-mail.
func TestCadastroMEI_NovaTentativaQueFalhaNaoApagaConta(t *testing.T) {
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	a := novoAuthFalso(t, db)
	id, _ := deixarContaOrfa(t, db, a)
	a.recusaApagar.Store(false)
	semTrialMEI(t, db)

	if status, _, _ := cadastrar(t, novoRepositorio(db, a), "mei"); status != http.StatusInternalServerError {
		t.Errorf("status = %d, quero 500", status)
	}
	if n := contar(t, db, `SELECT COUNT(*) FROM auth.users WHERE id = $1`, id); n != 1 {
		t.Errorf("a conta reaproveitada foi apagada")
	}

	executar(t, db, `UPDATE planos SET ativo = true WHERE nome = 'Trial'`)
	if status, _, registro := cadastrar(t, novoRepositorio(db, a), "mei"); status != http.StatusCreated {
		t.Errorf("terceira tentativa: status = %d, quero 201; log=%s", status, registro)
	}
}

// Cadastros simultâneos do mesmo e-mail: só um conclui, e a tentativa que perde
// não apaga a conta nem o cadastro de quem ganhou.
func TestCadastroMEI_SimultaneosComOMesmoEmail(t *testing.T) {
	db := abrirBanco(t)
	for rodada := range 20 {
		limpar(t, db)
		t.Cleanup(func() { limpar(t, db) })
		repo := novoRepositorio(db, novoAuthFalso(t, db))

		var wg sync.WaitGroup
		erros := make([]error, 4)
		for i := range erros {
			wg.Go(func() {
				_, erros[i] = repo.RegisterMEI(context.Background(), auth.RegisterMEIParams{
					CNPJ: cnpjTeste, RazaoSocial: "MEI de Integração", Email: emailTeste,
					MunicipioIBGE: "3550308", TipoUsuario: "mei",
				})
			})
		}
		wg.Wait()

		ok := 0
		for _, err := range erros {
			if err == nil {
				ok++
			}
		}
		completos := contar(t, db, `
			SELECT COUNT(*) FROM auth.users u
			JOIN empresas e ON e.id = u.id AND e.user_id = u.id
			JOIN meis m ON m.id = u.id
			JOIN api_keys k ON k.empresa_id = u.id
			WHERE u.email = $1
		`, emailTeste)
		if ok != 1 || completos != 1 {
			t.Fatalf("rodada %d: %d cadastros aceitos e %d completos no banco, quero 1 e 1; erros=%v", rodada, ok, completos, erros)
		}
	}
}
