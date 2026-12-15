package email_test

import (
	"context"
	"strings"
	"testing"

	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/email"
	"github.com/rs/zerolog"
)

// TestClientEnabled verifies the Enabled() flag for configured vs. unconfigured clients.
func TestClientEnabled(t *testing.T) {
	configured := email.New("smtp.example.com", "587", "user@example.com", "secret", "Test <test@example.com>")
	if !configured.Enabled() {
		t.Error("expected Enabled()=true when host+user+pass are set")
	}

	noop := email.New("", "587", "", "", "Test <test@example.com>")
	if noop.Enabled() {
		t.Error("expected Enabled()=false when host is empty")
	}
}

// TestServiceEnabled propagates client Enabled() to Service.Enabled().
func TestServiceEnabled(t *testing.T) {
	c := email.New("", "", "", "", "")
	svc := email.NewService(c, zerolog.Nop())
	if svc.Enabled() {
		t.Error("expected Service.Enabled()=false when client has no SMTP host")
	}
}

// TestSendDevNoop verifies that dev-noop mode returns nil error without dialing.
func TestSendDevNoop(t *testing.T) {
	c := email.New("", "587", "", "", "noop <noop@example.com>")
	svc := email.NewService(c, zerolog.Nop())

	// Should succeed silently (no SMTP connection attempted).
	if err := svc.SendBoasVindas(context.Background(),
		"mei@example.com", "MEI Ltda", "12345678000195", "https://example.com/ativar-chave#codigo=abc"); err != nil {
		t.Errorf("dev-noop SendBoasVindas returned error: %v", err)
	}

	if err := svc.SendNotaAutorizada(context.Background(),
		"mei@example.com", "MEI Ltda", "NFS-e-123", "ABC12", "R$ 1,00",
		"https://example.com/pdf", "https://example.com/xml"); err != nil {
		t.Errorf("dev-noop SendNotaAutorizada returned error: %v", err)
	}

	if err := svc.SendNotaRejeitada(context.Background(),
		"mei@example.com", "MEI Ltda", "E0001", "Erro de validação"); err != nil {
		t.Errorf("dev-noop SendNotaRejeitada returned error: %v", err)
	}
}

func TestFormatBRL(t *testing.T) {
	for v, want := range map[float64]string{0: "0,00", 1: "1,00", 59.99: "59,99", 3500: "3.500,00", 1234567.5: "1.234.567,50"} {
		if got := email.FormatBRL(v); got != want {
			t.Errorf("FormatBRL(%v) = %q, quer %q", v, got, want)
		}
	}
}

func TestNotaTomadorHTML_EscapaEDestinaAoTomador(t *testing.T) {
	h := email.NotaTomadorHTML(email.NotaTomadorParams{
		TomadorNome: "Cliente <script>", PrestadorNome: "AQX & Cia", ChaveAcesso: strings.Repeat("1", 50),
		ValorServico: "59,99", ConsultaURL: "https://www.nfse.gov.br/consultapublica?chaveAcesso=1",
	})
	for _, want := range []string{"Você recebeu uma nota fiscal", "AQX &amp; Cia", "Cliente &lt;script&gt;", "Chave de Acesso", "R$ 59,99"} {
		if !strings.Contains(h, want) {
			t.Errorf("HTML sem %q", want)
		}
	}
	if strings.Contains(h, "wa.me") {
		t.Error("e-mail do tomador não deve trazer o WhatsApp do suporte do NotaFácil")
	}
}

// O e-mail de boas-vindas leva o botão de ativação, e não a chave de API.
func TestBoasVindasHTML_BotaoDeAtivacao(t *testing.T) {
	t.Setenv("APP_SITE_URL", "https://site.example/")
	link := email.LinkAtivacaoChave("abc123")
	if link != "https://site.example/ativar-chave#codigo=abc123" {
		t.Fatalf("link = %q", link)
	}
	boasVindas := email.BoasVindasHTML(email.BoasVindasParams{
		RazaoSocial: `<b>MEI</b> "Teste"`, CNPJ: "00000000000191", LinkAtivacao: link,
	})
	for nome, corpo := range map[string]string{
		"boas-vindas": boasVindas,
		"novo link":   email.AtivacaoChaveHTML(`<b>MEI</b> "Teste"`, link),
	} {
		for _, quer := range []string{
			`href="` + link + `"`, "Ativar chave de API", "Se não foi você", "&lt;b&gt;MEI&lt;/b&gt;",
		} {
			if !strings.Contains(corpo, quer) {
				t.Errorf("%s: falta %q", nome, quer)
			}
		}
		if strings.Contains(corpo, "sk_live_") || strings.Contains(corpo, "<b>MEI</b>") {
			t.Errorf("%s: traz a chave ou a razão social sem escapar", nome)
		}
	}
	if !strings.Contains(boasVindas, "https://site.example/login") {
		t.Error("boas-vindas: falta o link para entrar na conta")
	}
}
