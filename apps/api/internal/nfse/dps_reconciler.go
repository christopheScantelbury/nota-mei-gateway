package nfse

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/webhook"
	"github.com/google/uuid"
	"github.com/rs/zerolog/log"
)

// Reconciliação de DPS sem resposta (issue #273).
//
// Quando o POST /nfse da SEFIN Nacional cai em timeout/5xx, o handler devolve
// 202 e deixa a nota em PROCESSANDO sem chave de acesso. A Receita pode ter
// autorizado mesmo assim — reemitir geraria NFS-e em duplicidade. O
// DPSReconciler consulta GET /dps/{idDps} para essas notas:
//   - existe  → AUTORIZADA (conta na cota + webhook), como se o POST tivesse respondido;
//   - 200 sem prova de que a NFS-e é desta DPS (dhEmi) → AGUARDANDO_RECEITA;
//   - 404     → ERRO_TEMPORARIO "NAO_RECEBIDA": seguro emitir de novo;
//   - erro    → ERRO_TEMPORARIO "AGUARDANDO_RECEITA" (não reemitir ainda); tenta de novo no próximo ciclo.

// Códigos e descrições gravados em erro_codigo/erro_descricao pelo reconciliador.
const (
	ErroCodigoAguardandoReceita = "AGUARDANDO_RECEITA"
	ErroCodigoNaoRecebida       = "NAO_RECEBIDA"

	ErroDescricaoAguardandoReceita = "Aguardando confirmação da Receita. Não emita esta nota novamente por enquanto — o status é atualizado automaticamente."
	ErroDescricaoNaoRecebida       = "A Receita não recebeu esta nota. Pode emitir novamente."

	// DefaultReconcileAge precisa ser maior que a duração máxima do envio
	// (4 tentativas de 30s + backoff 1/4/16s ≈ 2min21s), senão a consulta
	// pode responder 404 para uma DPS que ainda está sendo enviada.
	DefaultReconcileAge      = 5 * time.Minute
	DefaultReconcileInterval = time.Minute

	reconcileLockKey = "nfs:reconcile:lock"
	reconcileLockTTL = 50 * time.Second
)

var idDPSRe = regexp.MustCompile(`Id="(DPS[0-9]{42})"`)

// extractIDDPS lê o Id da infDPS do XML assinado que foi enviado.
func extractIDDPS(xmlEnviado string) string {
	m := idDPSRe.FindStringSubmatch(xmlEnviado)
	if m == nil {
		return ""
	}
	return m[1]
}

// IDDPSDoXML lê o Id da DPS de um XML assinado ("" se não houver).
func IDDPSDoXML(xmlEnviado string) string { return extractIDDPS(xmlEnviado) }

// idDPSDaNota usa o Id gravado no XML enviado quando ele está no banco; senão
// (XML só no storage, desde o STOR-01) recalcula como o DPSBuilder:
// município + CNPJ + série + número da DPS.
func idDPSDaNota(n NotaParaReconciliar) string {
	if n.XMLEnviado != nil {
		if id := extractIDDPS(*n.XMLEnviado); id != "" {
			return id
		}
	}
	if n.NumeroDPS <= 0 || n.CNPJ == "" || n.MunicipioIBGE == "" {
		return ""
	}
	id := document.IDDPS(n.MunicipioIBGE, n.CNPJ, n.NumeroDPS)
	if !idDPSRe.MatchString(`Id="` + id + `"`) {
		return ""
	}
	return id
}

// ─── dependências (interfaces para teste) ───────────────────────────────────

type reconcileRepo interface {
	FindParaReconciliar(ctx context.Context, olderThan time.Duration, limit int) ([]NotaParaReconciliar, error)
	Autorizar(ctx context.Context, notaID uuid.UUID, numeroNFSe, codVerificacao, xmlRetorno string) (bool, error)
	MarcarErroTemporarioReconciliacao(ctx context.Context, notaID uuid.UUID, erroCodigo, erroDescricao string) (bool, error)
}

type dpsConsultor interface {
	ConsultarDPSPorID(ctx context.Context, idDPS string, cert *tls.Certificate) (*NacionalSuccess, error)
	ConsultarNFSe(ctx context.Context, chaveAcesso string, cert *tls.Certificate) ([]byte, error)
}

// leitorXML lê do object storage o XML que saiu do banco (STOR-01).
type leitorXML interface {
	Get(ctx context.Context, key string) ([]byte, error)
}

// EmpresaEmissaoCounter incrementa o contador mensal de uma empresa ME/EPP.
type EmpresaEmissaoCounter interface {
	IncrementEmitidasEmpresa(ctx context.Context, empresaID uuid.UUID) (int, error)
}

// WebhookPublisher publica o evento de nota finalizada.
type WebhookPublisher interface {
	Publish(ctx context.Context, msg webhook.DeliveryMessage) error
}

// DPSReconciler substitui o StuckPoller no caminho DPS.
type DPSReconciler struct {
	repo      reconcileRepo
	consultor dpsConsultor
	certs     CertLoader
	counter   EmpresaEmissaoCounter // opcional
	publisher WebhookPublisher      // opcional
	locker    StuckLocker           // opcional
	store     leitorXML             // opcional
	age       time.Duration
	interval  time.Duration
	limit     int
}

// NewDPSReconciler cria o reconciliador.
func NewDPSReconciler(repo reconcileRepo, consultor dpsConsultor, certs CertLoader, age, interval time.Duration, limit int) *DPSReconciler {
	return &DPSReconciler{repo: repo, consultor: consultor, certs: certs, age: age, interval: interval, limit: limit}
}

// WithCounter define o contador de emissões (cota) usado ao autorizar.
func (r *DPSReconciler) WithCounter(c EmpresaEmissaoCounter) *DPSReconciler { r.counter = c; return r }

// WithPublisher define o publicador de webhooks.
func (r *DPSReconciler) WithPublisher(p WebhookPublisher) *DPSReconciler { r.publisher = p; return r }

// WithLocker define o lock distribuído que evita varreduras concorrentes.
func (r *DPSReconciler) WithLocker(l StuckLocker) *DPSReconciler { r.locker = l; return r }

// WithStore define onde ler o XML enviado que não está mais no banco.
func (r *DPSReconciler) WithStore(s leitorXML) *DPSReconciler { r.store = s; return r }

// comprovar diz se a NFS-e da chave saiu da DPS desta nota. O número da DPS
// sozinho não prova: ele pode ter virado NFS-e por outra DPS.
func (r *DPSReconciler) comprovar(ctx context.Context, n NotaParaReconciliar, chave string, cert *tls.Certificate) error {
	var enviado []byte
	switch {
	case n.XMLEnviado != nil && *n.XMLEnviado != "":
		enviado = []byte(*n.XMLEnviado)
	case n.XMLS3Key != nil && r.store != nil:
		var err error
		if enviado, err = r.store.Get(ctx, *n.XMLS3Key); err != nil {
			return fmt.Errorf("ler o XML enviado: %w", err)
		}
	default:
		return errors.New("XML enviado indisponível")
	}
	doc, err := r.consultor.ConsultarNFSe(ctx, chave, cert)
	if err != nil {
		return fmt.Errorf("consultar o XML da NFS-e: %w", err)
	}
	if !GeradaPorDPS(doc, string(enviado)) {
		return errors.New("a NFS-e deste número não é desta DPS")
	}
	return nil
}

// Run varre imediatamente e depois a cada interval, até ctx ser cancelado.
func (r *DPSReconciler) Run(ctx context.Context) {
	log.Ctx(ctx).Info().Dur("age", r.age).Dur("interval", r.interval).Msg("dps reconciler started")
	r.sweep(ctx)
	ticker := time.NewTicker(r.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			r.sweep(ctx)
		}
	}
}

func (r *DPSReconciler) sweep(ctx context.Context) {
	if r.locker != nil {
		ok, err := r.locker.Acquire(ctx, reconcileLockKey, reconcileLockTTL)
		if err != nil {
			log.Ctx(ctx).Error().Err(err).Msg("dps reconciler: falha ao obter lock")
			return
		}
		if !ok {
			return
		}
	}
	notas, err := r.repo.FindParaReconciliar(ctx, r.age, r.limit)
	if err != nil {
		log.Ctx(ctx).Error().Err(err).Msg("dps reconciler: query falhou")
		return
	}
	for _, n := range notas {
		r.reconciliar(ctx, n)
	}
}

func (r *DPSReconciler) reconciliar(ctx context.Context, n NotaParaReconciliar) {
	l := log.Ctx(ctx).With().Str("nota_id", n.ID.String()).Str("status", n.Status).Logger()

	aguardar := func(motivo string, err error) {
		l.Warn().Err(err).Str("motivo", motivo).Msg("dps reconciler: sem resposta conclusiva da Receita — tenta de novo no próximo ciclo")
		if _, mErr := r.repo.MarcarErroTemporarioReconciliacao(ctx, n.ID, ErroCodigoAguardandoReceita, ErroDescricaoAguardandoReceita); mErr != nil {
			l.Error().Err(mErr).Msg("dps reconciler: falha ao marcar AGUARDANDO_RECEITA")
		}
	}

	idDPS := idDPSDaNota(n)
	if idDPS == "" {
		aguardar("sem id da DPS (xml_enviado vazio e dados da empresa incompletos)", nil)
		return
	}
	if n.CertSecretARN == nil || *n.CertSecretARN == "" {
		aguardar("empresa sem certificado", nil)
		return
	}
	cert, err := r.certs.GetCert(ctx, *n.CertSecretARN)
	if err != nil {
		aguardar("falha ao carregar certificado", err)
		return
	}

	res, err := r.consultor.ConsultarDPSPorID(ctx, idDPS, cert)
	switch {
	case errors.Is(err, ErrDPSNaoEncontrada):
		if _, mErr := r.repo.MarcarErroTemporarioReconciliacao(ctx, n.ID, ErroCodigoNaoRecebida, ErroDescricaoNaoRecebida); mErr != nil {
			l.Error().Err(mErr).Msg("dps reconciler: falha ao marcar NAO_RECEBIDA")
			return
		}
		l.Info().Str("id_dps", idDPS).Msg("dps reconciler: DPS não existe na Receita — liberada para reemissão")
	case err != nil:
		aguardar("consulta GET /dps falhou", err)
	default:
		if err := r.comprovar(ctx, n, res.ChaveAcesso, cert); err != nil {
			aguardar("sem comprovar que a NFS-e é desta DPS", err)
			return
		}
		// GET /dps/{id} não traz o XML da NFS-e: o XMLBackfill (API) busca em
		// GET /nfse/{chave} e o download também, sob demanda (#275).
		updated, aErr := r.repo.Autorizar(ctx, n.ID, res.ChaveAcesso, "", "")
		if aErr != nil {
			l.Error().Err(aErr).Msg("dps reconciler: falha ao autorizar nota")
			return
		}
		if !updated {
			return // finalizada por outro caminho
		}
		l.Info().Str("chave_acesso", res.ChaveAcesso).Msg("dps reconciler: nota AUTORIZADA pela Receita (resposta do envio tinha se perdido)")
		if r.counter != nil {
			if _, cErr := r.counter.IncrementEmitidasEmpresa(ctx, n.EmpresaID); cErr != nil {
				l.Error().Err(cErr).Msg("dps reconciler: falha ao incrementar contador")
			}
		}
		if r.publisher != nil && n.WebhookURL != nil && *n.WebhookURL != "" {
			msg := webhook.DeliveryMessage{
				NotaID:     n.ID.String(),
				Event:      webhook.EventAutorizada,
				Status:     "AUTORIZADA",
				NumeroNFSe: res.ChaveAcesso,
				WebhookURL: *n.WebhookURL,
				EmitidaEm:  time.Now().UTC(),
			}
			if pErr := r.publisher.Publish(ctx, msg); pErr != nil {
				l.Error().Err(pErr).Msg("dps reconciler: falha ao publicar webhook")
			}
		}
	}
}
