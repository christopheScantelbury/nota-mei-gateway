/**
 * Estado de uma automação em linguagem de cliente (#410).
 *
 * O painel lê `nota_recorrencias` direto e só LÊ os campos de controle: quem
 * grava é o servidor. Antes da migration eles não vêm na linha, e a automação
 * aparece como Ativa ou Pausada, como antes.
 */
export interface CamposDeControle {
  ativo:                       boolean
  proxima_emissao:             string
  pendente_certificado_desde?: string | null
  tentativas?:                 number | null
  proxima_tentativa_em?:       string | null
  recusada_em?:                string | null
  recusa_competencia?:         string | null
  recusa_codigo?:              string | null
  recusa_motivo?:              string | null
}

export type Acao =
  | { tipo: 'certificado' | 'portal' | 'editar' | 'cadastro' | 'notas' }
  | { tipo: 'tentar'; conferirAntes: boolean }

export interface Aviso {
  titulo:  string
  motivo?: string
  /** código da Receita, para o suporte */
  codigo?: string
  texto:   string
  acoes:   Acao[]
}

export interface Estado {
  selo:   'Ativa' | 'Pausada' | 'Aguardando certificado' | 'Tentando de novo' | 'Precisa de atenção'
  tom:    'verde' | 'neutro' | 'ambar' | 'vermelho'
  aviso?: Aviso
}

const mesAno = (competencia: string) => `${competencia.slice(5, 7)}/${competencia.slice(0, 4)}`

function quando(iso: string | null | undefined, agora: Date): string {
  if (!iso || new Date(iso) <= agora) return 'em até 1 hora'
  const f = (opcoes: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('pt-BR', { ...opcoes, timeZone: 'America/Sao_Paulo' }).format(new Date(iso))
  return `a partir de ${f({ day: '2-digit', month: '2-digit' })} às ${f({ hour: '2-digit', minute: '2-digit' })}`
}

// `seAtiva` fala do botão ou do que a automação faz sozinha: nada disso vale
// com ela pausada.
function avisoDaRecusa(codigo: string, motivo: string, mes: string): Aviso & { seAtiva: string } {
  const tentar: Acao = { tipo: 'tentar', conferirAntes: false }
  switch (codigo) {
    case 'SEM_CONFIRMACAO':
    case 'E0014':
      return {
        titulo: `Confira a nota de ${mes} no portal nacional`,
        motivo,
        texto: 'A nota pode já existir. Se você emitir outra à mão e a primeira tiver saído, ficam duas. Se ela já estiver no portal, não emita de novo.',
        seAtiva: 'Tentar novamente usa o mesmo número e não cria uma segunda nota.',
        acoes: [{ tipo: 'portal' }, { tipo: 'tentar', conferirAntes: true }],
      }
    case 'SEM_RESPOSTA':
      return {
        titulo: `A nota de ${mes} não saiu`,
        motivo,
        texto: 'A automação parou de tentar.',
        seAtiva: 'Você pode pedir uma nova tentativa.',
        acoes: [tentar],
      }
    case 'AVULSA_PENDENTE':
      return {
        titulo: `Esperando a nota de ${mes} que você emitiu à mão`,
        motivo,
        texto: 'Não emita outra.',
        seAtiva: 'A automação segue sozinha quando essa nota for autorizada ou rejeitada.',
        acoes: [{ tipo: 'notas' }],
      }
    default:
      return {
        titulo: codigo === 'DADOS_INVALIDOS' ? `Corrija os dados da nota de ${mes}` : `A nota de ${mes} não saiu`,
        motivo,
        ...(/^E\d+$/.test(codigo) ? { codigo } : {}),
        texto: 'Corrija na automação ou no cadastro da empresa.',
        seAtiva: 'Depois de salvar, tentamos de novo em até 1 hora.',
        acoes: [{ tipo: 'editar' }, { tipo: 'cadastro' }, tentar],
      }
  }
}

export function estadoDaRecorrencia(r: CamposDeControle, agora: Date = new Date()): Estado {
  const competencia = r.recusa_competencia || r.proxima_emissao.slice(0, 7)
  const mes = mesAno(competencia)

  if (r.recusada_em) {
    const { seAtiva, ...aviso } = avisoDaRecusa(r.recusa_codigo ?? '', r.recusa_motivo || 'A emissão não se completou.', mes)
    if (r.ativo) {
      return { selo: 'Precisa de atenção', tom: 'vermelho', aviso: { ...aviso, texto: `${aviso.texto} ${seAtiva}` } }
    }
    // Pausada: o motivo continua à vista, mas a API não aceita tentar de novo.
    return {
      selo: 'Pausada',
      tom: 'neutro',
      aviso: {
        ...aviso,
        texto: `${aviso.texto} A automação está pausada. Ative para voltar a emitir.`,
        acoes: aviso.acoes.filter(a => a.tipo !== 'tentar'),
      },
    }
  }

  if (!r.ativo) return { selo: 'Pausada', tom: 'neutro' }

  if (r.pendente_certificado_desde) {
    return {
      selo: 'Aguardando certificado',
      tom: 'ambar',
      aviso: {
        titulo: 'Falta o certificado digital A1',
        texto: 'A automação está parada. Envie o certificado e a nota sai sozinha em até 1 hora.',
        acoes: [{ tipo: 'certificado' }],
      },
    }
  }

  const tentando = (titulo: string, texto: string): Estado =>
    ({ selo: 'Tentando de novo', tom: 'ambar', aviso: { titulo, texto, acoes: [] } })
  const naoEmita = 'Não emita outra enquanto isso.'

  if (r.recusa_codigo === 'REENVIO_PEDIDO') {
    return tentando('Pedido recebido',
      `Vamos tentar de novo a nota de ${mes}, com o mesmo número, ${quando(r.proxima_tentativa_em, agora)}. ${naoEmita}`)
  }
  // Inclui a espera pela confirmação da Receita: a nota pode já ter saído, nada
  // é reenviado e `proxima_tentativa_em` fica no passado por até 7 dias.
  if (r.tentativas) {
    return tentando(`A nota de ${mes} ainda não foi confirmada`, `A automação está acompanhando. ${naoEmita}`)
  }
  // Pedido aceito (ou dados corrigidos) e ainda sem rodada: a competência da
  // recusa continua gravada, sem código, até a emissão.
  if (!r.recusa_codigo && r.recusa_competencia === r.proxima_emissao.slice(0, 7)) {
    return tentando('Pedido recebido', `Vamos tentar de novo a nota de ${mes} em até 1 hora. ${naoEmita}`)
  }

  if (r.recusa_codigo === 'EMITIDA_A_MAO' && r.recusa_motivo) {
    return {
      selo: 'Ativa',
      tom: 'verde',
      aviso: { titulo: `A automação pulou ${mes}`, texto: r.recusa_motivo, acoes: [] },
    }
  }
  return { selo: 'Ativa', tom: 'verde' }
}
