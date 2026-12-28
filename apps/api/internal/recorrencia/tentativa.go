package recorrencia

// Estado da tentativa de uma competência. A regra que manda em todas as outras:
// nunca duas notas para a mesma competência. Quem garante é o índice único em
// notas_fiscais (recorrencia_id, competencia) e, no reenvio, o mesmo número de
// DPS — a Receita não gera duas NFS-e para ele.

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

var (
	// ErrSemResposta indica que o envio saiu, mas não sabemos o que a Receita fez. A nota
	// fica PROCESSANDO e o reconciliador do worker resolve.
	ErrSemResposta = errors.New("receita sem resposta conclusiva")
	// ErrNotaJaExiste indica que já há nota viva desta recorrência nesta competência.
	ErrNotaJaExiste = errors.New("já existe nota desta recorrência nesta competência")
)

// ErrRecusada é a recusa definitiva: repetir sem mudar nada dá no mesmo.
type ErrRecusada struct{ Codigo, Motivo string }

func (e ErrRecusada) Error() string { return "recusada: " + e.Codigo + " " + e.Motivo }

// Códigos de recusa que não vêm da Receita.
const (
	RecusaDadosInvalidos = "DADOS_INVALIDOS"
	RecusaSemResposta    = "SEM_RESPOSTA"    // acabaram as tentativas; a nota não saiu
	RecusaSemConfirmacao = "SEM_CONFIRMACAO" // pode ter saído: conferir no portal
	// RecusaAvulsaPendente: a nota igual emitida à mão não saiu de
	// processamento. Some sozinha quando ela se resolver.
	RecusaAvulsaPendente = "AVULSA_PENDENTE"
)

// conferirAntes: a nota pode existir na Receita. Editar não reabre sozinho (só
// o pedido explícito) e o e-mail manda conferir antes de emitir à mão.
func conferirAntes(codigo string) bool {
	return codigo == RecusaSemConfirmacao
}

// Marcas em recusa_codigo sem recusada_em (a automação não está recusada).
const (
	// ReenvioPedido: a pessoa pediu para tentar de novo uma SEM_CONFIRMACAO; a
	// mesma nota é reenviada, com o mesmo número e conteúdo, até haver resposta.
	ReenvioPedido = "REENVIO_PEDIDO"
	// EmitidaAMao: a competência foi pulada porque a mesma nota saiu avulsa.
	EmitidaAMao = "EMITIDA_A_MAO"
)

// NotaAvulsa é a situação da nota igual emitida fora da automação.
type NotaAvulsa string

// Situações de NotaAvulsa.
const (
	SemAvulsa        NotaAvulsa = ""
	AvulsaPendente   NotaAvulsa = "PENDENTE"
	AvulsaAutorizada NotaAvulsa = "AUTORIZADA"
)

const (
	maxTentativas = 8 // 1h, 2h, 4h, 8h, 16h, 24h, 24h: pouco mais de 3 dias
	// prazoConfirmacao é a janela do reconciliador (FindParaReconciliar).
	prazoConfirmacao = 7 * 24 * time.Hour
)

// espera antes da próxima tentativa, depois de `feitas` anteriores. A folga de
// 5 min evita que o relógio do tick (1 h) pule uma rodada.
func espera(feitas int) time.Duration {
	d := 24 * time.Hour
	if feitas < 5 {
		d = time.Hour << feitas
	}
	return d - 5*time.Minute
}

// Tentativa acompanha o pedido do scheduler até o emissor.
type Tentativa struct {
	RecorrenciaID string
	NumeroDPS     int64  // 0 = alocar um novo
	XML           string // DPS assinada a reenviar como está ("" = montar)
	NotaID        string // preenchido = reenviar esta mesma nota, sem criar outra
	Conferir      bool   // com NotaID: só consultar a Receita, sem enviar
}

// chaveTentativa leva a Tentativa dentro do mapa do pedido.
const chaveTentativa = "_tentativa"

// NotaDaRecorrencia é a última nota emitida para uma competência.
type NotaDaRecorrencia struct {
	ID         string
	Status     string
	ErroCodigo string
	NumeroDPS  int64
	XML        string
	Criada     time.Time
}

func (n *NotaDaRecorrencia) naoRecebida() bool {
	return n != nil && n.Status == "ERRO_TEMPORARIO" && n.ErroCodigo == "NAO_RECEBIDA"
}

// viva espelha o predicado do índice único.
func (n *NotaDaRecorrencia) viva() bool {
	return n != nil && n.Status != "REJEITADA" && !n.naoRecebida()
}

type estadoRecorrencia interface {
	UltimaNota(ctx context.Context, id, competencia string) (*NotaDaRecorrencia, error)
	DadosHash(ctx context.Context, id string) (string, error)
	IniciarTentativa(ctx context.Context, id, dados string, espera time.Duration) error
	ZerarTentativas(ctx context.Context, id string) error
	Recusar(ctx context.Context, id, competencia, codigo, motivo string) (avisar bool, err error)
	Reabrir(ctx context.Context, id string) error
	NotaManual(ctx context.Context, id, competencia string) (NotaAvulsa, error)
	MarcarEmitidaAMao(ctx context.Context, id, competencia, motivo string) error
}

// UltimaNota devolve a autorizada, senão a mais recente; nil quando a
// competência ainda não tem nota.
func (r *Repository) UltimaNota(ctx context.Context, id, competencia string) (*NotaDaRecorrencia, error) {
	var n NotaDaRecorrencia
	err := r.pool.QueryRow(ctx, `
		SELECT id::text, status, COALESCE(erro_codigo, ''), numero_rps, COALESCE(xml_enviado, ''), created_at
		FROM notas_fiscais
		WHERE recorrencia_id = $1 AND competencia = $2
		ORDER BY (status = 'AUTORIZADA') DESC, created_at DESC
		LIMIT 1
	`, id, competencia).Scan(&n.ID, &n.Status, &n.ErroCodigo, &n.NumeroDPS, &n.XML, &n.Criada)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &n, nil
}

// DadosHash resume o que entra na DPS (recorrência, empresa e certificado).
// Mudou, a pessoa corrigiu alguma coisa: pelo painel, pela API ou no cadastro.
func (r *Repository) DadosHash(ctx context.Context, id string) (string, error) {
	var h string
	err := r.pool.QueryRow(ctx, `
		SELECT md5(jsonb_build_array(
			r.servico, r.tomador, r.proxima_emissao,
			e.tipo, e.regime_tributario, e.cnpj, e.razao_social, e.municipio_ibge,
			e.cnae, e.cep, e.inscricao_municipal, e.regime_apuracao_sn,
			e.ibscbs_cst_padrao, e.ibscbs_cclasstrib_padrao, e.ibscbs_cindop_padrao,
			e.cert_secret_arn, e.cert_valid_until
		)::text)
		FROM nota_recorrencias r
		LEFT JOIN empresas e ON e.id = COALESCE(r.empresa_id, r.mei_id)
		WHERE r.id = $1
	`, id).Scan(&h)
	return h, err
}

// IniciarTentativa conta a tentativa ANTES do envio: se o processo cair no meio,
// a espera já vale.
func (r *Repository) IniciarTentativa(ctx context.Context, id, dados string, espera time.Duration) error {
	_, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias
		SET tentativas = tentativas + 1,
		    proxima_tentativa_em = NOW() + make_interval(secs => $3),
		    tentativa_dados = $2,
		    updated_at = NOW()
		WHERE id = $1
	`, id, dados, espera.Seconds())
	return err
}

// ZerarTentativas tira a espera (usado quando o problema não é de envio).
func (r *Repository) ZerarTentativas(ctx context.Context, id string) error {
	_, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias SET tentativas = 0, proxima_tentativa_em = NULL WHERE id = $1
	`, id)
	return err
}

// Recusar para as tentativas da competência. avisar é true só na primeira recusa
// dela, mesmo que a recorrência seja reaberta e recusada de novo.
func (r *Repository) Recusar(ctx context.Context, id, competencia, codigo, motivo string) (bool, error) {
	var avisar bool
	err := r.pool.QueryRow(ctx, `
		UPDATE nota_recorrencias n
		SET recusada_em = NOW(), recusa_competencia = $2, recusa_codigo = left($3, 20), recusa_motivo = $4,
		    recusa_avisada_competencia = $2, proxima_tentativa_em = NULL, updated_at = NOW()
		FROM (SELECT recusa_avisada_competencia AS antes FROM nota_recorrencias WHERE id = $1 FOR UPDATE) a
		WHERE n.id = $1
		RETURNING a.antes IS DISTINCT FROM $2
	`, id, competencia, codigo, motivo).Scan(&avisar)
	return avisar, err
}

// Reabrir tira a recusa e zera a contagem. recusa_competencia fica, para a
// próxima rodada saber que está retomando.
func (r *Repository) Reabrir(ctx context.Context, id string) error {
	_, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias
		SET recusada_em = NULL, recusa_codigo = NULL, recusa_motivo = NULL,
		    tentativas = 0, proxima_tentativa_em = NULL, updated_at = NOW()
		WHERE id = $1
	`, id)
	return err
}

// NotaManual procura a mesma nota (tomador, competência, serviço e valor)
// emitida fora da automação. Autorizada ganha de pendente; rejeitada, cancelada
// e não recebida não contam. Serviço é o código NBS, o de tributação nacional e
// a descrição, sem diferença de caixa e espaços.
func (r *Repository) NotaManual(ctx context.Context, id, competencia string) (NotaAvulsa, error) {
	var situacao string
	err := r.pool.QueryRow(ctx, `
		SELECT CASE WHEN n.status = 'AUTORIZADA' THEN 'AUTORIZADA' ELSE 'PENDENTE' END
		FROM nota_recorrencias r
		JOIN notas_fiscais n ON n.empresa_id = COALESCE(r.empresa_id, r.mei_id)
		  OR (n.empresa_id IS NULL AND n.mei_id = COALESCE(r.empresa_id, r.mei_id))
		CROSS JOIN LATERAL (SELECT n.dados_emissao->'servico' AS nota, r.servico AS auto) s
		WHERE r.id = $1
		  AND n.recorrencia_id IS NULL
		  AND left(n.competencia, 7) = $2
		  AND regexp_replace(n.tomador_doc, '\D', '', 'g') = regexp_replace(r.tomador->>'documento', '\D', '', 'g')
		  AND n.valor_servico = CASE WHEN jsonb_typeof(r.servico->'valor') = 'number'
		                             THEN round((r.servico->>'valor')::numeric, 2) END
		  AND regexp_replace(s.nota->>'codigo_nbs', '\D', '', 'g') = regexp_replace(s.auto->>'codigo_nbs', '\D', '', 'g')
		  AND COALESCE(NULLIF(s.nota->>'codigo_tributacao_nacional', ''), left(regexp_replace(s.nota->>'codigo_nbs', '\D', '', 'g'), 6))
		    = COALESCE(NULLIF(s.auto->>'codigo_tributacao_nacional', ''), left(regexp_replace(s.auto->>'codigo_nbs', '\D', '', 'g'), 6))
		  AND lower(btrim(regexp_replace(s.nota->>'discriminacao', '\s+', ' ', 'g')))
		    = lower(btrim(regexp_replace(s.auto->>'discriminacao', '\s+', ' ', 'g')))
		  AND n.status IN ('PROCESSANDO', 'AUTORIZADA', 'ERRO_TEMPORARIO')
		  AND COALESCE(n.erro_codigo, '') <> 'NAO_RECEBIDA'
		ORDER BY (n.status = 'AUTORIZADA') DESC
		LIMIT 1
	`, id, competencia).Scan(&situacao)
	if errors.Is(err, pgx.ErrNoRows) {
		return SemAvulsa, nil
	}
	return NotaAvulsa(situacao), err
}

// MarcarEmitidaAMao deixa registrado, para o painel, que a competência foi
// pulada. Some na emissão seguinte.
func (r *Repository) MarcarEmitidaAMao(ctx context.Context, id, competencia, motivo string) error {
	_, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias
		SET recusa_competencia = $2, recusa_codigo = $3, recusa_motivo = $4, updated_at = NOW()
		WHERE id = $1
	`, id, competencia, EmitidaAMao, motivo)
	return err
}

// TentarNovamente é o pedido da pessoa para tentar de novo uma recusada. Repetir
// o pedido antes da próxima emissão não faz nada.
func (r *Repository) TentarNovamente(ctx context.Context, id string, a Alcance) error {
	tag, err := r.pool.Exec(ctx, `
		UPDATE nota_recorrencias
		SET recusada_em = NULL,
		    recusa_codigo = CASE WHEN recusa_codigo = $2 THEN $3 END,
		    recusa_motivo = NULL, tentativas = 0, proxima_tentativa_em = NULL, updated_at = NOW()
		WHERE id = $1 AND ativo = true AND recusada_em IS NOT NULL`+a.filtro(4),
		id, RecusaSemConfirmacao, ReenvioPedido, a.Empresa, a.Conta)
	if err != nil || tag.RowsAffected() > 0 {
		return err
	}
	rec, err := r.Get(ctx, id, a)
	if err != nil {
		return err
	}
	reaberta := rec.RecusaCompetencia != "" && (rec.RecusaCodigo == "" || rec.RecusaCodigo == ReenvioPedido)
	if reaberta || rec.RecusadaEm != nil {
		return nil
	}
	return ErrNaoRecusada
}

// ErrNaoRecusada indica que não há recusa para tentar de novo.
var ErrNaoRecusada = errors.New("recorrencia não está recusada")
