package nfse

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/supabase"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Nota represents a row in the notas_fiscais table.
type Nota struct {
	ID               uuid.UUID
	MeiID            uuid.UUID
	NumeroRPS        int64
	Status           string // PROCESSANDO | AUTORIZADA | REJEITADA | CANCELADA | ERRO_TEMPORARIO
	ProtocoloReceita *string
	NumeroNFSe       *string
	CodVerificacao   *string
	XMLEnviado       *string
	XMLRetorno       *string
	PDFPath          *string
	// XMLS3Key is the S3 object key for the nota XML (STOR-01).
	// For notas created after 2026-05-04 this replaces XMLEnviado/XMLRetorno in DB.
	XMLS3Key *string
	// PDFS3Key is the S3 object key for the nota PDF (STOR-01).
	// For notas created after 2026-05-04 this replaces PDFPath in DB.
	PDFS3Key          *string
	WebhookURL        *string
	WebhookEntregue   bool
	WebhookTentativas int
	IdempotencyKey    *string
	TomadorDoc        *string
	TomadorNome       *string
	ValorServico      *float64
	Competencia       *string
	ErroCodigo        *string
	ErroDescricao     *string
	CanceladaEm       *time.Time
	EmitidaEm         *time.Time
	CreatedAt         time.Time
	UpdatedAt         time.Time
	// SubstituidaPor is the UUID of the replacement nota when this nota was
	// cancelled via the 9-day substituição window (ME-32). NULL means not substituted.
	SubstituidaPor *uuid.UUID
	// RegimeTributario is the tax regime at time of emission (ME-42 dashboard badge).
	// Empty string for historical MEI rows.
	RegimeTributario *string
	// ISSRetido is true when ISS was withheld at source by the tomador.
	// NULL for MEI/SN rows (ME-42).
	ISSRetido *bool
	// TomadorTipo is PRIVADO or ORGAO_PUBLICO (ME-31).
	// NULL for MEI historical rows.
	TomadorTipo *string
	// MotivoCancelamento is the free-text reason provided by the empresa (ME-31).
	// NULL when not set.
	MotivoCancelamento *string
}

// ErrNotaNotFound is returned when a nota does not exist or does not belong to the MEI.
type ErrNotaNotFound struct{}

func (ErrNotaNotFound) Error() string { return "nota fiscal not found" }

// ErrIdempotencyConflict is returned by Create when the Idempotency-Key was
// already used (concurrent retry, or — until the per-empresa index migration —
// a key collision with another empresa).
type ErrIdempotencyConflict struct{}

func (ErrIdempotencyConflict) Error() string { return "idempotency key already used" }

// NotaRepository handles all DB operations for the notas_fiscais table.
type NotaRepository struct {
	db *supabase.Client
}

// NewNotaRepository creates a NotaRepository.
func NewNotaRepository(db *supabase.Client) *NotaRepository {
	return &NotaRepository{db: db}
}

// NextNumeroRPS atomically allocates the next RPS sequence number for a MEI.
// Uses a dedicated rps_sequences table with INSERT … ON CONFLICT DO UPDATE so
// that concurrent callers always receive a unique, monotonically-increasing
// number — even across multiple API instances (SCALE-01).
func (r *NotaRepository) NextNumeroRPS(ctx context.Context, meiID uuid.UUID) (int64, error) {
	var n int64
	err := r.db.Pool().QueryRow(ctx, `
		INSERT INTO rps_sequences (mei_id, empresa_id, ultimo_rps)
		VALUES ($1, $1, 1)
		ON CONFLICT (mei_id) DO UPDATE
		    SET ultimo_rps = rps_sequences.ultimo_rps + 1
		RETURNING ultimo_rps
	`, meiID).Scan(&n)
	if err != nil {
		return 0, err
	}
	return n, nil
}

// NextNumeroDPS atomically allocates the next DPS sequence number for a ME/EPP empresa.
// Uses dps_sequences (empresa_id PK) so MEI and ME/EPP sequences never collide.
func (r *NotaRepository) NextNumeroDPS(ctx context.Context, empresaID uuid.UUID) (int64, error) {
	var n int64
	err := r.db.Pool().QueryRow(ctx, `
		INSERT INTO dps_sequences (empresa_id, ultimo_dps)
		VALUES ($1, 1)
		ON CONFLICT (empresa_id) DO UPDATE
		    SET ultimo_dps = dps_sequences.ultimo_dps + 1
		RETURNING ultimo_dps
	`, empresaID).Scan(&n)
	if err != nil {
		return 0, err
	}
	return n, nil
}

// CreateNotaInput carries the data needed to insert a new nota.
// For MEI: set MeiID; EmpresaID defaults to MeiID (they are the same UUID after ARCH-03).
// For ME/EPP: leave MeiID as uuid.Nil and set EmpresaID.
type CreateNotaInput struct {
	// MeiID is the MEI's UUID. Zero for ME/EPP companies.
	MeiID uuid.UUID
	// EmpresaID must always be set. For MEI it equals MeiID (same UUID after ARCH-03).
	EmpresaID      uuid.UUID
	NumeroRPS      int64
	XMLEnviado     string
	WebhookURL     string
	IdempotencyKey string
	TomadorDoc     string
	TomadorNome    string
	ValorServico   float64
	Competencia    string
	// ME-42: stored for dashboard badge display — empty string means unset (MEI historical rows).
	RegimeTributario string
	// ME-42: nil for MEI/SN; true/false for LP/LR companies.
	ISSRetido *bool
	// DadosEmissao é o pedido original em JSON (#272 — pré-preenchimento).
	DadosEmissao []byte
	// AutoEmailDestino, quando preenchido, liga o envio automático da nota
	// autorizada para este e-mail (#274; ver internal/notaemail).
	AutoEmailDestino string
	// RecorrenciaID liga a nota à automação que a emitiu ("" nas demais).
	RecorrenciaID string
}

// ErrRecorrenciaDuplicada indica que a automação já tem nota viva nesta competência.
type ErrRecorrenciaDuplicada struct{}

func (ErrRecorrenciaDuplicada) Error() string { return "recorrência já tem nota nesta competência" }

// Create inserts a new nota with status PROCESSANDO and returns it.
// Always sets empresa_id (required NOT NULL after ARCH-03 migration).
func (r *NotaRepository) Create(ctx context.Context, in CreateNotaInput) (*Nota, error) {
	// EmpresaID must always be set; for MEI it equals MeiID.
	empresaID := in.EmpresaID
	if empresaID == uuid.Nil {
		empresaID = in.MeiID
	}

	var meiIDParam interface{}
	if in.MeiID != uuid.Nil {
		meiIDParam = in.MeiID
	} // else nil → NULL in DB (ME/EPP — no entry in meis table)

	var regimeParam interface{}
	if in.RegimeTributario != "" {
		regimeParam = in.RegimeTributario
	}

	query := `
		INSERT INTO notas_fiscais (
			mei_id, empresa_id, numero_rps, status, xml_enviado,
			webhook_url, idempotency_key,
			tomador_doc, tomador_nome, valor_servico, competencia,
			regime_tributario, iss_retido,
			dados_emissao, auto_email_tomador, auto_email_destino
		) VALUES ($1,$2,$3,'PROCESSANDO',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15)
		RETURNING id
	`
	args := []any{
		meiIDParam, empresaID, in.NumeroRPS, nullStr(in.XMLEnviado),
		nullStr(in.WebhookURL), nullStr(in.IdempotencyKey),
		nullStr(in.TomadorDoc), nullStr(in.TomadorNome),
		in.ValorServico, nullStr(in.Competencia),
		regimeParam, in.ISSRetido,
		nullJSON(in.DadosEmissao), in.AutoEmailDestino != "", nullStr(in.AutoEmailDestino),
	}
	// A coluna só entra quando há automação: a emissão avulsa não depende da
	// migration ter sido aplicada.
	if in.RecorrenciaID != "" {
		query = strings.Replace(query, "auto_email_destino\n", "auto_email_destino, recorrencia_id\n", 1)
		query = strings.Replace(query, "$15)", "$15,$16)", 1)
		args = append(args, in.RecorrenciaID)
	}

	var id uuid.UUID
	if err := r.db.Pool().QueryRow(ctx, query, args...).Scan(&id); err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" &&
			strings.Contains(pgErr.ConstraintName, "idempotency") {
			return nil, ErrIdempotencyConflict{}
		}
		if errors.As(err, &pgErr) && pgErr.Code == "23505" &&
			strings.Contains(pgErr.ConstraintName, "recorrencia_competencia") {
			return nil, ErrRecorrenciaDuplicada{}
		}
		return nil, err
	}

	// Load the freshly created nota.
	if in.MeiID != uuid.Nil {
		return r.FindByID(ctx, id, in.MeiID)
	}
	return r.FindByIDForEmpresa(ctx, id, empresaID)
}

// FindByID loads a nota by its UUID, restricted to the given MEI.
func (r *NotaRepository) FindByID(ctx context.Context, notaID, meiID uuid.UUID) (*Nota, error) {
	row := r.db.Pool().QueryRow(ctx, `
		SELECT id, mei_id, numero_rps, status,
		       protocolo_receita, numero_nfse, codigo_verificacao,
		       xml_enviado, xml_retorno, pdf_path, xml_s3_key, pdf_s3_key,
		       webhook_url, webhook_entregue, webhook_tentativas,
		       idempotency_key, tomador_doc, tomador_nome,
		       valor_servico, competencia,
		       erro_codigo, erro_descricao,
		       cancelada_em, emitida_em,
		       created_at, updated_at, substituida_por, regime_tributario, iss_retido,
		       tomador_tipo, motivo_cancelamento
		FROM notas_fiscais
		WHERE id = $1 AND mei_id = $2
	`, notaID, meiID)
	return scanNota(row)
}

// FindByIdempotencyKey loads the nota a given empresa already created with this
// Idempotency-Key. Returns ErrNotaNotFound when the key is unused by the empresa.
func (r *NotaRepository) FindByIdempotencyKey(ctx context.Context, empresaID uuid.UUID, key string) (*Nota, error) {
	row := r.db.Pool().QueryRow(ctx, `
		SELECT id, mei_id, numero_rps, status,
		       protocolo_receita, numero_nfse, codigo_verificacao,
		       xml_enviado, xml_retorno, pdf_path, xml_s3_key, pdf_s3_key,
		       webhook_url, webhook_entregue, webhook_tentativas,
		       idempotency_key, tomador_doc, tomador_nome,
		       valor_servico, competencia,
		       erro_codigo, erro_descricao,
		       cancelada_em, emitida_em,
		       created_at, updated_at, substituida_por, regime_tributario, iss_retido,
		       tomador_tipo, motivo_cancelamento
		FROM notas_fiscais
		WHERE empresa_id = $1 AND idempotency_key = $2
	`, empresaID, key)
	return scanNota(row)
}

// FindByIDForEmpresa loads a nota by its UUID, restricted to the given empresa.
// Used for ME/EPP nota queries where mei_id is NULL.
func (r *NotaRepository) FindByIDForEmpresa(ctx context.Context, notaID, empresaID uuid.UUID) (*Nota, error) {
	row := r.db.Pool().QueryRow(ctx, `
		SELECT id, mei_id, numero_rps, status,
		       protocolo_receita, numero_nfse, codigo_verificacao,
		       xml_enviado, xml_retorno, pdf_path, xml_s3_key, pdf_s3_key,
		       webhook_url, webhook_entregue, webhook_tentativas,
		       idempotency_key, tomador_doc, tomador_nome,
		       valor_servico, competencia,
		       erro_codigo, erro_descricao,
		       cancelada_em, emitida_em,
		       created_at, updated_at, substituida_por, regime_tributario, iss_retido,
		       tomador_tipo, motivo_cancelamento
		FROM notas_fiscais
		WHERE id = $1 AND empresa_id = $2
	`, notaID, empresaID)
	return scanNota(row)
}

// ListByEmpresa returns a paginated list of notas for a given empresa, newest first.
// Used for ME/EPP nota listing where mei_id may be NULL.
func (r *NotaRepository) ListByEmpresa(ctx context.Context, empresaID uuid.UUID, limit, offset int) ([]Nota, int, error) {
	rows, err := r.db.Pool().Query(ctx, `
		SELECT id, mei_id, numero_rps, status,
		       protocolo_receita, numero_nfse, codigo_verificacao,
		       xml_enviado, xml_retorno, pdf_path, xml_s3_key, pdf_s3_key,
		       webhook_url, webhook_entregue, webhook_tentativas,
		       idempotency_key, tomador_doc, tomador_nome,
		       valor_servico, competencia,
		       erro_codigo, erro_descricao,
		       cancelada_em, emitida_em,
		       created_at, updated_at, substituida_por, regime_tributario, iss_retido,
		       tomador_tipo, motivo_cancelamento
		FROM notas_fiscais
		WHERE empresa_id = $1
		ORDER BY created_at DESC
		LIMIT $2 OFFSET $3
	`, empresaID, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	var notas []Nota
	for rows.Next() {
		n, err := scanNotaFromRows(rows)
		if err != nil {
			return nil, 0, err
		}
		notas = append(notas, *n)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}

	var total int
	if err := r.db.Pool().QueryRow(ctx, `
		SELECT COUNT(*) FROM notas_fiscais WHERE empresa_id = $1
	`, empresaID).Scan(&total); err != nil {
		return nil, 0, err
	}

	return notas, total, nil
}

// ListByOwner busca notas filtrando pela coluna que casar (mei_id OR empresa_id).
//
// Cobre os 2 schemas históricos:
//   - MEI-legacy: notas têm mei_id preenchido e empresa_id NULL
//   - ME/EPP: notas têm empresa_id preenchido e mei_id pode ser NULL
//   - MEI moderno (após ARCH-03): ambos preenchidos com mesmo UUID
//
// QA cascade R3 mostrou que notas criadas com persona ME (tipo=ME, regime=SN/LP)
// somem da listagem porque o middleware híbrido só consegue setar `mei` no
// contexto (ele resolve via FindMEI(userID) primeiro e retorna early), então
// o handler chamava ListByMEI(mei.ID) que filtra WHERE mei_id = $1 — mas as
// notas ME têm mei_id = NULL (empresa.Tipo != "MEI" no momento do INSERT).
//
// Esta query OR garante consistência independente de como a nota foi criada.
func (r *NotaRepository) ListByOwner(ctx context.Context, ownerID uuid.UUID, limit, offset int) ([]Nota, int, error) {
	rows, err := r.db.Pool().Query(ctx, `
		SELECT id, mei_id, numero_rps, status,
		       protocolo_receita, numero_nfse, codigo_verificacao,
		       xml_enviado, xml_retorno, pdf_path, xml_s3_key, pdf_s3_key,
		       webhook_url, webhook_entregue, webhook_tentativas,
		       idempotency_key, tomador_doc, tomador_nome,
		       valor_servico, competencia,
		       erro_codigo, erro_descricao,
		       cancelada_em, emitida_em,
		       created_at, updated_at, substituida_por, regime_tributario, iss_retido,
		       tomador_tipo, motivo_cancelamento
		FROM notas_fiscais
		WHERE mei_id = $1 OR empresa_id = $1
		ORDER BY created_at DESC
		LIMIT $2 OFFSET $3
	`, ownerID, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	var notas []Nota
	for rows.Next() {
		n, err := scanNotaFromRows(rows)
		if err != nil {
			return nil, 0, err
		}
		notas = append(notas, *n)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}

	var total int
	if err := r.db.Pool().QueryRow(ctx, `
		SELECT COUNT(*) FROM notas_fiscais WHERE mei_id = $1 OR empresa_id = $1
	`, ownerID).Scan(&total); err != nil {
		return nil, 0, err
	}

	return notas, total, nil
}

// ListByMEI returns a paginated list of notas for a given MEI, newest first.
// DEPRECATED: prefira ListByOwner — esta variant perde notas onde mei_id é NULL.
func (r *NotaRepository) ListByMEI(ctx context.Context, meiID uuid.UUID, limit, offset int) ([]Nota, int, error) {
	rows, err := r.db.Pool().Query(ctx, `
		SELECT id, mei_id, numero_rps, status,
		       protocolo_receita, numero_nfse, codigo_verificacao,
		       xml_enviado, xml_retorno, pdf_path, xml_s3_key, pdf_s3_key,
		       webhook_url, webhook_entregue, webhook_tentativas,
		       idempotency_key, tomador_doc, tomador_nome,
		       valor_servico, competencia,
		       erro_codigo, erro_descricao,
		       cancelada_em, emitida_em,
		       created_at, updated_at, substituida_por, regime_tributario, iss_retido,
		       tomador_tipo, motivo_cancelamento
		FROM notas_fiscais
		WHERE mei_id = $1
		ORDER BY created_at DESC
		LIMIT $2 OFFSET $3
	`, meiID, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	var notas []Nota
	for rows.Next() {
		n, err := scanNotaFromRows(rows)
		if err != nil {
			return nil, 0, err
		}
		notas = append(notas, *n)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}

	var total int
	if err := r.db.Pool().QueryRow(ctx, `
		SELECT COUNT(*) FROM notas_fiscais WHERE mei_id = $1
	`, meiID).Scan(&total); err != nil {
		return nil, 0, err
	}

	return notas, total, nil
}

// FindProcessandoSemProtocolo returns PROCESSANDO notas that have no protocol
// and were created longer ago than the age threshold. Ordered oldest first.
func (r *NotaRepository) FindProcessandoSemProtocolo(ctx context.Context, olderThan time.Duration, limit int) ([]Nota, error) {
	threshold := time.Now().UTC().Add(-olderThan)
	rows, err := r.db.Pool().Query(ctx, `
		SELECT id, mei_id, numero_rps, status,
		       protocolo_receita, numero_nfse, codigo_verificacao,
		       xml_enviado, xml_retorno, pdf_path, xml_s3_key, pdf_s3_key,
		       webhook_url, webhook_entregue, webhook_tentativas,
		       idempotency_key, tomador_doc, tomador_nome,
		       valor_servico, competencia,
		       erro_codigo, erro_descricao,
		       cancelada_em, emitida_em,
		       created_at, updated_at, substituida_por, regime_tributario, iss_retido,
		       tomador_tipo, motivo_cancelamento
		FROM notas_fiscais
		WHERE status = 'PROCESSANDO'
		  AND protocolo_receita IS NULL
		  AND created_at < $1
		ORDER BY created_at ASC
		LIMIT $2
	`, threshold, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var notas []Nota
	for rows.Next() {
		n, err := scanNotaFromRows(rows)
		if err != nil {
			return nil, err
		}
		notas = append(notas, *n)
	}
	return notas, rows.Err()
}

// MarcarErroTemporario transitions a PROCESSANDO nota to ERRO_TEMPORARIO.
// Only updates the row if it is still PROCESSANDO (safe for concurrent callers).
func (r *NotaRepository) MarcarErroTemporario(ctx context.Context, notaID uuid.UUID, erroCodigo, erroDescricao string) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET status         = 'ERRO_TEMPORARIO',
		    erro_codigo    = $1,
		    erro_descricao = $2,
		    updated_at     = NOW()
		WHERE id = $3
		  AND status = 'PROCESSANDO'
	`, erroCodigo, erroDescricao, notaID)
	return err
}

// SetProtocolo stores the async protocol received from the Receita Federal.
func (r *NotaRepository) SetProtocolo(ctx context.Context, notaID uuid.UUID, protocolo string) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET protocolo_receita = $1, updated_at = NOW()
		WHERE id = $2
	`, protocolo, notaID)
	return err
}

// Autorizar marks a nota as AUTORIZADA with the official NFS-e number.
// The WHERE clause guards on status = 'PROCESSANDO' so that concurrent Poller
// instances cannot double-count or double-publish the same nota (SCALE-01).
// Returns (true, nil) when the row was updated; (false, nil) when another
// instance already finalised it first.
// ERRO_TEMPORARIO também é aceito: a Receita pode ter autorizado uma DPS cujo
// POST caiu em timeout (a nota foi marcada antes da resposta chegar, ou é a
// reconciliação via GET /dps/{id} que descobriu a autorização — issue #273).
func (r *NotaRepository) Autorizar(ctx context.Context, notaID uuid.UUID, numeroNFSe, codVerificacao, xmlRetorno string) (bool, error) {
	tag, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET status = 'AUTORIZADA',
		    numero_nfse = $1,
		    codigo_verificacao = $2,
		    xml_retorno = $3,
		    erro_codigo = NULL,
		    erro_descricao = NULL,
		    emitida_em = NOW(),
		    updated_at = NOW()
		WHERE id = $4
		  AND status IN ('PROCESSANDO', 'ERRO_TEMPORARIO')
	`, numeroNFSe, codVerificacao, xmlRetorno, notaID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// DPSEnviada é o XML que uma nota mandou à Receita.
type DPSEnviada struct {
	NotaID uuid.UUID
	XML    string
}

// DPSDoMesmoNumero lista o que a recorrência já enviou com o número de DPS
// desta nota, na mesma competência (inclusive o dela).
func (r *NotaRepository) DPSDoMesmoNumero(ctx context.Context, notaID uuid.UUID) ([]DPSEnviada, error) {
	rows, err := r.db.Pool().Query(ctx, `
		SELECT o.id, o.xml_enviado
		FROM notas_fiscais n
		JOIN notas_fiscais o ON o.recorrencia_id = n.recorrencia_id
		 AND o.competencia = n.competencia AND o.numero_rps = n.numero_rps
		WHERE n.id = $1 AND o.xml_enviado IS NOT NULL
		ORDER BY o.created_at
	`, notaID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[DPSEnviada])
}

// AutorizarQuemEnviou grava a NFS-e na nota cuja DPS a gerou. Se não for a
// nota viva, esta sai (rejeitada) na mesma transação.
func (r *NotaRepository) AutorizarQuemEnviou(ctx context.Context, vivaID, autoraID uuid.UUID, chave, erroCodigo, erroDescricao string) error {
	return pgx.BeginFunc(ctx, r.db.Pool(), func(tx pgx.Tx) error {
		if autoraID != vivaID {
			if _, err := tx.Exec(ctx, `
				UPDATE notas_fiscais
				SET status = 'REJEITADA', erro_codigo = $1, erro_descricao = $2, updated_at = NOW()
				WHERE id = $3 AND status IN ('PROCESSANDO', 'ERRO_TEMPORARIO')
			`, erroCodigo, erroDescricao, vivaID); err != nil {
				return err
			}
		}
		tag, err := tx.Exec(ctx, `
			UPDATE notas_fiscais
			SET status = 'AUTORIZADA', numero_nfse = $1, erro_codigo = NULL, erro_descricao = NULL,
			    emitida_em = NOW(), updated_at = NOW()
			WHERE id = $2 AND status IN ('PROCESSANDO', 'ERRO_TEMPORARIO')
		`, chave, autoraID)
		if err == nil && tag.RowsAffected() == 0 {
			err = errors.New("nota da DPS já finalizada")
		}
		return err
	})
}

// Rejeitar marks a nota as REJEITADA with error details.
// The WHERE clause guards on status = 'PROCESSANDO' for the same reason as
// Autorizar — prevents duplicate processing across concurrent Worker instances.
// Returns (true, nil) when the row was updated; (false, nil) when it was
// already finalised.
func (r *NotaRepository) Rejeitar(ctx context.Context, notaID uuid.UUID, erroCodigo, erroDescricao string) (bool, error) {
	tag, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET status = 'REJEITADA',
		    erro_codigo = $1,
		    erro_descricao = $2,
		    updated_at = NOW()
		WHERE id = $3
		  AND status = 'PROCESSANDO'
	`, erroCodigo, erroDescricao, notaID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// RejeitarSemConfirmacao grava a rejeição de um reenvio: a nota pode estar em
// ERRO_TEMPORARIO, que Rejeitar não toca.
func (r *NotaRepository) RejeitarSemConfirmacao(ctx context.Context, notaID uuid.UUID, erroCodigo, erroDescricao string) (bool, error) {
	tag, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET status = 'REJEITADA', erro_codigo = $1, erro_descricao = $2, updated_at = NOW()
		WHERE id = $3 AND status IN ('PROCESSANDO', 'ERRO_TEMPORARIO')
	`, erroCodigo, erroDescricao, notaID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// Cancelar marks a nota as CANCELADA (MEI path — filters by mei_id).
func (r *NotaRepository) Cancelar(ctx context.Context, notaID, meiID uuid.UUID) error {
	tag, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET status = 'CANCELADA',
		    cancelada_em = NOW(),
		    updated_at = NOW()
		WHERE id = $1 AND mei_id = $2 AND status = 'AUTORIZADA'
	`, notaID, meiID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotaNotFound{}
	}
	return nil
}

// CancelarEmpresa marks a nota as CANCELADA (ME/EPP path — filters by empresa_id).
func (r *NotaRepository) CancelarEmpresa(ctx context.Context, notaID, empresaID uuid.UUID) error {
	tag, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET status = 'CANCELADA',
		    cancelada_em = NOW(),
		    updated_at = NOW()
		WHERE id = $1 AND empresa_id = $2 AND status = 'AUTORIZADA'
	`, notaID, empresaID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotaNotFound{}
	}
	return nil
}

// SetPDFPath updates the Supabase Storage path for the generated PDF.
// Deprecated: prefer SetPDFS3Key for new notas (STOR-01).
func (r *NotaRepository) SetPDFPath(ctx context.Context, notaID uuid.UUID, path string) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais SET pdf_path = $1, updated_at = NOW() WHERE id = $2
	`, path, notaID)
	return err
}

// SetXMLS3Key stores the S3 object key for the nota's XML document (STOR-01).
// For notas in PROCESSANDO this is the signed RPS key; after authorisation it
// should be called again with the NFS-e retorno key.
func (r *NotaRepository) SetXMLS3Key(ctx context.Context, notaID uuid.UUID, key string) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET xml_s3_key  = $1,
		    xml_enviado = NULL,
		    xml_retorno = NULL,
		    updated_at  = NOW()
		WHERE id = $2
	`, key, notaID)
	return err
}

// SetPDFS3Key stores the S3 object key for the nota's PDF document (STOR-01).
func (r *NotaRepository) SetPDFS3Key(ctx context.Context, notaID uuid.UUID, key string) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET pdf_s3_key = $1,
		    pdf_path   = NULL,
		    updated_at = NOW()
		WHERE id = $2
	`, key, notaID)
	return err
}

// SetSubstituidaPor links the cancelled original nota to its replacement (ME-32).
// Called after the substitute DPS has been successfully persisted.
func (r *NotaRepository) SetSubstituidaPor(ctx context.Context, originalID, novaNotaID uuid.UUID) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET substituida_por = $2,
		    updated_at = NOW()
		WHERE id = $1
	`, originalID, novaNotaID)
	return err
}

// MarcarWebhookEntregue marks a nota's webhook as successfully delivered.
func (r *NotaRepository) MarcarWebhookEntregue(ctx context.Context, notaID uuid.UUID) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET webhook_entregue = true,
		    webhook_tentativas = webhook_tentativas + 1,
		    updated_at = NOW()
		WHERE id = $1
	`, notaID)
	return err
}

// IncrementWebhookTentativas increments the delivery attempt counter.
func (r *NotaRepository) IncrementWebhookTentativas(ctx context.Context, notaID uuid.UUID) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET webhook_tentativas = webhook_tentativas + 1,
		    updated_at = NOW()
		WHERE id = $1
	`, notaID)
	return err
}

// FindPendingWebhooks returns notas that have a webhook_url but have not been delivered yet.
func (r *NotaRepository) FindPendingWebhooks(ctx context.Context, limit int) ([]Nota, error) {
	rows, err := r.db.Pool().Query(ctx, `
		SELECT id, mei_id, numero_rps, status,
		       protocolo_receita, numero_nfse, codigo_verificacao,
		       xml_enviado, xml_retorno, pdf_path, xml_s3_key, pdf_s3_key,
		       webhook_url, webhook_entregue, webhook_tentativas,
		       idempotency_key, tomador_doc, tomador_nome,
		       valor_servico, competencia,
		       erro_codigo, erro_descricao,
		       cancelada_em, emitida_em,
		       created_at, updated_at, substituida_por, regime_tributario, iss_retido,
		       tomador_tipo, motivo_cancelamento
		FROM notas_fiscais
		WHERE webhook_url IS NOT NULL
		  AND webhook_entregue = false
		  AND status IN ('AUTORIZADA','REJEITADA','CANCELADA')
		  AND webhook_tentativas < 5
		ORDER BY updated_at ASC
		LIMIT $1
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var notas []Nota
	for rows.Next() {
		n, err := scanNotaFromRows(rows)
		if err != nil {
			return nil, err
		}
		notas = append(notas, *n)
	}
	return notas, rows.Err()
}

// NotaParaConsulta extends Nota with MEI/empresa data needed by the status poller.
type NotaParaConsulta struct {
	Nota
	CNPJ          string
	MunicipioIBGE string
	CertSecretARN *string // nullable — entity might not have a cert yet
	// EmpresaTipo is non-empty ("ME" or "EPP") for ME/EPP notas, empty for MEI notas.
	// The poller uses this to route to the correct adapter method (ConsultarDPS vs Consultar).
	EmpresaTipo string
}

// FindProcessandoComProtocolo returns PROCESSANDO notas that already have a
// protocolo_receita (i.e. were accepted async by the Receita Federal) and
// are thus ready to be polled for their final status.
//
// Supports both MEI (mei_id IS NOT NULL) and ME/EPP (empresa_id references empresas)
// notas via LEFT JOINs. EmpresaTipo is non-empty only for ME/EPP rows.
func (r *NotaRepository) FindProcessandoComProtocolo(ctx context.Context, limit int) ([]NotaParaConsulta, error) {
	rows, err := r.db.Pool().Query(ctx, `
		SELECT n.id, n.mei_id, n.numero_rps, n.status,
		       n.protocolo_receita, n.numero_nfse, n.codigo_verificacao,
		       n.xml_enviado, n.xml_retorno, n.pdf_path, n.xml_s3_key, n.pdf_s3_key,
		       n.webhook_url, n.webhook_entregue, n.webhook_tentativas,
		       n.idempotency_key, n.tomador_doc, n.tomador_nome,
		       n.valor_servico, n.competencia,
		       n.erro_codigo, n.erro_descricao,
		       n.cancelada_em, n.emitida_em,
		       n.created_at, n.updated_at, n.substituida_por, n.regime_tributario, n.iss_retido,
		       n.tomador_tipo, n.motivo_cancelamento,
		       COALESCE(m.cnpj, e.cnpj)                     AS cnpj,
		       COALESCE(m.municipio_ibge, e.municipio_ibge)  AS municipio_ibge,
		       COALESCE(m.cert_secret_arn, e.cert_secret_arn) AS cert_secret_arn,
		       COALESCE(e.tipo, '')                           AS empresa_tipo
		FROM notas_fiscais n
		LEFT JOIN meis m     ON m.id = n.mei_id
		LEFT JOIN empresas e ON e.id = n.empresa_id AND n.mei_id IS NULL
		WHERE n.status = 'PROCESSANDO'
		  AND n.protocolo_receita IS NOT NULL
		ORDER BY n.updated_at ASC
		LIMIT $1
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []NotaParaConsulta
	for rows.Next() {
		var nc NotaParaConsulta
		err := rows.Scan(
			&nc.ID, &nc.MeiID, &nc.NumeroRPS, &nc.Status,
			&nc.ProtocoloReceita, &nc.NumeroNFSe, &nc.CodVerificacao,
			&nc.XMLEnviado, &nc.XMLRetorno, &nc.PDFPath, &nc.XMLS3Key, &nc.PDFS3Key,
			&nc.WebhookURL, &nc.WebhookEntregue, &nc.WebhookTentativas,
			&nc.IdempotencyKey, &nc.TomadorDoc, &nc.TomadorNome,
			&nc.ValorServico, &nc.Competencia,
			&nc.ErroCodigo, &nc.ErroDescricao,
			&nc.CanceladaEm, &nc.EmitidaEm,
			&nc.CreatedAt, &nc.UpdatedAt, &nc.SubstituidaPor, &nc.RegimeTributario, &nc.ISSRetido,
			&nc.TomadorTipo, &nc.MotivoCancelamento,
			&nc.CNPJ, &nc.MunicipioIBGE, &nc.CertSecretARN,
			&nc.EmpresaTipo,
		)
		if err != nil {
			return nil, err
		}
		out = append(out, nc)
	}
	return out, rows.Err()
}

// ─── scanner helpers ───────────────────────────────────────────────────────

// scanner is satisfied by both pgx.Row and pgx.Rows.
type scanner interface {
	Scan(dest ...any) error
}

func scanNota(row scanner) (*Nota, error) {
	var n Nota
	err := row.Scan(
		&n.ID, &n.MeiID, &n.NumeroRPS, &n.Status,
		&n.ProtocoloReceita, &n.NumeroNFSe, &n.CodVerificacao,
		&n.XMLEnviado, &n.XMLRetorno, &n.PDFPath, &n.XMLS3Key, &n.PDFS3Key,
		&n.WebhookURL, &n.WebhookEntregue, &n.WebhookTentativas,
		&n.IdempotencyKey, &n.TomadorDoc, &n.TomadorNome,
		&n.ValorServico, &n.Competencia,
		&n.ErroCodigo, &n.ErroDescricao,
		&n.CanceladaEm, &n.EmitidaEm,
		&n.CreatedAt, &n.UpdatedAt, &n.SubstituidaPor, &n.RegimeTributario, &n.ISSRetido,
		&n.TomadorTipo, &n.MotivoCancelamento,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotaNotFound{}
		}
		return nil, err
	}
	return &n, nil
}

func scanNotaFromRows(rows scanner) (*Nota, error) {
	return scanNota(rows)
}

func nullStr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// nullJSON devolve nil (NULL) para JSON vazio; senão o texto, para cast ::jsonb.
func nullJSON(b []byte) *string {
	if len(b) == 0 {
		return nil
	}
	s := string(b)
	return &s
}

// NotaParaReconciliar é uma nota do caminho DPS (NFS-e Nacional) sem chave de
// acesso cujo envio não teve resposta conclusiva (timeout/5xx).
type NotaParaReconciliar struct {
	ID            uuid.UUID
	EmpresaID     uuid.UUID
	Status        string
	ErroCodigo    *string
	XMLEnviado    *string
	XMLS3Key      *string
	WebhookURL    *string
	CertSecretARN *string
	CreatedAt     time.Time
	NumeroDPS     int64
	CNPJ          string
	MunicipioIBGE string
}

// FindParaReconciliar devolve notas DPS em PROCESSANDO, ou em ERRO_TEMPORARIO
// ainda não reconciliado, criadas há mais de olderThan (e há menos de 7 dias),
// sem chave de acesso. A mais antiga primeiro.
func (r *NotaRepository) FindParaReconciliar(ctx context.Context, olderThan time.Duration, limit int) ([]NotaParaReconciliar, error) {
	threshold := time.Now().UTC().Add(-olderThan)
	rows, err := r.db.Pool().Query(ctx, `
		SELECT n.id, n.empresa_id, n.status, n.erro_codigo, n.xml_enviado, n.webhook_url,
		       e.cert_secret_arn, n.created_at, n.numero_rps, e.cnpj, e.municipio_ibge, n.xml_s3_key
		FROM notas_fiscais n
		JOIN empresas e ON e.id = n.empresa_id
		WHERE (n.status = 'PROCESSANDO'
		       OR (n.status = 'ERRO_TEMPORARIO' AND COALESCE(n.erro_codigo, '') IN ('', $3, 'STUCK')))
		  AND n.protocolo_receita IS NULL
		  AND n.numero_nfse IS NULL
		  AND n.created_at < $1
		  AND n.created_at > NOW() - INTERVAL '7 days'
		ORDER BY n.created_at ASC
		LIMIT $2
	`, threshold, limit, ErroCodigoAguardandoReceita)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []NotaParaReconciliar
	for rows.Next() {
		var n NotaParaReconciliar
		if err := rows.Scan(&n.ID, &n.EmpresaID, &n.Status, &n.ErroCodigo, &n.XMLEnviado,
			&n.WebhookURL, &n.CertSecretARN, &n.CreatedAt, &n.NumeroDPS, &n.CNPJ, &n.MunicipioIBGE, &n.XMLS3Key); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// MarcarErroTemporarioReconciliacao grava o resultado da reconciliação numa
// nota ainda não finalizada (PROCESSANDO ou ERRO_TEMPORARIO). Devolve false
// se a nota já foi finalizada por outro caminho.
func (r *NotaRepository) MarcarErroTemporarioReconciliacao(ctx context.Context, notaID uuid.UUID, erroCodigo, erroDescricao string) (bool, error) {
	tag, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET status         = 'ERRO_TEMPORARIO',
		    erro_codigo    = $1,
		    erro_descricao = $2,
		    updated_at     = NOW()
		WHERE id = $3
		  AND status IN ('PROCESSANDO', 'ERRO_TEMPORARIO')
	`, erroCodigo, erroDescricao, notaID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// ─── XML oficial da NFS-e (#275) ────────────────────────────────────────────

// SetNFSeXMLKey registra onde está o XML da NFS-e no object storage.
func (r *NotaRepository) SetNFSeXMLKey(ctx context.Context, notaID uuid.UUID, key string) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais
		SET nfse_xml_key = $1, xml_retorno = NULL, updated_at = NOW()
		WHERE id = $2
	`, key, notaID)
	return err
}

// SetNFSeXMLRetorno guarda o XML da NFS-e no banco (sem object storage).
func (r *NotaRepository) SetNFSeXMLRetorno(ctx context.Context, notaID uuid.UUID, doc string) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais SET xml_retorno = $1, updated_at = NOW() WHERE id = $2
	`, doc, notaID)
	return err
}

// NFSeXMLKey devolve a chave do XML da NFS-e no object storage ("" se não houver).
func (r *NotaRepository) NFSeXMLKey(ctx context.Context, notaID uuid.UUID) (string, error) {
	var key *string
	err := r.db.Pool().QueryRow(ctx, `SELECT nfse_xml_key FROM notas_fiscais WHERE id = $1`, notaID).Scan(&key)
	if err != nil || key == nil {
		return "", err
	}
	return *key, nil
}

// FindSemXMLNFSe lista notas autorizadas/canceladas com chave de acesso e sem
// XML oficial guardado, que não foram tentadas há menos de retryAfter.
func (r *NotaRepository) FindSemXMLNFSe(ctx context.Context, retryAfter time.Duration, limit int) ([]NotaSemXMLNFSe, error) {
	rows, err := r.db.Pool().Query(ctx, `
		SELECT n.id,
		       COALESCE(n.empresa_id, n.mei_id) AS owner_id,
		       n.numero_nfse,
		       e.cert_secret_arn, m.cert_secret_arn
		FROM notas_fiscais n
		LEFT JOIN empresas e ON e.id = COALESCE(n.empresa_id, n.mei_id)
		LEFT JOIN meis m     ON m.id = n.mei_id
		WHERE n.status IN ('AUTORIZADA', 'CANCELADA')
		  AND n.nfse_xml_key IS NULL
		  AND (n.xml_retorno IS NULL OR n.xml_retorno NOT LIKE '<%')
		  AND length(n.numero_nfse) = 50
		  AND COALESCE(n.empresa_id, n.mei_id) IS NOT NULL
		  AND (n.nfse_xml_tentativa_em IS NULL
		       OR n.nfse_xml_tentativa_em < NOW() - make_interval(secs => $1))
		ORDER BY n.nfse_xml_tentativa_em NULLS FIRST, n.emitida_em DESC NULLS LAST
		LIMIT $2
	`, retryAfter.Seconds(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []NotaSemXMLNFSe
	for rows.Next() {
		var n NotaSemXMLNFSe
		var certEmpresa, certMEI *string
		if err := rows.Scan(&n.ID, &n.OwnerID, &n.ChaveAcesso, &certEmpresa, &certMEI); err != nil {
			return nil, err
		}
		for _, c := range []*string{certEmpresa, certMEI} {
			if c != nil && *c != "" && (len(n.CertRefs) == 0 || n.CertRefs[0] != *c) {
				n.CertRefs = append(n.CertRefs, *c)
			}
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// MarcarTentativaXMLNFSe registra uma tentativa sem sucesso de obter o XML.
func (r *NotaRepository) MarcarTentativaXMLNFSe(ctx context.Context, notaID uuid.UUID) error {
	_, err := r.db.Pool().Exec(ctx, `
		UPDATE notas_fiscais SET nfse_xml_tentativa_em = NOW() WHERE id = $1
	`, notaID)
	return err
}

// NomeMunicipio devolve "Nome - UF" do municipios_nfse ("" se não houver).
func (r *NotaRepository) NomeMunicipio(ctx context.Context, ibge string) string {
	var nome, uf string
	if err := r.db.Pool().QueryRow(ctx, `SELECT nome, uf FROM municipios_nfse WHERE ibge = $1`, ibge).Scan(&nome, &uf); err != nil {
		return ""
	}
	return nome + " - " + uf
}
