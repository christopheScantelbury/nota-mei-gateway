package supabase

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// O erro vai para o log: do corpo da resposta, só o error_code pode passar.
func TestAuthAdmin_ErroNaoRepeteOCorpoDaResposta(t *testing.T) {
	const email = "pessoa@example.com"
	casos := map[string]struct{ corpo, quer string }{
		"error_code e mensagem": {`{"error_code":"unexpected_failure","msg":"falha com ` + email + `"}`, "HTTP 500 unexpected_failure"},
		"error_code estranho":   {`{"error_code":"` + email + `"}`, "HTTP 500"},
		"corpo que nao e JSON":  {"falha com " + email, "HTTP 500"},
	}
	for nome, caso := range casos {
		t.Run(nome, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(caso.corpo))
			}))
			defer srv.Close()
			c := NewAuthAdminClient(srv.URL, "chave-de-teste", time.Second)

			_, errCriar := c.CreateUser(context.Background(), CreateUserParams{Email: email})
			for acao, err := range map[string]error{"criar": errCriar, "apagar": c.DeleteUser(context.Background(), uuid.New())} {
				if err == nil || !strings.HasSuffix(err.Error(), caso.quer) || strings.Contains(err.Error(), email) {
					t.Errorf("%s: erro = %v, quero terminar em %q e sem o e-mail", acao, err, caso.quer)
				}
			}
		})
	}
}
