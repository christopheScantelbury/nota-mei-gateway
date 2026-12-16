//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	webhookcliente "github.com/christopheScantelbury/nota-mei-gateway/api/internal/webhook"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
	stripelib "github.com/stripe/stripe-go/v81"
	"github.com/stripe/stripe-go/v81/webhook"
)

// O limite que barra a emissão é o mesmo número que o painel mostra (#391): no plano
// pago só nota autorizada gasta, no Trial toda tentativa gasta. A Receita e o Stripe
// são simulados por servidores locais.

const (
	segredoWebhookLimite = "whsec_teste_limite"
	precoTesteLimite     = "price_teste_391"
)

type respostaReceita string

const (
	receitaAutoriza respostaReceita = "autoriza"
	receitaRejeita  respostaReceita = "rejeita"
	// O envio falha sem dizer se a nota foi recebida: ela fica em PROCESSANDO.
	receitaSemResposta respostaReceita = "sem resposta"
)

// cenarioLimite é a API com a emissão de verdade, sem o modo de desenvolvimento.
type cenarioLimite struct {
	*cenario
	empresa empresaTeste
	mei     bool
	chaveDe string
	url     string
	receita *nfse.Adapter

	modo        atomic.Value // respostaReceita
	naoRecebeu  atomic.Bool  // a consulta da DPS responde que ela não existe
	serie       atomic.Int64
	assinaturas sync.Map // id → JSON, o que o Stripe responde na consulta
	eventos     avisos
}

// avisos guarda os eventos que iriam para o webhook do cliente.
type avisos struct {
	mu     sync.Mutex
	deNota map[string][]webhookcliente.EventType
}

func (a *avisos) Publish(_ context.Context, msg webhookcliente.DeliveryMessage) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.deNota == nil {
		a.deNota = map[string][]webhookcliente.EventType{}
	}
	a.deNota[msg.NotaID] = append(a.deNota[msg.NotaID], msg.Event)
	return nil
}

func novoCenarioLimite(t *testing.T, tipo string, guarda *billing.Guard) *cenarioLimite {
	t.Helper()
	c := &cenarioLimite{cenario: novoCenario(t), mei: tipo == "MEI"}
	c.modo.Store(receitaAutoriza)
	limparPlanos := func() {
		limparEmpresaAtiva(t, c.db)
		executar(t, c.db, `DELETE FROM planos WHERE nome LIKE '%Teste Limite'`)
		executar(t, c.db, `DELETE FROM stripe_events WHERE stripe_event_id LIKE 'evt_teste_limite_%'`)
	}
	limparPlanos()
	t.Cleanup(limparPlanos)

	usuario := c.novoUsuario("limite")
	if c.mei {
		c.empresa = c.novoMEI(usuario, "Empresa MEI", "99999999999921")
	} else {
		c.empresa = c.novaME(usuario, "Empresa ME", "99999999999922")
	}
	executar(t, c.db, `UPDATE empresas SET trial_me = false WHERE id = $1`, c.empresa.id)
	executar(t, c.db, `UPDATE meis SET cert_secret_arn = $2 WHERE id = $1`, c.empresa.id, c.empresa.arn)
	chave, hash, err := auth.GenerateKey(true)
	if err != nil {
		t.Fatal(err)
	}
	c.chaveDe = chave
	executar(t, c.db, `
		INSERT INTO api_keys (mei_id, empresa_id, key_hash, key_prefix, label) VALUES ($1, $2, $3, 'sk_live_', 'teste')
	`, c.meiID(), c.empresa.id, hash)

	receita := httptest.NewServer(http.HandlerFunc(c.responderReceita))
	t.Cleanup(receita.Close)
	c.receita = nfse.NewAdapter(receita.URL)

	stripeFalso := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dados, ok := c.assinaturas.Load(r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:])
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":{"code":"resource_missing","type":"invalid_request_error"}}`)
			return
		}
		_, _ = io.WriteString(w, dados.(string))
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

	authRepo := auth.NewRepository(c.db)
	notas := handler.NewNFSeHandler(
		nfse.NewNotaRepository(c.db), c.receita,
		document.NewBuilder(), document.NewDPSBuilder(), document.NoopSigner{}, c.cofre,
		billing.NewRepository(c.db), guarda, &c.eventos, "http://localhost", "segredo-de-teste",
	).WithAuthRepo(authRepo)
	app := fiber.New(fiber.Config{DisableStartupMessage: true})
	stripeWH := handler.NewStripeWebhookHandler(segredoWebhookLimite, c.db).WithBillingGuard(guarda)
	app.Post("/v1/webhooks/stripe", stripeWH.Handle)
	c.rotaDoAdmin(app, stripeWH)
	app.Post("/v1/nfse", auth.Middleware(authRepo), notas.EmitirNota)
	app.Post("/v1/nfse/:id/substituir", auth.Middleware(authRepo), notas.SubstituirNota)
	porta, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = app.Listener(porta) }()
	t.Cleanup(func() { _ = app.Shutdown() })
	c.url = "http://" + porta.Addr().String()
	return c
}

func (c *cenarioLimite) meiID() *uuid.UUID {
	if c.mei {
		return &c.empresa.id
	}
	return nil
}

func (c *cenarioLimite) responderReceita(w http.ResponseWriter, r *http.Request) {
	chave := fmt.Sprintf("%050d", c.serie.Add(1))
	switch {
	case r.Method == http.MethodPost && c.modo.Load() == receitaAutoriza:
		w.WriteHeader(http.StatusCreated)
		_, _ = fmt.Fprintf(w, `{"idDps":"x","chaveAcesso":%q}`, chave)
	case r.Method == http.MethodPost && c.modo.Load() == receitaRejeita:
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"erros":[{"codigo":"E9999","descricao":"rejeição de teste"}]}`)
	case r.Method == http.MethodPost:
		w.WriteHeader(http.StatusForbidden) // sem corpo: não dá para saber o que houve
	case strings.HasPrefix(r.URL.Path, "/dps/") && c.naoRecebeu.Load():
		w.WriteHeader(http.StatusNotFound)
	case strings.HasPrefix(r.URL.Path, "/dps/"):
		_, _ = fmt.Fprintf(w, `{"idDps":"x","chaveAcesso":%q}`, chave)
	case r.URL.Path == "/consulta":
		_, _ = fmt.Fprintf(w, `<ConsultarLoteRpsResposta><Situacao>4</Situacao><ListaNfse><CompNfse><Nfse><InfNfse><Numero>%s</Numero></InfNfse></Nfse></CompNfse></ListaNfse></ConsultarLoteRpsResposta>`, chave)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// noPlano põe a empresa num plano de teste com o limite dado.
func (c *cenarioLimite) noPlano(nome string, limite int) {
	c.t.Helper()
	status := "active"
	if strings.HasPrefix(nome, "Trial") {
		status = ""
	}
	executar(c.t, c.db, `
		INSERT INTO emissoes_mensais (mei_id, empresa_id, competencia, plano_id, stripe_subscription_status)
		VALUES ($1, $2, to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'), $3, NULLIF($4, ''))
	`, c.meiID(), c.empresa.id, c.criarPlano(nome, limite), status)
}

func (c *cenarioLimite) criarPlano(nome string, limite int) (id uuid.UUID) {
	c.t.Helper()
	preco := precoTesteLimite
	if strings.HasPrefix(nome, "Trial") {
		preco = ""
	}
	tipo := "ME"
	if c.mei {
		tipo = "MEI"
	}
	err := c.db.Pool().QueryRow(context.Background(), `
		INSERT INTO planos (nome, tipo_empresa, emissoes_limite, preco_mensal_brl, stripe_price_id, ativo)
		VALUES ($1, $2, $3, 10, NULLIF($4, ''), $5) RETURNING id
	`, nome, tipo, limite, preco, preco != "").Scan(&id)
	if err != nil {
		c.t.Fatalf("gravar plano: %v", err)
	}
	return id
}

const (
	planoPago  = "Pago Teste Limite"
	planoTrial = "Trial Teste Limite"
)

func (c *cenarioLimite) postar(caminho string, corpo []byte, cabecalhos map[string]string) (int, string) {
	return c.pedir(http.MethodPost, caminho, corpo, cabecalhos)
}

func (c *cenarioLimite) pedir(metodo, caminho string, corpo []byte, cabecalhos map[string]string) (int, string) {
	req, err := http.NewRequest(metodo, c.url+caminho, bytes.NewReader(corpo))
	if err != nil {
		return 0, err.Error()
	}
	req.Header.Set("Content-Type", "application/json")
	for nome, valor := range cabecalhos {
		req.Header.Set(nome, valor)
	}
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer func() { _ = resp.Body.Close() }()
	bruto, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(bruto)
}

func (c *cenarioLimite) emitir(idempotencia string) (int, string) {
	corpo, _ := json.Marshal(pedidoDeNota())
	return c.postar("/v1/nfse", corpo, map[string]string{
		"Authorization": "Bearer " + c.chaveDe, "Idempotency-Key": idempotencia,
	})
}

// exigirEmissao emite com a Receita no modo dado e confere o status e o contador.
func (c *cenarioLimite) exigirEmissao(modo respostaReceita, status, total int) {
	c.t.Helper()
	c.modo.Store(modo)
	got, corpo := c.emitir("")
	if got != status {
		c.t.Fatalf("Receita %s: status = %d, quero %d; corpo=%s", modo, got, status, corpo)
	}
	if status == http.StatusPaymentRequired && !strings.Contains(corpo, "PLAN_LIMIT_REACHED") {
		c.t.Fatalf("recusou por outro motivo: %s", corpo)
	}
	c.exigirTotal("Receita "+string(modo), total)
}

func (c *cenarioLimite) exigirTotal(quando string, quer int) {
	c.t.Helper()
	got := contar(c.t, c.db, `
		SELECT total_emitidas FROM emissoes_mensais
		WHERE empresa_id = $1 AND competencia = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')`, c.empresa.id)
	if got != quer {
		c.t.Fatalf("%s: o contador ficou em %d, quero %d", quando, got, quer)
	}
}

func (c *cenarioLimite) comStatus(status string) int {
	c.t.Helper()
	return contar(c.t, c.db, `SELECT COUNT(*) FROM notas_fiscais WHERE empresa_id = $1 AND status = $2`, c.empresa.id, status)
}

// varrer roda uma tarefa do worker até não sobrar nota em PROCESSANDO.
func (c *cenarioLimite) varrer(rodar func(context.Context)) {
	c.t.Helper()
	ctx, parar := context.WithCancel(context.Background())
	fim := make(chan struct{})
	go func() { rodar(ctx); close(fim) }()
	prazo := time.Now().Add(10 * time.Second)
	for c.comStatus("PROCESSANDO") > 0 && time.Now().Before(prazo) {
		time.Sleep(20 * time.Millisecond)
	}
	parar()
	<-fim
	if n := c.comStatus("PROCESSANDO"); n > 0 {
		c.t.Fatalf("%d nota(s) continuam em PROCESSANDO", n)
	}
}

// reconciliar consulta as notas que ficaram sem resposta, como o worker faz.
func (c *cenarioLimite) reconciliar() {
	c.t.Helper()
	repo := nfse.NewNotaRepository(c.db)
	c.varrer(nfse.NewDPSReconciler(repo, c.receita, c.cofre, -time.Minute, time.Hour, 50).WithPublisher(&c.eventos).Run)
}

// consultarProtocolo é o outro caminho do worker, o das notas com protocolo.
func (c *cenarioLimite) consultarProtocolo() {
	c.t.Helper()
	executar(c.t, c.db, `UPDATE notas_fiscais SET protocolo_receita = 'p1' WHERE empresa_id = $1 AND status = 'PROCESSANDO'`, c.empresa.id)
	repo := nfse.NewNotaRepository(c.db)
	c.varrer(nfse.NewPoller(repo, c.receita, c.cofre, nil, time.Hour).Run)
}

// assinaturaMudou entrega o aviso do Stripe de que a assinatura está no status dado.
func (c *cenarioLimite) assinaturaMudou(evento, status string) {
	c.t.Helper()
	dono := "empresa_id"
	if c.mei {
		dono = "mei_id"
	}
	objeto := fmt.Sprintf(`{"id":"sub_limite","object":"subscription","status":%q,"created":1,
		"metadata":{%q:%q},"items":{"object":"list","data":[{"id":"si_1","price":{"id":%q}}]}}`,
		status, dono, c.empresa.id, precoTesteLimite)
	c.assinaturas.Store("sub_limite", objeto)
	corpo := []byte(fmt.Sprintf(`{"id":"evt_teste_limite_%s","object":"event","type":%q,"api_version":%q,"data":{"object":%s}}`,
		uuid.NewString(), evento, stripelib.APIVersion, objeto))
	assinado := webhook.GenerateTestSignedPayload(&webhook.UnsignedPayload{Payload: corpo, Secret: segredoWebhookLimite})
	if got, resposta := c.postar("/v1/webhooks/stripe", corpo, map[string]string{"Stripe-Signature": assinado.Header}); got != http.StatusOK {
		c.t.Fatalf("webhook: status = %d; corpo=%s", got, resposta)
	}
}

var tiposDoLimite = []string{"ME", "MEI"}

func TestLimite_PagoSoContaAutorizada(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.noPlano(planoPago, 2)
			for range 3 {
				c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 0)
			}
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 1)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 1)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 2)
			c.exigirEmissao(receitaAutoriza, http.StatusPaymentRequired, 2)
		})
	}
}

// Enquanto a Receita não responde, a nota ainda pode ser autorizada e guarda a vaga.
func TestLimite_PagoErroDeEnvio(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.noPlano(planoPago, 1)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 0)
			c.exigirEmissao(receitaAutoriza, http.StatusPaymentRequired, 0)
			if _, corpo := c.emitir(""); !strings.Contains(corpo, "1 aguardando resposta da Receita") {
				t.Errorf("a recusa não diz que há nota aguardando: %s", corpo)
			}

			c.naoRecebeu.Store(true)
			c.reconciliar()
			c.exigirTotal("a Receita não recebeu", 0)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 1)
		})
	}
}

func TestLimite_PagoAutorizadaDepois(t *testing.T) {
	caminhos := map[string]func(*cenarioLimite){
		"reconciliação": (*cenarioLimite).reconciliar,
		"protocolo":     (*cenarioLimite).consultarProtocolo,
	}
	for _, tipo := range tiposDoLimite {
		for nome, confirmar := range caminhos {
			t.Run(tipo+"/"+nome, func(t *testing.T) {
				c := novoCenarioLimite(t, tipo, nil)
				c.noPlano(planoPago, 2)
				c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 0)
				confirmar(c)
				c.exigirTotal("autorizada depois", 1)
				c.exigirEmissao(receitaAutoriza, http.StatusCreated, 2)
				c.exigirEmissao(receitaAutoriza, http.StatusPaymentRequired, 2)
			})
		}
	}
}

func TestLimite_TrialContaTodaTentativaUmaVez(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.noPlano(planoTrial, 3)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 1)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 2)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 3)
			c.exigirEmissao(receitaAutoriza, http.StatusPaymentRequired, 3)
			c.reconciliar()
			c.exigirTotal("autorizada depois", 3)
		})
	}
}

// trial_me libera a emissão sem limite, e as tentativas continuam contadas.
func TestLimite_TrialLiberadoNaoBarra(t *testing.T) {
	c := novoCenarioLimite(t, "ME", nil)
	c.noPlano(planoTrial, 1)
	executar(t, c.db, `UPDATE empresas SET trial_me = true WHERE id = $1`, c.empresa.id)
	for total := 1; total <= 3; total++ {
		c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, total)
	}
}

func TestLimite_SaiDoTrialNoMeioDoMes(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			c.noPlano(planoTrial, 4)
			c.criarPlano(planoPago, 3)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 1)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 2)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 3)
			c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 4)

			c.assinaturaMudou("customer.subscription.created", "active")
			c.exigirTotal("ao assinar", 1)
			c.reconciliar()
			c.exigirTotal("a que estava em PROCESSANDO foi autorizada", 2)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 3)
			c.exigirEmissao(receitaAutoriza, http.StatusPaymentRequired, 3)
		})
	}
}

func TestLimite_VoltaAoTrialComNotaEmProcessamento(t *testing.T) {
	c := novoCenarioLimite(t, "ME", nil)
	c.noPlano(planoTrial, 1)
	c.criarPlano(planoPago, 3)
	c.assinaturaMudou("customer.subscription.created", "active")
	c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 0)
	c.assinaturaMudou("customer.subscription.deleted", "canceled")
	c.reconciliar()
	c.exigirTotal("autorizada depois do fim da assinatura", 1)
}

// mudarDeMes passa para o mês anterior a linha do mês e as notas, como na virada.
func (c *cenarioLimite) mudarDeMes() {
	c.t.Helper()
	executar(c.t, c.db, `
		UPDATE emissoes_mensais SET competencia = to_char(NOW() AT TIME ZONE 'UTC' - INTERVAL '1 month', 'YYYY-MM')
		WHERE empresa_id = $1`, c.empresa.id)
	executar(c.t, c.db, `UPDATE notas_fiscais SET created_at = created_at - INTERVAL '1 month' WHERE empresa_id = $1`, c.empresa.id)
}

// A nota esperou a Receita durante a virada do mês. Vale o plano de quando ela foi gravada.
func TestLimite_AutorizadaNoMesSeguinte(t *testing.T) {
	for _, tc := range []struct {
		antes, depois string
		contaAgora    int
	}{
		{"Trial A Teste Limite", "Pago B Teste Limite", 0},
		{"Trial A Teste Limite", "Trial B Teste Limite", 0},
		{"Pago A Teste Limite", "Pago B Teste Limite", 1},
		{"Pago A Teste Limite", "Trial B Teste Limite", 1},
	} {
		for _, tipo := range tiposDoLimite {
			t.Run(tc.antes+" e "+tc.depois+" "+tipo, func(t *testing.T) {
				c := novoCenarioLimite(t, tipo, nil)
				c.noPlano(tc.antes, 3)
				naGravacao := 1 - tc.contaAgora
				c.exigirEmissao(receitaSemResposta, http.StatusAccepted, naGravacao)
				c.mudarDeMes()
				c.noPlano(tc.depois, 3)

				c.consultarProtocolo()
				c.exigirTotal("autorizada no mês seguinte", tc.contaAgora)
				total := contar(t, c.db, `SELECT SUM(total_emitidas) FROM emissoes_mensais WHERE empresa_id = $1`, c.empresa.id)
				if total != 1 {
					t.Fatalf("a nota contou %d vezes nos dois meses, quero 1", total)
				}
			})
		}
	}
}

// pendenteNaVirada deixa a empresa no plano pago com uma nota sem resposta da Receita,
// vira o mês e devolve a linha que o mês novo deve herdar.
func (c *cenarioLimite) pendenteNaVirada() linhaDoMes {
	c.t.Helper()
	c.noPlano(planoPago, 5)
	executar(c.t, c.db, `
		UPDATE emissoes_mensais SET stripe_subscription_id = 'sub_limite', stripe_subscription_item_id = 'si_1'
		WHERE empresa_id = $1`, c.empresa.id)
	c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 0)
	c.mudarDeMes()
	herdada := linhaDoMes{plano: planoPago, assinatura: "sub_limite", status: "active", item: "si_1"}
	if c.mei {
		herdada.mei = c.empresa.id.String()
	}
	return herdada
}

// A resposta da Receita pode chegar antes da primeira emissão e da renovação do mês.
func TestLimite_AutorizadaAntesDaLinhaDoMes(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			linha := c.pendenteNaVirada()

			c.consultarProtocolo()
			linha.emitidas = 1
			c.exigirMes(c.empresa, linha)
			c.renovar()
			c.exigirMes(c.empresa, linha)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 2)
			if n := contar(t, c.db, `SELECT SUM(total_emitidas) FROM emissoes_mensais WHERE empresa_id = $1`, c.empresa.id); n != 2 {
				t.Fatalf("as 2 notas contaram %d vezes nos dois meses", n)
			}
		})
	}
}

// O worker, a renovação e as primeiras emissões do mês disputam a criação da linha.
func TestLimite_AutorizadaJuntoComAViradaDoMes(t *testing.T) {
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, nil)
			linha := c.pendenteNaVirada()
			c.modo.Store(receitaAutoriza)

			renovacao, emissoes := make(chan error, 1), make(chan map[int]int, 1)
			go func() {
				_, err := billing.NewRepository(c.db).RenewMonth(context.Background(), mesAtual())
				renovacao <- err
			}()
			go func() { emissoes <- c.emitirJuntos(3, "") }()
			c.consultarProtocolo()

			if err := <-renovacao; err != nil {
				t.Errorf("RenewMonth: %v", err)
			}
			if got := <-emissoes; got[http.StatusCreated] != 3 {
				t.Errorf("status = %v, quero 3 notas", got)
			}
			linha.emitidas = 4
			c.exigirMes(c.empresa, linha)
		})
	}
}

// Ao assinar, o mês começa só com as autorizadas que ainda não tinham contado em outro mês.
func TestLimite_AssinaDepoisDeAutorizarNotaDoMesAnterior(t *testing.T) {
	for _, tc := range []struct {
		antes string
		quer  int
	}{
		{"Trial A Teste Limite", 0},
		{"Pago A Teste Limite", 1},
	} {
		for _, tipo := range tiposDoLimite {
			t.Run(tc.antes+" "+tipo, func(t *testing.T) {
				c := novoCenarioLimite(t, tipo, nil)
				c.noPlano(tc.antes, 5)
				c.exigirEmissao(receitaSemResposta, http.StatusAccepted, 1-tc.quer)
				c.mudarDeMes()
				c.noPlano("Trial B Teste Limite", 5)
				c.consultarProtocolo()
				c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, tc.quer+1)

				// O plano pago de antes sai do catálogo para o preço achar só o novo.
				executar(t, c.db, `UPDATE planos SET stripe_price_id = NULL WHERE nome LIKE '%A Teste Limite'`)
				c.criarPlano(planoPago, 3)
				c.assinaturaMudou("customer.subscription.created", "active")
				c.exigirTotal("ao assinar", tc.quer)
				c.exigirEmissao(receitaAutoriza, http.StatusCreated, tc.quer+1)
			})
		}
	}
}

// semGravarAutorizacao faz o banco recusar a autorização enquanto fn roda.
func (c *cenarioLimite) semGravarAutorizacao(fn func()) {
	c.t.Helper()
	desfazer := func() {
		executar(c.t, c.db, `DROP TRIGGER IF EXISTS teste_limite_recusa ON notas_fiscais`)
		executar(c.t, c.db, `DROP FUNCTION IF EXISTS teste_limite_recusa()`)
	}
	desfazer()
	defer desfazer()
	executar(c.t, c.db, `CREATE FUNCTION teste_limite_recusa() RETURNS trigger LANGUAGE plpgsql AS
		$$ BEGIN RAISE EXCEPTION 'falha de teste ao autorizar'; END $$`)
	executar(c.t, c.db, `CREATE TRIGGER teste_limite_recusa BEFORE UPDATE ON notas_fiscais
		FOR EACH ROW WHEN (NEW.status = 'AUTORIZADA' AND OLD.status <> 'AUTORIZADA') EXECUTE FUNCTION teste_limite_recusa()`)
	fn()
}

// pedirComAviso manda o pedido com webhook e devolve o id da nota.
func (c *cenarioLimite) pedirComAviso(caminho, campoID string, status int) string {
	c.t.Helper()
	pedido := pedidoDeNota()
	pedido["webhook_url"] = "http://localhost/aviso"
	pedido["substituicao"] = map[string]any{"codigo_motivo": "01", "descricao_motivo": "motivo de teste da substituição"}
	corpo, _ := json.Marshal(pedido)
	got, resposta := c.postar(caminho, corpo, map[string]string{"Authorization": "Bearer " + c.chaveDe})
	if got != status {
		c.t.Fatalf("%s: status = %d, quero %d; corpo=%s", caminho, got, status, resposta)
	}
	var r map[string]any
	if err := json.Unmarshal([]byte(resposta), &r); err != nil {
		c.t.Fatal(err)
	}
	id, _ := r[campoID].(string)
	return id
}

func (c *cenarioLimite) exigirAvisos(quando, notaID string, quer int) {
	c.t.Helper()
	c.eventos.mu.Lock()
	defer c.eventos.mu.Unlock()
	n := 0
	for _, evento := range c.eventos.deNota[notaID] {
		if evento == webhookcliente.EventAutorizada {
			n++
		}
	}
	if n != quer {
		c.t.Fatalf("%s: %d aviso(s) de nota autorizada, quero %d", quando, n, quer)
	}
}

// O cliente recebe um aviso por nota autorizada, mesmo quando a autorização só é
// gravada depois, pelo worker.
func TestLimite_AvisoDeAutorizadaUmaVez(t *testing.T) {
	c := novoCenarioLimite(t, "ME", nil)
	c.noPlano(planoPago, 5)

	normal := c.pedirComAviso("/v1/nfse", "nota_id", http.StatusCreated)
	c.exigirAvisos("autorização gravada na hora", normal, 1)

	var atrasada, substituta string
	c.semGravarAutorizacao(func() {
		atrasada = c.pedirComAviso("/v1/nfse", "nota_id", http.StatusCreated)
		substituta = c.pedirComAviso("/v1/nfse/"+normal+"/substituir", "nota_substituta_id", http.StatusCreated)
	})
	c.exigirTotal("sem gravar a autorização", 1)
	c.reconciliar()
	c.exigirTotal("as duas autorizadas pelo worker", 3)
	c.exigirAvisos("emissão autorizada depois", atrasada, 1)
	c.exigirAvisos("substituta autorizada depois", substituta, 1)
	c.exigirAvisos("a primeira não muda", normal, 1)
}

// emitirJuntos faz os pedidos ao mesmo tempo e devolve quantos tiveram cada status.
func (c *cenarioLimite) emitirJuntos(pedidos int, idempotencia string) map[int]int {
	var (
		mu      sync.Mutex
		grupo   sync.WaitGroup
		largada = make(chan struct{})
		status  = map[int]int{}
	)
	for range pedidos {
		grupo.Add(1)
		go func() {
			defer grupo.Done()
			<-largada
			got, _ := c.emitir(idempotencia)
			mu.Lock()
			status[got]++
			mu.Unlock()
		}()
	}
	close(largada)
	grupo.Wait()
	return status
}

func TestLimite_PedidosSimultaneos(t *testing.T) {
	for _, plano := range []string{planoPago, planoTrial} {
		for _, tipo := range tiposDoLimite {
			t.Run(plano+"/"+tipo, func(t *testing.T) {
				c := novoCenarioLimite(t, tipo, nil)
				c.noPlano(plano, 5)
				c.exigirEmissao(receitaAutoriza, http.StatusCreated, 1)
				got := c.emitirJuntos(20, "")
				if got[http.StatusCreated] != 4 || got[http.StatusPaymentRequired] != 16 {
					t.Errorf("status = %v, quero 4 notas e 16 recusas", got)
				}
				c.exigirTotal("depois dos 20 pedidos", 5)
			})
		}
	}
}

// A mesma Idempotency-Key repetida na última vaga devolve a nota, e não a recusa.
func TestLimite_RepeticaoNaUltimaVaga(t *testing.T) {
	for _, plano := range []string{planoPago, planoTrial} {
		t.Run(plano, func(t *testing.T) {
			c := novoCenarioLimite(t, "ME", nil)
			c.noPlano(plano, 1)
			got := c.emitirJuntos(10, "pedido-1")
			if got[http.StatusPaymentRequired] != 0 || got[http.StatusCreated] == 0 {
				t.Errorf("status = %v, quero a mesma nota para todos", got)
			}
			if n := c.totalDeNotas(); n != 1 {
				t.Errorf("gravou %d notas, quero 1", n)
			}
			c.exigirTotal("depois das repetições", 1)
		})
	}
}

func TestLimite_SemOCache(t *testing.T) {
	foraDoAr := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1, DialTimeout: time.Second})
	t.Cleanup(func() { _ = foraDoAr.Close() })
	for _, tipo := range tiposDoLimite {
		t.Run(tipo, func(t *testing.T) {
			c := novoCenarioLimite(t, tipo, billing.NewGuardWithClient(foraDoAr))
			c.noPlano(planoPago, 1)
			c.exigirEmissao(receitaRejeita, http.StatusUnprocessableEntity, 0)
			c.exigirEmissao(receitaAutoriza, http.StatusCreated, 1)
			c.exigirEmissao(receitaAutoriza, http.StatusPaymentRequired, 1)
		})
	}
}
