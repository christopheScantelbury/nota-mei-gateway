package email

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/textproto"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
)

// O erro de envio vai para o log e para email_outbox.ultimo_erro. Ele traz só
// caminho, etapa, status e código: o texto devolvido pelo provedor fica de fora,
// porque pode repetir o endereço do destinatário.

var (
	codigoProvedorRE = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,49}$`)
	codigoSMTPRE     = regexp.MustCompile(`^\d{3}( \d\.\d{1,3}\.\d{1,3})?$`)
	codigoAmpliadoRE = regexp.MustCompile(`^\d\.\d{1,3}\.\d{1,3}\b`)
	etapaRE          = regexp.MustCompile(`^[\p{L} ()]{1,20}$`)
)

// erroHTTP resume uma resposta de erro da API do Brevo ({"code","message"}) ou
// do relay ({"error","etapa","codigo"}).
func erroHTTP(status int, corpo []byte) error {
	var r struct {
		Code   string `json:"code"`
		Error  string `json:"error"`
		Etapa  string `json:"etapa"`
		Codigo string `json:"codigo"`
	}
	_ = json.Unmarshal(corpo, &r) // corpo que não é JSON: fica só o status

	partes := []string{fmt.Sprintf("HTTP %d", status)}
	for _, cod := range []string{r.Code, r.Error} {
		if codigoProvedorRE.MatchString(cod) {
			partes = append(partes, cod)
		}
	}
	if etapaRE.MatchString(r.Etapa) {
		partes = append(partes, r.Etapa)
	}
	if codigoSMTPRE.MatchString(r.Codigo) || codigoProvedorRE.MatchString(r.Codigo) {
		partes = append(partes, r.Codigo)
	}
	// O Brevo usa o mesmo código para chave inválida e IP bloqueado, e a solução
	// é diferente.
	if strings.Contains(string(corpo), "unrecognised IP address") {
		partes = append(partes, "(IP não autorizado no provedor)")
	}
	return errors.New(strings.Join(partes, " "))
}

// erroTransporte resume uma falha de rede, TLS ou SMTP. Um erro desconhecido
// vira um texto fixo: o pacote net/http, por exemplo, cita a resposta recebida.
func erroTransporte(err error) error {
	var (
		smtpErr *textproto.Error
		protoco textproto.ProtocolError
		certErr *tls.CertificateVerificationError
		dnsErr  *net.DNSError
		opErr   *net.OpError
		netErr  net.Error
	)
	switch {
	case errors.As(err, &smtpErr):
		if amp := codigoAmpliadoRE.FindString(smtpErr.Msg); amp != "" {
			return fmt.Errorf("SMTP %d %s", smtpErr.Code, amp)
		}
		return fmt.Errorf("SMTP %d", smtpErr.Code)
	case errors.As(err, &protoco):
		return errors.New("resposta fora do protocolo")
	case errors.Is(err, context.Canceled):
		return falha{"envio cancelado", context.Canceled}
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		return falha{"tempo esgotado", context.DeadlineExceeded}
	case errors.As(err, &certErr):
		return errors.New("certificado TLS inválido")
	case errors.As(err, &dnsErr):
		return errors.New("servidor não encontrado no DNS")
	case errors.As(err, &opErr):
		return errors.New(opErr.Error())
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return errors.New("conexão encerrada pelo servidor")
	default:
		return errors.New("falha de comunicação")
	}
}

// erroBanco resume uma falha da fila no banco: do Postgres fica só o SQLSTATE,
// porque a mensagem pode citar o conteúdo da linha.
func erroBanco(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return errors.New("SQLSTATE " + pgErr.Code)
	}
	return erroTransporte(err)
}

// ErroBanco resume uma falha do banco para o log, do mesmo jeito que a fila.
func ErroBanco(err error) error { return erroBanco(err) }

// falha troca o texto de um erro e mantém a causa para errors.Is.
type falha struct {
	texto string
	causa error
}

func (f falha) Error() string { return f.texto }
func (f falha) Unwrap() error { return f.causa }
