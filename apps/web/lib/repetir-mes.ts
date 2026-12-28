/**
 * Virada do mês: refazer, de uma vez, as notas de um mês para o mês seguinte.
 * Regras puras, usadas pela página, pela tela e pela rota de emissão.
 */
import type { NotaStatus } from '@/lib/types'
import { LIMITE_DESCRICAO_DPS } from '@/lib/horas'

export const MAX_NOTAS_REPETIR = 300

/** Notas que já existem ou podem existir na Receita: não se emite de novo por cima. */
export const STATUS_VIVOS: readonly NotaStatus[] = ['AUTORIZADA', 'PROCESSANDO', 'ERRO_TEMPORARIO']

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho',
  'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']

const COMPETENCIA = /^\d{4}-(0[1-9]|1[0-2])$/

export function competenciaValida(c: unknown): c is string {
  return typeof c === 'string' && COMPETENCIA.test(c)
}

/** Mês corrente no horário de Brasília, "AAAA-MM". */
export function mesCorrente(agora = new Date()): string {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit',
  }).formatToParts(agora)
  return `${p.find(x => x.type === 'year')!.value}-${p.find(x => x.type === 'month')!.value}`
}

export function mesAnterior(c: string): string {
  const [a, m] = c.split('-').map(Number)
  return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`
}

/** "2027-01" → "janeiro de 2027" */
export function mesPorExtenso(c: string): string {
  const [a, m] = c.split('-')
  return `${MESES[Number(m) - 1]} de ${a}`
}

/** Meses em que dá para emitir: o corrente e o anterior. Mês futuro a Receita recusa. */
export function destinosPermitidos(agora = new Date()): string[] {
  const corrente = mesCorrente(agora)
  return [corrente, mesAnterior(corrente)]
}

const semAcento = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '')

function comMesmaCaixa(modelo: string, texto: string): string {
  if (modelo === modelo.toUpperCase()) return texto.toUpperCase()
  return modelo[0] === modelo[0].toUpperCase() ? texto[0].toUpperCase() + texto.slice(1) : texto
}

/**
 * Troca, na descrição, a menção ao mês da nota copiada pela do mês novo:
 * "dezembro/2026", "dezembro de 2026", "dezembro" e "12/2026". Não mexe em data
 * completa (05/12/2026) nem em mês seguido de outro ano (dezembro de 2024).
 */
export function trocarMes(descricao: string, de: string, para: string): string {
  const [anoDe, mesDe] = de.split('-')
  const [anoPara, mesPara] = para.split('-')
  const nomeDe = MESES[Number(mesDe) - 1]
  const nomePara = MESES[Number(mesPara) - 1]
  // aceita "marco" escrito sem cedilha
  const nomes = Array.from(new Set([nomeDe, semAcento(nomeDe)])).join('|')

  return descricao
    .replace(
      new RegExp(`(?<![\\p{L}\\d])(${nomes})(?![\\p{L}])(\\s*(?:/|-|de)\\s*)?(\\d{4}|\\d{2}(?!\\d))?`, 'giu'),
      (todo: string, nome: string, sep: string | undefined, ano: string | undefined) => {
        const novo = comMesmaCaixa(nome, nomePara)
        if (!sep) return novo + todo.slice(nome.length)
        if (!ano) return novo + sep
        if (ano === anoDe) return novo + sep + anoPara
        if (ano === anoDe.slice(2)) return novo + sep + anoPara.slice(2)
        // "dezembro de 20 horas": o número não é ano
        return ano.length === 2 && /de/i.test(sep) ? novo + sep + ano : todo
      },
    )
    .replace(new RegExp(`(?<![\\d/-])${mesDe}([/-])${anoDe}(?!\\d)`, 'g'), (_t, sep: string) => `${mesPara}${sep}${anoPara}`)
}

/** A descrição ainda fala do mês copiado, como em "01/12 a 31/12/2026"? */
export function citaMes(descricao: string, competencia: string): boolean {
  const [ano, mes] = competencia.split('-')
  const nome = MESES[Number(mes) - 1]
  return new RegExp(`(?<!\\d)${mes}[/-](${ano}|${ano.slice(2)})(?!\\d)`).test(descricao)
    || new RegExp(`(?<!\\p{L})(${nome}|${semAcento(nome)})(?!\\p{L})`, 'iu').test(descricao)
}

/** Pedido original gravado em notas_fiscais.dados_emissao. */
export interface DadosEmissao {
  servico?: { codigo_nbs?: string; discriminacao?: string; valor?: number } & Record<string, unknown>
  tomador?: { documento?: string; razao_social?: string; email?: string } & Record<string, unknown>
  competencia?: string
  iss_retido?: boolean | null
}

export interface NotaOrigem {
  id: string
  tomador_doc: string | null
  tomador_nome: string | null
  valor_servico: number | string | null
  dados_emissao: DadosEmissao | null
}

export interface NotaNoDestino {
  id: string
  status: NotaStatus
  tomador_doc: string | null
  valor_servico: number | string | null
  erro_codigo: string | null
}

export interface LinhaRepetir {
  origemId: string
  tomadorNome: string
  tomadorDoc: string
  email: string
  /** formato US, "1234.56", o do MoneyInput */
  valor: string
  descricao: string
  /** a descrição citava o mês copiado e foi atualizada */
  mesTrocado: boolean
  /** ainda cita o mês copiado: entra desmarcada, para a pessoa ler */
  conferirMes: boolean
  /**
   * pronta: entra marcada. ja_emitida: o cliente já tem nota no mês novo.
   * por_horas: o valor muda todo mês, refaz no formulário. incompleta: nota
   * antiga, sem o pedido gravado, também pelo formulário.
   */
  situacao: 'pronta' | 'ja_emitida' | 'por_horas' | 'incompleta'
  existente?: { id: string; status: NotaStatus; erroCodigo: string | null }
}

const digitos = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '')
const POR_HORAS = /^QUANTIDADE DE HORAS TRABALHADAS/

export function dadosCompletos(d: DadosEmissao | null): d is DadosEmissao & Required<Pick<DadosEmissao, 'servico' | 'tomador'>> {
  return Boolean(d?.servico?.codigo_nbs && d.servico.discriminacao && d.tomador?.documento && d.tomador.razao_social)
}

/**
 * Uma linha por nota do mês copiado. Cada nota viva do mês novo "gasta" uma
 * linha do mesmo cliente, de preferência a de mesmo valor: quem tem duas notas
 * no mês e já refez uma continua vendo a outra.
 */
export function montarLinhas(origens: NotaOrigem[], noDestino: NotaNoDestino[], de: string, para: string): LinhaRepetir[] {
  const livres = noDestino.filter(n => STATUS_VIVOS.includes(n.status))
  const usadas = new Map<string, NotaNoDestino>()
  for (const exigeValor of [true, false]) {
    for (const o of origens) {
      if (usadas.has(o.id)) continue
      const i = livres.findIndex(n => digitos(n.tomador_doc) === digitos(o.tomador_doc)
        && (!exigeValor || Number(n.valor_servico) === Number(o.valor_servico)))
      if (i >= 0) usadas.set(o.id, livres.splice(i, 1)[0])
    }
  }

  return origens.map(o => {
    const d = o.dados_emissao
    const original = d?.servico?.discriminacao ?? ''
    const descricao = trocarMes(original, de, para)
    const existente = usadas.get(o.id)
    const valor = Number(d?.servico?.valor ?? o.valor_servico ?? 0)
    return {
      origemId: o.id,
      tomadorNome: d?.tomador?.razao_social ?? o.tomador_nome ?? '',
      tomadorDoc: digitos(d?.tomador?.documento ?? o.tomador_doc),
      email: d?.tomador?.email ?? '',
      valor: valor.toFixed(2),
      descricao,
      mesTrocado: descricao !== original,
      conferirMes: citaMes(descricao, de),
      situacao: existente ? 'ja_emitida'
        : !dadosCompletos(d) ? 'incompleta'
          : POR_HORAS.test(original) ? 'por_horas'
            : 'pronta',
      ...(existente ? { existente: { id: existente.id, status: existente.status, erroCodigo: existente.erro_codigo } } : {}),
    }
  })
}

/** Problema nos campos que a pessoa pode mudar, ou null. */
export function problemaNaLinha(valorUS: string, descricao: string): string | null {
  const v = Number(valorUS)
  if (!valorUS.trim() || !Number.isFinite(v) || v <= 0) return 'O valor precisa ser maior que zero.'
  if (Math.abs(v * 100 - Math.round(v * 100)) > 1e-6) return 'O valor tem mais de 2 casas depois da vírgula.'
  const texto = descricao.trim()
  if (!texto) return 'A descrição do serviço está vazia.'
  if (texto.length > LIMITE_DESCRICAO_DPS) return `A descrição passou de ${LIMITE_DESCRICAO_DPS} caracteres.`
  return null
}

const prefixoDaChave = (origemId: string, para: string) => `repetir:${origemId}:${para}:`

/**
 * Chave que impede nota em dobro: a mesma nota, para o mesmo mês, gera sempre a
 * mesma chave, mesmo com clique duplo, duas abas ou rede que caiu no meio. Só
 * muda quando a tentativa anterior foi rejeitada ou cancelada.
 */
export function chaveDeRepeticao(
  origemId: string,
  para: string,
  tentativas: { idempotency_key: string | null; status: NotaStatus }[],
): string {
  const prefixo = prefixoDaChave(origemId, para)
  const minhas = tentativas.filter(t => t.idempotency_key?.startsWith(prefixo))
  const viva = minhas.find(t => STATUS_VIVOS.includes(t.status))
  return viva?.idempotency_key ?? `${prefixo}${minhas.length + 1}`
}
