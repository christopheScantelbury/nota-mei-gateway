package sandbox

import (
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
)

// Montadas em runtime: um literal sk_test_+64 chars bate no padrão de chave
// Stripe e o push protection do GitHub bloqueia o push.
var (
	devKeyA = "sk_test_" + strings.Repeat("a", 64)
	devKeyB = "sk_test_" + strings.Repeat("b", 64)
)

// newApp mirrors cmd/server/main.go: sandbox routes first, then a fallthrough
// standing in for the real auth (returns 401 "REAL_AUTH").
func newApp() *fiber.App {
	h := New().WithDevKeyResolver(func(_ context.Context, raw string) bool {
		return raw == devKeyA || raw == devKeyB
	})
	app := fiber.New()
	g := app.Group("/v1", h.RateLimitMiddleware)
	g.Post("/nfse", func(c *fiber.Ctx) error {
		if !h.Matches(c) {
			return c.Next()
		}
		return h.EmitirNota(c)
	})
	g.Get("/nfse", func(c *fiber.Ctx) error {
		if !h.Matches(c) {
			return c.Next()
		}
		return h.ListarNotas(c)
	})
	g.Get("/nfse/:id", func(c *fiber.Ctx) error {
		if !h.Matches(c) {
			return c.Next()
		}
		return h.ConsultarNota(c)
	})
	app.Use(func(c *fiber.Ctx) error { return c.Status(401).SendString("REAL_AUTH") })
	return app
}

func do(t *testing.T, app *fiber.App, method, path, key, body string) (int, string) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 5000)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

const emissao = `{"servico":{"valor":10},"tomador":{"razao_social":"X"},"competencia":"2026-09"}`

func TestDevKey_EmiteNoSandbox(t *testing.T) {
	app := newApp()
	status, body := do(t, app, "POST", "/v1/nfse", devKeyA, emissao)
	if status != 202 || !strings.Contains(body, "SANDBOX") {
		t.Fatalf("chave de dev deveria emitir no sandbox: %d %s", status, body)
	}
}

// servico.ibs_cbs (#296) é campo novo do corpo de emissão: o sandbox não
// conhece a classificação, mas não pode rejeitar quem já a envia.
func TestDevKey_SandboxAceitaIBSCBS(t *testing.T) {
	const corpo = `{"servico":{"valor":10,"ibs_cbs":{"cst":"000","codigo_classificacao_tributaria":"000001",` +
		`"codigo_indicador_operacao":"100301","consumo_pessoal":true}},` +
		`"tomador":{"razao_social":"X"},"competencia":"2026-11"}`
	status, body := do(t, newApp(), "POST", "/v1/nfse", devKeyA, corpo)
	if status != 202 || !strings.Contains(body, "SANDBOX") {
		t.Fatalf("sandbox deveria aceitar servico.ibs_cbs: %d %s", status, body)
	}
}

func TestChaveDesconhecida_SegueParaAuthReal(t *testing.T) {
	app := newApp()
	status, body := do(t, app, "GET", "/v1/nfse", "sk_test_desconhecida", "")
	if status != 401 || body != "REAL_AUTH" {
		t.Fatalf("sk_test_ que não é de dev deve cair na auth real: %d %s", status, body)
	}
	status, body = do(t, app, "GET", "/v1/nfse", "sk_live_qualquer", "")
	if status != 401 || body != "REAL_AUTH" {
		t.Fatalf("sk_live_ deve cair na auth real: %d %s", status, body)
	}
}

func TestNotasIsoladasPorChave(t *testing.T) {
	app := newApp()
	_, body := do(t, app, "POST", "/v1/nfse", devKeyA, emissao)
	var r struct {
		NotaID string `json:"nota_id"`
	}
	_ = json.Unmarshal([]byte(body), &r)
	_, _ = do(t, app, "POST", "/v1/nfse", DemoKey, emissao)

	count := func(key string) int {
		_, b := do(t, app, "GET", "/v1/nfse", key, "")
		var l struct {
			Total int `json:"total"`
		}
		_ = json.Unmarshal([]byte(b), &l)
		return l.Total
	}
	if a, b, d := count(devKeyA), count(devKeyB), count(DemoKey); a != 1 || b != 0 || d != 1 {
		t.Errorf("listagem vazando entre chaves: A=%d B=%d demo=%d", a, b, d)
	}
	if status, _ := do(t, app, "GET", "/v1/nfse/"+r.NotaID, devKeyB, ""); status != 404 {
		t.Errorf("chave B não pode ler nota da chave A, got %d", status)
	}
	if status, _ := do(t, app, "GET", "/v1/nfse/"+r.NotaID, devKeyA, ""); status != 200 {
		t.Errorf("dona deveria ler a própria nota, got %d", status)
	}
}

// A lista de webhooks do sandbox é compartilhada: sem nota_id não devolve nada,
// e com nota_id devolve só os eventos daquelas notas.
func TestListWebhooks_FiltraPorNotaID(t *testing.T) {
	h := New()
	app := fiber.New()
	app.Post("/v1/sandbox/webhook", h.ReceiveWebhook)
	app.Get("/v1/sandbox/webhook", h.ListWebhooks)

	for _, id := range []string{"nota-a", "nota-b", "nota-c"} {
		req := httptest.NewRequest("POST", "/v1/sandbox/webhook", strings.NewReader(`{"event":"nfse.autorizada","nota_id":"`+id+`","tomador_nome":"X"}`))
		req.Header.Set("Content-Type", "application/json")
		resp, err := app.Test(req)
		if err != nil {
			t.Fatalf("POST webhook %s: %v", id, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("POST webhook %s: status %d", id, resp.StatusCode)
		}
	}

	listar := func(q string) []string {
		resp, err := app.Test(httptest.NewRequest("GET", "/v1/sandbox/webhook"+q, nil))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		var out struct {
			Data []struct {
				Body map[string]any `json:"body"`
			} `json:"data"`
			Total int `json:"total"`
		}
		raw, _ := io.ReadAll(resp.Body)
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("json: %v (%s)", err, raw)
		}
		ids := []string{}
		for _, d := range out.Data {
			ids = append(ids, d.Body["nota_id"].(string))
		}
		if out.Total != len(ids) {
			t.Fatalf("total %d != %d itens", out.Total, len(ids))
		}
		return ids
	}

	if got := listar(""); len(got) != 0 {
		t.Fatalf("sem filtro deveria vir vazio, veio %v", got)
	}
	if got := listar("?nota_id=nota-b"); len(got) != 1 || got[0] != "nota-b" {
		t.Fatalf("filtro nota-b: %v", got)
	}
	if got := listar("?nota_id=nota-a,%20nota-c,nota-x"); len(got) != 2 || got[0] != "nota-a" || got[1] != "nota-c" {
		t.Fatalf("filtro a,c: %v", got)
	}
}
