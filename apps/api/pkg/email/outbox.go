package email

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/rs/zerolog"
)

// ErrEnfileirado indica que o e-mail não saiu na hora, mas está guardado na
// fila (email_outbox) e será reenviado automaticamente.
var ErrEnfileirado = errors.New("e-mail não saiu agora; ficou na fila e será reenviado automaticamente")

// OutboxDB é o subconjunto de *pgxpool.Pool usado pela fila.
type OutboxDB interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// Entregador é o que efetivamente envia (o *Client, com fallback de provedor).
type Entregador interface {
	Entregar(ctx context.Context, req SendRequest) (Resultado, error)
}

// Outbox é a fila de e-mails transacionais: todo e-mail é gravado antes do
// envio, então nenhum se perde se o provedor estiver fora do ar. Falhas são
// reenviadas com espera crescente (1, 2, 4… até 60 min) até MaxTentativas;
// depois a mensagem fica como "falhou" e pode ser reenviada pelo admin.
//
// Conteúdo cifrado: o corpo pode ter segredo (o e-mail de boas-vindas leva a
// chave de API). Destinatário, assunto e HTML vão num JSON selado com
// AES-256-GCM (chave derivada da CERT_MASTER_KEY via HKDF, AAD = id da linha).
// Na tabela ficam em claro só o tipo, o domínio do destinatário e o status.
type Outbox struct {
	db            OutboxDB
	envio         Entregador
	aead          cipher.AEAD
	log           zerolog.Logger
	MaxTentativas int
	intervalo     time.Duration
	lote          int

	mu        sync.Mutex
	semMarcar map[vez]entrega // entregues que o banco não deixou registrar
}

// E-mail entregue não sai de novo se o banco recusar a marcação de enviado: só a
// marcação é repetida, nos ciclos seguintes. Que ele já saiu fica na própria linha
// (ultimo_erro = jaEntregue) ou, se o banco recusar também isso, na memória.
//
// O reenvio pelo admin limpa ultimo_erro, e aí o e-mail sai de novo.
const jaEntregue = "e-mail entregue; falta marcar como enviado"

// reserva é o proxima_tentativa_em gravado por quem pegou a linha, e identifica essa
// vez: o reenvio pelo admin e cada nova reserva gravam outro valor. tentativas não serve
// para isso, porque volta a zero no reenvio. nil é a reserva do INSERT, que vence 10 min
// depois de created_at.
type reserva = *time.Time

const (
	fimDaPrimeira = `created_at + interval '10 minutes'`

	// daReserva limita um UPDATE à linha $1 enquanto ela for da reserva $2. Se o admin
	// pediu o reenvio ou outra réplica pegou a linha, ele não muda nada.
	daReserva = ` WHERE id = $1 AND status = 'pendente'
		AND proxima_tentativa_em = COALESCE($2::timestamptz, ` + fimDaPrimeira + `)`
)

// vez identifica uma reserva de uma linha na memória.
type vez struct {
	id uuid.UUID
	em int64 // microssegundos, a precisão do Postgres
}

func vezDe(id uuid.UUID, r reserva) vez {
	if r == nil {
		return vez{id: id}
	}
	return vez{id, r.UnixMicro()}
}

const prazoMarcacao = 10 * time.Second

// entrega é um e-mail que o provedor aceitou. Sem provedor, os dados já estão na linha.
type entrega struct {
	Resultado
	em        time.Time
	tentativa int
	reserva   reserva
}

// NewOutbox cria a fila. masterKeyB64 é a CERT_MASTER_KEY (32 bytes base64).
func NewOutbox(db OutboxDB, envio Entregador, masterKeyB64 string, logger zerolog.Logger) (*Outbox, error) {
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(masterKeyB64))
	if err != nil || len(key) != 32 {
		return nil, errors.New("outbox: CERT_MASTER_KEY inválida (precisa de 32 bytes em base64)")
	}
	sub, err := hkdf.Key(sha256.New, key, nil, "nmg/email-outbox/v1", 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(sub)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &Outbox{
		db:            db,
		envio:         envio,
		aead:          aead,
		log:           logger.With().Str("component", "email_outbox").Logger(),
		MaxTentativas: 12,
		intervalo:     time.Minute,
		lote:          20,
		semMarcar:     map[vez]entrega{},
	}, nil
}

// Mensagem é um e-mail a entregar.
type Mensagem struct {
	Tipo      string // nota_tomador, boas_vindas, pagamento_falhou…
	Para      string
	Assunto   string
	HTML      string
	NotaID    *uuid.UUID
	EmpresaID *uuid.UUID
}

type conteudo struct {
	Para    string `json:"para"`
	Assunto string `json:"assunto"`
	HTML    string `json:"html"`
}

func (o *Outbox) selar(id uuid.UUID, c conteudo) ([]byte, error) {
	plain, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, o.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return o.aead.Seal(nonce, nonce, plain, id[:]), nil
}

func (o *Outbox) abrir(id uuid.UUID, sealed []byte) (conteudo, error) {
	var c conteudo
	n := o.aead.NonceSize()
	if len(sealed) < n {
		return c, errors.New("conteúdo cifrado inválido")
	}
	plain, err := o.aead.Open(nil, sealed[:n], sealed[n:], id[:])
	if err != nil {
		return c, err
	}
	return c, json.Unmarshal(plain, &c)
}

func dominio(email string) string {
	_, e := parseFromAddr(email)
	if i := strings.LastIndex(e, "@"); i >= 0 {
		return strings.ToLower(e[i+1:])
	}
	return ""
}

// Gravador é quem executa a gravação na fila: o pool ou uma transação aberta.
type Gravador interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// Enfileirar grava a mensagem na fila por db, que pode ser a transação de quem chama,
// e devolve a função que tenta entregar na hora (true = entregue). Em transação, chame
// a função só depois do commit. Se ela não rodar, a fila entrega depois de 10 min.
func (o *Outbox) Enfileirar(ctx context.Context, db Gravador, m Mensagem) (entregarAgora func(context.Context) bool, err error) {
	id := uuid.New()
	c := conteudo{Para: m.Para, Assunto: m.Assunto, HTML: m.HTML}
	sealed, err := o.selar(id, c)
	if err != nil {
		return nil, err
	}
	// Reserva de 10 min: a fila não pega esta linha enquanto tentamos agora.
	if _, err = db.Exec(ctx, `
		INSERT INTO email_outbox (id, tipo, destino_dominio, conteudo, status, tentativas,
		                          proxima_tentativa_em, nota_id, empresa_id)
		VALUES ($1, $2, $3, $4, 'pendente', 1, now() + interval '10 minutes', $5, $6)
	`, id, m.Tipo, dominio(m.Para), sealed, m.NotaID, m.EmpresaID); err != nil {
		return nil, err
	}
	return func(ctx context.Context) bool { return o.entregar(ctx, id, 1, m.Tipo, c) }, nil
}

// Enviar grava a mensagem na fila e tenta entregar na hora.
//   - nil            → entregue agora
//   - ErrEnfileirado → não saiu, mas está na fila e será reenviada
//   - outro erro     → nem gravou nem entregou (banco e provedor fora)
func (o *Outbox) Enviar(ctx context.Context, m Mensagem) error {
	entregarAgora, err := o.Enfileirar(ctx, o.db, m)
	if err != nil {
		// Sem fila: ainda tenta entregar direto para não perder o e-mail.
		err = erroBanco(err)
		o.log.Error().Err(err).Str("tipo", m.Tipo).Msg("email: falha ao gravar na fila — tentando envio direto")
		if _, envErr := o.envio.Entregar(ctx, SendRequest{Tipo: m.Tipo, To: []string{m.Para}, Subject: m.Assunto, HTML: m.HTML}); envErr != nil {
			return fmt.Errorf("fila indisponível (%v) e envio falhou: %w", err, envErr)
		}
		return nil
	}
	if entregarAgora(ctx) {
		return nil
	}
	return ErrEnfileirado
}

// entregar faz a primeira tentativa, com a reserva gravada no INSERT. true = entregue.
func (o *Outbox) entregar(ctx context.Context, id uuid.UUID, tentativa int, tipo string, c conteudo) bool {
	return o.entregarItem(ctx, itemFila{id: id, tipo: tipo, tentativas: tentativa}, c)
}

// entregarItem tenta enviar e grava o resultado. true = entregue.
func (o *Outbox) entregarItem(ctx context.Context, it itemFila, c conteudo) bool {
	res, err := o.envio.Entregar(ctx, SendRequest{Tipo: it.tipo, To: []string{c.Para}, Subject: c.Assunto, HTML: c.HTML})
	if err == nil {
		o.log.Info().Str("outbox_id", it.id.String()).Str("tipo", it.tipo).Str("provedor", res.Provedor).
			Int("tentativa", it.tentativas).Msg("email: entregue")
		if err := o.marcarEntregue(ctx, it.id, entrega{res, time.Now(), it.tentativas, it.reserva}); err != nil {
			o.avisarSemMarcar(it, err)
		}
		return true
	}

	erro := err.Error()
	if len(erro) > 500 {
		erro = erro[:500]
	}
	if it.tentativas >= o.MaxTentativas {
		_ = o.desistir(ctx, it, erro) // a recusa já foi para o log
		return false
	}
	espera := time.Minute << min(it.tentativas-1, 6)
	if espera > time.Hour {
		espera = time.Hour
	}
	if gravou, _ := o.marcarFalha(ctx, it, erro, `
		UPDATE email_outbox SET ultimo_erro = $3, proxima_tentativa_em = now() + $4::interval`+daReserva,
		fmt.Sprintf("%d seconds", int(espera.Seconds()))); gravou {
		o.log.Warn().Err(err).Str("outbox_id", it.id.String()).Str("tipo", it.tipo).Int("tentativa", it.tentativas).
			Dur("proxima_em", espera).Msg("email: envio falhou, vai ser reenviado")
	}
	return false
}

// marcarEntregue grava que o e-mail saiu. Se o banco recusar, devolve o erro e guarda na
// linha ou na memória o que falta para repetir só a marcação; no limite de tentativas,
// desiste da linha. O e-mail já saiu, então a marcação não depende de ctx seguir aberto.
func (o *Outbox) marcarEntregue(ctx context.Context, id uuid.UUID, e entrega) error {
	ctx, cancelar := context.WithTimeout(context.WithoutCancel(ctx), prazoMarcacao)
	defer cancelar()

	var em *time.Time
	if !e.em.IsZero() {
		em = &e.em
	}
	tag, err := o.db.Exec(ctx, `
		UPDATE email_outbox
		   SET status = 'enviado', enviado_em = COALESCE($5, enviado_em, now()),
		       provedor = COALESCE(NULLIF($3, ''), provedor), message_id = COALESCE(NULLIF($4, ''), message_id),
		       ultimo_erro = NULL, proxima_tentativa_em = NULL`+daReserva,
		id, e.reserva, e.Provedor, e.MessageID, em)
	if err == nil {
		o.esquecer(id, e.reserva)
		if tag.RowsAffected() == 0 {
			o.avisarOutraReserva(id)
		}
		return nil
	}
	if e.tentativa >= o.MaxTentativas {
		it := itemFila{id: id, tentativas: e.tentativa, reserva: e.reserva}
		if o.desistir(ctx, it, "e-mail entregue, mas o banco recusou a marcação de enviado: "+erroBanco(err).Error()) == nil {
			o.esquecer(id, e.reserva)
			return nil
		}
		o.lembrar(id, e)
		return err
	}
	if e.Provedor == "" {
		return err // a linha já diz que o e-mail saiu
	}
	if _, merr := o.db.Exec(ctx, `
		UPDATE email_outbox SET ultimo_erro = $3, provedor = $4, message_id = $5, enviado_em = $6`+daReserva,
		id, e.reserva, jaEntregue, e.Provedor, e.MessageID, em); merr != nil {
		o.lembrar(id, e)
		return err
	}
	o.esquecer(id, e.reserva)
	return err
}

func (o *Outbox) lembrar(id uuid.UUID, e entrega) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.semMarcar[vezDe(id, e.reserva)] = e
}

func (o *Outbox) esquecer(id uuid.UUID, r reserva) {
	o.mu.Lock()
	defer o.mu.Unlock()
	delete(o.semMarcar, vezDe(id, r))
}

// repetirMarcacoes tenta de novo as marcações que só estão na memória, sem esperar a
// reserva vencer: depois disso outra réplica pode pegar a linha e enviar o e-mail.
func (o *Outbox) repetirMarcacoes(ctx context.Context) {
	o.mu.Lock()
	pendentes := maps.Clone(o.semMarcar)
	o.mu.Unlock()
	for v, e := range pendentes {
		var recusa *pgconn.PgError
		if err := o.marcarEntregue(ctx, v.id, e); err != nil && !errors.As(err, &recusa) {
			return // sem conexão: as outras também não vão passar
		}
	}
}

// entregue diz se o e-mail da linha já saiu e só falta marcar. A lembrança só vale se a
// reserva anterior a esta for a da entrega: senão o admin pediu o reenvio ou outra
// réplica já tratou a linha.
func (o *Outbox) entregue(it itemFila) (entrega, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	anterior := vezDe(it.id, it.anterior)
	e, lembrada := o.semMarcar[anterior]
	delete(o.semMarcar, anterior)
	e.reserva, e.tentativa = it.reserva, it.tentativas
	if lembrada {
		o.semMarcar[vezDe(it.id, it.reserva)] = e
	}
	return e, lembrada || it.entregue
}

// desistir tira a linha da fila, se ela ainda for da reserva. Com erro, o banco recusou: a
// linha volta acima do limite para repetir só a desistência.
func (o *Outbox) desistir(ctx context.Context, it itemFila, motivo string) error {
	gravou, err := o.marcarFalha(ctx, it, motivo, `
		UPDATE email_outbox SET status = 'falhou', ultimo_erro = $3, proxima_tentativa_em = NULL`+daReserva)
	if !gravou {
		return err
	}
	o.log.Error().Str("motivo", motivo).Str("outbox_id", it.id.String()).Int("tentativas", it.tentativas).
		Msg("email: desistiu após todas as tentativas — ver em /admin/emails")
	return nil
}

// marcarFalha grava na linha o motivo da falha ($3). Com erro, o banco recusou e a linha
// segue pendente até a reserva vencer. Sem erro e sem gravar, ela já é de outra reserva.
func (o *Outbox) marcarFalha(ctx context.Context, it itemFila, motivo, sql string, args ...any) (gravou bool, err error) {
	tag, err := o.db.Exec(ctx, sql, append([]any{it.id, it.reserva, motivo}, args...)...)
	if err != nil {
		o.log.Warn().Err(erroBanco(err)).Str("outbox_id", it.id.String()).Str("motivo", motivo).
			Msg("email: falha ao marcar na fila — a linha segue pendente")
		return false, err
	}
	if tag.RowsAffected() == 0 {
		o.avisarOutraReserva(it.id)
		return false, nil
	}
	return true, nil
}

func (o *Outbox) avisarSemMarcar(it itemFila, err error) {
	o.log.Warn().Err(erroBanco(err)).Str("outbox_id", it.id.String()).Int("tentativa", it.tentativas).
		Msg("email: entregue, mas falha ao marcar na fila — só a marcação vai ser repetida")
}

func (o *Outbox) avisarOutraReserva(id uuid.UUID) {
	o.log.Info().Str("outbox_id", id.String()).
		Msg("email: a linha mudou depois da reserva (reenvio ou outra réplica) — nada gravado nela")
}

// Run reenvia os pendentes periodicamente. Bloqueia até ctx ser cancelado.
func (o *Outbox) Run(ctx context.Context) {
	o.log.Info().Dur("interval", o.intervalo).Msg("fila de e-mails iniciada")
	t := time.NewTicker(o.intervalo)
	defer t.Stop()
	for {
		o.Tick(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// itemFila é uma linha reservada por Tick.
type itemFila struct {
	id         uuid.UUID
	tipo       string
	tentativas int
	sealed     []byte
	entregue   bool // ultimo_erro = jaEntregue
	reserva    reserva
	anterior   reserva // a que valia antes desta
}

// lerItem lê a linha atual e devolve o nome da coluna que não pôde ser lida, ou "".
// Não usa rows.Scan porque, quando ele falha, o pgx fecha o resultado e as linhas
// seguintes do lote se perdem.
func lerItem(tipos *pgtype.Map, rows pgx.Rows) (itemFila, string) {
	var it itemFila
	valores := rows.RawValues()
	for i, destino := range []any{&it.id, &it.tipo, &it.tentativas, &it.sealed, &it.entregue,
		&it.reserva, &it.anterior} {
		c := rows.FieldDescriptions()[i]
		if err := tipos.Scan(c.DataTypeOID, c.Format, valores[i], destino); err != nil {
			return it, c.Name
		}
	}
	return it, ""
}

// Tick reserva um lote vencido (SKIP LOCKED: seguro com várias réplicas) e reenvia.
func (o *Outbox) Tick(ctx context.Context) int {
	o.repetirMarcacoes(ctx)
	rows, err := o.db.Query(ctx, `
		WITH alvo AS (
			SELECT id, proxima_tentativa_em AS anterior FROM email_outbox
			WHERE status = 'pendente' AND proxima_tentativa_em <= now()
			ORDER BY proxima_tentativa_em
			LIMIT $1
			FOR UPDATE SKIP LOCKED
		)
		UPDATE email_outbox e
		   SET tentativas = e.tentativas + 1,
		       proxima_tentativa_em = now() + interval '10 minutes'
		  FROM alvo
		 WHERE e.id = alvo.id
		RETURNING e.id, e.tipo, e.tentativas, e.conteudo, COALESCE(e.ultimo_erro = $2, false) AS entregue,
		          e.proxima_tentativa_em AS reserva, NULLIF(alvo.anterior, e.`+fimDaPrimeira+`) AS anterior
	`, o.lote, jaEntregue)
	if err != nil {
		o.log.Error().Err(erroBanco(err)).Msg("email: falha ao ler a fila")
		return 0
	}
	var itens []itemFila
	tipos := pgtype.NewMap()
	for rows.Next() {
		it, coluna := lerItem(tipos, rows)
		if coluna != "" {
			o.log.Error().Str("outbox_id", it.id.String()).Str("coluna", coluna).
				Msg("email: linha da fila não pôde ser lida")
			continue
		}
		itens = append(itens, it)
	}
	rows.Close()
	// O pgx entrega aqui, e não no Query, o erro de execução. A reserva pode ter sido
	// desfeita, e outra réplica pegaria as mesmas linhas: nada sai neste lote. As linhas
	// voltam no próximo ciclo ou, se a reserva valeu, em 10 min.
	if err := rows.Err(); err != nil {
		o.log.Error().Err(erroBanco(err)).Msg("email: falha ao ler a fila")
		return 0
	}

	enviados := 0
	for _, it := range itens {
		if e, ok := o.entregue(it); ok {
			if err := o.marcarEntregue(ctx, it.id, e); err != nil {
				o.avisarSemMarcar(it, err)
			}
			continue
		}
		if it.tentativas > o.MaxTentativas {
			_ = o.desistir(ctx, it, fmt.Sprintf("passou do limite de %d tentativas; o e-mail pode já ter sido entregue", o.MaxTentativas))
			continue
		}
		c, err := o.abrir(it.id, it.sealed)
		if err != nil {
			if gravou, _ := o.marcarFalha(ctx, it, "conteúdo não decifra (chave-mestra trocada?)", `
				UPDATE email_outbox SET status = 'falhou', ultimo_erro = $3, proxima_tentativa_em = NULL`+daReserva); gravou {
				o.log.Error().Err(err).Str("outbox_id", it.id.String()).Msg("email: conteúdo da fila não decifra")
			}
			continue
		}
		if o.entregarItem(ctx, it, c) {
			enviados++
		}
	}
	return enviados
}
