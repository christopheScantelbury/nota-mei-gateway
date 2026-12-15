package handler

import (
	"github.com/christopheScantelbury/nota-mei-gateway/api/internal/auth"
	"github.com/gofiber/fiber/v2"
)

// RotasNFSe reúne o que as rotas de NFS-e e do certificado precisam.
type RotasNFSe struct {
	Auth                    *auth.Repository
	SupabaseURL, ServiceKey string
	RateLimit               fiber.Handler
	NFSe                    *NFSeHandler
	Certificado             *CertificateHandler
}

// RegistrarRotasNFSe liga as rotas de NFS-e e do certificado e devolve o grupo
// /v1 autenticado, para as demais rotas. Fica fora do main para os testes de
// integração usarem a mesma ligação que vai ao ar.
//
// A ordem importa: o middleware do grupo /v1 vale para tudo que vem depois dele e
// não enxerga os parâmetros do caminho. Por isso as rotas que dependem de
// :empresa_id ou de :id vêm antes, cada uma com o seu middleware. Também vêm antes
// as duas que emitem ou guardam certificado sem dizer a empresa: nelas a empresa
// ativa do grupo não vale.
func RegistrarRotasNFSe(app fiber.Router, r RotasNFSe) fiber.Router {
	doPainel := auth.HybridMiddleware(r.Auth, r.SupabaseURL, r.ServiceKey)
	semEscolha := auth.HybridEmpresaUnicaMiddleware(r.Auth, r.SupabaseURL, r.ServiceKey)
	daNota := auth.HybridNotaMiddleware(r.Auth, r.SupabaseURL, r.ServiceKey)
	daEmpresa := auth.SessaoEmpresaMiddleware(r.Auth, r.SupabaseURL, r.ServiceKey)

	// O painel diz a empresa no caminho, e não num cabeçalho: uma versão da API
	// sem estas rotas responde 404 e não emite, em vez de ignorar a escolha e
	// emitir pela empresa errada (#341).
	app.Post("/v1/empresas/:empresa_id/nfse", daEmpresa, r.RateLimit, r.NFSe.EmitirNota)
	app.Post("/v1/empresas/:empresa_id/certificate", daEmpresa, r.RateLimit, r.Certificado.Renew)

	app.Get("/v1/nfse/:id", daNota, r.RateLimit, r.NFSe.ConsultarNota)
	app.Delete("/v1/nfse/:id", daNota, r.RateLimit, r.NFSe.CancelarNota)
	app.Post("/v1/nfse/:id/substituir", daNota, r.RateLimit, r.NFSe.SubstituirNota) // ME-32: janela de 9 dias
	app.Post("/v1/nfse/:id/email", daNota, r.RateLimit, r.NFSe.EnviarEmail)
	app.Get("/v1/nfse/:id/xml", daNota, r.RateLimit, r.NFSe.DownloadXML)
	app.Get("/v1/nfse/:id/pdf", daNota, r.RateLimit, r.NFSe.DownloadPDF)

	// Sem a empresa no caminho, só para chave de API e conta com uma empresa.
	app.Post("/v1/nfse", semEscolha, r.RateLimit, r.NFSe.EmitirNota)
	// A do certificado é a única que aceita a chave do cadastro antes de ativada, e só
	// para o primeiro certificado.
	app.Post("/v1/auth/certificate", auth.PermitirChavePendente, semEscolha, r.RateLimit, r.Certificado.Renew)

	v1 := app.Group("/v1", doPainel, r.RateLimit)
	v1.Get("/nfse", r.NFSe.ListarNotas)
	return v1
}
