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
		"mei@example.com", "MEI Ltda", "12345678000195", "sk_live_abc"); err != nil {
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
		TomadorNome: "Cliente <script>", PrestadorNome: "Oficina & Cia", ChaveAcesso: strings.Repeat("1", 50),
		ValorServico: "59,99", ConsultaURL: "https://www.nfse.gov.br/consultapublica?chaveAcesso=1",
	})
	for _, want := range []string{"Você recebeu uma nota fiscal", "Oficina &amp; Cia", "Cliente &lt;script&gt;", "Chave de Acesso", "R$ 59,99"} {
		if !strings.Contains(h, want) {
			t.Errorf("HTML sem %q", want)
		}
	}
	if strings.Contains(h, "wa.me") {
		t.Error("e-mail do tomador não deve trazer o WhatsApp do suporte do NotaFácil")
	}
}

func TestPagamentoFalhouHTML(t *testing.T) {
	p := email.PagamentoFalhouParams{
		RazaoSocial: "Silva & Filhos <b>", CNPJ: "11111111000101", PlanoNome: "ME Pro", ValorBRL: "149,90",
		PainelURL: "https://site.example.com/billing", VariasEmpresas: true,
	}
	conferir := func(h string, quer, naoQuer []string) {
		t.Helper()
		for _, s := range quer {
			if !strings.Contains(h, s) {
				t.Errorf("HTML sem %q", s)
			}
		}
		for _, s := range naoQuer {
			if strings.Contains(h, s) {
				t.Errorf("HTML não deveria ter %q", s)
			}
		}
	}
	conferir(email.PagamentoFalhouHTML(p), []string{
		"Silva &amp; Filhos &lt;b&gt;", "11.111.111/0001-01", "ME Pro", "R$ 149,90",
		`href="https://site.example.com/billing"`, "mais de uma empresa",
	}, []string{"24 horas", "Filhos <b>"})

	p.PlanoNome, p.VariasEmpresas = "", false
	conferir(email.PagamentoFalhouHTML(p), []string{"R$ 149,90"}, []string{">Plano<", "mais de uma empresa"})
}

// A nota enviada ao tomador sai em nome de qualquer empresa: não leva o selo "MEI"
// e o rodapé tem link com origem, para medir quem chega por ela.
func TestNotaTomadorHTML_MarcaNeutraELinkMedido(t *testing.T) {
	h := email.NotaTomadorHTML(email.NotaTomadorParams{TomadorNome: "Cliente", PrestadorNome: "Oficina Exemplo"})
	if strings.Contains(h, `<span class="s">MEI</span>`) {
		t.Error("e-mail ao tomador não deveria trazer o selo MEI")
	}
	if !strings.Contains(h, "https://www.emitirnotafacil.com.br/me?utm_source=email&amp;utm_medium=nota&amp;utm_campaign=tomador") {
		t.Error("rodapé deveria ter o link medido para /me")
	}
	if !strings.Contains(email.NotaAutorizadaHTML(email.NotaAutorizadaParams{}), `<span class="s">MEI</span>`) {
		t.Error("os demais e-mails não deveriam mudar neste ajuste")
	}
}
