//go:build integracao

package integracao

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/google/uuid"
)

const sempre = 1000

// ocuparCNPJ faz o cadastro do MEI de teste falhar depois de criar a conta no
// Supabase Auth; liberarCNPJ desfaz.
func ocuparCNPJ(t *testing.T, db *supabase.Client) {
	t.Helper()
	executar(t, db, `
		INSERT INTO meis (cnpj, razao_social, email, municipio_ibge)
		VALUES ($1, 'MEI já cadastrado', 'outro-integracao@example.com', '3550308')
	`, cnpjTeste)
}

func liberarCNPJ(t *testing.T, db *supabase.Client) {
	t.Helper()
	executar(t, db, `DELETE FROM meis WHERE cnpj = $1`, cnpjTeste)
}

func exigirLogSemDadoPessoal(t *testing.T, registro string) {
	t.Helper()
	for _, pessoal := range []string{emailTeste, cnpjTeste, "MEI de Integração"} {
		if strings.Contains(registro, pessoal) {
			t.Errorf("dado pessoal no log: %q em %q", pessoal, registro)
		}
	}
}

// O DELETE que falha uma ou duas vezes é repetido: a conta não sobra e a pessoa
// consegue tentar de novo com o mesmo e-mail.
func TestCadastroMEI_RepeteALimpezaQueFalha(t *testing.T) {
	for nome, falhas := range map[string]int32{"falha uma vez": 1, "falha duas vezes": 2} {
		t.Run(nome, func(t *testing.T) {
			db := abrirBanco(t)
			limpar(t, db)
			t.Cleanup(func() { limpar(t, db) })
			a := novoAuthFalso(t, db)
			ocuparCNPJ(t, db)
			a.falhasAoApagar.Store(falhas)

			status, _, registro := cadastrar(t, novoRepositorio(db, a), "mei")
			if status != http.StatusConflict {
				t.Fatalf("status = %d, quero 409; log=%s", status, registro)
			}
			if n := a.pedidosApagar.Load(); n != falhas+1 {
				t.Errorf("%d pedidos de DELETE, quero %d", n, falhas+1)
			}
			if strings.Contains(registro, "não foi apagada") {
				t.Errorf("a limpeza funcionou e mesmo assim foi para o log como falha: %s", registro)
			}
			exigirNadaGravado(t, db, a)

			liberarCNPJ(t, db)
			if status, corpo, registro := cadastrar(t, novoRepositorio(db, a), "mei"); status != http.StatusCreated {
				t.Errorf("nova tentativa: status = %d, quero 201; corpo=%v; log=%s", status, corpo, registro)
			}
		})
	}
}

// Com o DELETE falhando sempre, são 3 tentativas e um erro no log com o que a
// limpeza manual precisa. A conta que sobrou mantém o 409 e não ganha cadastro.
func TestCadastroMEI_LimpezaQueFalhaSempre(t *testing.T) {
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	a := novoAuthFalso(t, db)
	ocuparCNPJ(t, db)
	a.falhasAoApagar.Store(sempre)

	status, _, registro := cadastrar(t, novoRepositorio(db, a), "mei")
	if status != http.StatusConflict {
		t.Fatalf("status = %d, quero 409; log=%s", status, registro)
	}
	if n := a.pedidosApagar.Load(); n != 3 {
		t.Errorf("%d pedidos de DELETE, quero 3", n)
	}
	var id uuid.UUID
	if err := db.Pool().QueryRow(context.Background(),
		`SELECT id FROM auth.users WHERE email = $1`, emailTeste).Scan(&id); err != nil {
		t.Fatalf("a conta deveria ter sobrado em auth.users: %v", err)
	}
	for _, trecho := range []string{
		`"level":"error"`, `"user_id":"` + id.String() + `"`, `"status":500`, `"error_code":"unexpected_failure"`,
	} {
		if strings.Count(registro, trecho) != 1 {
			t.Errorf("quero %s uma vez no log: %s", trecho, registro)
		}
	}
	exigirLogSemDadoPessoal(t, registro)

	liberarCNPJ(t, db)
	status, _, registro = cadastrar(t, novoRepositorio(db, a), "mei")
	if status != http.StatusConflict {
		t.Errorf("nova tentativa: status = %d, quero 409; log=%s", status, registro)
	}
	if n := contar(t, db, `SELECT COUNT(*) FROM empresas WHERE id = $1 OR email = $2`, id, emailTeste); n != 0 {
		t.Errorf("a conta que sobrou ganhou um cadastro")
	}
	exigirLogSemDadoPessoal(t, registro)
}

// Supabase que não responde ao DELETE não segura a resposta além do prazo.
func TestCadastroMEI_LimpezaTemPrazo(t *testing.T) {
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	a := novoAuthFalso(t, db)
	ocuparCNPJ(t, db)
	a.travaAoApagar.Store(true)

	inicio := time.Now()
	status, _, registro := cadastrar(t, novoRepositorio(db, a), "mei")
	if demora := time.Since(inicio); demora > 7*time.Second {
		t.Errorf("a resposta demorou %s, quero no máximo 7s", demora)
	}
	if status != http.StatusConflict {
		t.Errorf("status = %d, quero 409", status)
	}
	if !strings.Contains(registro, "não foi apagada") {
		t.Errorf("a falha não foi para o log: %q", registro)
	}
	exigirLogSemDadoPessoal(t, registro)
}

// Conta que já existe no Supabase Auth nunca é reaproveitada nem apagada, tenha
// ela sobrado de um cadastro, seja de desenvolvedor ou já tenha empresa.
func TestCadastroMEI_NaoReaproveitaContaExistente(t *testing.T) {
	casos := map[string]string{
		"conta sem mais nada":        `SELECT $1::uuid`,
		"com a marca de um cadastro": `UPDATE auth.users SET raw_user_meta_data = '{"cnpj": "` + cnpjTeste + `", "tipo_usuario": "mei"}' WHERE id = $1`,
		"tem empresa ligada": `INSERT INTO empresas (user_id, tipo, regime_tributario, cnpj, razao_social, email, municipio_ibge)
			VALUES ($1, 'ME', 'SIMPLES_NACIONAL', '` + auth.SeedCNPJ + `', 'ME de Integração', 'outra-integracao@example.com', '3550308')`,
		"tem chave de desenvolvedor": `INSERT INTO api_keys (user_id, key_hash, key_prefix, label)
			VALUES ($1, 'hash-de-teste-conta-existente', 'sk_test_', 'default')`,
	}
	for nome, sql := range casos {
		t.Run(nome, func(t *testing.T) {
			db := abrirBanco(t)
			limpar(t, db)
			t.Cleanup(func() { limpar(t, db) })
			a := novoAuthFalso(t, db)
			id := uuid.New()
			executar(t, db, `INSERT INTO auth.users (id, email) VALUES ($1, $2)`, id, emailTeste)
			executar(t, db, sql, id)
			chaves := contar(t, db, `SELECT COUNT(*) FROM api_keys`)
			empresas := contar(t, db, `SELECT COUNT(*) FROM empresas`)

			status, corpo, registro := cadastrar(t, novoRepositorio(db, a), "mei")
			if status != http.StatusConflict {
				t.Errorf("status = %d, quero 409; log=%s", status, registro)
			}
			if corpo["api_key"] != nil {
				t.Errorf("a recusa devolveu chave de API")
			}
			if n := contar(t, db, `SELECT COUNT(*) FROM auth.users WHERE id = $1`, id); n != 1 || a.pedidosApagar.Load() != 0 {
				t.Errorf("a conta que já existia foi apagada ou houve pedido de DELETE")
			}
			if c, e := contar(t, db, `SELECT COUNT(*) FROM api_keys`), contar(t, db, `SELECT COUNT(*) FROM empresas`); c != chaves || e != empresas {
				t.Errorf("o cadastro recusado gravou: chaves %d→%d, empresas %d→%d", chaves, c, empresas, e)
			}
		})
	}
}
