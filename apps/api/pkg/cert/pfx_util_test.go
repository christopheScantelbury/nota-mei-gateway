package cert

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"math/big"
	"testing"
	"time"

	pkcs12 "software.sslmate.com/src/go-pkcs12"
)

// outroNome monta um otherName do subjectAltName; tag é o tipo ASN.1 do valor.
func outroNome(t *testing.T, oid asn1.ObjectIdentifier, tag int, valor string) []byte {
	t.Helper()
	id, err := asn1.Marshal(oid)
	if err != nil {
		t.Fatal(err)
	}
	texto, err := asn1.Marshal(asn1.RawValue{Tag: tag, Bytes: []byte(valor)})
	if err != nil {
		t.Fatal(err)
	}
	envelope, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassContextSpecific, IsCompound: true, Bytes: texto})
	if err != nil {
		t.Fatal(err)
	}
	nome, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassContextSpecific, IsCompound: true, Bytes: append(id, envelope...)})
	if err != nil {
		t.Fatal(err)
	}
	return nome
}

func TestLerA1(t *testing.T) {
	oidResponsavel := asn1.ObjectIdentifier{2, 16, 76, 1, 3, 2}
	octeto := func(valor string) []byte { return outroNome(t, oidCNPJ, asn1.TagOctetString, valor) }
	email := []byte{0x81, 3, 'a', '@', 'b'} // rfc822Name

	casos := []struct {
		caso  string
		cn    string
		nomes [][]byte
		quer  string
	}{
		{"octet string", "TESTE", [][]byte{octeto("11222333000181")}, "11222333000181"},
		{"printable string", "TESTE", [][]byte{outroNome(t, oidCNPJ, asn1.TagPrintableString, "11222333000181")}, "11222333000181"},
		{"depois de outros campos", "TESTE", [][]byte{email, outroNome(t, oidResponsavel, asn1.TagOctetString, "FULANO"), octeto("11222333000181")}, "11222333000181"},
		{"alfanumérico", "TESTE", [][]byte{octeto("12ABC34501DE35")}, "12ABC34501DE35"},
		{"o campo vale mais que o nome", "TESTE:99888777000166", [][]byte{octeto("11222333000181")}, "11222333000181"},
		{"sem o campo, vale o nome", "TESTE:11222333000181", nil, "11222333000181"},
		{"nome com dois-pontos", "TESTE: FILIAL:11222333000181", nil, "11222333000181"},
		{"nome de 14 letras, sem número", "EMPRESADETESTE", nil, ""},
		{"campo zerado", "TESTE", [][]byte{octeto("00000000000000")}, ""},
		{"certificado de pessoa física", "FULANO:12345678909", [][]byte{email}, ""},
		{"nada a ler", "TESTE", nil, ""},
	}
	chave, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	validade := time.Now().Add(48 * time.Hour).UTC().Truncate(time.Second)
	for _, c := range casos {
		t.Run(c.caso, func(t *testing.T) {
			modelo := &x509.Certificate{
				SerialNumber: big.NewInt(1),
				Subject:      pkix.Name{CommonName: c.cn},
				NotBefore:    time.Now().Add(-time.Hour),
				NotAfter:     validade,
			}
			if c.nomes != nil {
				var corpo []byte
				for _, n := range c.nomes {
					corpo = append(corpo, n...)
				}
				valor, err := asn1.Marshal(asn1.RawValue{Tag: asn1.TagSequence, IsCompound: true, Bytes: corpo})
				if err != nil {
					t.Fatal(err)
				}
				modelo.ExtraExtensions = []pkix.Extension{{Id: oidSubjectAltName, Value: valor}}
			}
			der, err := x509.CreateCertificate(rand.Reader, modelo, modelo, &chave.PublicKey, chave)
			if err != nil {
				t.Fatal(err)
			}
			titular, err := x509.ParseCertificate(der)
			if err != nil {
				t.Fatal(err)
			}
			pfx, err := pkcs12.Modern.Encode(chave, titular, nil, "s3nha")
			if err != nil {
				t.Fatal(err)
			}

			lido, err := LerA1(pfx, "s3nha")
			if err != nil {
				t.Fatal(err)
			}
			if lido.CNPJ != c.quer {
				t.Errorf("CNPJ = %q, quero %q", lido.CNPJ, c.quer)
			}
			if !lido.ValidoAte.Equal(validade) {
				t.Errorf("validade = %v, quero %v", lido.ValidoAte, validade)
			}
			if _, err := LerA1(pfx, "errada"); err == nil {
				t.Error("senha errada foi aceita")
			}
		})
	}
}

// parDeTeste gera uma chave RSA e o certificado dela.
func parDeTeste(t *testing.T, cn string) (*rsa.PrivateKey, *x509.Certificate) {
	t.Helper()
	chave, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	modelo := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, modelo, modelo, &chave.PublicKey, chave)
	if err != nil {
		t.Fatal(err)
	}
	c, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return chave, c
}

// Alguns arquivos trazem a cadeia antes do certificado do titular.
func TestLerA1_CadeiaAntesDoTitular(t *testing.T) {
	_, ac := parDeTeste(t, "AC DE TESTE")
	chave, titular := parDeTeste(t, "TESTE:11222333000181")
	pfx, err := pkcs12.Modern.Encode(chave, ac, []*x509.Certificate{titular}, "s3nha")
	if err != nil {
		t.Fatal(err)
	}
	lido, err := LerA1(pfx, "s3nha")
	if err != nil || lido.CNPJ != "11222333000181" {
		t.Errorf("LerA1 = %+v, %v; quero o CNPJ do titular", lido, err)
	}

	p, err := NewDBProvider(&fakeDB{rows: map[string][]byte{}}, testKey(t))
	if err != nil {
		t.Fatal(err)
	}
	ref, err := p.StoreCert(context.Background(), "x", pfx, "s3nha")
	if err != nil {
		t.Fatal(err)
	}
	guardado, err := p.GetCert(context.Background(), ref)
	if err != nil {
		t.Fatalf("o certificado guardado não abre: %v", err)
	}
	if !bytes.Equal(guardado.Certificate[0], titular.Raw) {
		t.Error("o primeiro certificado guardado não é o do titular")
	}
}

// Sem um certificado que corresponda à chave, o arquivo é recusado na leitura e ao guardar.
func TestLerA1_ChaveSemCertificado(t *testing.T) {
	_, titular := parDeTeste(t, "TESTE:11222333000181")
	_, ac := parDeTeste(t, "AC DE TESTE")
	outra, _ := parDeTeste(t, "TESTE:11222333000181")
	semAssinatura, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	for caso, c := range map[string]struct {
		chave  any
		cadeia []*x509.Certificate
	}{
		"chave de outro certificado":             {outra, nil},
		"chave de outro certificado, com cadeia": {outra, []*x509.Certificate{ac}},
		"chave que não assina":                   {semAssinatura, nil},
	} {
		t.Run(caso, func(t *testing.T) {
			pfx, err := pkcs12.Modern.Encode(c.chave, titular, c.cadeia, "s3nha")
			if err != nil {
				t.Fatal(err)
			}
			if lido, err := LerA1(pfx, "s3nha"); !errors.Is(err, ErrChaveSemCertificado) {
				t.Errorf("LerA1 = %+v, %v; quero ErrChaveSemCertificado", lido, err)
			}
			db := &fakeDB{rows: map[string][]byte{}}
			p, err := NewDBProvider(db, testKey(t))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := p.StoreCert(context.Background(), "x", pfx, "s3nha"); !errors.Is(err, ErrChaveSemCertificado) {
				t.Errorf("StoreCert = %v, quero ErrChaveSemCertificado", err)
			}
			if len(db.rows) != 0 {
				t.Errorf("%d certificado(s) guardado(s), quero nenhum", len(db.rows))
			}
		})
	}
}

// Dois certificados diferentes com a mesma chave: não dá para saber qual é o do titular,
// e o arquivo é recusado na leitura e ao guardar. Uma cópia do mesmo certificado não conta.
// Uma renovação pode manter a chave e o arquivo trazer o certificado antigo e o novo.
func TestLerA1_MaisDeUmCertificadoDaChave(t *testing.T) {
	chaveAC, ac := parDeTeste(t, "AC DE TESTE")
	chave, _ := parDeTeste(t, "TESTE:11222333000181")
	agora, serie := time.Now(), int64(1)
	certDe := func(validade time.Duration) *x509.Certificate {
		t.Helper()
		serie++
		modelo := &x509.Certificate{SerialNumber: big.NewInt(serie), Subject: pkix.Name{CommonName: "TESTE:11222333000181"},
			NotBefore: agora.Add(-72 * time.Hour), NotAfter: agora.Add(validade)}
		der, err := x509.CreateCertificate(rand.Reader, modelo, ac, &chave.PublicKey, chaveAC)
		if err != nil {
			t.Fatal(err)
		}
		c, err := x509.ParseCertificate(der)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	novo, mesmaValidade := certDe(48*time.Hour), certDe(48*time.Hour)
	vencido, vencidoAntes := certDe(-24*time.Hour), certDe(-48*time.Hour)
	for _, c := range []struct {
		caso  string
		certs []*x509.Certificate
		quer  *x509.Certificate
	}{
		{"vencido e novo", []*x509.Certificate{vencido, ac, novo}, novo},
		{"novo e vencido", []*x509.Certificate{novo, ac, vencido}, novo},
		{"o mesmo repetido", []*x509.Certificate{novo, ac, novo}, novo},
		{"mesma validade", []*x509.Certificate{novo, ac, mesmaValidade}, novo},
		{"dois vencidos", []*x509.Certificate{vencidoAntes, ac, vencido}, vencido},
	} {
		t.Run(c.caso, func(t *testing.T) {
			pfx, err := pkcs12.Modern.Encode(chave, c.certs[0], c.certs[1:], "s3nha")
			if err != nil {
				t.Fatal(err)
			}
			lido, err := LerA1(pfx, "s3nha")
			if err != nil || !lido.ValidoAte.Equal(c.quer.NotAfter) {
				t.Errorf("LerA1 = %+v, %v; quero validade %v", lido, err, c.quer.NotAfter)
			}
			p, err := NewDBProvider(&fakeDB{rows: map[string][]byte{}}, testKey(t))
			if err != nil {
				t.Fatal(err)
			}
			ref, err := p.StoreCert(context.Background(), "x", pfx, "s3nha")
			if err != nil {
				t.Fatal(err)
			}
			par, err := p.GetCert(context.Background(), ref)
			if err != nil {
				t.Fatal(err)
			}
			if len(par.Certificate) != 2 || !bytes.Equal(par.Certificate[0], c.quer.Raw) || !bytes.Equal(par.Certificate[1], ac.Raw) {
				t.Errorf("%d certificado(s) guardado(s), quero o do titular e a cadeia", len(par.Certificate))
			}
		})
	}
}

func TestA1_Vencido(t *testing.T) {
	a1 := A1{ValidoAte: time.Date(2026, 12, 15, 23, 59, 59, 0, horaDeTeste)}
	for _, c := range []struct {
		caso  string
		agora time.Time
		quer  bool
	}{
		{"na véspera", time.Date(2026, 12, 14, 12, 0, 0, 0, horaDeTeste), false},
		{"no começo do último dia", time.Date(2026, 12, 15, 0, 0, 0, 0, horaDeTeste), false},
		{"no último segundo", a1.ValidoAte, false},
		{"no dia seguinte", time.Date(2026, 12, 16, 0, 0, 0, 0, horaDeTeste), true},
	} {
		if got := a1.Vencido(c.agora); got != c.quer {
			t.Errorf("%s: Vencido = %v, quero %v", c.caso, got, c.quer)
		}
	}
}

var horaDeTeste = time.FixedZone("BRT", -3*60*60)

func TestMesmaEmpresa(t *testing.T) {
	casos := []struct {
		caso, a, b string
		quer       bool
	}{
		{"mesmo CNPJ", "11222333000181", "11.222.333/0001-81", true},
		{"matriz e filial", "11222333000181", "11222333000262", true},
		{"outra empresa", "11222333000181", "99888777000166", false},
		{"alfanumérico", "12abc34501de35", "12ABC345000199", true},
		{"sem CNPJ", "", "", false},
		{"CPF", "12345678909", "12345678000195", false},
	}
	for _, c := range casos {
		if got := MesmaEmpresa(c.a, c.b); got != c.quer {
			t.Errorf("%s: MesmaEmpresa(%q, %q) = %v, quero %v", c.caso, c.a, c.b, got, c.quer)
		}
	}
}
