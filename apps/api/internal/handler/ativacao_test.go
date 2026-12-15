package handler_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/gofiber/fiber/v2"
)

type stubAtivador struct {
	err     error
	codigos []string
}

func (s *stubAtivador) AtivarChave(_ context.Context, codigo string) error {
	s.codigos = append(s.codigos, codigo)
	return s.err
}

func (s *stubAtivador) RenovarCodigoAtivacao(_ context.Context, codigo string, _ func(string, string, string) error) error {
	s.codigos = append(s.codigos, codigo)
	return s.err
}

func TestAtivacao_Respostas(t *testing.T) {
	const ativar, reenviar = "/ativar", "/reenviar"
	casos := []struct {
		nome, rota, corpo string
		erroRepo          error
		querStatus        int
		querErro          string
		querCodigo        string // código que chega ao repositório; vazio = não chega
	}{
		{"ativa", ativar, `{"codigo":" abc "}`, nil, http.StatusOK, "", "abc"},
		{"sem código", ativar, `{}`, nil, http.StatusUnprocessableEntity, "VALIDATION_ERROR", ""},
		{"corpo inválido", ativar, `x`, nil, http.StatusUnprocessableEntity, "VALIDATION_ERROR", ""},
		{"vencido", ativar, `{"codigo":"abc"}`, auth.ErrCodigoExpirado, http.StatusGone, "CODIGO_EXPIRADO", "abc"},
		{"inválido", ativar, `{"codigo":"abc"}`, auth.ErrCodigoInvalido, http.StatusNotFound, "CODIGO_INVALIDO", "abc"},
		{"banco fora", ativar, `{"codigo":"abc"}`, errors.New("detalhe interno"), http.StatusInternalServerError, "INTERNAL_ERROR", "abc"},
		{"reenviar sem código", reenviar, `{}`, nil, http.StatusUnprocessableEntity, "VALIDATION_ERROR", ""},
		{"reenviar sem e-mail configurado", reenviar, `{"codigo":"abc"}`, nil, http.StatusServiceUnavailable, "EMAIL_INDISPONIVEL", ""},
	}
	for _, caso := range casos {
		t.Run(caso.nome, func(t *testing.T) {
			repo := &stubAtivador{err: caso.erroRepo}
			h := handler.NewAtivacaoHandler(repo, nil)
			app := fiber.New()
			app.Post(ativar, h.Ativar)
			app.Post(reenviar, h.Reenviar)

			req := httptest.NewRequest(http.MethodPost, caso.rota, strings.NewReader(caso.corpo))
			req.Header.Set("Content-Type", "application/json")
			resp, err := app.Test(req)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resp.Body.Close() }()
			var corpo struct{ Error, Message string }
			_ = json.NewDecoder(resp.Body).Decode(&corpo)
			if resp.StatusCode != caso.querStatus || corpo.Error != caso.querErro {
				t.Errorf("resposta = %d %q, quero %d %q", resp.StatusCode, corpo.Error, caso.querStatus, caso.querErro)
			}
			if corpo.Message == "" || strings.Contains(corpo.Message, "detalhe interno") {
				t.Errorf("mensagem = %q", corpo.Message)
			}
			if got := strings.Join(repo.codigos, ","); got != caso.querCodigo {
				t.Errorf("código no repositório = %q, quero %q", got, caso.querCodigo)
			}
		})
	}
}
