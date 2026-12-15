package cert

import (
	"crypto"
	"crypto/x509"
	"encoding/asn1"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	// Use software.sslmate.com/src/go-pkcs12 instead of golang.org/x/crypto/pkcs12:
	// the official x/crypto package only accepts PFX files with exactly two
	// "safe bags" (cert + key), which rejects most Brazilian ICP-Brasil A1
	// certificates (Certisign, Serasa, SOLUTI, etc.) because they bundle the
	// intermediate + root CA chain = 3+ bags. The sslmate fork is the de-facto
	// permissive parser used in production for real-world certificates.
	pkcs12 "software.sslmate.com/src/go-pkcs12"
)

// A1 são os dados do titular lidos do arquivo PFX.
type A1 struct {
	CNPJ      string // 14 posições sem pontuação; vazio quando o certificado não traz CNPJ
	ValidoAte time.Time
}

// Vencido diz se a validade já passou. No último dia, até a hora do vencimento, ainda vale.
func (a A1) Vencido(agora time.Time) bool { return agora.After(a.ValidoAte) }

// ErrChaveSemCertificado indica que a chave privada do arquivo não é a de nenhum dos
// certificados dele: a assinatura feita com esse par não seria válida.
var ErrChaveSemCertificado = errors.New("a chave privada não corresponde a nenhum certificado do arquivo")

// ErrMaisDeUmCertificado indica que certificados diferentes do arquivo têm a mesma chave,
// como numa reemissão que a manteve: não dá para saber qual é o do titular.
var ErrMaisDeUmCertificado = errors.New("mais de um certificado do arquivo corresponde à chave privada")

// LerA1 abre o PFX em memória e devolve o CNPJ e a validade do certificado do titular.
// A chave privada não sai daqui.
func LerA1(pfx []byte, senha string) (A1, error) {
	_, certs, err := abrirPFX(pfx, senha)
	if err != nil {
		return A1{}, err
	}
	return A1{CNPJ: cnpjDoTitular(certs[0]), ValidoAte: certs[0].NotAfter}, nil
}

// abrirPFX devolve a chave privada e os certificados do arquivo, o do titular na frente.
// A biblioteca supõe que ele é o primeiro, mas alguns arquivos trazem a cadeia antes.
// A chave tem de corresponder a um só certificado: nenhum dá ErrChaveSemCertificado, e
// dois diferentes dão ErrMaisDeUmCertificado. Cópias do mesmo certificado são aceitas.
func abrirPFX(pfx []byte, senha string) (chave any, certs []*x509.Certificate, err error) {
	chave, primeiro, demais, err := pkcs12.DecodeChain(pfx, senha)
	if err != nil {
		return nil, nil, fmt.Errorf("decode PKCS12: %w", err)
	}
	certs = append([]*x509.Certificate{primeiro}, demais...)
	privada, ok := chave.(crypto.Signer)
	if !ok {
		return nil, nil, ErrChaveSemCertificado
	}
	publica, ok := privada.Public().(interface{ Equal(crypto.PublicKey) bool })
	if !ok {
		return nil, nil, ErrChaveSemCertificado
	}
	i := slices.IndexFunc(certs, func(c *x509.Certificate) bool { return publica.Equal(c.PublicKey) })
	if i < 0 {
		return nil, nil, ErrChaveSemCertificado
	}
	titular := certs[i]
	for _, c := range certs[i+1:] {
		if publica.Equal(c.PublicKey) && !c.Equal(titular) {
			return nil, nil, ErrMaisDeUmCertificado
		}
	}
	return chave, slices.Insert(slices.Delete(certs, i, i+1), 0, titular), nil
}

// MesmaEmpresa diz se os dois CNPJs têm a mesma raiz (8 primeiras posições): a NFS-e
// aceita a assinatura de qualquer estabelecimento do contribuinte (Resolução CGNFS-e
// 33/2023, art. 2º, § 1º, I), então o certificado da matriz serve à filial e vice-versa.
func MesmaEmpresa(a, b string) bool {
	a, b = normalizarCNPJ(a), normalizarCNPJ(b)
	return a != "" && b != "" && a[:8] == b[:8]
}

var (
	oidSubjectAltName = asn1.ObjectIdentifier{2, 5, 29, 17}
	// oidCNPJ é o campo otherName com o CNPJ do titular (DOC-ICP-04, 7.1.2.3).
	oidCNPJ = asn1.ObjectIdentifier{2, 16, 76, 1, 3, 3}
)

// cnpjDoTitular lê o CNPJ do otherName 2.16.76.1.3.3, o campo da ICP-Brasil
// para isso. Sem ele, usa o nome do titular, que no e-CNPJ é "NOME EMPRESARIAL:CNPJ".
func cnpjDoTitular(c *x509.Certificate) string {
	for _, ext := range c.Extensions {
		if !ext.Id.Equal(oidSubjectAltName) {
			continue
		}
		var nomes asn1.RawValue
		if _, err := asn1.Unmarshal(ext.Value, &nomes); err != nil {
			break
		}
		for resto := nomes.Bytes; len(resto) > 0; {
			var nome asn1.RawValue
			var err error
			if resto, err = asn1.Unmarshal(resto, &nome); err != nil {
				break
			}
			if cnpj := cnpjDoOtherName(nome); cnpj != "" {
				return cnpj
			}
		}
	}
	nome := c.Subject.CommonName
	if i := strings.LastIndex(nome, ":"); i >= 0 {
		return normalizarCNPJ(nome[i+1:])
	}
	return ""
}

func cnpjDoOtherName(nome asn1.RawValue) string {
	if nome.Class != asn1.ClassContextSpecific || nome.Tag != 0 {
		return ""
	}
	var oid asn1.ObjectIdentifier
	resto, err := asn1.Unmarshal(nome.Bytes, &oid)
	if err != nil || !oid.Equal(oidCNPJ) {
		return ""
	}
	// O valor vem dentro de [0] EXPLICIT, como OCTET STRING ou PRINTABLE STRING.
	var envelope, valor asn1.RawValue
	if _, err := asn1.Unmarshal(resto, &envelope); err != nil {
		return ""
	}
	if _, err := asn1.Unmarshal(envelope.Bytes, &valor); err != nil {
		return ""
	}
	return normalizarCNPJ(string(valor.Bytes))
}

// normalizarCNPJ tira a pontuação e aceita letras (CNPJ alfanumérico). Devolve "" se
// não sobram 14 posições ou se vieram só zeros, que é como a ICP-Brasil marca o
// número não informado.
func normalizarCNPJ(s string) string {
	s = strings.Map(func(r rune) rune {
		if (r >= '0' && r <= '9') || (r >= 'A' && r <= 'Z') {
			return r
		}
		return -1
	}, strings.ToUpper(s))
	if len(s) != 14 || strings.Trim(s, "0") == "" {
		return ""
	}
	return s
}
