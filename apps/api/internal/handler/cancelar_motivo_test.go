package handler

// Motivo do cancelamento escolhido no painel (#339).

import (
	"io"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
)

func TestParseMotivoCancelamento(t *testing.T) {
	casos := []struct {
		nome, codigo, descricao string
		quer                    int
		texto                   string
		erro                    bool
	}{
		{"sem motivo mantém o padrão", "", "", 1, motivoCancelamentoPadrao, false},
		{"erro na emissão", "1", "Erro na emissão da nota", 1, "Erro na emissão da nota", false},
		{"serviço não prestado", "2", "Serviço não prestado ao tomador", 2, "Serviço não prestado ao tomador", false},
		{"outros", "9", " Duplicidade de nota ", 9, "Duplicidade de nota", false},
		{"só o código usa o texto padrão", "9", "", 9, motivoCancelamentoPadrao, false},
		{"255 letras acentuadas cabem", "9", strings.Repeat("é", 255), 9, strings.Repeat("é", 255), false},
		{"256 não cabem", "9", strings.Repeat("a", 256), 0, "", true},
		{"14 letras acentuadas são poucas", "9", strings.Repeat("é", 14), 0, "", true},
		{"código fora da tabela", "3", "Duplicidade de nota", 0, "", true},
		{"código não numérico", "x", "Duplicidade de nota", 0, "", true},
	}
	for _, c := range casos {
		t.Run(c.nome, func(t *testing.T) {
			cod, txt, err := parseMotivoCancelamento(c.codigo, c.descricao)
			if (err != nil) != c.erro || cod != c.quer || txt != c.texto {
				t.Fatalf("parseMotivoCancelamento = %d, %q, %v", cod, txt, err)
			}
		})
	}
}

// Motivo inválido é recusado antes de consultar a nota ou falar com a Receita:
// o handler abaixo não tem repositório nem adaptador.
func TestCancelarNota_MotivoInvalido422(t *testing.T) {
	app := fiber.New(fiber.Config{DisableStartupMessage: true})
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("empresa", &auth.Empresa{ID: uuid.New(), Tipo: "ME"})
		return c.Next()
	})
	app.Delete("/v1/nfse/:id", (&NFSeHandler{}).CancelarNota)

	qs := url.Values{"codigo_motivo": {"3"}, "descricao_motivo": {"Duplicidade de nota"}}
	res, err := app.Test(httptest.NewRequest("DELETE", "/v1/nfse/"+uuid.NewString()+"?"+qs.Encode(), nil))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	corpo, _ := io.ReadAll(res.Body)
	if res.StatusCode != fiber.StatusUnprocessableEntity || !strings.Contains(string(corpo), "VALIDATION_ERROR") {
		t.Fatalf("status %d, corpo %s", res.StatusCode, corpo)
	}
}
