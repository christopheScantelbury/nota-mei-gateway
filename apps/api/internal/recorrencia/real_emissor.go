package recorrencia

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/document"
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/nfse"
	"github.com/christopheScantelbury/nota-mei-gateway/api/pkg/storage"
	"github.com/google/uuid"
	"github.com/rs/zerolog"
)

// CertLoader retrieves the parsed TLS certificate for a stored ARN.
// Satisfied by *cert.Provider in production.
type CertLoader interface {
	GetCert(ctx context.Context, secretARN string) (*tls.Certificate, error)
}

// NFSeAdapter is the minimal subset of *nfse.Adapter required to send a DPS.
type NFSeAdapter interface {
	EnviarNFSeNacional(
		ctx context.Context,
		signedDPSXML []byte,
		cert *tls.Certificate,
	) (*nfse.NacionalSuccess, *nfse.NacionalError, error)
	ConsultarDPSPorID(ctx context.Context, idDPS string, cert *tls.Certificate) (*nfse.NacionalSuccess, error)
	ConsultarNFSe(ctx context.Context, chaveAcesso string, cert *tls.Certificate) ([]byte, error)
}

// XMLSigner mirrors document.Signer — exposed here to keep the dependency surface narrow.
type XMLSigner interface {
	Sign(ctx context.Context, xmlDoc []byte, cert *tls.Certificate) ([]byte, error)
}

// RealEmissor is a NotaEmissor that runs the full DPS emission pipeline.
//
// It deliberately reuses the same building blocks the HTTP handler uses
// (DPSBuilder, XMLDSigSigner, EnviarNFSeNacional, NotaRepository) so that
// recurring notas behave identically to ones emitted via POST /v1/nfse.
//
// The handler can't be invoked directly from the scheduler because it
// depends on *fiber.Ctx, so this struct duplicates the orchestration —
// kept short by skipping HTTP-specific concerns (response building,
// validation that the JSON layer already covered, idempotency).
type RealEmissor struct {
	authRepo   *auth.Repository
	notaRepo   *nfse.NotaRepository
	dpsBuilder *document.DPSBuilder
	signer     XMLSigner
	certLoader CertLoader
	adapter    NFSeAdapter
	archiver   *nfse.XMLArchiver // opcional (WithStore)
}

// WithStore guarda o XML oficial da NFS-e no object storage ao autorizar (#275).
func (e *RealEmissor) WithStore(store storage.ObjectStore) *RealEmissor {
	e.archiver = nfse.NewXMLArchiver(store, e.notaRepo)
	return e
}

// NewRealEmissor wires all the deps needed to run the unified DPS path.
func NewRealEmissor(
	authRepo *auth.Repository,
	notaRepo *nfse.NotaRepository,
	dpsBuilder *document.DPSBuilder,
	signer XMLSigner,
	certLoader CertLoader,
	adapter NFSeAdapter,
) *RealEmissor {
	return &RealEmissor{
		authRepo:   authRepo,
		notaRepo:   notaRepo,
		dpsBuilder: dpsBuilder,
		signer:     signer,
		certLoader: certLoader,
		adapter:    adapter,
	}
}

// EmitirNota turns a stored recorrencia (empresa + JSON servico/tomador/competencia)
// into an autorizada NFS-e via the NFS-e Nacional DPS path.
//
// Devolve o nota_id e nil só com a nota autorizada. ErrRecusada é definitiva
// (a nota rejeitada pela Receita fica REJEITADA); ErrSemResposta deixa a nota em
// PROCESSANDO.
func (e *RealEmissor) EmitirNota(ctx context.Context, empresaID string, reqMap map[string]interface{}) (string, error) {
	ownerID, err := uuid.Parse(empresaID)
	if err != nil {
		return "", fmt.Errorf("invalid empresa_id: %w", err)
	}

	// 1. Resolve a empresa emitente.
	empresa, err := e.authRepo.FindEmpresa(ctx, ownerID)
	if err != nil {
		return "", fmt.Errorf("empresa lookup: %w", err)
	}

	// 2. Unmarshal the request map back into EmissaoRequest.
	tentativa, _ := reqMap[chaveTentativa].(Tentativa)
	req, err := mapToEmissaoRequest(reqMap)
	if err != nil {
		return "", ErrRecusada{RecusaDadosInvalidos, "Os dados da automação estão incompletos ou em formato errado."}
	}

	// Certificado antes de alocar o número da DPS: sem ele não há emissão e o
	// scheduler tenta de novo a cada hora (#268/#270) — não queimar números.
	if empresa.CertSecretARN == nil || *empresa.CertSecretARN == "" {
		return "", fmt.Errorf("%w: nenhum certificado configurado", ErrSemCertificado)
	}
	cert, err := e.certLoader.GetCert(ctx, *empresa.CertSecretARN)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrSemCertificado, err)
	}

	if tentativa.Conferir {
		notaID, err := uuid.Parse(tentativa.NotaID)
		if err != nil {
			return "", fmt.Errorf("nota a conferir: %w", err)
		}
		return e.conferir(ctx, notaID, "", cert)
	}
	if tentativa.NotaID != "" {
		return e.reenviar(ctx, empresa.ID, tentativa, cert)
	}

	// Classificação de IBS/CBS (#296) também antes do número: servico.ibs_cbs
	// vem do JSON gravado na recorrência, e o padrão vem do cadastro. Com erro
	// aqui o tick falha sem queimar número de DPS.
	if err := document.ValidateIBSCBS(req, empresa); err != nil {
		return "", ErrRecusada{RecusaDadosInvalidos, "Classificação de IBS/CBS: " + err.Error()}
	}

	// 3. Número da DPS: o da tentativa anterior não recebida, ou um novo.
	numeroDPS := tentativa.NumeroDPS
	if numeroDPS == 0 {
		if numeroDPS, err = e.notaRepo.NextNumeroDPS(ctx, empresa.ID); err != nil {
			return "", fmt.Errorf("alocar numero dps: %w", err)
		}
	}

	// 4 a 6. Monta e assina, ou reenvia a mesma DPS assinada.
	signedXML := []byte(tentativa.XML)
	if len(signedXML) == 0 {
		dpsResult, err := e.dpsBuilder.Build(req, empresa, numeroDPS)
		if err != nil {
			return "", ErrRecusada{RecusaDadosInvalidos, err.Error()}
		}
		if signedXML, err = e.signer.Sign(ctx, dpsResult.XML, cert); err != nil {
			return "", fmt.Errorf("sign: %w", err)
		}
	}

	// 7. Persist nota (PROCESSANDO).
	var meiIDForRow uuid.UUID
	if empresa.Tipo == "MEI" {
		// Só a empresa que também está em meis: mei_id aponta para lá.
		temMEI, err := e.authRepo.TemMEI(ctx, empresa.ID)
		if err != nil {
			return "", fmt.Errorf("mei lookup: %w", err)
		}
		if temMEI {
			meiIDForRow = empresa.ID
		}
	}
	nota, err := e.notaRepo.Create(ctx, nfse.CreateNotaInput{
		MeiID:            meiIDForRow,
		EmpresaID:        empresa.ID,
		NumeroRPS:        numeroDPS,
		XMLEnviado:       string(signedXML),
		WebhookURL:       req.WebhookURL,
		TomadorDoc:       req.Tomador.Documento,
		TomadorNome:      req.Tomador.RazaoSocial,
		ValorServico:     req.Servico.Valor,
		Competencia:      req.Competencia,
		RegimeTributario: empresa.RegimeTributario,
		DadosEmissao:     req.DadosEmissaoJSON(),
		AutoEmailDestino: req.AutoEmailDestino(),
		RecorrenciaID:    tentativa.RecorrenciaID,
	})
	if errors.Is(err, nfse.ErrRecorrenciaDuplicada{}) {
		return "", ErrNotaJaExiste
	}
	if err != nil {
		return "", fmt.Errorf("persist nota: %w", err)
	}

	// 8. Send to Receita.
	success, failure, envErr := e.adapter.EnviarNFSeNacional(ctx, signedXML, cert)
	if failure != nil && len(failure.Errors()) > 0 {
		codigo, descricao := failure.FirstError()
		if codigo == nfse.CodigoDPSJaExiste {
			return e.conferir(ctx, nota.ID, descricao, cert)
		}
		if _, err := e.notaRepo.Rejeitar(ctx, nota.ID, codigo, descricao); err != nil {
			return nota.ID.String(), fmt.Errorf("gravar rejeição %s: %w", codigo, err)
		}
		return nota.ID.String(), ErrRecusada{codigo, descricao}
	}
	// Fora do ar, tempo esgotado ou resposta que não entendemos: a nota fica
	// PROCESSANDO e o reconciliador pergunta à Receita.
	if envErr != nil {
		return nota.ID.String(), fmt.Errorf("%w: %v", ErrSemResposta, envErr)
	}
	if success == nil || success.ChaveAcesso == "" {
		return nota.ID.String(), fmt.Errorf("%w: resposta sem chave de acesso", ErrSemResposta)
	}
	if _, err := e.notaRepo.Autorizar(ctx, nota.ID, success.ChaveAcesso, "", ""); err != nil {
		return nota.ID.String(), fmt.Errorf("%w: gravar autorização: %v", ErrSemResposta, err)
	}
	// XML oficial da NFS-e (#275). Sem archiver, o backfill busca na Receita.
	e.archiver.GuardarResposta(ctx, empresa.ID, nota.ID, success)
	// Best-effort fire-and-forget — webhook delivery is the handler's job, not the scheduler's.
	return nota.ID.String(), nil
}

// reenviar manda de novo a DPS de uma nota sem confirmação. A nota só muda com
// resposta que prove algo: autorizada, ou recusada e inexistente na Receita.
func (e *RealEmissor) reenviar(ctx context.Context, empresaID uuid.UUID, t Tentativa, cert *tls.Certificate) (string, error) {
	notaID, err := uuid.Parse(t.NotaID)
	if err != nil {
		return "", fmt.Errorf("nota a reenviar: %w", err)
	}
	signedXML := []byte(t.XML)
	success, failure, envErr := e.adapter.EnviarNFSeNacional(ctx, signedXML, cert)
	if failure != nil && len(failure.Errors()) > 0 {
		codigo, descricao := failure.FirstError()
		if codigo == nfse.CodigoDPSJaExiste {
			return e.conferir(ctx, notaID, descricao, cert)
		}
		if e.naoExiste(ctx, t.XML, cert) {
			if _, err := e.notaRepo.RejeitarSemConfirmacao(ctx, notaID, codigo, descricao); err != nil {
				return t.NotaID, fmt.Errorf("gravar rejeição %s: %w", codigo, err)
			}
			return t.NotaID, ErrRecusada{codigo, descricao}
		}
		return t.NotaID, ErrRecusada{RecusaSemConfirmacao,
			"A Receita respondeu ao novo envio, mas não deu para confirmar esta nota: " + descricao}
	}
	if envErr != nil || success == nil || success.ChaveAcesso == "" {
		return t.NotaID, fmt.Errorf("%w no reenvio: %v", ErrSemResposta, envErr)
	}
	if _, err := e.notaRepo.Autorizar(ctx, notaID, success.ChaveAcesso, "", ""); err != nil {
		return t.NotaID, fmt.Errorf("%w: gravar autorização: %v", ErrSemResposta, err)
	}
	e.archiver.GuardarResposta(ctx, empresaID, notaID, success)
	return t.NotaID, nil
}

// conferir trata o E0014: a Receita diz que este número de DPS já virou NFS-e.
// Só conclui se a NFS-e for de uma DPS desta recorrência. Senão a nota continua
// viva e sem confirmação, o que impede outro número para a competência.
func (e *RealEmissor) conferir(ctx context.Context, notaID uuid.UUID, descricao string, cert *tls.Certificate) (string, error) {
	if descricao == "" {
		descricao = "A Receita informou que já existe uma NFS-e com este número de DPS."
	}
	// Marca antes de consultar: assim o reconciliador não a toca.
	if _, err := e.notaRepo.MarcarErroTemporarioReconciliacao(ctx, notaID, nfse.CodigoDPSJaExiste, descricao); err != nil {
		return notaID.String(), fmt.Errorf("gravar %s: %w", nfse.CodigoDPSJaExiste, err)
	}
	semConfirmacao := func(causa error) (string, error) {
		zerolog.Ctx(ctx).Warn().Err(causa).Str("nota_id", notaID.String()).Msg("E0014 sem NFS-e confirmada")
		return notaID.String(), ErrRecusada{RecusaSemConfirmacao,
			"A Receita informou que já existe uma nota com este número e não deu para confirmar que é esta."}
	}
	enviadas, err := e.notaRepo.DPSDoMesmoNumero(ctx, notaID)
	if err != nil || len(enviadas) == 0 {
		return semConfirmacao(err)
	}
	res, err := e.adapter.ConsultarDPSPorID(ctx, nfse.IDDPSDoXML(enviadas[0].XML), cert)
	if err != nil {
		return semConfirmacao(err)
	}
	doc, err := e.adapter.ConsultarNFSe(ctx, res.ChaveAcesso, cert)
	if err != nil {
		return semConfirmacao(err)
	}
	for _, d := range enviadas {
		if !nfse.GeradaPorDPS(doc, d.XML) {
			continue
		}
		if err := e.notaRepo.AutorizarQuemEnviou(ctx, notaID, d.NotaID, res.ChaveAcesso, nfse.CodigoDPSJaExiste, descricao); err != nil {
			return semConfirmacao(err)
		}
		// O XML oficial o backfill busca.
		return d.NotaID.String(), nil
	}
	return semConfirmacao(nil)
}

// naoExiste é true só quando a Receita afirma não ter NFS-e desta DPS.
func (e *RealEmissor) naoExiste(ctx context.Context, signedXML string, cert *tls.Certificate) bool {
	id := nfse.IDDPSDoXML(signedXML)
	if id == "" {
		return false
	}
	_, err := e.adapter.ConsultarDPSPorID(ctx, id, cert)
	return errors.Is(err, nfse.ErrDPSNaoEncontrada)
}

// mapToEmissaoRequest converts the JSONB-derived map back into the strongly
// typed request struct used by the rest of the pipeline.
func mapToEmissaoRequest(m map[string]interface{}) (document.EmissaoRequest, error) {
	b, err := json.Marshal(m)
	if err != nil {
		return document.EmissaoRequest{}, err
	}
	var req document.EmissaoRequest
	if err := json.Unmarshal(b, &req); err != nil {
		return document.EmissaoRequest{}, err
	}
	return req, nil
}
