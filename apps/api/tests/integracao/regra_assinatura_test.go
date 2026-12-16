//go:build integracao

package integracao

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/billing"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/recorrencia"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

// A regra da assinatura vale para todos os caminhos de emissão: emitir, substituir e
// nota automática.

// situacaoTeste é uma linha do mês como o Stripe e o painel administrativo a deixam.
type situacaoTeste struct {
	nome      string
	plano     string // vazio: sem linha no mês
	status    any    // nil: sem assinatura no Stripe
	bloqueada bool
}

var situacoesDaAssinatura = []situacaoTeste{
	{"pagamento atrasado", "Starter", "past_due", true},
	{"não paga", "Starter", "unpaid", true},
	{"cancelada", "Starter", "canceled", true},
	{"pausada", "Starter", "paused", true},
	{"ativa", "Starter", "active", false},
	{"em teste no Stripe", "Starter", "trialing", false},
	{"cortesia", "Starter", nil, false},
	{"sem assinatura", "", nil, false},
}

// ultimoDPSDeTeste é o número de onde a sequência da empresa começa em cada caso.
const ultimoDPSDeTeste = 41

// empresaComAutomacao cria uma empresa do tipo pedido, com uma nota já autorizada e uma
// automação vencida há três meses. O id é o do usuário nos três tipos: é assim no MEI e
// em quem passou de MEI para ME ou EPP, e a automação depende disso.
func (c *cenario) empresaComAutomacao(tipo string) (empresaTeste, string) {
	c.t.Helper()
	usuario := c.novoUsuario("assinatura-" + strings.ToLower(tipo))
	e := c.novoMEI(usuario, "Empresa "+tipo, "99999999999921")
	if tipo != "MEI" {
		executar(c.t, c.db, `UPDATE empresas SET tipo = $2, regime_tributario = 'SIMPLES_NACIONAL' WHERE id = $1`, e.id, tipo)
	}
	executar(c.t, c.db, `INSERT INTO dps_sequences (empresa_id, ultimo_dps) VALUES ($1, $2)`, e.id, ultimoDPSDeTeste)

	pedido := pedidoDeNota()
	servico, _ := json.Marshal(pedido["servico"])
	tomador, _ := json.Marshal(pedido["tomador"])
	executar(c.t, c.db, `
		INSERT INTO nota_recorrencias (mei_id, empresa_id, nome, dia_vencimento, servico, tomador, proxima_emissao)
		VALUES ($1, $1, 'Mensalidade', 1, $2, $3, (date_trunc('month', NOW()) - INTERVAL '3 months')::date)
	`, e.id, servico, tomador)
	return e, sessaoDe(usuario)
}

// gravarAssinatura troca a linha do mês da empresa.
func (c *cenario) gravarAssinatura(e empresaTeste, s situacaoTeste) {
	c.t.Helper()
	executar(c.t, c.db, `DELETE FROM emissoes_mensais WHERE empresa_id = $1`, e.id)
	if s.plano == "" {
		return
	}
	executar(c.t, c.db, `
		INSERT INTO emissoes_mensais (empresa_id, competencia, plano_id, stripe_subscription_status)
		SELECT $1, to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'), id, $3 FROM planos WHERE nome = $2 AND ativo
	`, e.id, s.plano, s.status)
}

func (c *cenario) textoDoBanco(sql string, args ...any) string {
	c.t.Helper()
	var s string
	if err := c.db.Pool().QueryRow(context.Background(), sql, args...).Scan(&s); err != nil {
		c.t.Fatalf("ler o banco: %v", err)
	}
	return s
}

func (c *cenario) ultimoDPS(e empresaTeste) int {
	c.t.Helper()
	return contar(c.t, c.db, `SELECT ultimo_dps FROM dps_sequences WHERE empresa_id = $1`, e.id)
}

func (c *cenario) automacao(e empresaTeste) string {
	c.t.Helper()
	return c.textoDoBanco(`SELECT to_jsonb(r)::text FROM nota_recorrencias r WHERE empresa_id = $1`, e.id)
}

// receitaFalsa autoriza toda DPS da nota automática.
type receitaFalsa struct{}

func (receitaFalsa) EnviarNFSeNacional(context.Context, []byte, *tls.Certificate) (*nfse.NacionalSuccess, *nfse.NacionalError, error) {
	return &nfse.NacionalSuccess{ChaveAcesso: strings.Repeat("8", 50)}, nil, nil
}

// travaDeTeste deixa o agendador fazer as rodadas pedidas e então o encerra.
type travaDeTeste struct {
	rodadas  int
	encerrar context.CancelFunc
}

func (l *travaDeTeste) Acquire(context.Context, string, time.Duration) (bool, error) {
	if l.rodadas == 0 {
		l.encerrar()
		return false, nil
	}
	l.rodadas--
	return true, nil
}

// rodarAutomacoes executa o agendador de verdade, uma rodada por vez.
func (c *cenario) rodarAutomacoes(guard *billing.Guard, rodadas int) {
	c.t.Helper()
	ctx, encerrar := context.WithCancel(context.Background())
	defer encerrar()
	emissor := recorrencia.NewRealEmissor(
		auth.NewRepository(c.db), nfse.NewNotaRepository(c.db), document.NewDPSBuilder(),
		document.NoopSigner{}, c.cofre, receitaFalsa{}, billing.NewRepository(c.db), guard)
	recorrencia.NewScheduler(recorrencia.NewRepository(c.db.Pool()), emissor, time.Millisecond).
		WithLocker(&travaDeTeste{rodadas: rodadas, encerrar: encerrar}).Run(ctx)
}

func exigir402(t *testing.T, status int, corpo string) {
	t.Helper()
	if status != http.StatusPaymentRequired || !strings.Contains(corpo, "SUBSCRIPTION_INACTIVE") {
		t.Errorf("status = %d, quero 402 SUBSCRIPTION_INACTIVE; corpo=%s", status, corpo)
	}
}

func cadaSituacao(t *testing.T, teste func(*testing.T, *cenario, empresaTeste, string, situacaoTeste)) {
	for _, tipo := range []string{"MEI", "ME", "EPP"} {
		for _, s := range situacoesDaAssinatura {
			t.Run(tipo+"/"+s.nome, func(t *testing.T) {
				c := novoCenario(t)
				e, sessao := c.empresaComAutomacao(tipo)
				c.gravarAssinatura(e, s)
				teste(t, c, e, sessao, s)
			})
		}
	}
}

func TestRegraAssinatura_Emissao(t *testing.T) {
	cadaSituacao(t, func(t *testing.T, c *cenario, e empresaTeste, sessao string, s situacaoTeste) {
		status, corpo := c.chamar(http.MethodPost, "/v1/nfse", sessao, pedidoDeNota())
		if !s.bloqueada {
			c.exigirNotaDe(status, corpo, e)
			return
		}
		exigir402(t, status, corpo)
		if n, dps := c.totalDeNotas(), c.ultimoDPS(e); n != 0 || dps != ultimoDPSDeTeste {
			t.Errorf("notas = %d e último DPS = %d, quero 0 e %d", n, dps, ultimoDPSDeTeste)
		}
	})
}

func TestRegraAssinatura_Substituicao(t *testing.T) {
	cadaSituacao(t, func(t *testing.T, c *cenario, e empresaTeste, sessao string, s situacaoTeste) {
		original, _ := c.autorizada(e)
		const linha = `SELECT to_jsonb(n)::text FROM notas_fiscais n WHERE id = $1`
		antes := c.textoDoBanco(linha, original)
		caminho := "/v1/nfse/" + original.String()

		status, corpo := c.chamar(http.MethodPost, caminho+"/substituir", sessao, pedidoDeNota())
		if !s.bloqueada {
			if status != http.StatusAccepted {
				t.Fatalf("substituir: status = %d, quero 202; corpo=%s", status, corpo)
			}
			if n := contar(t, c.db, `
				SELECT COUNT(*) FROM notas_fiscais o JOIN notas_fiscais n ON n.id = o.substituida_por
				WHERE o.id = $1 AND n.numero_rps = $2`, original, ultimoDPSDeTeste+1); n != 1 {
				t.Error("a nota original não aponta para a substituta")
			}
			return
		}
		exigir402(t, status, corpo)
		if n, dps := c.totalDeNotas(), c.ultimoDPS(e); n != 1 || dps != ultimoDPSDeTeste {
			t.Errorf("notas = %d e último DPS = %d, quero só a original e %d", n, dps, ultimoDPSDeTeste)
		}
		if depois := c.textoDoBanco(linha, original); depois != antes {
			t.Errorf("a nota original mudou:\nantes  %s\ndepois %s", antes, depois)
		}

		// O que já foi emitido continua disponível.
		for _, sufixo := range []string{"", "/xml", "/pdf"} {
			if status, corpo := c.chamar(http.MethodGet, caminho+sufixo, sessao, nil); status != http.StatusOK {
				t.Errorf("GET nota%s: status = %d, quero 200; corpo=%s", sufixo, status, corpo)
			}
		}
		if status, corpo := c.chamar(http.MethodDelete, caminho, sessao, nil); status != http.StatusOK {
			t.Errorf("cancelar: status = %d, quero 200; corpo=%s", status, corpo)
		}
		if st := c.statusDaNota(original); st != "CANCELADA" {
			t.Errorf("status da nota = %q, quero CANCELADA", st)
		}
	})
}

func TestRegraAssinatura_NotaAutomatica(t *testing.T) {
	cadaSituacao(t, func(t *testing.T, c *cenario, e empresaTeste, _ string, s situacaoTeste) {
		if s.bloqueada {
			antes := c.automacao(e)
			c.rodarAutomacoes(nil, 3)
			if n, dps := c.totalDeNotas(), c.ultimoDPS(e); n != 0 || dps != ultimoDPSDeTeste {
				t.Errorf("notas = %d e último DPS = %d, quero 0 e %d", n, dps, ultimoDPSDeTeste)
			}
			if depois := c.automacao(e); depois != antes {
				t.Errorf("a automação mudou:\nantes  %s\ndepois %s", antes, depois)
			}
			c.gravarAssinatura(e, situacaoTeste{plano: s.plano, status: "active"})
		}

		// Três meses vencidos e três rodadas: sai uma nota só, e a próxima fica para o
		// mês que vem.
		c.rodarAutomacoes(nil, 3)
		if n, dps := c.totalDeNotas(), c.ultimoDPS(e); n != 1 || dps != ultimoDPSDeTeste+1 {
			t.Errorf("notas = %d e último DPS = %d, quero 1 e %d", n, dps, ultimoDPSDeTeste+1)
		}
		if n := contar(t, c.db, `
			SELECT COUNT(*) FROM nota_recorrencias
			WHERE empresa_id = $1 AND ativo AND proxima_emissao > CURRENT_DATE`, e.id); n != 1 {
			t.Errorf("a automação não seguiu para o próximo mês: %s", c.automacao(e))
		}
	})
}

// Substituição e nota automática não contam na cota do plano: conferir a assinatura
// não cria a linha do mês nem mexe no contador.
func TestRegraAssinatura_NaoMexeNaCota(t *testing.T) {
	c := novoCenario(t)
	e, sessao := c.empresaComAutomacao("ME")
	original, _ := c.autorizada(e)

	if status, corpo := c.chamar(http.MethodPost, "/v1/nfse/"+original.String()+"/substituir", sessao, pedidoDeNota()); status != http.StatusAccepted {
		t.Fatalf("substituir: status = %d; corpo=%s", status, corpo)
	}
	c.rodarAutomacoes(nil, 1)
	if n := c.totalDeNotas(); n != 3 {
		t.Fatalf("notas = %d, quero a original, a substituta e a automática", n)
	}
	if n := contar(t, c.db, `SELECT COUNT(*) FROM emissoes_mensais WHERE empresa_id = $1`, e.id); n != 0 {
		t.Errorf("os dois caminhos criaram %d linha(s) do mês, quero 0", n)
	}
}

// redisFalso atende em memória os comandos do cache da assinatura e conta as gravações.
type redisFalso struct {
	mu     sync.Mutex
	dados  map[string]string
	gravou int
}

func (f *redisFalso) DialHook(redis.DialHook) redis.DialHook {
	return func(context.Context, string, string) (net.Conn, error) { return nil, net.ErrClosed }
}

func (f *redisFalso) ProcessPipelineHook(redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(context.Context, []redis.Cmder) error { return nil }
}

func (f *redisFalso) ProcessHook(proximo redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		f.mu.Lock()
		defer f.mu.Unlock()
		switch cmd.Name() {
		case "get":
			valor, ok := f.dados[cmd.Args()[1].(string)]
			if !ok {
				cmd.SetErr(redis.Nil)
				return redis.Nil
			}
			cmd.(*redis.StringCmd).SetVal(valor)
			return nil
		case "set":
			f.dados[cmd.Args()[1].(string)] = cmd.Args()[2].(string)
			f.gravou++
			return nil
		case "del":
			delete(f.dados, cmd.Args()[1].(string))
			return nil
		}
		return proximo(ctx, cmd)
	}
}

// Os três caminhos leem e gravam o mesmo cache.
func TestRegraAssinatura_MesmoCache(t *testing.T) {
	ativa := situacaoTeste{plano: "Starter", status: "active"}
	atrasada := situacaoTeste{plano: "Starter", status: "past_due"}

	caminhos := []struct {
		nome   string
		emitir func(c *cenario, guard *billing.Guard, sessao string, original uuid.UUID)
	}{
		{"emissão", func(c *cenario, _ *billing.Guard, sessao string, _ uuid.UUID) {
			c.chamar(http.MethodPost, "/v1/nfse", sessao, pedidoDeNota())
		}},
		{"substituição", func(c *cenario, _ *billing.Guard, sessao string, original uuid.UUID) {
			c.chamar(http.MethodPost, "/v1/nfse/"+original.String()+"/substituir", sessao, pedidoDeNota())
		}},
		{"nota automática", func(c *cenario, guard *billing.Guard, _ string, _ uuid.UUID) {
			c.rodarAutomacoes(guard, 1)
		}},
	}
	for _, caminho := range caminhos {
		t.Run(caminho.nome, func(t *testing.T) {
			ctx := context.Background()
			falso := &redisFalso{dados: map[string]string{}}
			cliente := redis.NewClient(&redis.Options{Addr: "cache-de-teste:0"})
			t.Cleanup(func() { _ = cliente.Close() })
			cliente.AddHook(falso)
			guard := billing.NewGuardWithClient(cliente)

			c := novoCenarioComGuard(t, guard)
			e, sessao := c.empresaComAutomacao("ME")
			original, _ := c.autorizada(e)

			// Cache vazio: lê do banco e guarda.
			c.gravarAssinatura(e, atrasada)
			caminho.emitir(c, guard, sessao, original)
			if n := c.totalDeNotas(); n != 1 {
				t.Errorf("com a assinatura atrasada no banco: %d nota(s), quero só a original", n)
			}
			if status, ok := guard.GetCachedSubscriptionStatus(ctx, e.id); !ok || status != "past_due" || falso.gravou != 1 {
				t.Errorf("cache = %q (%v), gravado %d vez(es); quero past_due, 1 vez", status, ok, falso.gravou)
			}

			// Cache preenchido: vale ele, sem gravar de novo.
			c.gravarAssinatura(e, ativa)
			caminho.emitir(c, guard, sessao, original)
			if n := c.totalDeNotas(); n != 1 || falso.gravou != 1 {
				t.Errorf("com o cache preenchido: %d nota(s) e %d gravação(ões), quero 1 e 1", n, falso.gravou)
			}

			// O webhook do Stripe limpa o cache: o pedido seguinte já emite.
			if err := guard.InvalidateSubscriptionCache(ctx, e.id); err != nil {
				t.Fatalf("limpar o cache: %v", err)
			}
			caminho.emitir(c, guard, sessao, original)
			if n := c.totalDeNotas(); n != 2 {
				t.Errorf("com a assinatura regularizada: %d nota(s), quero a original e a nova", n)
			}
		})
	}
}

// Falha ao ler o status volta como erro, nunca como assinatura liberada.
func TestRegraAssinatura_FalhaAoConferir(t *testing.T) {
	c := novoCenario(t)
	e, _ := c.empresaComAutomacao("ME")
	ctx, cancelar := context.WithCancel(context.Background())
	cancelar()
	if _, err := billing.NewRepository(c.db).ConferirAssinatura(ctx, nil, e.id); err == nil {
		t.Error("a falha do banco passou como assinatura liberada")
	}
}
