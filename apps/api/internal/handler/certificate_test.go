package handler_test

import (
	"bytes"
	"context"
	"mime/multipart"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
)

// semCofre e semBanco falham o teste se o pedido recusado chegar a gravar algo.
type semCofre struct{ t *testing.T }

func (s semCofre) StoreCert(context.Context, string, []byte, string) (string, error) {
	s.t.Error("o certificado foi guardado")
	return "", nil
}

type semBanco struct{ t *testing.T }

func (s semBanco) SalvarCertificado(context.Context, uuid.UUID, string, time.Time, bool) ([]string, error) {
	s.t.Error("a conta foi alterada")
	return nil, nil
}

func TestCertificateHandler_MissingPassword(t *testing.T) {
	app := fiber.New()
	certH := handler.NewCertificateHandler(semCofre{t}, semBanco{t})

	app.Post("/v1/auth/certificate", func(c *fiber.Ctx) error {
		// Inject a fake MEI into context (bypass real auth middleware).
		c.Locals("mei", &auth.MEI{ID: uuid.New()})
		return certH.Renew(c)
	})

	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	fw, _ := w.CreateFormFile("certificado", "cert.pfx")
	_, _ = fw.Write([]byte("data"))
	_ = w.Close()

	req := httptest.NewRequest("POST", "/v1/auth/certificate", &buf)
	req.Header.Set("Content-Type", w.FormDataContentType())

	resp, err := app.Test(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close() //nolint:errcheck
	if resp.StatusCode != fiber.StatusUnprocessableEntity {
		t.Fatalf("expected 422, got %d", resp.StatusCode)
	}
}

func TestCertificateHandler_MissingFile(t *testing.T) {
	app := fiber.New()
	certH := handler.NewCertificateHandler(semCofre{t}, semBanco{t})

	app.Post("/v1/auth/certificate", func(c *fiber.Ctx) error {
		c.Locals("mei", &auth.MEI{ID: uuid.New()})
		return certH.Renew(c)
	})

	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	_ = w.WriteField("senha_certificado", "secret")
	_ = w.Close()

	req := httptest.NewRequest("POST", "/v1/auth/certificate", &buf)
	req.Header.Set("Content-Type", w.FormDataContentType())

	resp, err := app.Test(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close() //nolint:errcheck
	if resp.StatusCode != fiber.StatusUnprocessableEntity {
		t.Fatalf("expected 422, got %d", resp.StatusCode)
	}
}
