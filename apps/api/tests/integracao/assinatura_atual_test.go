//go:build integracao

package integracao

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Só a assinatura atual da empresa muda o plano, e quem já assina não abre outro
// checkout (#383). O Stripe é o servidor local de cobranca_test.go.

const (
	precoTrocado   = "price_teste_383_outro"
	planoTrocado   = "ME Business"
	clienteTeste   = "cus_teste"
	notasJaUsadas  = 7
	antigaCriadaEm = 1_700_000_000
	novaCriadaEm   = 1_800_000_000
)

var tiposDeEmpresa = []string{"MEI", "ME", "EPP", "migrada"}

// assinaturaStripe é uma assinatura no Stripe simulado.
type assinaturaStripe struct {
	id, status, cliente string
	preco               string // vazio = sem itens
	criada, acabaEm     int64
	dados               map[string]string
}

func (a assinaturaStripe) json() string {
	itens := []any{}
	if a.preco != "" {
		itens = append(itens, map[string]any{"id": "si_1", "object": "subscription_item",
			"price": map[string]any{"id": a.preco, "object": "price"}})
	}
	campos := map[string]any{
		"id": a.id, "object": "subscription", "status": a.status, "created": a.criada, "metadata": a.dados,
		"customer": a.cliente, "items": map[string]any{"object": "list", "data": itens},
	}
	if a.acabaEm != 0 {
		campos["cancel_at"] = a.acabaEm
	}
	bruto, err := json.Marshal(campos)
	if err != nil {
		panic(err)
	}
	return string(bruto)
}

// com devolve a mesma assinatura em outro status.
func (a assinaturaStripe) com(status string) assinaturaStripe {
	a.status = status
	return a
}

// noStripe diz como a assinatura está agora no Stripe simulado.
func (c *cenarioCobranca) noStripe(assinaturas ...assinaturaStripe) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, a := range assinaturas {
		c.assinaturas[a.id] = a
	}
}

func (c *cenarioCobranca) mudarStatus(id, status string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.assinaturas[id] = c.assinaturas[id].com(status)
}

func (c *cenarioCobranca) derrubarStripe(fora bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stripeFora = fora
}

// consultarStripe responde às leituras. Como no Stripe, a lista de um cliente não traz
// as canceladas.
func (c *cenarioCobranca) consultarStripe(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if c.stripeFora {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = fmt.Fprint(w, `{"error":{"type":"api_error","message":"fora do ar"}}`)
		return
	}
	if r.URL.Path == "/v1/subscriptions" {
		lista := []string{}
		for _, a := range c.assinaturas {
			if a.cliente == r.URL.Query().Get("customer") && a.status != "canceled" {
				lista = append(lista, a.json())
			}
		}
		_, _ = fmt.Fprintf(w, `{"object":"list","has_more":false,"data":[%s]}`, strings.Join(lista, ","))
		return
	}
	a, existe := c.assinaturas[strings.TrimPrefix(r.URL.Path, "/v1/subscriptions/")]
	if !existe {
		w.WriteHeader(http.StatusNotFound)
		_, _ = fmt.Fprint(w, `{"error":{"type":"invalid_request_error","code":"resource_missing","message":"não existe"}}`)
		return
	}
	_, _ = fmt.Fprint(w, a.json())
}

// mudou põe a assinatura no Stripe e entrega o evento dela.
func (c *cenarioCobranca) mudou(a assinaturaStripe) {
	c.t.Helper()
	c.noStripe(a)
	c.avisarAssinatura(a)
}

// avisarAssinatura entrega o evento com a foto recebida, que pode ser mais velha do
// que o estado no Stripe.
func (c *cenarioCobranca) avisarAssinatura(a assinaturaStripe) {
	c.t.Helper()
	tipo := "customer.subscription.updated"
	if a.status == "canceled" || a.status == "incomplete_expired" {
		tipo = "customer.subscription.deleted"
	}
	c.avisar(tipo, a.json())
}

func (c *cenarioCobranca) fatura(tipo, assinatura string) {
	c.t.Helper()
	c.avisar(tipo, fmt.Sprintf(`{"id":"in_1","object":"invoice","amount_due":123450,"subscription":%q}`, assinatura))
}

// estado resume a linha do mês da empresa: assinatura, status e plano.
func (c *cenarioCobranca) estado(empresa uuid.UUID) string {
	c.t.Helper()
	var s string
	err := c.db.Pool().QueryRow(context.Background(), `
		SELECT COALESCE(em.stripe_subscription_id, '-') || ' ' || COALESCE(em.stripe_subscription_status, '-') || ' ' || COALESCE(p.nome, '-')
		FROM emissoes_mensais em LEFT JOIN planos p ON p.id = em.plano_id
		WHERE em.empresa_id = $1 AND em.competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
	`, empresa).Scan(&s)
	if errors.Is(err, pgx.ErrNoRows) {
		return "sem linha"
	}
	if err != nil {
		c.t.Fatal(err)
	}
	return s
}

// semEmail confere que nenhum aviso de pagamento recusado saiu.
func (c *cenarioCobranca) semEmail() {
	c.t.Helper()
	select {
	case m := <-c.emails:
		c.t.Errorf("saiu o e-mail %q", m.Subject)
	case <-time.After(300 * time.Millisecond):
	}
}

func TestAssinatura_SoAAtualMudaOPlano(t *testing.T) {
	// Cada caso começa sem assinatura. "antiga" e "nova" são da mesma empresa, as duas
	// no plano ME Pro.
	casos := []struct {
		nome   string
		passos func(c *cenarioCobranca, antiga, nova assinaturaStripe)
		quer   string // TRIAL vira o plano Trial do tipo da empresa
	}{
		{"primeira assinatura", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova.com("incomplete"))
			c.mudou(nova)
			c.fatura("invoice.paid", nova.id)
		}, "sub_nova active ME Pro"},
		{"primeiro pagamento não concluído", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova.com("incomplete"))
			c.mudou(nova.com("incomplete_expired"))
		}, "sem linha"},
		{"pagamento em atraso e depois em dia", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova)
			c.mudou(nova.com("past_due"))
			c.mudou(nova)
		}, "sub_nova active ME Pro"},
		{"cancelamento da atual", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova)
			c.mudou(nova.com("canceled"))
		}, "sub_nova canceled TRIAL"},
		{"fatura atrasada não reativa a cancelada", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova)
			c.mudou(nova.com("canceled"))
			c.fatura("invoice.paid", nova.id)
		}, "sub_nova canceled TRIAL"},
		{"evento atrasado não volta o status", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova)
			c.avisarAssinatura(nova.com("past_due"))
		}, "sub_nova active ME Pro"},
		{"fim chega antes da criação", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova.com("canceled"))
			c.avisarAssinatura(nova)
		}, "sem linha"},

		{"cancelamento da antiga", func(c *cenarioCobranca, antiga, nova assinaturaStripe) {
			c.mudou(antiga)
			c.mudou(nova)
			c.mudou(antiga.com("canceled"))
		}, "sub_nova active ME Pro"},
		{"mudança na antiga", func(c *cenarioCobranca, antiga, nova assinaturaStripe) {
			c.mudou(antiga)
			c.mudou(nova)
			antiga.preco = precoTrocado
			c.mudou(antiga)
			c.fatura("invoice.paid", antiga.id)
		}, "sub_nova active ME Pro"},
		{"antiga em atraso", func(c *cenarioCobranca, antiga, nova assinaturaStripe) {
			c.mudou(antiga)
			c.mudou(nova)
			c.mudou(antiga.com("past_due"))
			c.fatura("invoice.payment_failed", antiga.id)
			c.semEmail()
		}, "sub_nova active ME Pro"},
		{"contratar depois de cancelar", func(c *cenarioCobranca, antiga, nova assinaturaStripe) {
			c.mudou(antiga)
			c.mudou(antiga.com("canceled"))
			c.mudou(nova)
		}, "sub_nova active ME Pro"},
		{"contratar, com o aviso do fim da antiga chegando depois", func(c *cenarioCobranca, antiga, nova assinaturaStripe) {
			c.mudou(antiga)
			c.noStripe(antiga.com("canceled"))
			c.mudou(nova)
			c.avisarAssinatura(antiga.com("canceled"))
		}, "sub_nova active ME Pro"},
		{"a antiga some do Stripe", func(c *cenarioCobranca, antiga, nova assinaturaStripe) {
			c.mudou(antiga)
			delete(c.assinaturas, antiga.id)
			c.mudou(nova)
		}, "sub_nova active ME Pro"},
		{"a nova não foi paga", func(c *cenarioCobranca, antiga, nova assinaturaStripe) {
			c.mudou(antiga.com("past_due"))
			c.mudou(nova.com("incomplete"))
			c.mudou(nova.com("incomplete_expired"))
		}, "sub_antiga past_due ME Pro"},

		{"troca de preço", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova)
			nova.preco = precoTrocado
			c.mudou(nova)
		}, "sub_nova active " + planoTrocado},
		{"preço que não está em nenhum plano", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova)
			nova.preco = precoTrocado
			c.mudou(nova)
			nova.preco = "price_desconhecido"
			c.mudou(nova)
		}, "sub_nova active " + planoTrocado},
		{"assinatura sem os dados do checkout", func(c *cenarioCobranca, _, nova assinaturaStripe) {
			c.mudou(nova)
			nova.dados = nil
			c.mudou(nova.com("past_due"))
		}, "sub_nova past_due ME Pro"},
		{"assinatura gravada só no mês passado", func(c *cenarioCobranca, antiga, nova assinaturaStripe) {
			c.mudou(nova)
			executar(c.t, c.db, `UPDATE emissoes_mensais SET competencia = '2001-01' WHERE stripe_subscription_id = $1`, nova.id)
			c.mudou(antiga.com("canceled"))
			c.fatura("invoice.paid", nova.id)
		}, "sub_nova active ME Pro"},
	}
	for _, tipo := range tiposDeEmpresa {
		for _, caso := range casos {
			t.Run(tipo+"/"+caso.nome, func(t *testing.T) {
				c := novoCenarioCobranca(t)
				c.plano(planoTrocado, "ALL", precoTrocado)
				c.plano("Trial MEI", "MEI", "") // em produção existe; as migrations não criam
				e, _ := c.empresaDoTipo(tipo)
				antiga, nova := c.par(tipo, e)
				caso.passos(c, antiga, nova)
				trial := "Trial " + strings.Replace(tipo, "migrada", "ME", 1)
				if got, quer := c.estado(e.id), strings.Replace(caso.quer, "TRIAL", trial, 1); got != quer {
					t.Errorf("ficou %q, quero %q", got, quer)
				}
			})
		}
	}
}

// par devolve duas assinaturas ativas da empresa. A do MEI leva mei_id, e quem migrou
// para ME assinou a antiga quando ainda era MEI.
func (c *cenarioCobranca) par(tipo string, e empresaTeste) (antiga, nova assinaturaStripe) {
	doMEI := map[string]string{"mei_id": e.id.String()}
	daEmpresa := map[string]string{"empresa_id": e.id.String()}
	antiga = assinaturaStripe{id: "sub_antiga", status: "active", preco: precoTesteCobranca, criada: antigaCriadaEm, dados: daEmpresa}
	nova = assinaturaStripe{id: "sub_nova", status: "active", preco: precoTesteCobranca, criada: novaCriadaEm, dados: daEmpresa}
	if tipo == "MEI" || tipo == "migrada" {
		antiga.dados = doMEI
	}
	if tipo == "MEI" {
		nova.dados = doMEI
	}
	return antiga, nova
}

// O que a empresa já emitiu no mês não muda quando a assinatura muda.
func TestAssinatura_MantemOContadorDoMes(t *testing.T) {
	c := novoCenarioCobranca(t)
	e, _ := c.empresaDoTipo("ME")
	_, nova := c.par("ME", e)
	c.mudou(nova)
	executar(t, c.db, `UPDATE emissoes_mensais SET total_emitidas = $1 WHERE empresa_id = $2`, notasJaUsadas, e.id)
	c.mudou(nova.com("past_due"))
	c.mudou(nova.com("canceled"))
	if n := contar(t, c.db, `SELECT total_emitidas FROM emissoes_mensais WHERE empresa_id = $1`, e.id); n != notasJaUsadas {
		t.Errorf("contador = %d, quero %d", n, notasJaUsadas)
	}
}

// A assinatura de uma empresa não mexe nas outras da mesma conta.
func TestAssinatura_NaoMexeEmOutraEmpresaDaConta(t *testing.T) {
	c := novoCenarioCobranca(t)
	u := c.novoUsuario("dono")
	mei, me := c.novoMEI(u, "MEI Um", "11111111000101"), c.novaME(u, "ME Dois", "22222222000102")
	_, doMEI := c.par("MEI", mei)
	_, daME := c.par("ME", me)
	doMEI.id = "sub_mei"
	c.mudou(doMEI)
	c.mudou(daME)
	c.mudou(daME.com("canceled"))
	if got := c.estado(mei.id); got != "sub_mei active ME Pro" {
		t.Errorf("o MEI ficou %q", got)
	}
	if got := c.estado(me.id); got != "sub_nova canceled Trial ME" {
		t.Errorf("a ME ficou %q", got)
	}
}

// Sem o Stripe, o evento é recusado para ser reenviado, e nada muda no banco.
func TestAssinatura_StripeForaDoArPedeReenvio(t *testing.T) {
	c := novoCenarioCobranca(t)
	e, _ := c.empresaDoTipo("ME")
	_, nova := c.par("ME", e)
	c.mudou(nova)
	c.noStripe(nova.com("canceled"))
	c.derrubarStripe(true)
	if status := c.entregar("customer.subscription.deleted", nova.com("canceled").json()); status != http.StatusInternalServerError {
		t.Errorf("status = %d, quero 500", status)
	}
	if got := c.estado(e.id); got != "sub_nova active ME Pro" {
		t.Errorf("ficou %q", got)
	}
	c.derrubarStripe(false)
	c.avisarAssinatura(nova.com("canceled"))
	if got := c.estado(e.id); got != "sub_nova canceled Trial ME" {
		t.Errorf("depois do reenvio ficou %q", got)
	}
}

// Assinatura de empresa que não existe mais não fica sendo reenviada.
func TestAssinatura_EmpresaApagada(t *testing.T) {
	c := novoCenarioCobranca(t)
	c.mudou(assinaturaStripe{id: "sub_nova", status: "active", preco: precoTesteCobranca,
		dados: map[string]string{"empresa_id": uuid.NewString()}})
}

func (c *cenarioCobranca) abrirCheckout(chave string) (int, string) {
	c.t.Helper()
	return c.chamar(http.MethodPost, "/v1/billing/checkout", chave, map[string]string{"plano": "pro"})
}

// exigirRecusa confere que o checkout não abriu e que nada foi criado no Stripe.
func (c *cenarioCobranca) exigirRecusa(chave string, quer int, trechos ...string) {
	c.t.Helper()
	status, corpo := c.abrirCheckout(chave)
	if status != quer {
		c.t.Errorf("status = %d, quero %d; corpo=%s", status, quer, corpo)
	}
	exigirTrechos(c.t, corpo, trechos, nil)
	if len(c.pedidos) != 0 {
		c.t.Error("checkout recusado não pode criar nada no Stripe")
	}
}

func (c *cenarioCobranca) exigirCheckout(chave string) pedidoStripe {
	c.t.Helper()
	if status, corpo := c.abrirCheckout(chave); status != http.StatusOK {
		c.t.Fatalf("status = %d, quero 200; corpo=%s", status, corpo)
	}
	return c.pedidoUnico()
}

// checkoutPara monta a empresa com um plano que serve para todos os tipos.
func checkoutPara(t *testing.T, tipo string) (*cenarioCobranca, empresaTeste, string) {
	t.Helper()
	c := novoCenarioCobranca(t)
	executar(t, c.db, `UPDATE planos SET tipo_empresa = 'ALL' WHERE stripe_price_id = $1`, precoTesteCobranca)
	e, chave := c.empresaDoTipo(tipo)
	return c, e, chave
}

// tabelaDoCliente é onde o webhook guarda o cliente do Stripe de quem assina hoje.
func tabelaDoCliente(tipo string) string {
	if tipo == "MEI" {
		return "meis"
	}
	return "empresas"
}

func TestCheckout_RecusaQuemJaTemAssinatura(t *testing.T) {
	recusados := map[string]string{
		"active": "fale com o suporte", "trialing": "fale com o suporte", "paused": "fale com o suporte",
		"past_due": "pagamento em atraso", "unpaid": "pagamento em atraso",
	}
	for _, tipo := range tiposDeEmpresa {
		for status, trecho := range recusados {
			t.Run(tipo+"/"+status, func(t *testing.T) {
				c, e, chave := checkoutPara(t, tipo)
				c.cliente(tabelaDoCliente(tipo), e.id, clienteTeste)
				_, nova := c.par(tipo, e)
				nova.cliente = clienteTeste
				c.noStripe(nova.com(status))
				c.exigirRecusa(chave, http.StatusConflict, "ASSINATURA_ATIVA", trecho, "Nada foi cobrado")
			})
		}
		for _, status := range []string{"canceled", "incomplete", "incomplete_expired"} {
			t.Run(tipo+"/"+status, func(t *testing.T) {
				c, e, chave := checkoutPara(t, tipo)
				c.cliente(tabelaDoCliente(tipo), e.id, clienteTeste)
				// O banco ainda diz que está ativa: vale o que o Stripe responde.
				c.assinar(e, tipo != "ME" && tipo != "EPP", "sub_nova", true)
				_, nova := c.par(tipo, e)
				nova.cliente = clienteTeste
				c.noStripe(nova.com(status))
				c.exigirCheckout(chave)
			})
		}
		t.Run(tipo+"/cliente não gravado", func(t *testing.T) {
			c, e, chave := checkoutPara(t, tipo)
			c.assinar(e, tipo != "ME" && tipo != "EPP", "sub_nova", true)
			c.exigirRecusa(chave, http.StatusConflict, "ASSINATURA_ATIVA")
		})
		// O Stripe respondeu que não conhece a assinatura gravada: não há o que cobrar.
		for nome, cliente := range map[string]string{"com cliente": clienteTeste, "sem cliente": ""} {
			t.Run(tipo+"/assinatura que o Stripe não conhece, "+nome, func(t *testing.T) {
				c, e, chave := checkoutPara(t, tipo)
				c.cliente(tabelaDoCliente(tipo), e.id, cliente)
				c.assinar(e, tipo != "ME" && tipo != "EPP", "sub_nova", true)
				delete(c.assinaturas, "sub_nova")
				c.exigirCheckout(chave)
			})
		}
		t.Run(tipo+"/não deu para ler a assinatura gravada", func(t *testing.T) {
			c, e, chave := checkoutPara(t, tipo)
			c.assinar(e, tipo != "ME" && tipo != "EPP", "sub_nova", true)
			c.derrubarStripe(true)
			c.exigirRecusa(chave, http.StatusInternalServerError, "tente de novo")
		})
		t.Run(tipo+"/não deu para conferir", func(t *testing.T) {
			c, e, chave := checkoutPara(t, tipo)
			c.cliente(tabelaDoCliente(tipo), e.id, clienteTeste)
			c.derrubarStripe(true)
			c.exigirRecusa(chave, http.StatusInternalServerError, "tente de novo")
		})
		t.Run(tipo+"/nunca assinou", func(t *testing.T) {
			c, _, chave := checkoutPara(t, tipo)
			c.derrubarStripe(true) // quem nunca assinou não depende da consulta
			c.exigirCheckout(chave)
		})
	}
}

// Cancelamento agendado: a recusa diz até quando vale. 1h de 1º de janeiro em UTC ainda
// é 31 de dezembro em Brasília.
func TestCheckout_CancelamentoAgendadoDizAData(t *testing.T) {
	c, e, chave := checkoutPara(t, "ME")
	c.cliente("empresas", e.id, clienteTeste)
	_, nova := c.par("ME", e)
	nova.cliente = clienteTeste
	nova.acabaEm = time.Date(2027, 1, 1, 1, 0, 0, 0, time.UTC).Unix()
	c.noStripe(nova)
	c.exigirRecusa(chave, http.StatusConflict, "ASSINATURA_ATIVA", "31/12/2026")
}

// Quem virou ME pode ter um cliente do Stripe de cada época. Os dois são conferidos, e
// o checkout usa o mesmo que o portal abre.
func TestCheckout_EmpresaMigrada(t *testing.T) {
	montar := func(t *testing.T) (*cenarioCobranca, empresaTeste, string) {
		c, e, chave := checkoutPara(t, "migrada")
		c.cliente("meis", e.id, "cus_antigo")
		c.cliente("empresas", e.id, "cus_novo")
		return c, e, chave
	}
	for _, cliente := range []string{"cus_antigo", "cus_novo"} {
		t.Run("assinatura no "+cliente, func(t *testing.T) {
			c, e, chave := montar(t)
			antiga, _ := c.par("migrada", e)
			antiga.cliente = cliente
			c.noStripe(antiga)
			c.exigirRecusa(chave, http.StatusConflict, "ASSINATURA_ATIVA")
		})
	}
	t.Run("sem assinatura", func(t *testing.T) {
		c, _, chave := montar(t)
		if got := c.exigirCheckout(chave).campos.Get("customer"); got != "cus_novo" {
			t.Errorf("checkout no cliente %q, quero cus_novo", got)
		}
	})
}

// O mesmo cliente do Stripe pode pagar por mais de uma empresa.
func TestCheckout_AssinaturaDeOutraEmpresaNaoImpede(t *testing.T) {
	c, e, chave := checkoutPara(t, "ME")
	c.cliente("empresas", e.id, clienteTeste)
	c.noStripe(assinaturaStripe{id: "sub_outra", status: "active", cliente: clienteTeste,
		dados: map[string]string{"empresa_id": uuid.NewString()}})
	c.exigirCheckout(chave)
}
