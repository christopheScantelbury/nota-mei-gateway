package handler_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"math/big"
	"mime/multipart"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/handler"
	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
	pkcs12 "software.sslmate.com/src/go-pkcs12"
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

// cofreQueRecusa devolve, ao guardar, o erro de quem não conseguiu abrir o arquivo.
type cofreQueRecusa struct{}

func (cofreQueRecusa) StoreCert(context.Context, string, []byte, string) (string, error) {
	return "", errors.New("parse PFX: decode PKCS12: pkcs12: decryption password incorrect")
}

// Arquivo que não abre: a resposta explica o que conferir, e o erro técnico fica só no
// log, sem a senha.
func TestCertificateHandler_ArquivoQueNaoAbre(t *testing.T) {
	chave, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	modelo := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "TESTE:11222333000181"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, modelo, modelo, &chave.PublicKey, chave)
	if err != nil {
		t.Fatal(err)
	}
	folha, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pfx, err := pkcs12.Modern.Encode(chave, folha, nil, "senha-certa")
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		caso  string
		pfx   []byte
		senha string
		h     *handler.CertificateHandler
	}{
		{"senha errada", pfx, "senha-trocada", handler.NewCertificateHandler(semCofre{t}, semBanco{t})},
		{"arquivo de outro tipo", []byte("data"), "senha-trocada", handler.NewCertificateHandler(semCofre{t}, semBanco{t})},
		{"recusa ao guardar", pfx, "senha-certa", handler.NewCertificateHandler(cofreQueRecusa{}, semBanco{t})},
	} {
		t.Run(c.caso, func(t *testing.T) {
			var registro bytes.Buffer
			logger := zerolog.New(&registro)
			app := fiber.New()
			app.Post("/v1/auth/certificate", func(ctx *fiber.Ctx) error {
				ctx.SetUserContext(logger.WithContext(ctx.UserContext()))
				ctx.Locals("mei", &auth.MEI{ID: uuid.New(), CNPJ: "11222333000181"})
				return c.h.Renew(ctx)
			})

			var buf bytes.Buffer
			w := multipart.NewWriter(&buf)
			_ = w.WriteField("senha_certificado", c.senha)
			fw, _ := w.CreateFormFile("certificado", "cert.pfx")
			_, _ = fw.Write(c.pfx)
			_ = w.Close()
			req := httptest.NewRequest("POST", "/v1/auth/certificate", &buf)
			req.Header.Set("Content-Type", w.FormDataContentType())
			resp, err := app.Test(req, -1)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close() //nolint:errcheck
			var corpo map[string]any
			if err := json.NewDecoder(resp.Body).Decode(&corpo); err != nil {
				t.Fatal(err)
			}
			const quer = "Certificado inválido ou senha incorreta. Confira a senha e se o arquivo é o e-CNPJ A1 (.pfx) com a chave privada"
			if resp.StatusCode != fiber.StatusUnprocessableEntity || corpo["error"] != "INVALID_CERTIFICATE" || corpo["message"] != quer {
				t.Errorf("resposta = %d %v, quero 422 INVALID_CERTIFICATE %q", resp.StatusCode, corpo, quer)
			}
			if l := registro.String(); !strings.Contains(l, "decode PKCS12") || strings.Contains(l, c.senha) {
				t.Errorf("log = %q, quero o erro técnico sem a senha", l)
			}
		})
	}
}
