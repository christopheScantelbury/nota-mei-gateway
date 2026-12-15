//go:build integracao

package integracao

import (
	"context"
	"errors"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
)

// criarTrial insere um plano ativo 'Trial de teste <sufixo>'. Preço nil grava NULL.
func criarTrial(t *testing.T, db *supabase.Client, sufixo string, tipo, mensal, excedente any) {
	t.Helper()
	executar(t, db, `
		INSERT INTO planos (nome, tipo_empresa, emissoes_limite, preco_mensal_brl, preco_excedente_brl, ativo)
		VALUES ('Trial de teste ' || $1::text, $2, 5, $3, $4, true)
	`, sufixo, tipo, mensal, excedente)
}

func desativar(t *testing.T, db *supabase.Client, nomes ...string) {
	t.Helper()
	executar(t, db, `UPDATE planos SET ativo = false WHERE nome = ANY($1)`, nomes)
}

// registrarEmpresa chama o repositório direto: o handler dispararia o e-mail de
// acesso do Supabase em segundo plano.
func registrarEmpresa(db *supabase.Client, tipo string) (*auth.RegisterEmpresaResult, error) {
	return auth.NewRepository(db).RegisterEmpresa(context.Background(), auth.RegisterEmpresaParams{
		Tipo:             tipo,
		RegimeTributario: "SIMPLES_NACIONAL",
		CNPJ:             cnpjTeste,
		RazaoSocial:      "Empresa de Integração",
		Email:            emailTeste,
		MunicipioIBGE:    "3550308",
	})
}

func TestCadastroEmpresa_UsaOTrialAtivo(t *testing.T) {
	casos := []struct {
		nome     string
		preparar func(*testing.T, *supabase.Client)
		querME   string
		querEPP  string
	}{
		{
			// Como hoje em produção: ME e EPP recebem o Trial ME.
			"Trial ME e Trial EPP ativos",
			func(*testing.T, *supabase.Client) {},
			"Trial ME", "Trial ME",
		},
		{
			"Trial ME ativo ganha de outro trial de ME",
			func(t *testing.T, db *supabase.Client) { criarTrial(t, db, "ME", "ME", "0.00", "0.0000") },
			"Trial ME", "Trial ME",
		},
		{
			"trial de ME com outro nome",
			func(t *testing.T, db *supabase.Client) {
				desativar(t, db, "Trial ME")
				criarTrial(t, db, "ME", "ME", "0.00", "0.0000")
			},
			"Trial de teste ME", "Trial de teste ME",
		},
		{
			"trial para todos os tipos",
			func(t *testing.T, db *supabase.Client) {
				desativar(t, db, "Trial ME", "Trial EPP")
				criarTrial(t, db, "ALL", "ALL", nil, nil)
			},
			"Trial de teste ALL", "Trial de teste ALL",
		},
		{
			"trial de ME pago e trial gratis para todos",
			func(t *testing.T, db *supabase.Client) {
				desativar(t, db, "Trial ME", "Trial EPP")
				criarTrial(t, db, "ME", "ME", "19.90", "0.0000")
				criarTrial(t, db, "ALL", "ALL", "0.00", "0.0000")
			},
			"Trial de teste ALL", "Trial de teste ALL",
		},
	}
	for _, caso := range casos {
		for tipo, quer := range map[string]string{"ME": caso.querME, "EPP": caso.querEPP} {
			t.Run(caso.nome+"/"+tipo, func(t *testing.T) {
				db := abrirBanco(t)
				limpar(t, db)
				t.Cleanup(func() { limpar(t, db) })
				caso.preparar(t, db)

				res, err := registrarEmpresa(db, tipo)
				if err != nil {
					t.Fatalf("RegisterEmpresa(%s): %v", tipo, err)
				}
				exigirPlano(t, db, res, quer)
			})
		}
	}
}

func exigirPlano(t *testing.T, db *supabase.Client, res *auth.RegisterEmpresaResult, quer string) {
	t.Helper()
	var plano string
	if err := db.Pool().QueryRow(context.Background(), `
		SELECT p.nome FROM emissoes_mensais em JOIN planos p ON p.id = em.plano_id
		WHERE em.empresa_id = $1
	`, res.EmpresaID).Scan(&plano); err != nil {
		t.Fatalf("ler cota do mês: %v", err)
	}
	if plano != quer {
		t.Errorf("plano = %q, quero %q", plano, quer)
	}
}

// Sem nenhum trial de ME, a EPP usa o trial de EPP; a ME não.
func TestCadastroEmpresa_SemTrialDeME(t *testing.T) {
	db := abrirBanco(t)
	limpar(t, db)
	t.Cleanup(func() { limpar(t, db) })
	desativar(t, db, "Trial ME")

	if _, err := registrarEmpresa(db, "ME"); !errors.Is(err, auth.ErrSemPlanoTrialEmpresa) {
		t.Errorf("ME: erro = %v, quero ErrSemPlanoTrialEmpresa", err)
	}
	if n := contar(t, db, `SELECT COUNT(*) FROM empresas WHERE cnpj = $1`, cnpjTeste); n != 0 {
		t.Errorf("a ME recusada deixou %d linhas em empresas", n)
	}
	res, err := registrarEmpresa(db, "EPP")
	if err != nil {
		t.Fatalf("EPP: %v", err)
	}
	exigirPlano(t, db, res, "Trial EPP")
}

// Plano pago, de MEI ou sem tipo (legado de MEI) não é dado de graça no cadastro.
func TestCadastroEmpresa_RecusaTrialQueNaoServe(t *testing.T) {
	casos := []struct {
		nome                    string
		tipo, mensal, excedente any
	}{
		{"mensalidade maior que zero", "ME", "19.90", "0.0000"},
		{"excedente maior que zero", "ME", "0.00", "0.5000"},
		{"trial de MEI", "MEI", "0.00", "0.0000"},
		{"sem tipo", nil, "0.00", "0.0000"},
	}
	for _, caso := range casos {
		for _, tipo := range []string{"ME", "EPP"} {
			t.Run(caso.nome+"/"+tipo, func(t *testing.T) {
				db := abrirBanco(t)
				limpar(t, db)
				t.Cleanup(func() { limpar(t, db) })
				desativar(t, db, "Trial ME", "Trial EPP")
				criarTrial(t, db, "recusado", caso.tipo, caso.mensal, caso.excedente)

				if _, err := registrarEmpresa(db, tipo); !errors.Is(err, auth.ErrSemPlanoTrialEmpresa) {
					t.Errorf("erro = %v, quero ErrSemPlanoTrialEmpresa", err)
				}
				if n := contar(t, db, `SELECT COUNT(*) FROM empresas WHERE cnpj = $1`, cnpjTeste); n != 0 {
					t.Errorf("sobraram %d linhas em empresas", n)
				}
			})
		}
	}
}
