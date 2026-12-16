//go:build integracao

package integracao

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/google/uuid"
)

// Na virada do mês, a primeira nota pode sair antes de a renovação rodar (#386). A linha
// do mês tem de nascer com o plano e os dados de cobrança do último mês, nos dois caminhos.

func mesAtual() string { return time.Now().UTC().Format("2006-01") }

// mesAnterior volta n meses a partir do dia 1º, para o dia 31 não pular um mês.
func mesAnterior(n int) string {
	agora := time.Now().UTC()
	return time.Date(agora.Year(), agora.Month()-time.Month(n), 1, 0, 0, 0, 0, time.UTC).Format("2006-01")
}

// linhaDoMes é o que interessa de uma linha de emissoes_mensais. Texto vazio é NULL.
type linhaDoMes struct {
	mei, plano, assinatura, status, item string
	emitidas                             int
}

func (c *cenario) gravarMes(e empresaTeste, mes string, l linhaDoMes) {
	c.t.Helper()
	executar(c.t, c.db, `
		INSERT INTO emissoes_mensais (mei_id, empresa_id, plano_id, competencia, total_emitidas,
			stripe_subscription_id, stripe_subscription_status, stripe_subscription_item_id)
		VALUES (NULLIF($1, '')::uuid, $2, (SELECT id FROM planos WHERE nome = $3), $4, $5,
		        NULLIF($6, ''), NULLIF($7, ''), NULLIF($8, ''))
	`, l.mei, e.id, l.plano, mes, l.emitidas, l.assinatura, l.status, l.item)
}

// exigirMes confere a linha do mês atual e que ela é uma só.
func (c *cenario) exigirMes(e empresaTeste, quer linhaDoMes) {
	c.t.Helper()
	if n := contar(c.t, c.db, `
		SELECT COUNT(*) FROM emissoes_mensais WHERE empresa_id = $1 AND competencia = $2
	`, e.id, mesAtual()); n != 1 {
		c.t.Fatalf("linhas do mês = %d, quero 1", n)
	}
	var tem linhaDoMes
	if err := c.db.Pool().QueryRow(context.Background(), `
		SELECT COALESCE(em.mei_id::text, ''), COALESCE(p.nome, ''), COALESCE(em.stripe_subscription_id, ''),
		       COALESCE(em.stripe_subscription_status, ''), COALESCE(em.stripe_subscription_item_id, ''),
		       em.total_emitidas
		FROM emissoes_mensais em LEFT JOIN planos p ON p.id = em.plano_id
		WHERE em.empresa_id = $1 AND em.competencia = $2
	`, e.id, mesAtual()).Scan(&tem.mei, &tem.plano, &tem.assinatura, &tem.status, &tem.item, &tem.emitidas); err != nil {
		c.t.Fatalf("ler a linha do mês: %v", err)
	}
	if tem != quer {
		c.t.Errorf("linha do mês:\n  tem   %+v\n  quero %+v", tem, quer)
	}
}

func (c *cenario) renovar() {
	c.t.Helper()
	if _, err := billing.NewRepository(c.db).RenewMonth(context.Background(), mesAtual()); err != nil {
		c.t.Fatalf("RenewMonth: %v", err)
	}
}

// emitir pede uma nota pela API, com a sessão da conta, e exige que ela seja aceita.
func (c *cenario) emitir(usuario uuid.UUID, e empresaTeste) {
	c.t.Helper()
	status, corpo := c.chamar(http.MethodPost, "/v1/empresas/"+e.id.String()+"/nfse", sessaoDe(usuario), pedidoDeNota())
	if status != http.StatusAccepted {
		c.t.Fatalf("emissão: status = %d, quero 202; corpo=%s", status, corpo)
	}
}

// cliente é uma empresa que paga, com o que a linha dela tem no mês anterior.
type cliente struct {
	usuario  uuid.UUID
	empresa  empresaTeste
	anterior linhaDoMes
}

// herdada é a linha que o mês novo deve ter: tudo igual, contador zerado.
func (p cliente) herdada() linhaDoMes {
	l := p.anterior
	l.emitidas = 0
	return l
}

// paraCadaTipo roda o teste para MEI, ME e EPP, cada um com a empresa num cenário próprio.
func paraCadaTipo(t *testing.T, teste func(t *testing.T, c *cenario, p cliente)) {
	t.Helper()
	for i, caso := range []struct{ tipo, plano string }{
		{"MEI", "Basic"}, {"ME", "Pro"}, {"EPP", "Business"},
	} {
		t.Run(caso.tipo, func(t *testing.T) {
			c := novoCenario(t)
			p := cliente{usuario: c.novoUsuario("virada-" + caso.tipo)}
			p.anterior = linhaDoMes{
				plano: caso.plano, assinatura: "sub_teste_" + caso.tipo, status: "active",
				item: "si_teste_" + caso.tipo, emitidas: 7,
			}
			cnpj := fmt.Sprintf("8600000000000%d", i)
			if caso.tipo == "MEI" {
				p.empresa = c.novoMEI(p.usuario, "Virada MEI", cnpj)
				p.anterior.mei = p.empresa.id.String()
			} else {
				p.empresa = c.inserirEmpresa(uuid.New(), p.usuario, caso.tipo, "SIMPLES_NACIONAL", "Virada "+caso.tipo, cnpj)
			}
			teste(t, c, p)
		})
	}
}

func TestViradaDoMes_EmissaoAntesDaRenovacao(t *testing.T) {
	paraCadaTipo(t, func(_ *testing.T, c *cenario, p cliente) {
		// Um mês mais antigo, com outro plano, não pode ganhar do último.
		c.gravarMes(p.empresa, mesAnterior(3), linhaDoMes{plano: "Trial", emitidas: 2})
		c.gravarMes(p.empresa, mesAnterior(1), p.anterior)

		c.emitir(p.usuario, p.empresa)
		c.exigirMes(p.empresa, p.herdada())

		c.renovar()
		c.exigirMes(p.empresa, p.herdada())
	})
}

func TestViradaDoMes_RenovacaoAntesDaEmissao(t *testing.T) {
	paraCadaTipo(t, func(_ *testing.T, c *cenario, p cliente) {
		c.gravarMes(p.empresa, mesAnterior(1), p.anterior)

		c.renovar()
		c.exigirMes(p.empresa, p.herdada())

		c.emitir(p.usuario, p.empresa)
		c.exigirMes(p.empresa, p.herdada())
	})
}

func TestViradaDoMes_EmissoesJuntas(t *testing.T) {
	t.Run("sem a renovação", func(t *testing.T) { emissoesJuntas(t, false) })
	t.Run("com a renovação", func(t *testing.T) { emissoesJuntas(t, true) })
}

func emissoesJuntas(t *testing.T, comRenovacao bool) {
	t.Helper()
	paraCadaTipo(t, func(t *testing.T, c *cenario, p cliente) {
		c.gravarMes(p.empresa, mesAnterior(1), p.anterior)
		repo := billing.NewRepository(c.db)

		const emissoes = 8
		erros := make(chan error, emissoes+1)
		largada := make(chan struct{})
		var grupo sync.WaitGroup
		lancar := func(f func() error) {
			grupo.Add(1)
			go func() {
				defer grupo.Done()
				<-largada
				if err := f(); err != nil {
					erros <- err
				}
			}()
		}
		for range emissoes {
			lancar(func() error {
				em, err := repo.GetOrCreateEmissaoMensalEmpresa(context.Background(), p.empresa.id)
				if err != nil {
					return err
				}
				if em.PlanoNome != p.anterior.plano {
					return fmt.Errorf("uma das emissões viu o plano %q, quero %q", em.PlanoNome, p.anterior.plano)
				}
				_, err = c.db.Pool().Exec(context.Background(), `UPDATE emissoes_mensais SET total_emitidas = COALESCE(total_emitidas, 0) + 1 WHERE id = $1`, em.ID)
				return err
			})
		}
		if comRenovacao {
			lancar(func() error {
				_, err := repo.RenewMonth(context.Background(), mesAtual())
				return err
			})
		}
		close(largada)
		grupo.Wait()
		close(erros)
		for err := range erros {
			t.Error(err)
		}

		quer := p.herdada()
		quer.emitidas = emissoes
		c.exigirMes(p.empresa, quer)
	})
}

// A linha que nasceu sem plano antes desta correção é completada e guarda o contador.
func TestViradaDoMes_CompletaLinhaSemPlano(t *testing.T) {
	caminhos := map[string]func(c *cenario, p cliente){
		"pela renovação": func(c *cenario, _ cliente) { c.renovar() },
		"pela emissão":   func(c *cenario, p cliente) { c.emitir(p.usuario, p.empresa) },
	}
	for nome, completar := range caminhos {
		t.Run(nome, func(t *testing.T) {
			paraCadaTipo(t, func(_ *testing.T, c *cenario, p cliente) {
				c.gravarMes(p.empresa, mesAnterior(1), p.anterior)
				c.gravarMes(p.empresa, mesAtual(), linhaDoMes{emitidas: 3})

				completar(c, p)
				quer := p.herdada()
				quer.emitidas = 3
				c.exigirMes(p.empresa, quer)
			})
		})
	}
}

// O Stripe pode gravar a assinatura no mês novo antes de o plano ser conhecido. O plano
// vem do mês anterior se a assinatura é a mesma, e o status gravado por último fica.
func TestViradaDoMes_LinhaComAMesmaAssinaturaRecebeOPlano(t *testing.T) {
	paraCadaTipo(t, func(_ *testing.T, c *cenario, p cliente) {
		c.gravarMes(p.empresa, mesAnterior(1), p.anterior)
		c.gravarMes(p.empresa, mesAtual(), linhaDoMes{assinatura: p.anterior.assinatura, status: "trialing"})

		c.renovar()
		quer := p.herdada()
		quer.status = "trialing"
		c.exigirMes(p.empresa, quer)
	})
}

func TestViradaDoMes_LinhaPreenchidaNaoMuda(t *testing.T) {
	for nome, linha := range map[string]linhaDoMes{
		"outro plano no mês novo":      {plano: "Trial", emitidas: 4},
		"outra assinatura no mês novo": {assinatura: "sub_teste_nova", status: "active", emitidas: 4},
		"outro plano e assinatura":     {plano: "Starter", assinatura: "sub_teste_nova", status: "active", emitidas: 4},
	} {
		t.Run(nome, func(t *testing.T) {
			paraCadaTipo(t, func(_ *testing.T, c *cenario, p cliente) {
				linha.mei = p.anterior.mei
				c.gravarMes(p.empresa, mesAnterior(1), p.anterior)
				c.gravarMes(p.empresa, mesAtual(), linha)

				c.renovar()
				c.emitir(p.usuario, p.empresa)
				quer := linha
				if billing.IsTrialPlanName(linha.plano) {
					quer.emitidas++ // no Trial a tentativa já conta
				}
				c.exigirMes(p.empresa, quer)
			})
		})
	}
}

func TestViradaDoMes_SemMesAnterior(t *testing.T) {
	paraCadaTipo(t, func(t *testing.T, c *cenario, p cliente) {
		c.renovar()
		if n := contar(t, c.db, `SELECT COUNT(*) FROM emissoes_mensais WHERE empresa_id = $1`, p.empresa.id); n != 0 {
			t.Fatalf("a renovação criou %d linha(s) para empresa sem mês anterior", n)
		}

		c.emitir(p.usuario, p.empresa)
		c.exigirMes(p.empresa, linhaDoMes{mei: p.anterior.mei, emitidas: 1})

		em, err := billing.NewRepository(c.db).GetOrCreateEmissaoMensalEmpresa(context.Background(), p.empresa.id)
		if err != nil {
			t.Fatal(err)
		}
		if em.PlanoLimite != 5 {
			t.Errorf("limite sem plano = %d, quero 5", em.PlanoLimite)
		}
	})
}

// Depois da primeira nota do mês, quem lê a conta tem de ver o plano e o limite pagos.
func TestViradaDoMes_LimiteDoPlanoDepoisDaPrimeiraNota(t *testing.T) {
	paraCadaTipo(t, func(t *testing.T, c *cenario, p cliente) {
		ctx := context.Background()
		c.gravarMes(p.empresa, mesAnterior(1), p.anterior)
		c.emitir(p.usuario, p.empresa)
		limite := contar(t, c.db, `SELECT emissoes_limite FROM planos WHERE nome = $1`, p.anterior.plano)

		em, err := billing.NewRepository(c.db).GetOrCreateEmissaoMensalEmpresa(ctx, p.empresa.id)
		if err != nil {
			t.Fatal(err)
		}
		if em.PlanoLimite != limite {
			t.Errorf("limite na emissão = %d, quero %d", em.PlanoLimite, limite)
		}
		empresa, err := auth.NewRepository(c.db).FindEmpresa(ctx, p.empresa.id)
		if err != nil {
			t.Fatal(err)
		}
		if empresa.PlanoNome != p.anterior.plano || empresa.PlanoLimite != limite {
			t.Errorf("empresa no plano %q com limite %d, quero %q com %d",
				empresa.PlanoNome, empresa.PlanoLimite, p.anterior.plano, limite)
		}
		if p.anterior.mei == "" {
			return
		}
		// A chave antiga de MEI e o contador das notas confirmadas depois leem por mei_id.
		mei, err := auth.NewRepository(c.db).FindMEI(ctx, p.empresa.id)
		if err != nil {
			t.Fatal(err)
		}
		if mei.PlanoNome != p.anterior.plano || mei.PlanoLimite != limite {
			t.Errorf("MEI no plano %q com limite %d, quero %q com %d",
				mei.PlanoNome, mei.PlanoLimite, p.anterior.plano, limite)
		}
	})
}
