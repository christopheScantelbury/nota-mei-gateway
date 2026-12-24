//go:build integracao

package integracao

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/recorrencia"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
)

// A automação emite pela empresa dela, e as rotas alcançam o que é da conta.

const (
	cnpjPrincipal = "27865757000102"
	cnpjOutra     = "19131243000197"
	cnpjTerceira  = "06990590000123"
)

// novaAutomacao grava a automação como o painel: mei_id é o usuário e empresa_id
// a empresa escolhida (nil nas linhas antigas).
func (c *cenario) novaAutomacao(usuario uuid.UUID, empresa any) string {
	c.t.Helper()
	var id string
	if err := c.db.Pool().QueryRow(context.Background(), `
		INSERT INTO nota_recorrencias (mei_id, empresa_id, nome, dia_vencimento, servico, tomador, proxima_emissao)
		VALUES ($1, $2, 'Mensalidade', 1,
		  '{"codigo_nbs":"1.1501.10.00","codigo_tributacao_nacional":"010101","discriminacao":"Serviço de teste","valor":100}',
		  '{"documento":"11222333000181","razao_social":"Cliente de Teste"}', date_trunc('month', NOW()))
		RETURNING id`, usuario, empresa).Scan(&id); err != nil {
		c.t.Fatalf("criar automação: %v", err)
	}
	return id
}

// rodarAutomacoes faz uma rodada do agendador e devolve o que foi à Receita e o
// que ficou no log.
func (c *cenario) rodarAutomacoes() (*receitaFalsa, string) {
	c.t.Helper()
	receita := &receitaFalsa{}
	receita.responder(http.StatusCreated, respAceita)
	srv := httptest.NewServer(receita)
	c.t.Cleanup(srv.Close)

	var registro bytes.Buffer
	antes := zerolog.DefaultContextLogger
	l := zerolog.New(&registro)
	zerolog.DefaultContextLogger = &l
	defer func() { zerolog.DefaultContextLogger = antes }()

	emissor := recorrencia.NewRealEmissor(auth.NewRepository(c.db), nfse.NewNotaRepository(c.db),
		document.NewDPSBuilder(), document.NoopSigner{}, c.cofre, nfse.NewAdapter(srv.URL))
	recorrencia.NewScheduler(recorrencia.NewRepository(c.db.Pool()), emissor, time.Hour).Tick(context.Background())
	return receita, registro.String()
}

// exigirAutomacaoPor confere a empresa na linha, no CNPJ da DPS e no certificado.
func (c *cenario) exigirAutomacaoPor(receita *receitaFalsa, rec string, quer empresaTeste) {
	c.t.Helper()
	if len(receita.corpos) != 1 {
		c.t.Fatalf("envios = %d, quero 1", len(receita.corpos))
	}
	if !strings.Contains(receita.corpos[0], "<CNPJ>"+quer.cnpj+"</CNPJ>") {
		c.t.Errorf("DPS sem o CNPJ da empresa da automação (%s)", quer.nome)
	}
	if got := c.cofre.ultimo(); got != quer.arn {
		c.t.Errorf("certificado = %s, quero %s", got, quer.arn)
	}
	if n := contar(c.t, c.db, `SELECT COUNT(*) FROM notas_fiscais
		WHERE recorrencia_id = $1 AND empresa_id = $2 AND status = 'AUTORIZADA'`, rec, quer.id); n != 1 {
		c.t.Errorf("notas autorizadas na empresa %s = %d, quero 1", quer.nome, n)
	}
}

func TestAutomacao_EmitePelaEmpresaDela(t *testing.T) {
	casos := map[string]func(c *cenario, u uuid.UUID) (empresaTeste, any){
		"MEI, uma empresa": func(c *cenario, u uuid.UUID) (empresaTeste, any) {
			e := c.novoMEI(u, "Principal", cnpjPrincipal)
			return e, e.id
		},
		"MEI, linha antiga sem empresa": func(c *cenario, u uuid.UUID) (empresaTeste, any) {
			return c.novoMEI(u, "Principal", cnpjPrincipal), nil
		},
		"duas empresas, a da automação é ME": func(c *cenario, u uuid.UUID) (empresaTeste, any) {
			c.novoMEI(u, "Principal", cnpjPrincipal)
			e := c.novaME(u, "Segunda", cnpjOutra)
			return e, e.id
		},
		"duas empresas, a da automação é MEI": func(c *cenario, u uuid.UUID) (empresaTeste, any) {
			c.novoMEI(u, "Principal", cnpjPrincipal)
			e := c.inserirEmpresa(uuid.New(), u, "MEI", "SIMPLES_MEI", "Segunda", cnpjOutra)
			return e, e.id
		},
		"duas empresas, a da automação é a principal": func(c *cenario, u uuid.UUID) (empresaTeste, any) {
			p := c.novoMEI(u, "Principal", cnpjPrincipal)
			c.novaME(u, "Segunda", cnpjOutra)
			return p, p.id
		},
	}
	for nome, montar := range casos {
		t.Run(nome, func(t *testing.T) {
			c := novoCenario(t)
			u := c.novoUsuario("automacao")
			quer, empresa := montar(c, u)
			rec := c.novaAutomacao(u, empresa)
			receita, _ := c.rodarAutomacoes()
			c.exigirAutomacaoPor(receita, rec, quer)
		})
	}
}

func TestAutomacao_CadastroInconsistente(t *testing.T) {
	c := novoCenario(t)
	u, outro := c.novoUsuario("automacao"), c.novoUsuario("segundo-usuario")
	c.novoMEI(u, "Principal", cnpjPrincipal)
	terceira := c.novaME(outro, "Terceira", cnpjTerceira)
	rec := c.novaAutomacao(u, terceira.id)

	receita, registro := c.rodarAutomacoes()
	if len(receita.corpos) != 0 || c.totalDeNotas() != 0 {
		t.Errorf("envios = %d, notas = %d; quero nada", len(receita.corpos), c.totalDeNotas())
	}
	if !strings.Contains(registro, `"level":"error"`) || !strings.Contains(registro, rec) {
		t.Errorf("quero um erro registrado com o id da automação, log = %q", registro)
	}
	for _, sessao := range []uuid.UUID{u, outro} {
		if status, _ := c.chamar(http.MethodGet, "/v1/recorrencias/"+rec, sessaoDe(sessao), nil); status != http.StatusNotFound {
			t.Errorf("GET = %d, quero 404", status)
		}
	}
}

// A nota igual avulsa e os dados que reabrem são os da empresa da automação.
func TestAutomacao_NotaAvulsaDaEmpresaDela(t *testing.T) {
	casos := map[string]struct {
		daPropria bool
		posts     int
	}{"de outra empresa da conta não conta": {false, 1}, "da própria empresa pula o mês": {true, 0}}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			c := novoCenario(t)
			u := c.novoUsuario("automacao")
			principal := c.novoMEI(u, "Principal", cnpjPrincipal)
			segunda := c.novaME(u, "Segunda", cnpjOutra)
			rec := c.novaAutomacao(u, segunda.id)
			executar(t, c.db, `UPDATE nota_recorrencias SET tentativas = 1 WHERE id = $1`, rec)
			dona := principal
			if caso.daPropria {
				dona = segunda
			}
			executar(t, c.db, `
				INSERT INTO notas_fiscais (empresa_id, numero_rps, status, tomador_doc, valor_servico, competencia, dados_emissao)
				VALUES ($1, 900, 'AUTORIZADA', '11222333000181', 100, to_char(NOW(), 'YYYY-MM'), jsonb_build_object('servico', $2::jsonb))`,
				dona.id, servicoIgual)
			receita, _ := c.rodarAutomacoes()
			if len(receita.corpos) != caso.posts {
				t.Errorf("envios = %d, quero %d", len(receita.corpos), caso.posts)
			}
		})
	}
}

func pedidoDeAutomacao() map[string]any {
	return map[string]any{
		"nome": "Mensalidade", "dia_vencimento": 5,
		"servico": json.RawMessage(servicoIgual),
		"tomador": json.RawMessage(`{"documento":"11222333000181","razao_social":"Cliente de Teste"}`),
	}
}

func (c *cenario) recusarAutomacao(rec string) {
	c.t.Helper()
	executar(c.t, c.db, `UPDATE nota_recorrencias SET recusada_em = NOW(), recusa_competencia = '2026-12',
		recusa_codigo = 'E0160' WHERE id = $1`, rec)
}

func (c *cenario) exigirStatus(quer int, metodo, caminho, token string, corpo any) {
	c.t.Helper()
	if status, resposta := c.chamar(metodo, caminho, token, corpo); status != quer {
		c.t.Errorf("%s %s = %d, quero %d; %s", metodo, caminho, status, quer, resposta)
	}
}

// Com login, as rotas alcançam as automações da conta, qualquer que seja a
// empresa ativa; a linha do painel tem mei_id = usuário.
func TestAutomacao_RotasDaConta(t *testing.T) {
	for _, ativaSegunda := range []bool{false, true} {
		c := novoCenario(t)
		u, outro := c.novoUsuario("automacao"), c.novoUsuario("segundo-usuario")
		principal := c.novoMEI(u, "Principal", cnpjPrincipal)
		segunda := c.novaME(u, "Segunda", cnpjOutra)
		c.novaME(outro, "Terceira", cnpjTerceira)
		ativa, daLinha := principal, segunda
		if ativaSegunda {
			ativa, daLinha = segunda, principal
		}
		c.ativar(u, ativa)

		for _, empresa := range []any{daLinha.id, nil} { // e a linha antiga
			rec := c.novaAutomacao(u, empresa)
			caminho := "/v1/recorrencias/" + rec

			for _, rota := range [][2]string{{"GET", ""}, {"PUT", ""}, {"DELETE", ""}, {"POST", "/tentar-novamente"}} {
				c.exigirStatus(http.StatusNotFound, rota[0], caminho+rota[1], sessaoDe(outro), map[string]any{})
			}
			c.exigirStatus(http.StatusOK, "GET", caminho, sessaoDe(u), nil)
			c.exigirStatus(http.StatusOK, "PUT", caminho, sessaoDe(u), map[string]any{"nome": "Novo"})
			c.recusarAutomacao(rec)
			c.exigirStatus(http.StatusAccepted, "POST", caminho+"/tentar-novamente", sessaoDe(u), nil)
			if _, corpo := c.chamar("GET", "/v1/recorrencias", sessaoDe(u), nil); !strings.Contains(corpo, rec) {
				t.Errorf("lista da conta sem a automação")
			}
			c.exigirStatus(http.StatusNoContent, "DELETE", caminho, sessaoDe(u), nil)
		}
		limparEmpresaAtiva(t, c.db)
	}
}

func TestAutomacao_CriarPreencheEmpresa(t *testing.T) {
	c := novoCenario(t)
	u := c.novoUsuario("automacao")
	principal := c.novoMEI(u, "Principal", cnpjPrincipal)
	segunda := c.novaME(u, "Segunda", cnpjOutra)

	for _, ativa := range []empresaTeste{principal, segunda} {
		c.ativar(u, ativa)
		c.exigirStatus(http.StatusCreated, "POST", "/v1/recorrencias", sessaoDe(u), pedidoDeAutomacao())
		if n := contar(t, c.db, `SELECT COUNT(*) FROM nota_recorrencias WHERE mei_id = $1 AND empresa_id = $2`, u, ativa.id); n != 1 {
			t.Errorf("automações de %s = %d, quero 1", ativa.nome, n)
		}
	}
}

// A chave de API é de uma empresa: alcança só as automações dela.
func TestAutomacao_ChaveDeAPI(t *testing.T) {
	c := novoCenario(t)
	u := c.novoUsuario("automacao")
	principal := c.novoMEI(u, "Principal", cnpjPrincipal)
	segunda := c.novaME(u, "Segunda", cnpjOutra)
	const chave = "sk_live_automacao_de_teste_segunda"
	executar(t, c.db, `INSERT INTO api_keys (empresa_id, key_hash, key_prefix) VALUES ($1, $2, 'sk_live_')`,
		segunda.id, auth.HashKey(chave))

	daPrincipal, daSegunda := c.novaAutomacao(u, principal.id), c.novaAutomacao(u, segunda.id)
	c.exigirStatus(http.StatusOK, "GET", "/v1/recorrencias/"+daSegunda, chave, nil)
	c.exigirStatus(http.StatusNotFound, "GET", "/v1/recorrencias/"+daPrincipal, chave, nil)
	c.exigirStatus(http.StatusCreated, "POST", "/v1/recorrencias", chave, pedidoDeAutomacao())
	if _, corpo := c.chamar("GET", "/v1/recorrencias", chave, nil); strings.Contains(corpo, daPrincipal) {
		t.Errorf("a lista da chave deve trazer só a empresa dela")
	}
}
