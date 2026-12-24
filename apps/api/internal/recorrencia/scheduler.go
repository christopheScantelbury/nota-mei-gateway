package recorrencia

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/rs/zerolog"
)

// SchedulerLocker is the minimal interface needed to acquire a distributed lock.
// Satisfied by billing.RedisLocker (the same locker used by the Poller and Requeuer).
type SchedulerLocker interface {
	Acquire(ctx context.Context, key string, ttl time.Duration) (bool, error)
}

const (
	schedulerLockKey = "rec:scheduler:lock"
	// schedulerLockTTL must exceed the scheduler interval so only one API replica
	// runs the tick at a time. With a 1 h interval the lock TTL is 55 min —
	// short enough to self-heal if the holding instance crashes mid-tick.
	schedulerLockTTL = 55 * time.Minute
)

// NotaEmissor is a minimal interface used by the Scheduler to emit notas.
// The real implementation is provided by the nfse handler/service layer;
// a NoopEmissor stub is used during development and tests.
type NotaEmissor interface {
	EmitirNota(ctx context.Context, empresaID string, req map[string]interface{}) (string, error)
}

// NoopEmissor is a no-op stub that satisfies NotaEmissor.
// It logs the intent without making any real API calls.
type NoopEmissor struct{}

// EmitirNota implements NotaEmissor by returning a fake nota_id.
func (NoopEmissor) EmitirNota(_ context.Context, meiID string, req map[string]interface{}) (string, error) {
	return "noop-nota-id", nil
}

// Scheduler polls for due recorrencias and emits notas on their schedule.
type Scheduler struct {
	repo     *Repository
	emissor  NotaEmissor
	log      zerolog.Logger
	interval time.Duration
	locker   SchedulerLocker // optional; nil disables distributed locking (not recommended in prod)
	emailCfg emailConfigReader
	pendente pendenciaCertificado // nil sem repo (testes)
	aviso    AvisoSemCertificado  // opcional
	estado   estadoRecorrencia    // nil sem repo (testes)
}

// pendenciaCertificado guarda a marca "pendente de certificado" (#268/#270).
type pendenciaCertificado interface {
	MarcarPendenteCertificado(ctx context.Context, id string) (bool, error)
	LimparPendenteCertificado(ctx context.Context, id string) error
	ContatoDono(ctx context.Context, id string) (email, razaoSocial string, err error)
}

// AvisoSemCertificado avisa o dono que a automação parou: por falta do A1 ou
// porque a nota de uma competência foi recusada.
type AvisoSemCertificado interface {
	SendRecorrenciaSemCertificado(ctx context.Context, toEmail, razaoSocial, nomeRecorrencia string) error
	SendRecorrenciaRecusada(ctx context.Context, toEmail, razaoSocial, nomeRecorrencia, competencia, motivo, codigo string) error
}

// WithAvisoSemCertificado liga o e-mail ao dono quando faltar o certificado.
func (s *Scheduler) WithAvisoSemCertificado(a AvisoSemCertificado) *Scheduler {
	s.aviso = a
	return s
}

// emailConfigReader lê a opção de e-mail ao tomador de uma recorrência.
type emailConfigReader interface {
	EmailConfig(ctx context.Context, id string) (bool, string, error)
}

// NewScheduler creates a Scheduler.
// interval controls how often the scheduler checks for due records.
// Pass time.Hour for production usage.
//
// Always attach a locker via WithLocker when running more than one API replica;
// without it both instances will query ListDue simultaneously and attempt to emit
// the same recorrencias twice.
func NewScheduler(repo *Repository, emissor NotaEmissor, interval time.Duration) *Scheduler {
	s := &Scheduler{
		repo:     repo,
		emissor:  emissor,
		log:      zerolog.Ctx(context.Background()).With().Str("component", "recorrencia_scheduler").Logger(),
		interval: interval,
	}
	if repo != nil {
		s.emailCfg = repo
		s.pendente = repo
		s.estado = repo
	}
	return s
}

// WithLocker attaches a distributed lock so that only one API replica runs
// the scheduler tick at a time (prevents double-emission with numReplicas > 1).
func (s *Scheduler) WithLocker(l SchedulerLocker) *Scheduler {
	s.locker = l
	return s
}

// Run starts the scheduler loop. It blocks until ctx is cancelled.
// Call it in a goroutine: go sched.Run(ctx).
func (s *Scheduler) Run(ctx context.Context) {
	s.log.Info().Dur("interval", s.interval).Msg("scheduler iniciado")

	ticker := time.NewTicker(s.interval)
	defer ticker.Stop()

	// Run immediately on startup so there is no delay on first boot.
	s.tick(ctx)

	for {
		select {
		case <-ctx.Done():
			s.log.Info().Msg("scheduler encerrado")
			return
		case <-ticker.C:
			s.tick(ctx)
		}
	}
}

// Tick roda uma rodada agora (usado pelos testes de integração).
func (s *Scheduler) Tick(ctx context.Context) { s.tick(ctx) }

// tick performs one scheduler cycle: query due records, attempt emission.
func (s *Scheduler) tick(ctx context.Context) {
	// Distributed lock: with numReplicas=2 both instances would fire simultaneously
	// without this guard, causing each recorrencia to be emitted twice per cycle.
	if s.locker != nil {
		acquired, err := s.locker.Acquire(ctx, schedulerLockKey, schedulerLockTTL)
		if err != nil {
			s.log.Error().Err(err).Msg("scheduler: failed to acquire distributed lock — skipping tick")
			return
		}
		if !acquired {
			s.log.Debug().Msg("scheduler: another instance holds the lock — skipping tick")
			return
		}
	} else {
		s.log.Warn().Msg("scheduler: no distributed lock configured — double-emission risk with multiple replicas (wire WithLocker)")
	}

	due, err := s.repo.ListDue(ctx, time.Now())
	if err != nil {
		s.log.Error().Err(err).Msg("erro ao buscar recorrencias vencidas")
		return
	}

	for _, rec := range due {
		s.process(ctx, rec)
	}
}

// process attempts to emit a nota for a single recorrencia.
func (s *Scheduler) process(ctx context.Context, rec Recorrencia) {
	logger := s.log.With().
		Str("recorrencia_id", rec.ID).
		Str("mei_id", rec.MeiID).
		Logger()

	// Antes de tudo (inclusive e-mail): sem saber por qual empresa, nada sai.
	if rec.Inconsistente {
		logger.Error().Str("empresa_id", rec.EmpresaID).
			Msg("recorrência: empresa_id não combina com mei_id — nada foi emitido")
		return
	}

	// Derive competencia (YYYY-MM) from proxima_emissao.
	competencia := ""
	if len(rec.ProximaEmissao) >= 7 {
		competencia = rec.ProximaEmissao[:7] // "YYYY-MM"
	}

	// Build the emission request map from stored JSONB blobs.
	var servicoMap, tomadorMap map[string]interface{}
	if err := json.Unmarshal(rec.Servico, &servicoMap); err != nil {
		logger.Error().Err(err).Msg("servico JSONB inválido — pulando recorrencia")
		return
	}
	if err := json.Unmarshal(rec.Tomador, &tomadorMap); err != nil {
		logger.Error().Err(err).Msg("tomador JSONB inválido — pulando recorrencia")
		return
	}

	req := map[string]interface{}{
		"servico":     servicoMap,
		"tomador":     tomadorMap,
		"competencia": competencia,
	}
	if rec.WebhookURL != "" {
		req["webhook_url"] = rec.WebhookURL
	}
	// #274: opção "enviar e-mail ao tomador" da automação (padrão ligado).
	if s.emailCfg != nil {
		if enviar, destino, cfgErr := s.emailCfg.EmailConfig(ctx, rec.ID); cfgErr != nil {
			logger.Warn().Err(cfgErr).Msg("não foi possível ler a opção de e-mail da recorrência")
		} else if enviar {
			req["enviar_email_tomador"] = true
			if destino != "" {
				req["email_destino"] = destino
			}
		}
	}

	retomada := ""
	if s.estado != nil {
		tentativa, retoma, emitir := s.preparar(ctx, rec, competencia)
		if !emitir {
			return
		}
		req[chaveTentativa] = tentativa
		if retoma {
			retomada = competencia
		}
	}

	notaID, err := s.emissor.EmitirNota(ctx, rec.Emitente(), req)
	if errors.Is(err, ErrSemCertificado) {
		// Sem certificado nada foi enviado: não gasta tentativa.
		if s.estado != nil {
			if zErr := s.estado.ZerarTentativas(ctx, rec.ID); zErr != nil {
				logger.Warn().Err(zErr).Msg("não foi possível zerar as tentativas da recorrência")
			}
		}
		s.pendenteCertificado(ctx, rec, err)
		return
	}
	var recusa ErrRecusada
	if errors.As(err, &recusa) {
		s.recusar(ctx, rec, competencia, recusa.Codigo, recusa.Motivo)
		return
	}
	if errors.Is(err, ErrSemResposta) || errors.Is(err, ErrNotaJaExiste) {
		logger.Warn().Err(err).Str("nota_id", notaID).Str("competencia", competencia).
			Msg("recorrência aguardando a confirmação da Receita")
		return
	}
	if err != nil {
		logger.Error().
			Err(err).
			Bool("success", false).
			Str("competencia", competencia).
			Msg("falha ao emitir nota recorrente")
		return
	}

	s.concluir(ctx, rec, notaID, competencia, retomada)
}

// preparar decide, olhando as notas desta competência, se há o que enviar agora.
// Na dúvida não envia: nota a mais não se desfaz.
func (s *Scheduler) preparar(ctx context.Context, rec Recorrencia, competencia string) (t Tentativa, retoma, emitir bool) {
	logger := s.log.With().Str("recorrencia_id", rec.ID).Str("competencia", competencia).Logger()
	falhou := func(err error) (Tentativa, bool, bool) {
		logger.Error().Err(err).Msg("recorrência: não foi possível ler ou gravar o estado — nada foi enviado")
		return Tentativa{}, false, false
	}

	nota, err := s.estado.UltimaNota(ctx, rec.ID, competencia)
	if err != nil {
		return falhou(err)
	}
	if nota != nil && (nota.Status == "AUTORIZADA" || nota.Status == "CANCELADA") {
		s.concluir(ctx, rec, "", competencia, competencia)
		return Tentativa{}, false, false
	}
	// Retomando (ou recusada): quem já emitiu à mão a mesma nota não recebe
	// outra, e a automação segue sem precisar editar nada.
	retoma = nota != nil || rec.Tentativas > 0 || rec.RecusaCompetencia == competencia
	if retoma {
		avulsa, err := s.estado.NotaManual(ctx, rec.ID, competencia)
		if err != nil {
			return falhou(err)
		}
		switch avulsa {
		case AvulsaAutorizada:
			s.pular(ctx, rec, competencia)
			return Tentativa{}, false, false
		case AvulsaPendente:
			logger.Info().Msg("recorrência: aguardando o resultado da nota avulsa igual")
			s.esperarAvulsa(ctx, rec, competencia)
			return Tentativa{}, false, false
		}
		// A nota avulsa se resolveu sem autorizar: a automação volta sozinha.
		if rec.RecusadaEm != nil && rec.RecusaCompetencia == competencia && rec.RecusaCodigo == RecusaAvulsaPendente {
			if err := s.estado.Reabrir(ctx, rec.ID); err != nil {
				return falhou(err)
			}
			rec.RecusadaEm, rec.Tentativas, rec.ProximaTentativaEm = nil, 0, nil
		}
	}
	if rec.RecusaCodigo == ReenvioPedido && rec.RecusaCompetencia == competencia && nota.viva() {
		return s.prepararReenvio(ctx, rec, competencia, nota)
	}
	dados, err := s.estado.DadosHash(ctx, rec.ID)
	if err != nil {
		return falhou(err)
	}
	if rec.RecusadaEm != nil {
		mesma := rec.RecusaCompetencia == competencia
		if mesma && (conferirAntes(rec.RecusaCodigo) || dados == rec.TentativaDados) {
			return Tentativa{}, false, false
		}
		// A pessoa corrigiu os dados (ou mudou a data).
		if err := s.estado.Reabrir(ctx, rec.ID); err != nil {
			return falhou(err)
		}
		rec.Tentativas, rec.ProximaTentativaEm = 0, nil
	}
	if nota.viva() {
		if time.Since(nota.Criada) > prazoConfirmacao {
			s.recusar(ctx, rec, competencia, RecusaSemConfirmacao,
				"Não conseguimos confirmar com a Receita se esta nota foi emitida.")
		}
		return Tentativa{}, false, false
	}
	if rec.ProximaTentativaEm != nil && rec.ProximaTentativaEm.After(time.Now()) {
		return Tentativa{}, false, false
	}
	if rec.Tentativas >= maxTentativas {
		s.recusar(ctx, rec, competencia, RecusaSemResposta,
			"Tentamos várias vezes durante três dias e a emissão não se completou.")
		return Tentativa{}, false, false
	}

	t = Tentativa{RecorrenciaID: rec.ID}
	if nota.naoRecebida() {
		// Mesmo número: se a Receita tiver a anterior, não gera outra.
		t.NumeroDPS = nota.NumeroDPS
		if dados == rec.TentativaDados {
			t.XML = nota.XML
		}
	}
	if err := s.estado.IniciarTentativa(ctx, rec.ID, dados, espera(rec.Tentativas)); err != nil {
		return falhou(err)
	}
	return t, retoma, true
}

// esperarAvulsa conta a espera pela nota avulsa como tentativa; no limite, marca
// que precisa de atenção (um aviso só).
func (s *Scheduler) esperarAvulsa(ctx context.Context, rec Recorrencia, competencia string) {
	jaMarcada := rec.RecusadaEm != nil && rec.RecusaCompetencia == competencia
	if jaMarcada || (rec.ProximaTentativaEm != nil && rec.ProximaTentativaEm.After(time.Now())) {
		return
	}
	if rec.Tentativas >= maxTentativas {
		s.recusar(ctx, rec, competencia, RecusaAvulsaPendente,
			"A nota igual que você emitiu à mão continua em processamento.")
		return
	}
	if err := s.estado.IniciarTentativa(ctx, rec.ID, rec.TentativaDados, espera(rec.Tentativas)); err != nil {
		s.log.Error().Err(err).Str("recorrencia_id", rec.ID).Msg("recorrência: não foi possível gravar a espera")
	}
}

// prepararReenvio trata o pedido explícito sobre uma nota sem confirmação:
// mesma nota, mesmo número e mesmo conteúdo, para a Receita recusar a repetição
// se já a tiver. Nunca gera número novo.
func (s *Scheduler) prepararReenvio(ctx context.Context, rec Recorrencia, competencia string, nota *NotaDaRecorrencia) (Tentativa, bool, bool) {
	if rec.ProximaTentativaEm != nil && rec.ProximaTentativaEm.After(time.Now()) {
		return Tentativa{}, false, false
	}
	if nota.XML == "" || rec.Tentativas >= maxTentativas {
		s.recusar(ctx, rec, competencia, RecusaSemConfirmacao,
			"Não conseguimos confirmar com a Receita se esta nota foi emitida.")
		return Tentativa{}, false, false
	}
	if err := s.estado.IniciarTentativa(ctx, rec.ID, rec.TentativaDados, espera(rec.Tentativas)); err != nil {
		s.log.Error().Err(err).Str("recorrencia_id", rec.ID).Msg("recorrência: não foi possível gravar o estado — nada foi enviado")
		return Tentativa{}, false, false
	}
	return Tentativa{RecorrenciaID: rec.ID, NotaID: nota.ID, NumeroDPS: nota.NumeroDPS, XML: nota.XML,
		Conferir: nota.ErroCodigo == nfse.CodigoDPSJaExiste}, true, true
}

// pular avança a competência que já saiu avulsa e registra o motivo.
func (s *Scheduler) pular(ctx context.Context, rec Recorrencia, competencia string) {
	logger := s.log.With().Str("recorrencia_id", rec.ID).Str("competencia", competencia).Logger()
	logger.Info().Msg("recorrência: a mesma nota já saiu avulsa nesta competência — avançando")
	if !s.concluir(ctx, rec, "", competencia, competencia) {
		return
	}
	mes := competencia
	if len(competencia) == 7 {
		mes = competencia[5:] + "/" + competencia[:4]
	}
	if err := s.estado.MarcarEmitidaAMao(ctx, rec.ID, competencia,
		"A nota de "+mes+" já tinha sido emitida à mão; a automação não emitiu outra."); err != nil {
		logger.Error().Err(err).Msg("não foi possível registrar que a competência foi pulada")
	}
}

// concluir limpa as pendências e avança o agendamento.
func (s *Scheduler) concluir(ctx context.Context, rec Recorrencia, notaID, competencia, retomada string) bool {
	logger := s.log.With().Str("recorrencia_id", rec.ID).Str("competencia", competencia).Logger()
	if s.pendente != nil {
		if clrErr := s.pendente.LimparPendenteCertificado(ctx, rec.ID); clrErr != nil {
			logger.Warn().Err(clrErr).Msg("não foi possível limpar a marca de pendente de certificado")
		}
	}
	if markErr := s.repo.MarkEmitted(ctx, rec.ID, time.Now(), retomada); markErr != nil {
		logger.Error().Err(markErr).Str("nota_id", notaID).
			Msg("nota emitida mas falha ao avançar proxima_emissao")
		return false
	}
	logger.Info().Bool("success", true).Str("nota_id", notaID).Msg("nota recorrente emitida com sucesso")
	return true
}

// recusar para de tentar a competência e avisa o dono UMA vez. Warn, não Error:
// quem resolve é o cliente, que recebe o e-mail e vê o motivo na lista.
func (s *Scheduler) recusar(ctx context.Context, rec Recorrencia, competencia, codigo, motivo string) {
	logger := s.log.With().Str("recorrencia_id", rec.ID).Str("competencia", competencia).Str("codigo", codigo).Logger()
	logger.Warn().Str("motivo", motivo).Msg("recorrência recusada — parou de tentar")
	if s.estado == nil {
		return
	}
	avisar, err := s.estado.Recusar(ctx, rec.ID, competencia, codigo, motivo)
	if err != nil {
		logger.Error().Err(err).Msg("não foi possível marcar a recorrência como recusada")
		return
	}
	if !avisar || s.aviso == nil || s.pendente == nil {
		return
	}
	email, razao, err := s.pendente.ContatoDono(ctx, rec.ID)
	if err != nil || email == "" {
		logger.Error().Err(err).Msg("recorrência recusada: dono sem e-mail — aviso não enviado")
		return
	}
	if err := s.aviso.SendRecorrenciaRecusada(ctx, email, razao, rec.Nome, competencia, motivo, codigo); err != nil {
		logger.Error().Err(err).Msg("recorrência recusada: falha ao enfileirar aviso")
	}
}

// pendenteCertificado: sem certificado não há o que emitir. Não é erro do
// sistema (Warn, não Error — o monitor de produção abre issue para todo Error):
// a recorrência fica pendente, o dono é avisado UMA vez por e-mail e a nota sai
// sozinha no primeiro tick depois que ele reenviar o A1 (#268/#270).
func (s *Scheduler) pendenteCertificado(ctx context.Context, rec Recorrencia, causa error) {
	logger := s.log.With().Str("recorrencia_id", rec.ID).Logger()
	logger.Warn().Err(causa).Msg("recorrência pendente de certificado A1 — emissão adiada")
	if s.pendente == nil {
		return
	}
	primeira, err := s.pendente.MarcarPendenteCertificado(ctx, rec.ID)
	if err != nil {
		logger.Warn().Err(err).Msg("não foi possível marcar a recorrência como pendente de certificado")
		return
	}
	if !primeira || s.aviso == nil {
		return
	}
	email, razao, err := s.pendente.ContatoDono(ctx, rec.ID)
	if err != nil || email == "" {
		logger.Warn().Err(err).Msg("recorrência pendente de certificado: dono sem e-mail — aviso não enviado")
		return
	}
	if err := s.aviso.SendRecorrenciaSemCertificado(ctx, email, razao, rec.Nome); err != nil {
		logger.Warn().Err(err).Msg("recorrência pendente de certificado: falha ao enfileirar aviso")
	}
}
