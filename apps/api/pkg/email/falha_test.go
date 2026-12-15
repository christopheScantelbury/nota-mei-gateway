package email

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/rs/zerolog"
)

const destinoTeste = "fulana.teste@exemplo.com.br"

// provedorHTTP simula um provedor que devolve o destinatário no corpo do erro.
func provedorHTTP(t *testing.T, status int, corpo string) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, corpo)
	}))
	t.Cleanup(s.Close)
	return s
}

// provedorSMTP simula um servidor com STARTTLS que responde `rcpt` ao RCPT TO.
func provedorSMTP(t *testing.T, rcpt string) (addr string, raiz *x509.CertPool) {
	t.Helper()
	return provedorSMTPQueCai(t, rcpt, "", nil)
}

// provedorSMTPQueCai fecha a conexão sem responder à etapa dada: "DATA" (não aceita a
// mensagem) ou "QUIT" (a mensagem já foi aceita). Conta as mensagens recebidas inteiras.
func provedorSMTPQueCai(t *testing.T, rcpt, etapa string, recebidas *atomic.Int32) (addr string, raiz *x509.CertPool) {
	t.Helper()
	web := httptest.NewTLSServer(nil)
	cert := web.TLS.Certificates[0]
	raiz = x509.NewCertPool()
	raiz.AddCert(web.Certificate())
	web.Close()

	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go atenderSMTP(conn, cert, rcpt, etapa, recebidas)
		}
	}()
	return ln.Addr().String(), raiz
}

func atenderSMTP(conn net.Conn, cert tls.Certificate, rcpt, cai string, recebidas *atomic.Int32) {
	defer func() { _ = conn.Close() }()
	diz := func(s string) { _, _ = fmt.Fprintf(conn, "%s\r\n", s) }
	r := bufio.NewReader(conn)
	seguro := false
	diz("220 teste")
	for {
		linha, err := r.ReadString('\n')
		if err != nil {
			return
		}
		cmd := strings.ToUpper(strings.TrimSpace(linha))
		switch {
		case strings.HasPrefix(cmd, "EHLO") && !seguro:
			diz("250-teste")
			diz("250 STARTTLS")
		case strings.HasPrefix(cmd, "EHLO"):
			diz("250-teste")
			diz("250 AUTH PLAIN")
		case cmd == "STARTTLS":
			diz("220 ok")
			conn = tls.Server(conn, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
			r, seguro = bufio.NewReader(conn), true
		case strings.HasPrefix(cmd, "AUTH"):
			diz("235 ok")
		case strings.HasPrefix(cmd, "RCPT"):
			diz(rcpt)
		case cmd == "DATA":
			diz("354 ok")
			for {
				l, err := r.ReadString('\n')
				if err != nil || strings.TrimSpace(l) == "." {
					break
				}
			}
			if recebidas != nil {
				recebidas.Add(1)
			}
			if cai == "DATA" {
				return
			}
			diz("250 ok")
		case cmd == "QUIT" && cai == "QUIT":
			return
		case cmd == "QUIT":
			diz("221 ok")
			return
		default:
			diz("250 ok")
		}
	}
}

func comSMTP(c *Client, addr string, raiz *x509.CertPool) *Client {
	c.smtpHost, c.smtpPort, c.smtpUser, c.smtpPass = "127.0.0.1", "2525", "user", "xsmtpsib-x"
	c.tlsRaiz = raiz
	c.dial = func(ctx context.Context, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "tcp", addr)
	}
	return c
}

func semDestino(t *testing.T, onde, texto string) {
	t.Helper()
	for _, proibido := range []string{"fulana", "exemplo.com.br", "@", "%40", "corpo-do-provedor"} {
		if strings.Contains(texto, proibido) {
			t.Errorf("%s traz %q: %s", onde, proibido, texto)
		}
	}
}

func contem(t *testing.T, onde, texto string, partes ...string) {
	t.Helper()
	for _, p := range partes {
		if !strings.Contains(texto, p) {
			t.Errorf("%s sem %q: %s", onde, p, texto)
		}
	}
}

var corpoAPI = `{"code":"invalid_parameter","message":"corpo-do-provedor: ` + destinoTeste + ` is not valid"}`

// Os três caminhos falham: log e ultimo_erro trazem tipo, caminho, status e
// código, e nada do texto devolvido pelos provedores.
func TestFalha_TresCaminhosSoComCodigos(t *testing.T) {
	api := provedorHTTP(t, http.StatusBadRequest, corpoAPI)
	relay := provedorHTTP(t, http.StatusBadGateway,
		`{"error":"SMTP_FALHOU","etapa":"RCPT TO","codigo":"550 5.1.1","message":"corpo-do-provedor `+destinoTeste+`"}`)
	addr, raiz := provedorSMTP(t, "550 5.1.1 <"+destinoTeste+"> corpo-do-provedor")

	c := comSMTP(New("", "", "", "", "x <x@y.com>"), addr, raiz).WithAPIKey("xkeysib-y").WithRelay(relay.URL, "segredo")
	c.apiURL = api.URL

	var saida bytes.Buffer
	logger := zerolog.New(&saida)
	db := &fakeOutboxDB{linhas: map[uuid.UUID]*linhaOutbox{}}
	o, err := NewOutbox(db, c, chave(), logger)
	if err != nil {
		t.Fatal(err)
	}
	s := NewService(c, logger).WithOutbox(o)
	ctx := logger.WithContext(context.Background())

	if err := s.SendBoasVindas(ctx, destinoTeste, "Empresa Teste", "11222333000181", "sk_test_x"); !errors.Is(err, ErrEnfileirado) {
		t.Fatalf("esperava ErrEnfileirado, veio %v", err)
	}
	querido := []string{"brevo_api: HTTP 400 invalid_parameter", "relay_smtp: HTTP 502 SMTP_FALHOU RCPT TO 550 5.1.1", "brevo_smtp: porta 2525: RCPT TO: SMTP 550 5.1.1"}
	contem(t, "log", saida.String(), append(querido, "boas_vindas")...)
	semDestino(t, "log", saida.String())
	for _, l := range db.linhas {
		contem(t, "ultimo_erro", l.erro, querido...)
		semDestino(t, "ultimo_erro", l.erro)
	}

	// Sem a fila, o erro vai para o log do Service.
	saida.Reset()
	err = NewService(c, logger).SendBoasVindas(ctx, destinoTeste, "Empresa Teste", "11222333000181", "sk_test_x")
	if err == nil {
		t.Fatal("os três caminhos falharam: devia dar erro")
	}
	contem(t, "log sem fila", saida.String(), append(querido, "boas_vindas", "email: send failed")...)
	semDestino(t, "log sem fila", saida.String())
	semDestino(t, "erro", err.Error())
}

// Avisos de caminho reserva: entrega segue, e o aviso traz só os códigos.
func TestFalha_AvisoDeCaminhoReserva(t *testing.T) {
	api := provedorHTTP(t, http.StatusBadRequest, corpoAPI)
	relayOK := provedorHTTP(t, http.StatusOK, `{"ok":true,"message_id":"<r1>"}`)
	addr, raiz := provedorSMTP(t, "250 ok")

	for provedor, c := range map[string]*Client{
		"relay_smtp": New("", "", "", "", "x <x@y.com>").WithRelay(relayOK.URL, "segredo"),
		"brevo_smtp": comSMTP(New("", "", "", "", "x <x@y.com>"), addr, raiz),
	} {
		t.Run(provedor, func(t *testing.T) {
			c.WithAPIKey("xkeysib-y")
			c.apiURL = api.URL
			var saida bytes.Buffer
			logger := zerolog.New(&saida)
			r, err := c.Entregar(logger.WithContext(context.Background()),
				SendRequest{Tipo: "nota_tomador", To: []string{destinoTeste}, Subject: "s", HTML: "h"})
			if err != nil || r.Provedor != provedor {
				t.Fatalf("esperava entrega por %s, veio %+v %v", provedor, r, err)
			}
			contem(t, "aviso", saida.String(), "fallback", "nota_tomador", "brevo_api: HTTP 400 invalid_parameter")
			semDestino(t, "aviso", saida.String())
		})
	}
}

// Com a resposta ao fim do DATA o e-mail está entregue, e um erro no QUIT não muda isso.
// Antes dela, a queda da conexão é falha e o item volta para a fila.
func TestSMTP_ConexaoCaiDepoisDoDATA(t *testing.T) {
	for nome, caso := range map[string]struct {
		etapa     string
		status    string
		erro      error
		recebidas int32 // a falha tenta de novo na segunda porta
	}{
		"mensagem aceita, cai no QUIT":   {etapa: "QUIT", status: "enviado", recebidas: 1},
		"cai sem responder pela entrega": {etapa: "DATA", status: "pendente", erro: ErrEnfileirado, recebidas: 2},
	} {
		t.Run(nome, func(t *testing.T) {
			var recebidas atomic.Int32
			addr, raiz := provedorSMTPQueCai(t, "250 ok", caso.etapa, &recebidas)
			c := comSMTP(New("", "", "", "", "x <x@y.com>"), addr, raiz)
			c.smtpPort = "587"
			o, db := novaFila(t, c)
			if err := o.Enviar(context.Background(), msg); !errors.Is(err, caso.erro) {
				t.Errorf("Enviar = %v, quero %v", err, caso.erro)
			}
			if n := recebidas.Load(); n != caso.recebidas {
				t.Errorf("o servidor recebeu %d mensagens, quero %d", n, caso.recebidas)
			}
			for _, l := range db.linhas {
				if l.status != caso.status {
					t.Errorf("linha %+v, quero status %s", l, caso.status)
				}
				if caso.erro != nil {
					contem(t, "ultimo_erro", l.erro, "envio: conexão encerrada pelo servidor")
				}
			}
		})
	}
}

// O relay recebe o tipo do e-mail, para o log dele.
func TestFalha_RelayRecebeOTipo(t *testing.T) {
	var corpo map[string]string
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&corpo)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer relay.Close()
	c := New("", "", "", "", "x <x@y.com>").WithRelay(relay.URL, "segredo")
	if _, err := c.Entregar(context.Background(), SendRequest{Tipo: "nota_tomador", To: []string{destinoTeste}, Subject: "s", HTML: "h"}); err != nil {
		t.Fatal(err)
	}
	if corpo["tipo"] != "nota_tomador" || corpo["to"] != destinoTeste {
		t.Fatalf("corpo do relay: %v", corpo)
	}
}

func TestErroHTTP(t *testing.T) {
	for nome, c := range map[string]struct{ corpo, quer string }{
		"código do provedor":      {corpoAPI, "HTTP 400 invalid_parameter"},
		"IP recusado":             {`{"code":"unauthorized","message":"We have detected you are using an unrecognised IP address 203.0.113.7"}`, "HTTP 400 unauthorized (IP não autorizado no provedor)"},
		"corpo que não é JSON":    {"<html>" + destinoTeste + "</html>", "HTTP 400"},
		"código com endereço":     {`{"code":"` + destinoTeste + `"}`, "HTTP 400"},
		"código longo demais":     {`{"code":"` + strings.Repeat("a", 80) + `"}`, "HTTP 400"},
		"código de outro tipo":    {`{"code":123}`, "HTTP 400"},
		"corpo vazio":             {"", "HTTP 400"},
		"relay antigo, sem etapa": {`{"error":"SMTP_FALHOU","message":"SMTP RCPT TO: 550 ` + destinoTeste + `"}`, "HTTP 400 SMTP_FALHOU"},
		"relay com falha de rede": {`{"error":"SMTP_FALHOU","codigo":"ECONNREFUSED"}`, "HTTP 400 SMTP_FALHOU ECONNREFUSED"},
		"etapa e código inválidos": {`{"error":"SMTP_FALHOU","etapa":"` + destinoTeste + `","codigo":"550 ` + destinoTeste + `"}`,
			"HTTP 400 SMTP_FALHOU"},
	} {
		if got := erroHTTP(400, []byte(c.corpo)).Error(); got != c.quer {
			t.Errorf("%s: veio %q, quer %q", nome, got, c.quer)
		}
	}
}

func TestErroTransporte(t *testing.T) {
	for nome, c := range map[string]struct {
		err  error
		quer string
	}{
		"resposta SMTP":            {&textproto.Error{Code: 550, Msg: "5.1.1 <" + destinoTeste + ">"}, "SMTP 550 5.1.1"},
		"resposta SMTP sem código": {&textproto.Error{Code: 421, Msg: destinoTeste}, "SMTP 421"},
		"linha SMTP malformada":    {textproto.ProtocolError("short response: " + destinoTeste), "resposta fora do protocolo"},
		"tempo esgotado":           {fmt.Errorf("x: %w", context.DeadlineExceeded), "tempo esgotado"},
		"cancelado":                {context.Canceled, "envio cancelado"},
		"conexão encerrada":        {io.ErrUnexpectedEOF, "conexão encerrada pelo servidor"},
		"rede":                     {&net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}, "dial tcp: connection refused"},
		"certificado":              {&tls.CertificateVerificationError{Err: errors.New(destinoTeste)}, "certificado TLS inválido"},
		"desconhecido":             {errors.New("malformed HTTP response " + destinoTeste), "falha de comunicação"},
	} {
		got := erroTransporte(c.err)
		if got.Error() != c.quer {
			t.Errorf("%s: veio %q, quer %q", nome, got, c.quer)
		}
	}
	if !errors.Is(erroTransporte(context.Canceled), context.Canceled) {
		t.Error("cancelamento deve continuar reconhecível por errors.Is")
	}
}

// O banco recusa com um erro que cita a linha: o e-mail segue o mesmo caminho de
// antes, e log e erro trazem só o SQLSTATE.
func TestFalha_BancoDaFilaSoComSQLSTATE(t *testing.T) {
	recusa := &pgconn.PgError{Code: "23514", Message: "corpo-do-provedor " + destinoTeste, Detail: "Failing row contains (" + destinoTeste + ")"}
	m := Mensagem{Tipo: "boas_vindas", Para: destinoTeste, Assunto: "s", HTML: "h"}

	for nome, caso := range map[string]struct {
		sql     string // trecho do SQL que o banco recusa
		falhas  int    // quantas entregas falham
		rodar   func(*Outbox) error
		querido []string
	}{
		"grava na fila, entrega direta": {
			sql: "INSERT INTO", rodar: func(o *Outbox) error { return o.Enviar(context.Background(), m) },
		},
		"grava na fila, entrega direta falha": {
			sql: "INSERT INTO", falhas: 1, rodar: func(o *Outbox) error { return o.Enviar(context.Background(), m) },
			querido: []string{"fila indisponível (SQLSTATE 23514)", "brevo_api: HTTP 401"},
		},
		"marca como enviado": {
			sql: "status = 'enviado'", rodar: func(o *Outbox) error { return o.Enviar(context.Background(), m) },
		},
		"lê a fila": {
			sql: "WITH alvo", rodar: func(o *Outbox) error { o.Tick(context.Background()); return nil },
		},
	} {
		t.Run(nome, func(t *testing.T) {
			var saida bytes.Buffer
			db := &fakeOutboxDB{linhas: map[uuid.UUID]*linhaOutbox{}, erroDe: func(sql string) error {
				if strings.Contains(sql, caso.sql) {
					return fmt.Errorf("exec: %w", recusa)
				}
				return nil
			}}
			o, err := NewOutbox(db, &fakeEntregador{falhas: caso.falhas}, chave(), zerolog.New(&saida))
			if err != nil {
				t.Fatal(err)
			}
			err = caso.rodar(o)
			if (err != nil) != (caso.falhas > 0) {
				t.Fatalf("erro = %v, com %d entregas falhando", err, caso.falhas)
			}
			if err != nil {
				contem(t, "erro", err.Error(), caso.querido...)
				semDestino(t, "erro", err.Error())
			}
			contem(t, "log", saida.String(), `"error":"SQLSTATE 23514"`)
			semDestino(t, "log", saida.String())
		})
	}
}

// O Postgres recusa a execução e o pgx só conta em rows.Err(): a falha vai para o
// log, e nada é enviado, porque a reserva das linhas lidas pode ter sido desfeita.
func TestFalha_LeituraDaFilaRecusadaNoFim(t *testing.T) {
	var saida bytes.Buffer
	db := &fakeOutboxDB{linhas: map[uuid.UUID]*linhaOutbox{}}
	e := &fakeEntregador{falhas: 1}
	o, err := NewOutbox(db, e, chave(), zerolog.New(&saida))
	if err != nil {
		t.Fatal(err)
	}
	_ = o.Enviar(context.Background(), Mensagem{Tipo: "boas_vindas", Para: destinoTeste, Assunto: "s", HTML: "h"})
	db.vencerTodas()
	db.erroNoFim = &pgconn.PgError{Code: "42501", Message: "corpo-do-provedor " + destinoTeste}

	saida.Reset()
	if n := o.Tick(context.Background()); n != 0 || len(e.entregues) != 0 {
		t.Errorf("a leitura falhou e saíram %d e-mails", len(e.entregues))
	}
	contem(t, "log", saida.String(), `"level":"error"`, "falha ao ler a fila", `"error":"SQLSTATE 42501"`)
	semDestino(t, "log", saida.String())
}

// Uma linha que não cabe no tipo esperado vai para o log com o id, e as outras saem.
func TestFalha_LinhaIlegivelNaoSeguraOLote(t *testing.T) {
	var saida bytes.Buffer
	db := &fakeOutboxDB{linhas: map[uuid.UUID]*linhaOutbox{}}
	e := &fakeEntregador{falhas: 3}
	o, err := NewOutbox(db, e, chave(), zerolog.New(&saida))
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		_ = o.Enviar(context.Background(), Mensagem{Tipo: "boas_vindas", Para: destinoTeste, Assunto: "s", HTML: "h"})
	}
	for id := range db.linhas {
		db.semTipo = id
		break
	}
	db.vencerTodas()

	saida.Reset()
	if n := o.Tick(context.Background()); n != 2 {
		t.Errorf("saíram %d, quero as 2 linhas boas", n)
	}
	contem(t, "log", saida.String(), `"level":"error"`, `"outbox_id":"`+db.semTipo.String()+`"`, `"coluna":"tipo"`)
	semDestino(t, "log", saida.String())
}

// O envio falha e o banco também recusa a marcação: o log diz qual é o item.
func TestFalha_MarcacaoDaFalhaRecusada(t *testing.T) {
	for nome, caso := range map[string]struct {
		sql    string
		max    int
		estrag bool // conteúdo que não decifra
	}{
		"vai tentar de novo":   {sql: "ultimo_erro = $3, proxima_tentativa_em = now()", max: 12},
		"desistiu":             {sql: "status = 'falhou'", max: 2},
		"conteúdo não decifra": {sql: "status = 'falhou'", max: 12, estrag: true},
	} {
		t.Run(nome, func(t *testing.T) {
			var saida bytes.Buffer
			db := &fakeOutboxDB{linhas: map[uuid.UUID]*linhaOutbox{}}
			o, err := NewOutbox(db, &fakeEntregador{falhas: 100}, chave(), zerolog.New(&saida))
			if err != nil {
				t.Fatal(err)
			}
			o.MaxTentativas = caso.max
			_ = o.Enviar(context.Background(), Mensagem{Tipo: "boas_vindas", Para: destinoTeste, Assunto: "s", HTML: "h"})
			var id uuid.UUID
			for i, l := range db.linhas {
				id = i
				if caso.estrag {
					l.conteudo = []byte("curto")
				}
			}
			db.vencerTodas()
			db.erroDe = func(sql string) error {
				if strings.Contains(sql, caso.sql) {
					return &pgconn.PgError{Code: "53100", Message: "corpo-do-provedor " + destinoTeste}
				}
				return nil
			}

			saida.Reset()
			o.Tick(context.Background())
			var achou bool
			for _, linha := range strings.Split(saida.String(), "\n") {
				if strings.Contains(linha, "SQLSTATE 53100") {
					achou = true
					contem(t, "log", linha, `"outbox_id":"`+id.String()+`"`)
				}
			}
			if !achou {
				t.Errorf("a recusa do banco não foi para o log: %s", saida.String())
			}
			semDestino(t, "log", saida.String())
		})
	}
}
