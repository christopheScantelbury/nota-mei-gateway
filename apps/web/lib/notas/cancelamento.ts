// Cancelamento de nota pelo painel (#339): motivos e mensagens, usados pela
// janela de confirmação e pela rota /api/notas/[id]/cancelar.

// A Receita só aceita três códigos (TSCodJustCanc): 1 erro na emissão, 2 serviço
// não prestado, 9 outros. O texto escolhido vai junto, na descrição (15 a 255).
export const MOTIVOS_CANCELAMENTO = [
  { valor: 1, label: 'Erro na emissão',                  codigo: 1, descricao: 'Erro na emissão da nota' },
  { valor: 2, label: 'Serviço não prestado',             codigo: 2, descricao: 'Serviço não prestado ao tomador' },
  { valor: 3, label: 'Duplicidade de nota',              codigo: 9, descricao: 'Duplicidade de nota' },
  { valor: 4, label: 'Erro na discriminação do serviço', codigo: 1, descricao: 'Erro na discriminação do serviço' },
]

export const SESSAO_EXPIRADA = 'Sua sessão expirou. Entre de novo no painel e tente outra vez.'

// Sem resposta, o pedido pode ou não ter chegado à Receita: não dá para afirmar
// que a nota continua válida.
export const CANCELAMENTO_SEM_CONFIRMACAO =
  'Não conseguimos confirmar o cancelamento. Atualize a página e confira a situação da nota antes de tentar de novo.'
