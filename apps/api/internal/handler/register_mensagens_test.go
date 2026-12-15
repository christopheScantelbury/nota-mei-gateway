package handler_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	supabasepkg "github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/rs/zerolog"
)

// Dados fictícios: nenhum deles pode aparecer no log do cadastro.
const (
	cnpjCadastro  = "12345678000190"
	emailCadastro = "pessoa@example.com"
)

type cnpjFalso struct{ err error }

func (f cnpjFalso) Validate(context.Context, string) error { return f.err }

// registro é um io.Writer que a goroutine do e-mail e o teste podem usar juntos.
type registro struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (r *registro) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.buf.Write(p)
}

func (r *registro) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.buf.String()
}

// pedirCadastro faz o POST de um cadastro válido de MEI, ME ou EPP e devolve
// status, corpo e o log do pedido.
func pedirCadastro(t *testing.T, tipo string, errRepo, errCNPJ error) (int, map[string]any, *registro) {
	t.Helper()
	log := &registro{}
	app := fiber.New()
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("request_id", "req-teste")
		logger := zerolog.New(log).With().Str("request_id", "req-teste").Logger()
		c.SetUserContext(logger.WithContext(c.UserContext()))
		return c.Next()
	})
	mei := &stubRegistrar{err: errRepo}
	me := &stubEmpresaRegistrar{err: errRepo}
	if errRepo == nil {
		mei.result = &auth.RegisterMEIResult{MeiID: uuid.New(), APIKey: "sk_live_teste"}
		me.result = &auth.RegisterEmpresaResult{EmpresaID: uuid.New()}
	}
	app.Post("/MEI", handler.NewRegisterHandler(mei).WithCNPJValidator(cnpjFalso{errCNPJ}).Register)
	app.Post("/ME", handler.NewRegisterMEHandler(me).WithCNPJValidator(cnpjFalso{errCNPJ}).RegisterME)
	app.Post("/EPP", handler.NewRegisterMEHandler(me).WithCNPJValidator(cnpjFalso{errCNPJ}).RegisterME)

	corpo := fmt.Sprintf(`{"tipo":%q,"regime_tributario":"SIMPLES_NACIONAL","cnpj":%q,
		"razao_social":"Empresa Teste","email":%q,"municipio_ibge":"3550308"}`, tipo, cnpjCadastro, emailCadastro)
	req := httptest.NewRequest(http.MethodPost, "/"+tipo, strings.NewReader(corpo))
	req.Header.Set("Content-Type", "application/json")
	resp := mustTest(t, app, req) //nolint:bodyclose
	defer func() { _ = resp.Body.Close() }()
	var saida map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&saida); err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, saida, log
}

func exigirLogLimpo(t *testing.T, log string) {
	t.Helper()
	for _, pessoal := range []string{cnpjCadastro, emailCadastro, "Empresa Teste"} {
		if strings.Contains(log, pessoal) {
			t.Errorf("dado pessoal no log: %q em %s", pessoal, log)
		}
	}
}

// A tela mostra o message como veio: o texto diz o que fazer e é o mesmo para MEI,
// ME e EPP. O resto do corpo é contrato com quem integra por API.
func TestCadastro_FalhaExplicaOQueFazer(t *testing.T) {
	quer := map[string]any{
		"error":      "INTERNAL_ERROR",
		"message":    "Não conseguimos concluir seu cadastro agora. Tente de novo em alguns minutos. Se continuar, fale com o suporte.",
		"request_id": "req-teste",
	}
	casos := []struct {
		nome, tipo       string
		errRepo, errCNPJ error
	}{
		{"cadastro", "MEI", auth.ErrSemPlanoTrialMEI, nil},
		{"cadastro", "ME", auth.ErrSemPlanoTrialEmpresa, nil},
		{"cadastro", "EPP", auth.ErrSemPlanoTrialEmpresa, nil},
		{"validacao do CNPJ", "MEI", nil, errors.New("validador fora do ar")},
	}
	for _, caso := range casos {
		t.Run(caso.nome+"/"+caso.tipo, func(t *testing.T) {
			status, corpo, log := pedirCadastro(t, caso.tipo, caso.errRepo, caso.errCNPJ)
			if status != http.StatusInternalServerError {
				t.Errorf("status = %d, quero 500", status)
			}
			if fmt.Sprint(corpo) != fmt.Sprint(quer) {
				t.Errorf("corpo = %v, quero %v", corpo, quer)
			}
			motivo := errors.Join(caso.errRepo, caso.errCNPJ).Error()
			if !strings.Contains(log.String(), motivo) || !strings.Contains(log.String(), "req-teste") {
				t.Errorf("o log não traz o motivo e o request_id: %s", log)
			}
			exigirLogLimpo(t, log.String())
		})
	}
}

func TestCadastro_RepetidoTemOMesmoTexto(t *testing.T) {
	quer := map[string]any{
		"error":      "CONFLICT",
		"message":    "CNPJ ou e-mail já cadastrado. Tente fazer login.",
		"request_id": "req-teste",
	}
	repetido := &pgconn.PgError{Code: "23505"}
	casos := []struct {
		nome, tipo string
		err        error
	}{
		{"banco", "MEI", repetido},
		{"Supabase Auth", "MEI", supabasepkg.ErrUserExists},
		{"banco", "ME", repetido},
		{"banco", "EPP", repetido},
	}
	for _, caso := range casos {
		t.Run(caso.nome+"/"+caso.tipo, func(t *testing.T) {
			status, corpo, log := pedirCadastro(t, caso.tipo, caso.err, nil)
			if status != http.StatusConflict {
				t.Errorf("status = %d, quero 409", status)
			}
			if fmt.Sprint(corpo) != fmt.Sprint(quer) {
				t.Errorf("corpo = %v, quero %v", corpo, quer)
			}
			exigirLogLimpo(t, log.String())
		})
	}
}

// CNPJ fora da base pública não barra o cadastro e vai para o log sem o número.
func TestCadastro_CNPJNaoEncontradoNaoVaiParaOLog(t *testing.T) {
	for _, tipo := range []string{"MEI", "ME", "EPP"} {
		t.Run(tipo, func(t *testing.T) {
			// Sem chave do Supabase, o link de acesso da ME falha antes de sair.
			semChaveDoSupabase(t)
			status, _, log := pedirCadastro(t, tipo, nil, auth.ErrCNPJNotFound)
			if status != http.StatusCreated {
				t.Errorf("status = %d, quero 201", status)
			}
			if !strings.Contains(log.String(), `"level":"warn"`) {
				t.Errorf("o aviso não foi para o log: %s", log)
			}
			exigirLogLimpo(t, log.String())
		})
	}
}

// O Supabase pode repetir o e-mail na recusa do link de acesso: só o status e o
// error_code vão para o log.
func TestRegisterME_FalhaDoLinkDeAcessoSemEmailNoLog(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"code":429,"error_code":"over_email_send_rate_limit","msg":"limite para ` + emailCadastro + `"}`))
	}))
	defer srv.Close()
	semChaveDoSupabase(t)
	t.Setenv("SUPABASE_URL", srv.URL)
	t.Setenv("SUPABASE_SERVICE_ROLE_KEY", "chave-de-teste")

	_, _, log := pedirCadastro(t, "ME", nil, nil)
	prazo := time.Now().Add(5 * time.Second)
	for !strings.Contains(log.String(), "OTP falhou") && time.Now().Before(prazo) {
		time.Sleep(10 * time.Millisecond)
	}
	for _, trecho := range []string{"HTTP 429 over_email_send_rate_limit", `"empresa_id":`, "req-teste"} {
		if !strings.Contains(log.String(), trecho) {
			t.Errorf("o log não traz %q: %s", trecho, log)
		}
	}
	exigirLogLimpo(t, log.String())
}

func semChaveDoSupabase(t *testing.T) {
	t.Helper()
	for _, nome := range []string{"SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_ANON_KEY"} {
		t.Setenv(nome, "")
	}
}
