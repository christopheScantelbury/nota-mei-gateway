//go:build integracao

package integracao

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
	stripelib "github.com/stripe/stripe-go/v81"
	"github.com/stripe/stripe-go/v81/webhook"
)

// Portal, checkout e aviso de pagamento recusado (#382). O Stripe é simulado por
// um servidor local: nenhum teste daqui chama a API de verdade.

const (
	siteTeste          = "https://site.example.com"
	segredoWebhook     = "whsec_teste"
	planoTesteCobranca = "ME Pro"
	precoTesteCobranca = "price_teste_382"
	valorTesteCobranca = 1234.50 // também marca os planos criados por estes testes
	reservaBasic       = "price_reserva_basic"
	reservaPro         = "price_reserva_pro"
)

type pedidoStripe struct {
	caminho string
	campos  url.Values
}

type emailEnviado struct {
	To      string `json:"to"`
	Subject string `json:"subject"`
	HTML    string `json:"html"`
}

type cenarioCobranca struct {
	*cenario
	emails chan emailEnviado

	mu          sync.Mutex
	pedidos     []pedidoStripe // só o que cria algo no Stripe; consulta não entra
	assinaturas map[string]assinaturaStripe
	stripeFora  bool // as consultas respondem 500

	depoisDaConsulta func(*http.Request) // segura a resposta já pronta; nil = não segura
}

func novoCenarioCobranca(t *testing.T) *cenarioCobranca {
	t.Helper()
	c := &cenarioCobranca{cenario: novoCenario(t), emails: make(chan emailEnviado, 5), assinaturas: map[string]assinaturaStripe{}}

	limparPlano := func() {
		executar(t, c.db, `UPDATE emissoes_mensais SET plano_id = NULL WHERE plano_id IN (SELECT id FROM planos WHERE preco_mensal_brl = $1)`, valorTesteCobranca)
		executar(t, c.db, `DELETE FROM planos WHERE preco_mensal_brl = $1`, valorTesteCobranca)
		executar(t, c.db, `DELETE FROM stripe_events WHERE stripe_event_id LIKE 'evt_teste_%'`)
	}
	limparPlano()
	t.Cleanup(limparPlano)
	c.plano(planoTesteCobranca, "ME", precoTesteCobranca)

	stripeFalso := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bruto, _ := io.ReadAll(r.Body)
		campos, _ := url.ParseQuery(string(bruto))
		if r.Method == http.MethodGet {
			c.consultarStripe(w, r)
			if c.depoisDaConsulta != nil {
				c.depoisDaConsulta(r)
			}
			return
		}
		c.mu.Lock()
		c.pedidos = append(c.pedidos, pedidoStripe{caminho: r.URL.Path, campos: campos})
		c.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"sessao_falsa","url":"https://stripe.example.com/sessao"}`)
	}))
	t.Cleanup(stripeFalso.Close)
	chaveAntes, apiAntes := stripelib.Key, stripelib.GetBackend(stripelib.APIBackend)
	stripelib.Key = "sk_test_falsa"
	stripelib.SetBackend(stripelib.APIBackend, stripelib.GetBackendWithConfig(stripelib.APIBackend, &stripelib.BackendConfig{
		URL: stripelib.String(stripeFalso.URL), MaxNetworkRetries: stripelib.Int64(0),
		LeveledLogger: &stripelib.LeveledLogger{Level: stripelib.LevelNull},
	}))
	t.Cleanup(func() {
		stripelib.Key = chaveAntes
		stripelib.SetBackend(stripelib.APIBackend, apiAntes)
	})

	correio := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		var m emailEnviado
		_ = json.NewDecoder(r.Body).Decode(&m)
		c.emails <- m
	}))
	t.Cleanup(correio.Close)
	servico := email.NewService(
		email.New("", "", "", "", "Teste <teste@example.com>").WithRelay(correio.URL, "segredo-de-teste"), zerolog.Nop())

	app := fiber.New()
	stripeWH := handler.NewStripeWebhookHandler(segredoWebhook, c.db).WithEmailService(servico).WithSiteURL(siteTeste)
	app.Post("/v1/webhooks/stripe", stripeWH.Handle)
	c.rotaDoAdmin(app, stripeWH)
	cobranca := handler.NewBillingHandler(nil, billing.NewRepository(c.db), "", reservaBasic, reservaPro, "", siteTeste)
	v1 := app.Group("/v1", auth.Middleware(auth.NewRepository(c.db)))
	v1.Get("/billing/portal", cobranca.GetPortal)
	v1.Post("/billing/checkout", cobranca.CreateCheckout)
	c.app = app
	return c
}

// plano grava um plano ativo. Tipo e preço vazios viram NULL.
func (c *cenarioCobranca) plano(nome, tipo, preco string) (id uuid.UUID) {
	c.t.Helper()
	err := c.db.Pool().QueryRow(context.Background(), `
		INSERT INTO planos (nome, tipo_empresa, emissoes_limite, preco_mensal_brl, preco_excedente_brl, stripe_price_id, ativo)
		VALUES ($1, NULLIF($2, ''), 100, $3, 0.50, NULLIF($4, ''), true)
		RETURNING id
	`, nome, tipo, valorTesteCobranca, preco).Scan(&id)
	if err != nil {
		c.t.Fatalf("gravar plano: %v", err)
	}
	return id
}

// chave cria uma chave de API da empresa. A de MEI leva o id nas duas colunas.
func (c *cenarioCobranca) chave(e empresaTeste, mei bool) string {
	c.t.Helper()
	chave, hash, err := auth.GenerateKey(true)
	if err != nil {
		c.t.Fatal(err)
	}
	var meiID *uuid.UUID
	if mei {
		meiID = &e.id
	}
	executar(c.t, c.db, `
		INSERT INTO api_keys (mei_id, empresa_id, key_hash, key_prefix, label) VALUES ($1, $2, $3, 'sk_live_', 'teste')
	`, meiID, e.id, hash)
	return chave
}

func (c *cenarioCobranca) cliente(tabela string, id uuid.UUID, cliente string) {
	c.t.Helper()
	executar(c.t, c.db, `UPDATE `+tabela+` SET stripe_customer_id = $1 WHERE id = $2`, cliente, id)
}

func (c *cenarioCobranca) assinar(e empresaTeste, mei bool, assinatura string, comPlano bool) {
	c.t.Helper()
	var meiID *uuid.UUID
	if mei {
		meiID = &e.id
	}
	executar(c.t, c.db, `
		INSERT INTO emissoes_mensais (mei_id, empresa_id, competencia, stripe_subscription_id, stripe_subscription_status, plano_id)
		VALUES ($1, $2, to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'), $3, 'active',
		        CASE WHEN $4 THEN (SELECT id FROM planos WHERE stripe_price_id = $5) END)
	`, meiID, e.id, assinatura, comPlano, precoTesteCobranca)
	c.noStripe(assinaturaStripe{id: assinatura, status: "active", dados: map[string]string{"empresa_id": e.id.String()}})
}

func (c *cenarioCobranca) pedidoUnico() pedidoStripe {
	c.t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.pedidos) != 1 {
		c.t.Fatalf("o Stripe recebeu %d pedidos, quero 1", len(c.pedidos))
	}
	return c.pedidos[0]
}

// recusar simula o aviso do Stripe de pagamento recusado.
func (c *cenarioCobranca) recusar(assinatura string) {
	c.t.Helper()
	c.mudarStatus(assinatura, "past_due")
	c.avisar("invoice.payment_failed", fmt.Sprintf(`{"id":"in_1","object":"invoice","amount_due":123450,
		"parent":{"type":"subscription_details","subscription_details":{"subscription":%q}}}`, assinatura))
}

// avisar entrega ao webhook um evento assinado, como o Stripe faz.
func (c *cenarioCobranca) avisar(tipo, objeto string) {
	c.t.Helper()
	if status := c.entregar(tipo, objeto); status != http.StatusOK {
		c.t.Fatalf("webhook respondeu %d", status)
	}
}

// entregar é o avisar que devolve o status da resposta em vez de exigir 200.
func (c *cenarioCobranca) entregar(tipo, objeto string) int {
	c.t.Helper()
	return c.entregarEvento("evt_teste_"+uuid.NewString(), tipo, objeto)
}

// entregarEvento é o entregar com o id do evento, para repetir a entrega.
func (c *cenarioCobranca) entregarEvento(id, tipo, objeto string) int {
	c.t.Helper()
	corpo := fmt.Sprintf(`{"id":%q,"object":"event","type":%q,"api_version":"2026-03-25.dahlia",
		"data":{"object":%s}}`, id, tipo, objeto)
	assinado := webhook.GenerateTestSignedPayload(&webhook.UnsignedPayload{Payload: []byte(corpo), Secret: segredoWebhook})
	req := httptest.NewRequest(http.MethodPost, "/v1/webhooks/stripe", strings.NewReader(corpo))
	req.Header.Set("Stripe-Signature", assinado.Header)
	resp, err := c.app.Test(req, 15000)
	if err != nil {
		c.t.Fatal(err)
	}
	_ = resp.Body.Close()
	return resp.StatusCode
}

func (c *cenarioCobranca) proximoEmail() emailEnviado {
	c.t.Helper()
	select {
	case m := <-c.emails:
		return m
	case <-time.After(10 * time.Second):
		c.t.Fatal("o e-mail de pagamento recusado não saiu")
		return emailEnviado{}
	}
}

func exigirTrechos(t *testing.T, texto string, quer, naoQuer []string) {
	t.Helper()
	for _, s := range quer {
		if !strings.Contains(texto, s) {
			t.Errorf("falta %q em:\n%s", s, texto)
		}
	}
	for _, s := range naoQuer {
		if strings.Contains(texto, s) {
			t.Errorf("sobrou %q em:\n%s", s, texto)
		}
	}
}

const avisoVariasEmpresas = "mais de uma empresa"

func TestPortal_UsaOClienteDaEmpresaDaChave(t *testing.T) {
	// Cada caso monta a conta e devolve a chave usada no pedido.
	casos := map[string]struct {
		montar func(c *cenarioCobranca, usuario uuid.UUID) string
		quer   string // cliente esperado; vazio = conta sem assinatura
	}{
		"MEI": {func(c *cenarioCobranca, u uuid.UUID) string {
			e := c.novoMEI(u, "MEI Um", "11111111000101")
			c.cliente("meis", e.id, "cus_mei")
			return c.chave(e, true)
		}, "cus_mei"},
		"ME": {func(c *cenarioCobranca, u uuid.UUID) string {
			e := c.novaME(u, "ME Dois", "22222222000102")
			c.cliente("empresas", e.id, "cus_me")
			return c.chave(e, false)
		}, "cus_me"},
		"ME que veio de MEI e assinou como ME": {func(c *cenarioCobranca, u uuid.UUID) string {
			e := c.novoMEI(u, "Migrada", "11111111000101")
			c.cliente("meis", e.id, "cus_antigo")
			c.cliente("empresas", e.id, "cus_novo")
			executar(c.t, c.db, `UPDATE empresas SET tipo = 'ME' WHERE id = $1`, e.id)
			return c.chave(e, true)
		}, "cus_novo"},
		"ME sem assinatura não usa o cliente do MEI da mesma conta": {func(c *cenarioCobranca, u uuid.UUID) string {
			c.cliente("meis", c.novoMEI(u, "MEI Um", "11111111000101").id, "cus_mei")
			return c.chave(c.novaME(u, "ME Dois", "22222222000102"), false)
		}, ""},
		"MEI sem assinatura não usa o cliente da ME da mesma conta": {func(c *cenarioCobranca, u uuid.UUID) string {
			c.cliente("empresas", c.novaME(u, "ME Dois", "22222222000102").id, "cus_me")
			return c.chave(c.novoMEI(u, "MEI Um", "11111111000101"), true)
		}, ""},
	}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			c := novoCenarioCobranca(t)
			chave := caso.montar(c, c.novoUsuario("dono"))
			status, corpo := c.chamar(http.MethodGet, "/v1/billing/portal", chave, nil)
			if caso.quer == "" {
				if status != http.StatusBadRequest || !strings.Contains(corpo, "NO_STRIPE_CUSTOMER") {
					t.Errorf("status = %d, quero 400 NO_STRIPE_CUSTOMER; corpo=%s", status, corpo)
				}
				if len(c.pedidos) != 0 {
					t.Error("conta sem assinatura não pode chamar o Stripe")
				}
				return
			}
			if status != http.StatusOK || !strings.Contains(corpo, "https://stripe.example.com/sessao") {
				t.Fatalf("status = %d, quero 200 com o endereço do portal; corpo=%s", status, corpo)
			}
			p := c.pedidoUnico()
			if got := p.campos.Get("customer"); got != caso.quer {
				t.Errorf("abriu o portal de %q, quero %q", got, caso.quer)
			}
			if got := p.campos.Get("return_url"); got != siteTeste+"/billing" {
				t.Errorf("volta do portal = %q", got)
			}
		})
	}
}

func TestCheckout_VoltaParaPaginasDoSite(t *testing.T) {
	for _, tipo := range []string{"MEI", "ME"} {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioCobranca(t)
			u := c.novoUsuario("dono")
			var chave string
			slug := "pro"
			if tipo == "MEI" {
				c.plano("MEI Plus", "MEI", "price_teste_382_mei")
				chave = c.chave(c.novoMEI(u, "MEI Um", "11111111000101"), true)
				slug = "plus"
			} else {
				chave = c.chave(c.novaME(u, "ME Dois", "22222222000102"), false)
			}
			status, corpo := c.chamar(http.MethodPost, "/v1/billing/checkout", chave, map[string]string{"plano": slug})
			if status != http.StatusOK {
				t.Fatalf("status = %d; corpo=%s", status, corpo)
			}
			p := c.pedidoUnico()
			if got := p.campos.Get("success_url"); got != siteTeste+"/billing/sucesso?session_id={CHECKOUT_SESSION_ID}" {
				t.Errorf("sucesso = %q", got)
			}
			if got := p.campos.Get("cancel_url"); got != siteTeste+"/billing/cancelado" {
				t.Errorf("cancelado = %q", got)
			}
		})
	}
}

// empresaDoTipo cria a empresa e a chave dela. "migrada" é a ME que veio de MEI e
// continua usando a chave antiga.
func (c *cenarioCobranca) empresaDoTipo(tipo string) (empresaTeste, string) {
	c.t.Helper()
	u := c.novoUsuario("dono")
	switch tipo {
	case "MEI", "migrada":
		e := c.novoMEI(u, "MEI Um", "11111111000101")
		if tipo == "migrada" {
			executar(c.t, c.db, `UPDATE empresas SET tipo = 'ME' WHERE id = $1`, e.id)
		}
		return e, c.chave(e, true)
	default:
		e := c.novaME(u, "Empresa Dois", "22222222000102")
		executar(c.t, c.db, `UPDATE empresas SET tipo = $1 WHERE id = $2`, tipo, e.id)
		return e, c.chave(e, false)
	}
}

// O plano precisa ser do tipo da empresa. O slug "basic" é o MEI Plus e o "pro" é o
// ME Pro; os dois têm preço reserva no ambiente.
func TestCheckout_ConfereOTipoDoPlano(t *testing.T) {
	const semPlano = "fora do banco"
	casos := []struct {
		nome, empresa, slug, tipoDoPlano, preco string
		erro                                    string // vazio = abre o checkout
		precoCobrado                            string
	}{
		{"ME com plano de MEI", "ME", "basic", "MEI", "price_a", "PLANO_DE_OUTRO_TIPO", ""},
		{"EPP com plano de MEI", "EPP", "basic", "MEI", "price_a", "PLANO_DE_OUTRO_TIPO", ""},
		{"ME com plano antigo sem tipo", "ME", "basic", "", "price_a", "PLANO_DE_OUTRO_TIPO", ""},
		{"ME que veio de MEI com plano de MEI", "migrada", "basic", "MEI", "price_a", "PLANO_DE_OUTRO_TIPO", ""},
		{"MEI com plano de ME", "MEI", "pro", "ME", "price_a", "PLANO_DE_OUTRO_TIPO", ""},
		{"reserva: ME com plano de MEI", "ME", "basic", "MEI", "", "PLANO_DE_OUTRO_TIPO", ""},
		{"reserva: MEI com plano de ME", "MEI", "pro", "ME", "", "PLANO_DE_OUTRO_TIPO", ""},
		{"reserva: plano fora do banco", "ME", "pro", semPlano, "", "VALIDATION_ERROR", ""},
		{"plano sem preço e sem reserva", "ME", "me-pro", "ME", "", "VALIDATION_ERROR", ""},
		{"slug desconhecido", "ME", "nao-existe", "ME", "price_a", "VALIDATION_ERROR", ""},

		{"EPP com plano de ME", "EPP", "pro", "ME", "price_a", "", "price_a"},
		{"ME que veio de MEI com plano de ME", "migrada", "pro", "ME", "price_a", "", "price_a"},
		{"MEI com plano antigo sem tipo", "MEI", "basic", "", "price_a", "", "price_a"},
		{"MEI com plano ALL", "MEI", "pro", "ALL", "price_a", "", "price_a"},
		{"ME com plano ALL", "ME", "basic", "ALL", "price_a", "", "price_a"},
		{"reserva: ME com plano de ME", "ME", "pro", "ME", "", "", reservaPro},
		{"reserva: MEI com plano de MEI", "MEI", "basic", "MEI", "", "", reservaBasic},
	}
	for _, caso := range casos {
		t.Run(caso.nome, func(t *testing.T) {
			c := novoCenarioCobranca(t)
			executar(t, c.db, `DELETE FROM planos WHERE preco_mensal_brl = $1`, valorTesteCobranca)
			if caso.tipoDoPlano != semPlano {
				nome := planoTesteCobranca
				if caso.slug == "basic" {
					nome = "MEI Plus"
				}
				c.plano(nome, caso.tipoDoPlano, caso.preco)
			}
			_, chave := c.empresaDoTipo(caso.empresa)
			status, corpo := c.chamar(http.MethodPost, "/v1/billing/checkout", chave, map[string]string{"plano": caso.slug})
			if caso.erro != "" {
				if status != http.StatusUnprocessableEntity || !strings.Contains(corpo, caso.erro) {
					t.Errorf("status = %d, quero 422 %s; corpo=%s", status, caso.erro, corpo)
				}
				if len(c.pedidos) != 0 {
					t.Error("plano recusado não pode chamar o Stripe")
				}
				return
			}
			if status != http.StatusOK {
				t.Fatalf("status = %d, quero 200; corpo=%s", status, corpo)
			}
			if got := c.pedidoUnico().campos.Get("line_items[0][price]"); got != caso.precoCobrado {
				t.Errorf("preço = %q, quero %q", got, caso.precoCobrado)
			}
		})
	}
}

// Sem conseguir ler o plano não há checkout, nem pelo preço reserva.
func TestCheckout_FalhaAoLerOPlanoNaoChamaOStripe(t *testing.T) {
	c := novoCenarioCobranca(t)
	_, chave := c.empresaDoTipo("ME")
	executar(t, c.db, `ALTER TABLE planos RENAME COLUMN stripe_price_id TO stripe_price_id_fora`)
	voltar := sync.OnceFunc(func() {
		executar(t, c.db, `ALTER TABLE planos RENAME COLUMN stripe_price_id_fora TO stripe_price_id`)
	})
	t.Cleanup(voltar)
	status, corpo := c.chamar(http.MethodPost, "/v1/billing/checkout", chave, map[string]string{"plano": "pro"})
	voltar()
	if status != http.StatusInternalServerError || len(c.pedidos) != 0 {
		t.Errorf("status = %d com %d pedidos ao Stripe, quero 500 e nenhum; corpo=%s", status, len(c.pedidos), corpo)
	}
}

// Quem paga pelo checkout da API sai do grátis: os dados que foram na assinatura
// voltam no aviso do Stripe, e o webhook ativa o plano da empresa certa.
func TestCheckout_AssinaturaPagaAtivaOPlano(t *testing.T) {
	for _, tipo := range []string{"MEI", "ME", "EPP", "migrada"} {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioCobranca(t)
			plano := c.plano("MEI Plus", "ALL", "price_teste_382_todos")
			e, chave := c.empresaDoTipo(tipo)
			status, corpo := c.chamar(http.MethodPost, "/v1/billing/checkout", chave, map[string]string{"plano": "plus"})
			if status != http.StatusOK {
				t.Fatalf("status = %d; corpo=%s", status, corpo)
			}

			ler := func(prefixo string) map[string]string {
				dados := map[string]string{}
				for campo, v := range c.pedidoUnico().campos {
					if nome, ok := strings.CutPrefix(campo, prefixo+"["); ok {
						dados[strings.TrimSuffix(nome, "]")] = v[0]
					}
				}
				return dados
			}
			daSessao, daAssinatura := ler("metadata"), ler("subscription_data[metadata]")
			if !maps.Equal(daSessao, daAssinatura) {
				t.Errorf("sessão levou %v e a assinatura levou %v", daSessao, daAssinatura)
			}
			if daAssinatura["plano_id"] != plano.String() {
				t.Errorf("plano_id da assinatura = %q, quero %s", daAssinatura["plano_id"], plano)
			}

			// Sem o preço, o plano só pode vir dos dados que o checkout enviou.
			nova := assinaturaStripe{id: "sub_nova", status: "active", dados: daAssinatura}
			c.noStripe(nova)
			c.avisar("customer.subscription.created", nova.json())
			if n := contar(t, c.db, `
				SELECT COUNT(*) FROM emissoes_mensais
				WHERE empresa_id = $1 AND plano_id = $2
				  AND stripe_subscription_id = 'sub_nova' AND stripe_subscription_status = 'active'
			`, e.id, plano); n != 1 {
				t.Errorf("a empresa ficou com %d linhas no plano pago, quero 1", n)
			}
		})
	}
}

func TestPagamentoRecusado_Email(t *testing.T) {
	const botao = `href="` + siteTeste + `/billing"`
	antigos := []string{"billing.stripe.com", "24 horas"}

	t.Run("MEI com uma empresa", func(t *testing.T) {
		c := novoCenarioCobranca(t)
		e := c.novoMEI(c.novoUsuario("dono"), "MEI Um", "11111111000101")
		c.assinar(e, true, "sub_mei", true)
		c.recusar("sub_mei")
		m := c.proximoEmail()
		if m.To != e.cnpj+sufixoEmailEmpresaAtiva {
			t.Errorf("destino = %v", m.To)
		}
		exigirTrechos(t, m.HTML, []string{botao, "MEI Um", "11.111.111/0001-01", planoTesteCobranca, "R$ 1.234,50"},
			append(antigos, avisoVariasEmpresas))
		if n := contar(t, c.db, `SELECT COUNT(*) FROM emissoes_mensais WHERE stripe_subscription_id = 'sub_mei' AND stripe_subscription_status = 'past_due'`); n != 1 {
			t.Error("a assinatura não ficou em atraso")
		}
	})

	t.Run("ME de quem tem duas empresas", func(t *testing.T) {
		c := novoCenarioCobranca(t)
		u := c.novoUsuario("dono")
		c.assinar(c.novoMEI(u, "MEI Um", "11111111000101"), true, "sub_mei", false)
		c.assinar(c.novaME(u, "Silva & Filhos", "22222222000102"), false, "sub_me", true)
		c.recusar("sub_me")
		m := c.proximoEmail()
		exigirTrechos(t, m.HTML, []string{botao, "Silva &amp; Filhos", "22.222.222/0001-02", planoTesteCobranca, avisoVariasEmpresas},
			append(antigos, "MEI Um"))
		exigirTrechos(t, m.Subject, []string{"Silva & Filhos"}, nil)
	})

	t.Run("plano desconhecido não vira linha vazia", func(t *testing.T) {
		c := novoCenarioCobranca(t)
		c.assinar(c.novaME(c.novoUsuario("dono"), "ME Dois", "22222222000102"), false, "sub_me", false)
		c.recusar("sub_me")
		exigirTrechos(t, c.proximoEmail().HTML, []string{botao, "ME Dois"}, append(antigos, ">Plano<"))
	})

	t.Run("plano trial não aparece como plano cobrado", func(t *testing.T) {
		c := novoCenarioCobranca(t)
		c.assinar(c.novaME(c.novoUsuario("dono"), "ME Dois", "22222222000102"), false, "sub_me", false)
		executar(t, c.db, `UPDATE emissoes_mensais SET plano_id = (SELECT id FROM planos WHERE nome = 'Trial ME') WHERE stripe_subscription_id = 'sub_me'`)
		c.recusar("sub_me")
		exigirTrechos(t, c.proximoEmail().HTML, []string{botao}, append(antigos, ">Plano<"))
	})
}
