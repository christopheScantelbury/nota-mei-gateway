// Package recorrencia provides data access and scheduling for nota recurrence rules.
package recorrencia

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ErrNotFound is returned when a recorrencia does not exist or does not belong to the MEI.
var ErrNotFound = errors.New("recorrencia not found")

// ErrSemCertificado indica que a empresa não tem certificado A1 que carregue (nunca
// enviou ou perdeu na saída da AWS). A recorrência fica pendente até o reenvio.
var ErrSemCertificado = errors.New("empresa sem certificado A1 válido")

// Recorrencia represents a row in the nota_recorrencias table.
type Recorrencia struct {
	ID             string          `json:"id"`
	MeiID          string          `json:"mei_id"`
	Nome           string          `json:"nome"`
	Ativo          bool            `json:"ativo"`
	DiaVencimento  int             `json:"dia_vencimento"`
	Servico        json.RawMessage `json:"servico"`
	Tomador        json.RawMessage `json:"tomador"`
	WebhookURL     string          `json:"webhook_url,omitempty"`
	ProximaEmissao string          `json:"proxima_emissao"` // "YYYY-MM-DD"
	UltimaEmissao  *string         `json:"ultima_emissao,omitempty"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`

	// Estado da automação: ATIVA, AGUARDANDO_CERTIFICADO, TENTANDO ou RECUSADA.
	Estado                   string     `json:"estado"`
	PendenteCertificadoDesde *time.Time `json:"pendente_certificado_desde"`
	Tentativas               int        `json:"tentativas"`
	ProximaTentativaEm       *time.Time `json:"proxima_tentativa_em"`
	RecusadaEm               *time.Time `json:"recusada_em"`
	RecusaCompetencia        string     `json:"recusa_competencia,omitempty"`
	RecusaCodigo             string     `json:"recusa_codigo,omitempty"`
	RecusaMotivo             string     `json:"recusa_motivo,omitempty"`
	TentativaDados           string     `json:"-"`
	// EmpresaID é "" nas linhas antigas; Inconsistente, quando ela não combina com o
	// mei_id (nada é emitido).
	EmpresaID     string `json:"-"`
	Inconsistente bool   `json:"-"`
}

func (r *Recorrencia) estado() string {
	switch {
	case r.RecusadaEm != nil:
		return "RECUSADA"
	case r.PendenteCertificadoDesde != nil:
		return "AGUARDANDO_CERTIFICADO"
	case r.Tentativas > 0 || r.RecusaCodigo == ReenvioPedido:
		return "TENTANDO"
	}
	return "ATIVA"
}

// contaDe é a conta (usuário) dona de um id de empresa ou de mei_id; cadastro
// antigo, sem user_id, é a própria conta.
func contaDe(id string) string {
	return "COALESCE((SELECT user_id FROM empresas WHERE empresas.id = " + id + "), " + id + ")"
}

// empresaDaLinha é quem emite: empresa_id, ou mei_id nas linhas antigas.
const empresaDaLinha = "COALESCE(empresa_id, mei_id)"

// empresaCombina: a empresa da linha é coerente com o mei_id dela.
var empresaCombina = contaDe(empresaDaLinha) + " = " + contaDe("mei_id")

// Alcance diz quais automações um pedido enxerga: com login, as da conta; com
// chave de API, as da empresa da chave.
type Alcance struct {
	Empresa string // empresa que responde pelo pedido
	Conta   bool
}

// filtro restringe ao alcance usando os parâmetros $n (empresa) e $n+1 (conta).
func (Alcance) filtro(n int) string {
	p, conta := fmt.Sprintf("$%d::uuid", n), fmt.Sprintf("$%d::boolean", n+1)
	return " AND " + empresaCombina + " AND CASE WHEN " + conta +
		" THEN " + contaDe("mei_id") + " = " + contaDe(p) +
		" ELSE " + empresaDaLinha + " = " + p + " END"
}

var colunas = `id, mei_id, nome, ativo, dia_vencimento,
		       servico, tomador, webhook_url,
		       proxima_emissao, ultima_emissao,
		       created_at, updated_at,
		       pendente_certificado_desde, tentativas, proxima_tentativa_em,
		       recusada_em, recusa_competencia, recusa_codigo, recusa_motivo, tentativa_dados,
		       COALESCE(empresa_id::text, ''), NOT (` + empresaCombina + `)`

// CreateRequest holds fields required to create a new Recorrencia.
type CreateRequest struct {
	Nome           string
	DiaVencimento  int
	Servico        json.RawMessage
	Tomador        json.RawMessage
	WebhookURL     string
	ProximaEmissao string // "YYYY-MM-DD"
}

// UpdateRequest holds fields that may be updated (nil/zero = not changed).
type UpdateRequest struct {
	Nome           *string
	Ativo          *bool
	DiaVencimento  *int
	Servico        json.RawMessage
	Tomador        json.RawMessage
	WebhookURL     *string
	ProximaEmissao *string
}

// Emitente é a empresa por onde a automação emite.
func (rec Recorrencia) Emitente() string {
	if rec.EmpresaID != "" {
		return rec.EmpresaID
	}
	return rec.MeiID
}

// Repository handles all DB operations for the nota_recorrencias table.
type Repository struct {
	pool *pgxpool.Pool
}

// NewRepository creates a Repository.
func NewRepository(pool *pgxpool.Pool) *Repository {
	return &Repository{pool: pool}
}

// List returns the active recorrencias within reach, by proxima_emissao ASC.
func (r *Repository) List(ctx context.Context, a Alcance) ([]Recorrencia, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT `+colunas+`
		FROM nota_recorrencias
		WHERE ativo = true`+a.filtro(1)+`
		ORDER BY proxima_emissao ASC
	`, a.Empresa, a.Conta)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Recorrencia
	for rows.Next() {
		rec, err := scanRecorrencia(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *rec)
	}
	return out, rows.Err()
}

// Get returns a single active recorrencia by ID, restricted to the given MEI.
// Returns ErrNotFound if it does not exist or belongs to a different MEI.
func (r *Repository) Get(ctx context.Context, id string, a Alcance) (*Recorrencia, error) {
	row := r.pool.QueryRow(ctx, `
		SELECT `+colunas+`
		FROM nota_recorrencias
		WHERE id = $1 AND ativo = true`+a.filtro(2), id, a.Empresa, a.Conta)
	rec, err := scanRecorrencia(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	return rec, nil
}

// Create inserts a new recorrencia for the company and returns it. mei_id é o da
// conta quando ela tem um (é o que o painel grava).
func (r *Repository) Create(ctx context.Context, empresaID string, req CreateRequest) (*Recorrencia, error) {
	var id string
	webhookVal := nullableString(req.WebhookURL)
	err := r.pool.QueryRow(ctx, `
		INSERT INTO nota_recorrencias
		  (mei_id, empresa_id, nome, dia_vencimento, servico, tomador, webhook_url, proxima_emissao)
		VALUES (
		  COALESCE((SELECT m.id FROM empresas e JOIN meis m ON m.id = e.user_id WHERE e.id = $1::uuid), $1::uuid),
		  (SELECT id FROM empresas WHERE id = $1::uuid),
		  $2, $3, $4, $5, $6, $7)
		RETURNING id
	`, empresaID, req.Nome, req.DiaVencimento,
		[]byte(req.Servico), []byte(req.Tomador),
		webhookVal, req.ProximaEmissao,
	).Scan(&id)
	if err != nil {
		return nil, err
	}
	return r.Get(ctx, id, Alcance{Empresa: empresaID})
}

// Update modifies an existing active recorrencia.
// Only fields with non-nil values are changed.
// Returns ErrNotFound if the record does not exist or is out of reach.
func (r *Repository) Update(ctx context.Context, id string, a Alcance, req UpdateRequest) (*Recorrencia, error) {
	tag, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias
		SET
		  nome            = COALESCE($4, nome),
		  ativo           = COALESCE($5, ativo),
		  dia_vencimento  = COALESCE($6, dia_vencimento),
		  servico         = COALESCE($7, servico),
		  tomador         = COALESCE($8, tomador),
		  webhook_url     = CASE WHEN $9::text IS NOT NULL THEN $9 ELSE webhook_url END,
		  proxima_emissao = COALESCE($10::date, proxima_emissao),
		  updated_at      = NOW()
		WHERE id = $1 AND ativo = true`+a.filtro(2),
		id, a.Empresa, a.Conta,
		req.Nome,
		req.Ativo,
		req.DiaVencimento,
		rawBytes(req.Servico),
		rawBytes(req.Tomador),
		req.WebhookURL,
		req.ProximaEmissao,
	)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, ErrNotFound
	}
	return r.Get(ctx, id, a)
}

// Delete soft-deletes a recorrencia (sets ativo=false).
// Returns ErrNotFound if it does not exist or is out of reach.
func (r *Repository) Delete(ctx context.Context, id string, a Alcance) error {
	tag, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias
		SET ativo = false, updated_at = NOW()
		WHERE id = $1 AND ativo = true`+a.filtro(2), id, a.Empresa, a.Conta)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ListDue returns all active recorrencias whose proxima_emissao <= asOf.
// Used by the scheduler to find records that need to be emitted.
func (r *Repository) ListDue(ctx context.Context, asOf time.Time) ([]Recorrencia, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT `+colunas+`
		FROM nota_recorrencias
		WHERE ativo = true AND proxima_emissao <= $1
		ORDER BY proxima_emissao ASC
	`, asOf.Format("2006-01-02"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Recorrencia
	for rows.Next() {
		rec, err := scanRecorrencia(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *rec)
	}
	return out, rows.Err()
}

// EmailConfig devolve a opção "enviar a nota por e-mail ao tomador" da
// automação e o destino configurado ("" = usar tomador.email).
func (r *Repository) EmailConfig(ctx context.Context, id string) (enviar bool, destino string, err error) {
	var d *string
	err = r.pool.QueryRow(ctx, `
		SELECT enviar_email_tomador, email_tomador FROM nota_recorrencias WHERE id = $1
	`, id).Scan(&enviar, &d)
	if d != nil {
		destino = *d
	}
	return enviar, destino, err
}

// MarkEmitted sets ultima_emissao = emittedDate and advances proxima_emissao by 1 month
// (preserving the dia_vencimento, capped at 28). Also updates updated_at.
//
// retomada ("YYYY-MM", "" na emissão normal) é a competência que saiu depois de
// nova tentativa, talvez já no mês seguinte: a próxima é o mês depois dela, sem
// voltar para antes do mês corrente, para não pular o mês em que a retomada caiu.
func (r *Repository) MarkEmitted(ctx context.Context, id string, emittedDate time.Time, retomada string) error {
	emittedStr := emittedDate.Format("2006-01-02")
	_, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias
		SET
		  ultima_emissao  = $2::date,
		  proxima_emissao = (
		    -- Advance by exactly 1 month; use dia_vencimento as the day,
		    -- but never exceed the last day of that month (capped at 28 by the CHECK).
		    CASE WHEN $3 = '' THEN date_trunc('month', $2::date + INTERVAL '1 month')
		         ELSE GREATEST(to_date($3, 'YYYY-MM') + INTERVAL '1 month', date_trunc('month', $2::date))
		    END
		    + (dia_vencimento - 1) * INTERVAL '1 day'
		  )::date,
		  tentativas = 0, proxima_tentativa_em = NULL, recusada_em = NULL,
		  recusa_competencia = NULL, recusa_codigo = NULL, recusa_motivo = NULL,
		  updated_at = NOW()
		WHERE id = $1
	`, id, emittedStr, retomada)
	return err
}

// ─── scanner helpers ─────────────────────────────────────────────────────────

type rowScanner interface {
	Scan(dest ...any) error
}

func scanRecorrencia(row rowScanner) (*Recorrencia, error) {
	var rec Recorrencia
	var servico, tomador []byte
	var webhookURL, recComp, recCodigo, recMotivo, dados *string
	var proximaEmissao time.Time
	var ultimaEmissao *time.Time

	err := row.Scan(
		&rec.ID, &rec.MeiID, &rec.Nome, &rec.Ativo, &rec.DiaVencimento,
		&servico, &tomador, &webhookURL,
		&proximaEmissao, &ultimaEmissao,
		&rec.CreatedAt, &rec.UpdatedAt,
		&rec.PendenteCertificadoDesde, &rec.Tentativas, &rec.ProximaTentativaEm,
		&rec.RecusadaEm, &recComp, &recCodigo, &recMotivo, &dados,
		&rec.EmpresaID, &rec.Inconsistente,
	)
	if err != nil {
		return nil, err
	}

	rec.Servico = json.RawMessage(servico)
	rec.Tomador = json.RawMessage(tomador)
	if webhookURL != nil {
		rec.WebhookURL = *webhookURL
	}
	rec.ProximaEmissao = proximaEmissao.Format("2006-01-02")
	if ultimaEmissao != nil {
		s := ultimaEmissao.Format("2006-01-02")
		rec.UltimaEmissao = &s
	}
	rec.RecusaCompetencia, rec.RecusaCodigo = texto(recComp), texto(recCodigo)
	rec.RecusaMotivo, rec.TentativaDados = texto(recMotivo), texto(dados)
	rec.Estado = rec.estado()
	return &rec, nil
}

func texto(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func rawBytes(raw json.RawMessage) interface{} {
	if len(raw) == 0 {
		return nil
	}
	return []byte(raw)
}

func nullableString(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

// ─── pendente de certificado (#268/#270) ────────────────────────────────────

// MarcarPendenteCertificado marca a recorrência como pendente de certificado.
// Retorna true só na primeira vez (para avisar o dono uma única vez).
func (r *Repository) MarcarPendenteCertificado(ctx context.Context, id string) (bool, error) {
	tag, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias
		SET pendente_certificado_desde = NOW(), updated_at = NOW()
		WHERE id = $1 AND pendente_certificado_desde IS NULL
	`, id)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// LimparPendenteCertificado tira a marca depois de uma emissão bem-sucedida.
func (r *Repository) LimparPendenteCertificado(ctx context.Context, id string) error {
	_, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias SET pendente_certificado_desde = NULL
		WHERE id = $1 AND pendente_certificado_desde IS NOT NULL
	`, id)
	return err
}

// ContatoDono devolve e-mail e razão social do dono da recorrência.
func (r *Repository) ContatoDono(ctx context.Context, id string) (email, razaoSocial string, err error) {
	var e, rs *string
	err = r.pool.QueryRow(ctx, `
		SELECT COALESCE(e.email, m.email), COALESCE(e.razao_social, m.razao_social)
		FROM nota_recorrencias r
		LEFT JOIN empresas e ON e.id = COALESCE(r.empresa_id, r.mei_id)
		LEFT JOIN meis m     ON m.id = r.mei_id
		WHERE r.id = $1
	`, id).Scan(&e, &rs)
	if err != nil {
		return "", "", err
	}
	if e != nil {
		email = *e
	}
	if rs != nil {
		razaoSocial = *rs
	}
	return email, razaoSocial, nil
}
