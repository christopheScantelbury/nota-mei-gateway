//go:build integracao

package integracao

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

// Troca de plano pelo painel admin (#384): só admin, só em empresa sem assinatura em
// aberto, e com o contador do mês na mesma regra da troca pelo Stripe. O Stripe é o
// servidor local dos outros testes.

func (c *cenario) rotaDoAdmin(app *fiber.App, stripeWH *handler.StripeWebhookHandler) {
	app.Patch("/v1/auth/admin/empresas/:empresa_id/plano", auth.JWTMiddleware(c.login, "chave-de-teste"), stripeWH.TrocarPlanoPeloAdmin)
}

// novoAdmin cria um admin e devolve a sessão dele. escrita são as telas em que ele grava.
func (c *cenario) novoAdmin(papel string, escrita ...string) string {
	c.t.Helper()
	id := c.novoUsuario("admin-" + uuid.NewString())
	executar(c.t, c.db, `INSERT INTO admin_users (user_id, role) VALUES ($1, $2)`, id, papel)
	for _, tela := range escrita {
		executar(c.t, c.db, `INSERT INTO admin_page_grants (user_id, page_path, can_write) VALUES ($1, $2, true)`, id, tela)
	}
	return sessaoDe(id)
}

func caminhoDoPlano(empresa uuid.UUID) string {
	return "/v1/auth/admin/empresas/" + empresa.String() + "/plano"
}

func corpoDaTroca(conta, plano uuid.UUID) map[string]any {
	return map[string]any{"conta_id": conta, "plano_id": plano}
}

func (c *cenarioCobranca) trocarPlano(sessao string, conta, empresa, plano uuid.UUID) (int, string) {
	c.t.Helper()
	return c.chamar(http.MethodPatch, caminhoDoPlano(empresa), sessao, corpoDaTroca(conta, plano))
}

func (c *cenario) planoID(nome string) (id uuid.UUID) {
	c.t.Helper()
	err := c.db.Pool().QueryRow(context.Background(), `SELECT id FROM planos WHERE nome = $1 ORDER BY ativo DESC LIMIT 1`, nome).Scan(&id)
	if err != nil {
		c.t.Fatalf("plano %s: %v", nome, err)
	}
	return id
}

func exigirResposta(t *testing.T, status int, corpo string, quer int, trechos ...string) {
	t.Helper()
	if status != quer {
		t.Fatalf("status = %d, quero %d; corpo=%s", status, quer, corpo)
	}
	exigirTrechos(t, corpo, trechos, nil)
}

// contaTeste é uma conta com a empresa que muda de plano e as outras, que não mudam.
type contaTeste struct {
	conta   uuid.UUID
	empresa empresaTeste
	tipo    string
	outras  []empresaTeste
}

var contasDoAdmin = map[string]func(c *cenarioCobranca) contaTeste{
	"MEI antigo": func(c *cenarioCobranca) contaTeste {
		e := c.novoMEI(c.novoUsuario("dono"), "MEI Um", "11111111000101")
		executar(c.t, c.db, `UPDATE empresas SET user_id = NULL WHERE id = $1`, e.id)
		return contaTeste{conta: e.id, empresa: e, tipo: "MEI"}
	},
	"MEI novo": func(c *cenarioCobranca) contaTeste {
		u := c.novoUsuario("dono")
		return contaTeste{conta: u, empresa: c.novoMEI(u, "MEI Um", "11111111000101"), tipo: "MEI"}
	},
	"ME": func(c *cenarioCobranca) contaTeste {
		u := c.novoUsuario("dono")
		return contaTeste{conta: u, empresa: c.novaME(u, "ME Dois", "22222222000102"), tipo: "ME"}
	},
	"EPP": func(c *cenarioCobranca) contaTeste {
		u := c.novoUsuario("dono")
		return contaTeste{conta: u, empresa: c.novaEPP(u, "EPP Três", "33333333000103"), tipo: "EPP"}
	},
	"ME que veio de MEI": func(c *cenarioCobranca) contaTeste {
		e, _ := c.empresaDoTipo("migrada")
		return contaTeste{conta: c.contaDe(e.id), empresa: e, tipo: "ME"}
	},
	"várias empresas, muda a ME": func(c *cenarioCobranca) contaTeste {
		u := c.novoUsuario("dono")
		mei, me, epp := c.novoMEI(u, "MEI Um", "11111111000101"), c.novaME(u, "ME Dois", "22222222000102"), c.novaEPP(u, "EPP Três", "33333333000103")
		return contaTeste{conta: u, empresa: me, tipo: "ME", outras: []empresaTeste{mei, epp}}
	},
	"várias empresas, muda o MEI": func(c *cenarioCobranca) contaTeste {
		u := c.novoUsuario("dono")
		mei, me := c.novoMEI(u, "MEI Um", "11111111000101"), c.novaME(u, "ME Dois", "22222222000102")
		return contaTeste{conta: u, empresa: mei, tipo: "MEI", outras: []empresaTeste{me}}
	},
}

func (c *cenario) novaEPP(usuario uuid.UUID, nome, cnpj string) empresaTeste {
	c.t.Helper()
	return c.inserirEmpresa(uuid.New(), usuario, "EPP", "SIMPLES_NACIONAL", nome, cnpj)
}

// contaDe é o usuário dono; no MEI antigo, sem usuário na empresa, é o id dela.
func (c *cenario) contaDe(empresa uuid.UUID) uuid.UUID {
	c.t.Helper()
	return uuid.MustParse(c.textoDoBanco(`SELECT COALESCE(user_id, id)::text FROM empresas WHERE id = $1`, empresa))
}

func (c *cenarioCobranca) registros() int {
	c.t.Helper()
	return contar(c.t, c.db, `SELECT COUNT(*) FROM admin_audit_log WHERE action = 'empresa_plan_change'`)
}

func TestPlanoAdmin_CadaConta(t *testing.T) {
	for nome, montar := range contasDoAdmin {
		t.Run(nome, func(t *testing.T) {
			c := novoCenarioCobranca(t)
			conta := montar(c)
			doTipo := c.planoID(planoTesteCobranca)
			if conta.tipo == "MEI" {
				doTipo = c.plano("MEI Plus", "MEI", "")
			}
			nomeDoPlano := c.textoDoBanco(`SELECT nome FROM planos WHERE id = $1`, doTipo)
			c.doMes(conta.empresa.id, 0, "Starter", "", "", 4)
			for _, outra := range conta.outras {
				c.doMes(outra.id, 0, "Starter", "", "", 2)
			}
			admin := c.novoAdmin("super_admin")

			status, corpo := c.trocarPlano(admin, conta.conta, conta.empresa.id, doTipo)
			exigirResposta(t, status, corpo, http.StatusOK, `"plano":"`+nomeDoPlano+`"`, `"vale_agora":true`)
			quer := fmt.Sprintf("- - %s, 4 notas, trial_me %t", nomeDoPlano, conta.tipo == "MEI")
			c.exigirLinha(conta.empresa.id, "depois da troca", quer)
			for _, outra := range conta.outras {
				c.exigirLinha(outra.id, "a outra empresa da conta", "- - Starter, 2 notas, trial_me true")
			}

			registro := c.textoDoBanco(`
				SELECT concat_ws(' ', user_id, action, target_kind, target_id, before_data, after_data)
				FROM admin_audit_log WHERE action = 'empresa_plan_change'`)
			for _, trecho := range []string{
				strings.TrimPrefix(admin, "sessao-") + " empresa_plan_change empresa " + conta.empresa.id.String(),
				`{"plano": "Starter", "total_emitidas": 4}`, `"plano": "` + nomeDoPlano + `"`, `"total_emitidas": 4}`,
			} {
				if !strings.Contains(registro, trecho) {
					t.Errorf("registro = %s\nsem %s", registro, trecho)
				}
			}

			// O plano dado se repete no mês seguinte, com o contador zerado.
			executar(t, c.db, `UPDATE emissoes_mensais SET competencia = $2 WHERE empresa_id = $1`, conta.empresa.id, mesAnterior(1))
			c.renovar()
			c.exigirLinha(conta.empresa.id, "no mês seguinte", strings.Replace(quer, "4 notas", "0 notas", 1))
		})
	}
}

// Sem linha no mês, a troca cria a linha.
func TestPlanoAdmin_PrimeiraLinhaDoMes(t *testing.T) {
	for _, tipo := range tiposDeEmpresa {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioCobranca(t)
			e, _ := c.empresaDoTipo(tipo)
			status, corpo := c.trocarPlano(c.novoAdmin("super_admin"), c.contaDe(e.id), e.id, c.plano("Serve a Todos", "ALL", ""))
			exigirResposta(t, status, corpo, http.StatusOK)
			c.exigirLinha(e.id, "depois da troca", fmt.Sprintf("- - Serve a Todos, 0 notas, trial_me %t", tipo == "MEI"))
		})
	}
}

func TestPlanoAdmin_SoAdminTroca(t *testing.T) {
	casos := map[string]struct {
		sessao func(c *cenarioCobranca, dono uuid.UUID, chave string) string
		quer   int
	}{
		"sem sessão":      {func(*cenarioCobranca, uuid.UUID, string) string { return "" }, http.StatusUnauthorized},
		"chave de API":    {func(_ *cenarioCobranca, _ uuid.UUID, chave string) string { return chave }, http.StatusUnauthorized},
		"dono da empresa": {func(_ *cenarioCobranca, dono uuid.UUID, _ string) string { return sessaoDe(dono) }, http.StatusForbidden},
		"admin sem tela":  {func(c *cenarioCobranca, _ uuid.UUID, _ string) string { return c.novoAdmin("admin") }, http.StatusForbidden},
		"admin de outra tela": {func(c *cenarioCobranca, _ uuid.UUID, _ string) string {
			return c.novoAdmin("admin", "/admin/planos", "/admin/usuarios-antigos")
		}, http.StatusForbidden},
		"admin que só lê": {func(c *cenarioCobranca, _ uuid.UUID, _ string) string {
			s := c.novoAdmin("admin", "/admin/usuarios")
			executar(c.t, c.db, `UPDATE admin_page_grants SET can_write = false WHERE user_id = $1`, strings.TrimPrefix(s, "sessao-"))
			return s
		}, http.StatusForbidden},
		"super_admin desligado": {func(c *cenarioCobranca, _ uuid.UUID, _ string) string {
			s := c.novoAdmin("super_admin")
			executar(c.t, c.db, `UPDATE admin_users SET ativo = false WHERE user_id = $1`, strings.TrimPrefix(s, "sessao-"))
			return s
		}, http.StatusForbidden},
		"admin da tela desligado": {func(c *cenarioCobranca, _ uuid.UUID, _ string) string {
			s := c.novoAdmin("admin", "/admin/usuarios")
			executar(c.t, c.db, `UPDATE admin_users SET ativo = false WHERE user_id = $1`, strings.TrimPrefix(s, "sessao-"))
			return s
		}, http.StatusForbidden},
		"admin da tela": {func(c *cenarioCobranca, _ uuid.UUID, _ string) string {
			return c.novoAdmin("admin", "/admin/usuarios")
		}, http.StatusOK},
		"admin de todas as telas": {func(c *cenarioCobranca, _ uuid.UUID, _ string) string {
			return c.novoAdmin("admin", "/admin")
		}, http.StatusOK},
		"super_admin": {func(c *cenarioCobranca, _ uuid.UUID, _ string) string { return c.novoAdmin("super_admin") }, http.StatusOK},
	}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			c := novoCenarioCobranca(t)
			dono := c.novoUsuario("dono")
			e := c.novaME(dono, "ME Dois", "22222222000102")
			c.doMes(e.id, 0, "Trial ME", "", "", 1)
			antes := c.linha(e.id)
			status, corpo := c.trocarPlano(caso.sessao(c, dono, c.chave(e, false)), dono, e.id, c.planoID(planoTesteCobranca))
			exigirResposta(t, status, corpo, caso.quer)
			if caso.quer == http.StatusOK {
				return
			}
			c.exigirLinha(e.id, "recusada", antes)
			if c.registros() != 0 {
				t.Error("a recusa ficou registrada como troca")
			}
		})
	}
}

func TestPlanoAdmin_PedidoRecusado(t *testing.T) {
	c := novoCenarioCobranca(t)
	u, outra := c.novoUsuario("dono"), c.novoUsuario("outra-conta")
	mei, me, epp := c.novoMEI(u, "MEI Um", "11111111000101"), c.novaME(u, "ME Dois", "22222222000102"), c.novaEPP(u, "EPP Três", "33333333000103")
	doMEI, doME := c.plano("MEI Plus", "MEI", ""), c.planoID(planoTesteCobranca)
	inativo := c.plano("Fora do Catálogo", "ME", "")
	executar(t, c.db, `UPDATE planos SET ativo = false WHERE id = $1`, inativo)
	for _, e := range []empresaTeste{mei, me, epp} {
		c.doMes(e.id, 0, "Trial ME", "", "", 3)
	}
	admin := c.novoAdmin("super_admin")

	casos := map[string]struct {
		conta   uuid.UUID
		empresa uuid.UUID
		plano   uuid.UUID
		status  int
		erro    string
	}{
		"empresa de outra conta": {outra, me.id, doME, http.StatusNotFound, "Empresa não encontrada nesta conta."},
		"empresa que não existe": {u, uuid.New(), doME, http.StatusNotFound, "Empresa não encontrada nesta conta."},
		"plano que não existe":   {u, me.id, uuid.New(), http.StatusNotFound, "Plano não encontrado ou inativo."},
		"plano inativo":          {u, me.id, inativo, http.StatusNotFound, "Plano não encontrado ou inativo."},
		"plano de MEI em ME":     {u, me.id, doMEI, http.StatusUnprocessableEntity, "O plano MEI Plus não atende empresa ME."},
		"plano de MEI em EPP":    {u, epp.id, doMEI, http.StatusUnprocessableEntity, "O plano MEI Plus não atende empresa EPP."},
		"plano de ME em MEI":     {u, mei.id, doME, http.StatusUnprocessableEntity, "O plano ME Pro não atende empresa MEI."},
		"pedido sem conta":       {uuid.Nil, me.id, doME, http.StatusUnprocessableEntity, "Informe a empresa e o plano."},
		"pedido sem plano":       {u, me.id, uuid.Nil, http.StatusUnprocessableEntity, "Informe a empresa e o plano."},
	}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			status, corpo := c.trocarPlano(admin, caso.conta, caso.empresa, caso.plano)
			exigirResposta(t, status, corpo, caso.status, caso.erro)
		})
	}
	for nome, corpo := range map[string]any{"id que não é uuid": map[string]string{"conta_id": "x", "plano_id": "y"}, "corpo vazio": nil} {
		t.Run(nome, func(t *testing.T) {
			status, resposta := c.chamar(http.MethodPatch, caminhoDoPlano(me.id), admin, corpo)
			exigirResposta(t, status, resposta, http.StatusUnprocessableEntity, "Informe a empresa e o plano.")
		})
	}
	for _, e := range []empresaTeste{mei, me, epp} {
		c.exigirLinha(e.id, "depois das recusas", "- - Trial ME, 3 notas, trial_me true")
	}
	if c.registros() != 0 {
		t.Error("recusa registrada como troca")
	}
}

// A assinatura pode estar só no cliente do Stripe, só na linha do mês ou só num mês
// anterior. Nos três casos ela impede a troca enquanto não acabou.
func TestPlanoAdmin_AssinaturaEmAberto(t *testing.T) {
	impede := map[string]bool{
		"active": true, "trialing": true, "past_due": true, "unpaid": true,
		"incomplete": true, "paused": true, "status_novo": true,
		"canceled": false, "incomplete_expired": false,
	}
	lugares := map[string]func(c *cenarioCobranca, tipo string, e empresaTeste, sub assinaturaStripe){
		"no cliente": func(c *cenarioCobranca, tipo string, e empresaTeste, sub assinaturaStripe) {
			tabela := "empresas"
			if tipo == "MEI" {
				tabela = "meis"
			}
			sub.cliente = clienteTeste
			c.cliente(tabela, e.id, sub.cliente)
			c.noStripe(sub)
			c.doMes(e.id, 0, "Trial ME", "", "", 3)
		},
		"no mês": func(c *cenarioCobranca, _ string, e empresaTeste, sub assinaturaStripe) {
			c.noStripe(sub)
			c.doMes(e.id, 0, "Trial ME", sub.id, "past_due", 3)
		},
		// O fim da última já foi gravado; a outra, mais velha, voltaria a mudar o plano.
		"em mês anterior": func(c *cenarioCobranca, _ string, e empresaTeste, sub assinaturaStripe) {
			c.noStripe(sub)
			c.doMes(e.id, 2, planoTesteCobranca, sub.id, "past_due", 1)
			c.doMes(e.id, 0, "Trial ME", "sub_encerrada", "canceled", 3)
		},
	}
	for _, tipo := range tiposDeEmpresa {
		for lugar, preparar := range lugares {
			for status, impede := range impede {
				t.Run(tipo+"/"+lugar+"/"+status, func(t *testing.T) {
					c := novoCenarioCobranca(t)
					e, _ := c.empresaDoTipo(tipo)
					antiga, _ := c.par(tipo, e)
					preparar(c, tipo, e, antiga.com(status))
					antes := c.linha(e.id)

					got, corpo := c.trocarPlano(c.novoAdmin("super_admin"), c.contaDe(e.id), e.id, c.plano("Serve a Todos", "ALL", ""))
					if !impede {
						exigirResposta(t, got, corpo, http.StatusOK)
						if linha := c.linha(e.id); !strings.HasPrefix(linha, "- - Serve a Todos, ") {
							t.Errorf("assinatura encerrada: linha = %q", linha)
						}
						return
					}
					exigirResposta(t, got, corpo, http.StatusConflict, "ASSINATURA_EM_ABERTO", "assinatura", "Nada foi alterado.")
					c.exigirLinha(e.id, "assinatura em aberto", antes)
				})
			}
		}
	}
}

// A assinatura de outra empresa da conta, no mesmo cliente do Stripe, não impede a troca.
func TestPlanoAdmin_AssinaturaDeOutraEmpresaDaConta(t *testing.T) {
	c := novoCenarioCobranca(t)
	u := c.novoUsuario("dono")
	com, sem := c.novoMEI(u, "MEI Um", "11111111000101"), c.novaME(u, "ME Dois", "22222222000102")
	_, sub := c.par("MEI", com)
	sub.cliente = clienteTeste
	c.cliente("meis", com.id, clienteTeste)
	c.cliente("empresas", sem.id, clienteTeste)
	c.mudou(sub)
	status, corpo := c.trocarPlano(c.novoAdmin("super_admin"), u, sem.id, c.planoID(planoTesteCobranca))
	exigirResposta(t, status, corpo, http.StatusOK)
	c.exigirLinha(com.id, "a que assina", "sub_nova active ME Pro, 0 notas, trial_me true")
	c.exigirLinha(sem.id, "a que recebeu o plano", "- - ME Pro, 0 notas, trial_me false")
}

// Qualquer falha deixa a empresa como estava, e a troca funciona quando ela passa.
func TestPlanoAdmin_FalhaNaoTroca(t *testing.T) {
	noBanco := func(tabela, quando, condicao string) func(*cenarioCobranca) func() {
		return func(c *cenarioCobranca) func() { return recusar(c.t, c.db, tabela, quando, condicao) }
	}
	falhas := map[string]struct {
		provocar func(*cenarioCobranca) func()
		status   int
		erro     string
	}{
		"Stripe fora do ar": {func(c *cenarioCobranca) func() {
			c.derrubarStripe(true)
			return func() { c.derrubarStripe(false) }
		}, http.StatusBadGateway, "Não foi possível conferir a assinatura"},
		"permissão": {func(c *cenarioCobranca) func() {
			executar(c.t, c.db, `ALTER TABLE admin_users RENAME TO admin_users_fora`)
			desfazer := func() {
				executar(c.t, c.db, `ALTER TABLE IF EXISTS admin_users_fora RENAME TO admin_users`)
			}
			c.t.Cleanup(desfazer)
			return desfazer
		}, http.StatusInternalServerError, "DB_ERROR"},
		"plano":               {noBanco("emissoes_mensais", "BEFORE UPDATE", "NEW.plano_id IS DISTINCT FROM OLD.plano_id"), http.StatusInternalServerError, "DB_ERROR"},
		"assinatura anterior": {noBanco("emissoes_mensais", "BEFORE UPDATE", "NEW.stripe_subscription_status = 'canceled'"), http.StatusInternalServerError, "DB_ERROR"},
		"cota":                {noBanco("emissoes_mensais", "BEFORE UPDATE", "NEW.total_emitidas < OLD.total_emitidas"), http.StatusInternalServerError, "DB_ERROR"},
		"período grátis":      {noBanco("empresas", "BEFORE UPDATE", "OLD.trial_me AND NOT NEW.trial_me"), http.StatusInternalServerError, "DB_ERROR"},
		"registro":            {noBanco("admin_audit_log", "BEFORE INSERT", "true"), http.StatusInternalServerError, "DB_ERROR"},
	}
	for nome, falha := range falhas {
		t.Run(nome, func(t *testing.T) {
			c := novoCenarioCobranca(t)
			u := c.novoUsuario("dono")
			e := c.novaME(u, "ME Dois", "22222222000102")
			antiga, _ := c.par("ME", e)
			c.noStripe(antiga.com("canceled"))
			c.doMes(e.id, 1, planoTesteCobranca, antiga.id, "active", 2)
			c.doMes(e.id, 0, "Trial ME", "", "", 5)
			admin, pro := c.novoAdmin("super_admin"), c.planoID(planoTesteCobranca)
			anterior := func() string {
				return c.textoDoBanco(`SELECT stripe_subscription_status FROM emissoes_mensais WHERE empresa_id = $1 AND competencia = $2`, e.id, mesAnterior(1))
			}

			liberar := falha.provocar(c)
			status, corpo := c.trocarPlano(admin, u, e.id, pro)
			exigirResposta(t, status, corpo, falha.status, falha.erro, "Nada foi alterado.")
			c.exigirLinha(e.id, "com a falha", "- - Trial ME, 5 notas, trial_me true")
			if got := anterior(); got != "active" || c.registros() != 0 {
				t.Errorf("mês anterior = %q e %d registro(s), quero active e nenhum", got, c.registros())
			}

			liberar()
			status, corpo = c.trocarPlano(admin, u, e.id, pro)
			exigirResposta(t, status, corpo, http.StatusOK)
			c.exigirLinha(e.id, "sem a falha", "- - ME Pro, 0 notas, trial_me false")
			if got := anterior(); got != "canceled" || c.registros() != 1 {
				t.Errorf("mês anterior = %q e %d registro(s), quero canceled e 1", got, c.registros())
			}
		})
	}
}

// Aviso repetido ou atrasado da assinatura encerrada não tira o plano dado nem traz o
// status de volta. Uma assinatura nova continua valendo.
func TestPlanoAdmin_AvisoDaEncerradaNaoDesfaz(t *testing.T) {
	const (
		noMes        = "de mês anterior, fim gravado neste mês"
		anterior     = "de mês anterior, fim não gravado"
		some         = "que o Stripe não conhece"
		nasceu       = "nascida neste mês, fim gravado"
		nasceuSemFim = "nascida neste mês, fim não gravado"
	)
	for _, tipo := range tiposDeEmpresa {
		for _, caso := range []string{noMes, anterior, some, nasceu, nasceuSemFim} {
			t.Run(tipo+"/"+caso, func(t *testing.T) {
				c := novoCenarioCobranca(t)
				e, _ := c.empresaDoTipo(tipo)
				velha, nova := c.par(tipo, e)
				velha = velha.com("canceled")
				if caso != some {
					c.noStripe(velha)
				}
				switch caso {
				case nasceu:
					c.doMes(e.id, 0, "Trial ME", velha.id, "canceled", 0)
				case nasceuSemFim:
					c.doMes(e.id, 0, planoTesteCobranca, velha.id, "active", 0)
				default:
					c.doMes(e.id, 1, planoTesteCobranca, velha.id, "active", 1)
					if caso == noMes {
						c.doMes(e.id, 0, "Trial ME", velha.id, "canceled", 0)
					}
				}

				status, corpo := c.trocarPlano(c.novoAdmin("super_admin"), c.contaDe(e.id), e.id, c.plano("Serve a Todos", "ALL", ""))
				exigirResposta(t, status, corpo, http.StatusOK)
				quer := fmt.Sprintf("- - Serve a Todos, 0 notas, trial_me %t", tipo == "MEI")
				c.exigirLinha(e.id, "depois da troca", quer)
				executar(t, c.db, `UPDATE emissoes_mensais SET total_emitidas = 3 WHERE empresa_id = $1 AND competencia = $2`, e.id, mesAnterior(0))
				quer = strings.Replace(quer, "0 notas", "3 notas", 1)

				c.noStripe(velha)
				for _, vez := range []string{"atrasado", "repetido"} {
					c.avisarAssinatura(velha)
					c.fatura("invoice.paid", velha.id)
					c.fatura("invoice.payment_failed", velha.id)
					c.exigirLinha(e.id, "depois do aviso "+vez+" da encerrada", quer)
				}

				c.mudou(nova)
				if got := c.linha(e.id); !strings.HasPrefix(got, "sub_nova active ME Pro, ") {
					t.Errorf("ao assinar de novo ficou %q", got)
				}
			})
		}
	}
}

// Uma assinatura feita enquanto o admin troca o plano não se perde.
func TestPlanoAdmin_AssinaturaNoMeioDaTroca(t *testing.T) {
	c := novoCenarioCobranca(t)
	u := c.novoUsuario("dono")
	e := c.novaME(u, "ME Dois", "22222222000102")
	_, nova := c.par("ME", e)
	nova.cliente = clienteTeste
	c.cliente("empresas", e.id, nova.cliente)
	c.doMes(e.id, 0, "Trial ME", "", "", 0)
	admin, plano := c.novoAdmin("super_admin"), c.plano("Serve a Todos", "ALL", "")

	consultou, seguir := make(chan struct{}), make(chan struct{})
	var uma sync.Once
	c.depoisDaConsulta = func(r *http.Request) {
		if r.URL.Path == "/v1/subscriptions" {
			uma.Do(func() { close(consultou); <-seguir })
		}
	}
	corpo, _ := json.Marshal(corpoDaTroca(u, plano))
	req := httptest.NewRequest(http.MethodPatch, caminhoDoPlano(e.id), strings.NewReader(string(corpo)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+admin)
	troca := make(chan error, 1)
	go func() {
		resp, err := c.app.Test(req, 15000)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				err = fmt.Errorf("status = %d, quero 200", resp.StatusCode)
			}
		}
		troca <- err
	}()
	select {
	case <-consultou:
	case err := <-troca:
		t.Fatalf("a troca acabou sem consultar o Stripe: %v", err)
	}
	time.AfterFunc(300*time.Millisecond, func() { close(seguir) })
	c.mudou(nova) // chega com a troca parada na consulta
	if err := <-troca; err != nil {
		t.Fatal(err)
	}
	if got := c.linha(e.id); !strings.HasPrefix(got, "sub_nova active ME Pro, ") {
		t.Errorf("ficou %q, quero a assinatura nova", got)
	}
}

// ── Contador do mês ─────────────────────────────────────────────────────────

// trocar muda o plano pelo painel admin e confere o contador.
func (c *cenarioLimite) trocar(plano string, total int) string {
	c.t.Helper()
	corpo, _ := json.Marshal(corpoDaTroca(c.contaDe(c.empresa.id), c.planoID(plano)))
	status, resposta := c.pedir(http.MethodPatch, caminhoDoPlano(c.empresa.id), corpo,
		map[string]string{"Authorization": "Bearer " + c.novoAdmin("super_admin")})
	exigirResposta(c.t, status, resposta, http.StatusOK)
	c.exigirTotal("ao trocar para "+plano, total)
	var gravado int
	if err := c.db.Pool().QueryRow(context.Background(), `
		SELECT (after_data->>'total_emitidas')::int FROM admin_audit_log
		WHERE action = 'empresa_plan_change' ORDER BY created_at DESC LIMIT 1
	`).Scan(&gravado); err != nil || gravado != total {
		c.t.Fatalf("registro da troca para %s: total %d, quero %d (erro %v)", plano, gravado, total, err)
	}
	return resposta
}

// comOsDoisPlanos põe a empresa num plano e deixa o outro pronto para a troca.
func (c *cenarioLimite) comOsDoisPlanos(atual, outro string, limite int) {
	c.t.Helper()
	c.noPlano(atual, limite)
	c.criarPlano(outro, limite)
	executar(c.t, c.db, `UPDATE planos SET ativo = true WHERE nome IN ($1, $2)`, atual, outro)
}

func (c *cenarioLimite) exigirSemAssinatura() {
	c.t.Helper()
	if status, corpo := c.emitir(""); status != http.StatusPaymentRequired || strings.Contains(corpo, "PLAN_LIMIT_REACHED") {
		c.t.Fatalf("assinatura encerrada: status = %d, quero 402; corpo=%s", status, corpo)
	}
}

func TestPlanoAdmin_PagoParaTrialComNotaPendente(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.comOsDoisPlanos(planoPago, planoTrial, 5)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 1)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 1)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 1)

			c.trocar(planoTrial, 2) // a pendente ocupa a vaga dela
			c.reconciliar()
			c.exigirTotal("a pendente foi autorizada", 2)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 3)

			// Com a nota pendente, ida e volta: ela nunca conta duas vezes.
			c.trocar(planoTrial, 3)
			c.trocar(planoPago, 2)
			c.trocar(planoTrial, 3)
			c.consultarProtocolo()
			c.exigirTotal("a do Trial foi autorizada", 3)
			c.trocar(planoPago, 3)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 4)
		})
	}
}

func TestPlanoAdmin_EncerradaParaTrialVoltaAEmitir(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.comOsDoisPlanos(planoPago, planoTrial, 6)
			c.assinaturaMudou("customer.subscription.created", "active")
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 1)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 1)
			c.assinaturaMudou("customer.subscription.deleted", "canceled")
			c.exigirSemAssinatura()

			c.trocar(planoTrial, 2)
			c.reconciliar()
			c.exigirTotal("a do plano pago foi autorizada", 2)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 3)
			c.reconciliar()
			c.exigirTotal("a do Trial foi autorizada", 3)

			c.assinaturaMudou("customer.subscription.deleted", "canceled")
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 4)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 5)
		})
	}
}

func TestPlanoAdmin_TrialParaPago(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.comOsDoisPlanos(planoTrial, planoPago, 4)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 1)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 2)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 3)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 4)
			c.exigirEmissao(receitaAutoriza, http.StatusPaymentRequired, 4)

			c.trocar(planoPago, 1)
			c.reconciliar()
			c.exigirTotal("a pendente foi autorizada", 2)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 3)
		})
	}
}

// Encerrada que volta para um plano pago: a pendente conta só na autorização.
func TestPlanoAdmin_EncerradaParaPago(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.comOsDoisPlanos(planoPago, planoTrial, 5)
			c.assinaturaMudou("customer.subscription.created", "active")
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 1)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 1)
			c.assinaturaMudou("customer.subscription.deleted", "canceled")

			c.trocar(planoPago, 1)
			c.reconciliar()
			c.exigirTotal("a pendente foi autorizada", 2)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 3)
		})
	}
}

// A pendente do mês anterior, de plano pago, conta quando for autorizada, e só ela.
func TestPlanoAdmin_PendenteDoMesAnterior(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.comOsDoisPlanos(planoPago, planoTrial, 5)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 0)
			c.mudarDeMes()

			c.trocar(planoTrial, 0)
			c.consultarProtocolo()
			c.exigirTotal("autorizada neste mês", 1)
			if n := contar(t, c.db, `SELECT SUM(total_emitidas) FROM emissoes_mensais WHERE empresa_id = $1`, c.empresa.id); n != 1 {
				t.Fatalf("a nota contou %d vezes nos dois meses", n)
			}
		})
	}
}

// A autorização pode chegar no meio da troca, nos dois sentidos.
func TestPlanoAdmin_AutorizacaoJuntoComATroca(t *testing.T) {
	const pendentes = 8
	for _, par := range [][2]string{{planoPago, planoTrial}, {planoTrial, planoPago}} {
		for _, tipo := range tiposDoLimite {
			t.Run(par[0]+" e "+par[1]+" "+tipo, func(t *testing.T) {
				c := novoCenarioLimite(t, tipo, nil)
				c.comOsDoisPlanos(par[0], par[1], 2*pendentes)
				c.modo.Store(receitaSemResposta)
				if got := c.emitirJuntos(pendentes, ""); got[http.StatusAccepted] != pendentes {
					t.Fatalf("status = %v, quero %d pendentes", got, pendentes)
				}
				corpo, _ := json.Marshal(corpoDaTroca(c.contaDe(c.empresa.id), c.planoID(par[1])))
				admin := c.novoAdmin("super_admin")
				troca := make(chan int, 1)
				go func() {
					status, _ := c.pedir(http.MethodPatch, caminhoDoPlano(c.empresa.id), corpo, map[string]string{"Authorization": "Bearer " + admin})
					troca <- status
				}()
				c.reconciliar()
				if status := <-troca; status != http.StatusOK {
					t.Fatalf("troca: status = %d", status)
				}
				c.exigirTotal("todas autorizadas", pendentes)
			})
		}
	}
}

// A emissão vê o plano dado na hora; sem conseguir limpar o cache, a resposta avisa.
func TestPlanoAdmin_CacheDoStatus(t *testing.T) {
	novo := func(t *testing.T, cliente *redis.Client) *cenarioLimite {
		t.Cleanup(func() { _ = cliente.Close() })
		c := novoCenarioLimite(t, "ME", billing.NewGuardWithClient(cliente))
		c.comOsDoisPlanos(planoPago, planoTrial, 5)
		c.assinaturaMudou("customer.subscription.created", "active")
		c.assinaturaMudou("customer.subscription.deleted", "canceled")
		c.exigirSemAssinatura()
		return c
	}
	t.Run("limpo", func(t *testing.T) {
		cliente := redis.NewClient(&redis.Options{Addr: "cache-de-teste:0", MaxRetries: -1})
		cliente.AddHook(&redisFalso{dados: map[string]string{}})
		c := novo(t, cliente)
		if resposta := c.trocar(planoPago, 0); !strings.Contains(resposta, `"vale_agora":true`) {
			t.Errorf("resposta = %s", resposta)
		}
		c.exigirEmissao(receitaAutoriza, http.StatusCreated, 1)
	})
	t.Run("fora do ar", func(t *testing.T) {
		c := novo(t, redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1, DialTimeout: time.Second}))
		if resposta := c.trocar(planoPago, 0); !strings.Contains(resposta, `"vale_agora":false`) {
			t.Errorf("resposta = %s", resposta)
		}
	})
}
