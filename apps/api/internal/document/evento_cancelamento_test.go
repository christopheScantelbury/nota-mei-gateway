package document

import (
	"strings"
	"testing"
)

// O motivo escolhido no painel vai no evento enviado à Receita (#339).
func TestBuildCancelamentoEvent_Motivo(t *testing.T) {
	params := CancelamentoParams{
		ChaveAcesso:     strings.Repeat("1", 50),
		CNPJPrestador:   "12345678000190",
		CodigoJustif:    CMotivoCancNaoPrestado,
		DescricaoMotivo: "Serviço não prestado ao tomador",
	}
	out, err := BuildCancelamentoEvent(params)
	if err != nil {
		t.Fatal(err)
	}
	for _, quer := range []string{"<cMotivo>2</cMotivo>", "<xMotivo>Serviço não prestado ao tomador</xMotivo>"} {
		if !strings.Contains(string(out), quer) {
			t.Errorf("evento sem %s:\n%s", quer, out)
		}
	}

	// O limite é em caracteres: 14 letras acentuadas passam de 15 bytes.
	params.DescricaoMotivo = strings.Repeat("é", 14)
	if _, err := BuildCancelamentoEvent(params); err == nil {
		t.Error("14 caracteres deveriam ser recusados")
	}
	params.DescricaoMotivo = strings.Repeat("é", 255)
	if _, err := BuildCancelamentoEvent(params); err != nil {
		t.Errorf("255 caracteres deveriam passar: %v", err)
	}
}
