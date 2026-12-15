// Cancelamento de nota pelo painel (#339): motivos, mensagens e prazo, usados
// pelas telas da nota e pela rota /api/notas/[id]/cancelar.

// A Receita só aceita três códigos (TSCodJustCanc): 1 erro na emissão, 2 serviço
// não prestado, 9 outros. O texto escolhido vai junto, na descrição (15 a 255).
export const MOTIVOS_CANCELAMENTO = [
  { valor: 1, label: 'Erro na emissão',                  codigo: 1, descricao: 'Erro na emissão da nota' },
  { valor: 2, label: 'Serviço não prestado',             codigo: 2, descricao: 'Serviço não prestado ao tomador' },
  { valor: 3, label: 'Duplicidade de nota',              codigo: 9, descricao: 'Duplicidade de nota' },
  { valor: 4, label: 'Erro na discriminação do serviço', codigo: 1, descricao: 'Erro na discriminação do serviço' },
]

type NotaComPrazo = { status: string; emitida_em: string | null; tomador_tipo?: string | null }

/** Prazo de ME/EPP para cancelar pelo painel: 90 dias, ou 365 para órgão público. */
export function prazoCancelamento(emitidaEm: string, tomadorTipo?: string | null) {
  const tomadorPublico = tomadorTipo === 'ORGAO_PUBLICO'
  const agora  = new Date()
  const limite = new Date(emitidaEm)
  limite.setDate(limite.getDate() + (tomadorPublico ? 365 : 90))

  const msPerDay = 1000 * 60 * 60 * 24
  return {
    tomadorPublico,
    podeCancelar: agora < limite,
    diasCancel: Math.max(0, Math.ceil((limite.getTime() - agora.getTime()) / msPerDay)),
  }
}

/** O que a página da nota oferece. MEI cancela sem prazo na tela; null = não mostra a ação. */
export function cancelamentoNoPainel(nota: NotaComPrazo, empresaTipo: string): 'disponivel' | 'encerrado' | null {
  if (nota.status !== 'AUTORIZADA') return null
  if (empresaTipo === 'MEI') return 'disponivel'
  if (!nota.emitida_em) return null
  return prazoCancelamento(nota.emitida_em, nota.tomador_tipo).podeCancelar ? 'disponivel' : 'encerrado'
}

export const SESSAO_EXPIRADA = 'Sua sessão expirou. Entre de novo no painel e tente outra vez.'

// Sem resposta, o pedido pode ou não ter chegado à Receita: não dá para afirmar
// que a nota continua válida.
export const CANCELAMENTO_SEM_CONFIRMACAO =
  'Não conseguimos confirmar o cancelamento. Atualize a página e confira a situação da nota antes de tentar de novo.'
