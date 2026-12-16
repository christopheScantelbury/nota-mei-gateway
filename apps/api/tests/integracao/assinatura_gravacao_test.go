//go:build integracao

package integracao

import (
	"context"
	"fmt"
	"net/http"
	"testing"

	"github.com/google/uuid"
)

// O que o webhook grava quando a assinatura muda (#383): tudo ou nada, e só quando muda.

// linha resume tudo o que o webhook pode mudar na empresa.
func (c *cenarioCobranca) linha(empresa uuid.UUID) string {
	c.t.Helper()
	var total int
	var trial bool
	err := c.db.Pool().QueryRow(context.Background(), `
		SELECT em.total_emitidas, e.trial_me FROM empresas e JOIN emissoes_mensais em ON em.empresa_id = e.id
		WHERE e.id = $1 AND em.competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
	`, empresa).Scan(&total, &trial)
	if err != nil {
		c.t.Fatal(err)
	}
	return fmt.Sprintf("%s, %d notas, trial_me %t", c.estado(empresa), total, trial)
}

// doMes grava a linha do mês. mes é quantos meses atrás; assinatura e status vazios viram NULL.
func (c *cenarioCobranca) doMes(empresa uuid.UUID, mes int, plano, assinatura, status string, notas int) {
	c.t.Helper()
	executar(c.t, c.db, `
		INSERT INTO emissoes_mensais (mei_id, empresa_id, competencia, plano_id, stripe_subscription_id, stripe_subscription_status, total_emitidas)
		VALUES ((SELECT id FROM meis WHERE id = $1), $1,
		        to_char(date_trunc('month', NOW() AT TIME ZONE 'UTC') - make_interval(months => $2), 'YYYY-MM'),
		        (SELECT id FROM planos WHERE nome = $3 ORDER BY ativo DESC LIMIT 1), NULLIF($4, ''), NULLIF($5, ''), $6)
	`, empresa, mes, plano, assinatura, status, notas)
}

func (c *cenarioCobranca) exigirLinha(empresa uuid.UUID, quando, quer string) {
	c.t.Helper()
	if got := c.linha(empresa); got != quer {
		c.t.Errorf("%s: ficou %q, quero %q", quando, got, quer)
	}
}

// Uma gravação que falha desfaz as outras, e o reenvio do mesmo evento faz tudo.
func TestAssinatura_FalhaAoGravarDesfazTudo(t *testing.T) {
	const evento = "evt_teste_reenvio"
	falhas := []struct{ nome, tabela, quando, condicao string }{
		{"assinatura", "emissoes_mensais", "BEFORE UPDATE", "NEW.stripe_subscription_id IS DISTINCT FROM OLD.stripe_subscription_id"},
		{"cota", "emissoes_mensais", "BEFORE UPDATE", "NEW.total_emitidas < OLD.total_emitidas"},
		{"trial_me", "empresas", "BEFORE UPDATE", "OLD.trial_me AND NOT NEW.trial_me"},
		{"fim da transação", "emissoes_mensais", "COMMIT", "NEW.total_emitidas < OLD.total_emitidas"},
	}
	for _, tipo := range tiposDeEmpresa {
		for _, falha := range falhas {
			if tipo == "MEI" && falha.nome == "trial_me" {
				continue // no MEI a coluna não muda
			}
			t.Run(tipo+"/"+falha.nome, func(t *testing.T) {
				c := novoCenarioCobranca(t)
				e, _ := c.empresaDoTipo(tipo)
				executar(t, c.db, `UPDATE empresas SET trial_me = true WHERE id = $1`, e.id)
				c.doMes(e.id, 0, "Trial ME", "", "", 5)
				executar(t, c.db, `
					INSERT INTO notas_fiscais (empresa_id, numero_rps, status, tomador_nome, valor_servico, competencia, emitida_em)
					SELECT $1, n, 'AUTORIZADA', 'Tomador Fictício', 100, '2026-12', NOW() FROM generate_series(1, 2) n
				`, e.id)
				_, nova := c.par(tipo, e)
				c.noStripe(nova)

				liberar := recusar(t, c.db, falha.tabela, falha.quando, falha.condicao)
				if status := c.entregarEvento(evento, "customer.subscription.created", nova.json()); status != http.StatusInternalServerError {
					t.Errorf("status = %d, quero 500", status)
				}
				c.exigirLinha(e.id, "com a falha", "- - Trial ME, 5 notas, trial_me true")
				if n := contar(t, c.db, `SELECT COUNT(*) FROM stripe_events WHERE stripe_event_id = $1`, evento); n != 0 {
					t.Error("o evento que falhou ficou marcado como processado")
				}

				liberar()
				quer := fmt.Sprintf("sub_nova active ME Pro, 2 notas, trial_me %t", tipo == "MEI")
				for _, quando := range []string{"no reenvio", "no segundo reenvio"} {
					if status := c.entregarEvento(evento, "customer.subscription.created", nova.json()); status != http.StatusOK {
						t.Errorf("%s: status = %d, quero 200", quando, status)
					}
					c.exigirLinha(e.id, quando, quer)
				}
				c.fatura("invoice.paid", nova.id)
				c.exigirLinha(e.id, "em outro evento da mesma assinatura", quer)
			})
		}
	}
}

// A empresa já assinou, a assinatura acabou e ela recebeu um plano sem cobrança. Os
// avisos da assinatura que acabou não mexem nesse plano.
func TestAssinatura_AvisoDaEncerradaNaoTiraOPlanoDado(t *testing.T) {
	eventos := []string{"invoice.paid", "invoice.payment_failed", "customer.subscription.updated", "customer.subscription.deleted"}
	for _, tipo := range tiposDeEmpresa {
		for _, evento := range eventos {
			t.Run(tipo+"/"+evento, func(t *testing.T) {
				c := novoCenarioCobranca(t)
				e, _ := c.empresaDoTipo(tipo)
				velha, _ := c.par(tipo, e)
				velha = velha.com("canceled")
				c.noStripe(velha)
				c.doMes(e.id, 1, "Trial ME", velha.id, "canceled", 1)
				c.doMes(e.id, 0, planoTesteCobranca, "", "active", 3)
				antes := c.linha(e.id)
				if evento == "invoice.paid" || evento == "invoice.payment_failed" {
					c.fatura(evento, velha.id)
				} else {
					c.avisar(evento, velha.json())
				}
				c.exigirLinha(e.id, "depois do aviso", antes)
				c.semEmail()
			})
		}
	}
}

// O contador só é refeito quando a empresa sai do Trial para um plano pago.
func TestAssinatura_RecalculaSoNaSaidaDoTrial(t *testing.T) {
	for _, tipo := range tiposDeEmpresa {
		novo := func(t *testing.T, plano string) (*cenarioCobranca, empresaTeste, assinaturaStripe) {
			c := novoCenarioCobranca(t)
			e, _ := c.empresaDoTipo(tipo)
			executar(t, c.db, `UPDATE empresas SET trial_me = true WHERE id = $1`, e.id)
			c.doMes(e.id, 0, plano, "", "", 3)
			_, nova := c.par(tipo, e)
			return c, e, nova
		}
		depois := fmt.Sprintf("trial_me %t", tipo == "MEI")
		t.Run(tipo+"/já estava em plano pago", func(t *testing.T) {
			c, e, nova := novo(t, planoTesteCobranca)
			c.noStripe(nova)
			c.fatura("invoice.paid", nova.id)
			c.exigirLinha(e.id, "na renovação", "sub_nova active ME Pro, 3 notas, "+depois)
		})
		t.Run(tipo+"/linha sem plano", func(t *testing.T) {
			c, e, nova := novo(t, "")
			c.mudou(nova)
			c.exigirLinha(e.id, "ao assinar", "sub_nova active ME Pro, 0 notas, "+depois)
		})
		t.Run(tipo+"/primeiro aviso já em atraso", func(t *testing.T) {
			c, e, nova := novo(t, "Trial ME")
			c.mudou(nova.com("past_due"))
			c.mudou(nova)
			c.exigirLinha(e.id, "depois de pagar", "sub_nova active ME Pro, 0 notas, "+depois)
		})
		t.Run(tipo+"/assinatura sem plano conhecido", func(t *testing.T) {
			c, e, nova := novo(t, "Trial ME")
			nova.preco = "price_desconhecido"
			c.mudou(nova)
			c.exigirLinha(e.id, "ainda no Trial", "sub_nova active Trial ME, 3 notas, "+depois)
		})
	}
}

// O aviso de pagamento recusado pode chegar depois de o Stripe já ter recebido.
func TestPagamentoRecusado_SoAvisaSeContinuaPendente(t *testing.T) {
	for _, tipo := range tiposDeEmpresa {
		for status, avisa := range map[string]bool{"active": false, "trialing": false, "past_due": true, "unpaid": true} {
			t.Run(tipo+"/"+status, func(t *testing.T) {
				c := novoCenarioCobranca(t)
				e, _ := c.empresaDoTipo(tipo)
				_, nova := c.par(tipo, e)
				c.mudou(nova.com("past_due"))
				c.mudarStatus(nova.id, status)
				c.fatura("invoice.payment_failed", nova.id)
				if got, quer := c.estado(e.id), "sub_nova "+status+" ME Pro"; got != quer {
					t.Errorf("ficou %q, quero %q", got, quer)
				}
				if avisa {
					c.proximoEmail()
				} else {
					c.semEmail()
				}
			})
		}
	}
}
