/**
 * #308 — Emissão por horas trabalhadas: cálculo do valor (horas × valor da
 * hora), trecho padrão da descrição e memória do último valor da hora por
 * tomador (só no navegador, sem migration).
 *
 * O cálculo usa inteiros (centésimos de hora × centavos) para não sofrer com
 * ponto flutuante: 0,1 h × R$ 0,30 dá R$ 0,03, e não 0,030000000000000002.
 */

/** Limite do xDescServ (TSDesc2000) no leiaute da DPS da NFS-e Nacional. */
export const LIMITE_DESCRICAO_DPS = 2000

export const AVISO_HORAS_NEGATIVAS = 'As horas não podem ser negativas'
export const AVISO_HORAS_CASAS = 'Use no máximo 2 casas decimais (ex.: 37,5)'
export const AVISO_HORAS_FORMATO = 'Formato inválido: use a vírgula só para as casas decimais (ex.: 37,5)'
export const AVISO_HORAS_CARACTERES = 'Use só números e vírgula (ex.: 37,5)'
export const ERRO_HORAS_INCOMPLETAS = 'Complete as horas (ex.: 37,5)'

/**
 * Interpreta o texto COMPLETO do campo de horas, do jeito que está na tela.
 * O campo não é reescrito enquanto a pessoa digita: digitar e colar o mesmo
 * texto dão o mesmo resultado (#308, QA/Validador da PR #312).
 * - "1.000", "12.345", "1.000,5": ponto de milhar (grupos de 3) → 1000, 12345, 1000,5
 * - "37.5", "1.00": ponto decimal (teclado do celular) → 37,5 e 1
 * - "1.", "1,", "-", "1.000,": ainda digitando → incompleto, sem aviso e sem valor
 * - "-5", "1,555", "1,2,3", "10h": aviso, sem valor (nada é cortado em silêncio)
 */
export function interpretarHoras(texto: string): {
  centesimos: number | null
  aviso?: string
  incompleto?: boolean
} {
  const t = (texto ?? '').trim()
  if (!t) return { centesimos: null }
  if (t.includes('-')) return t === '-' ? { centesimos: null, incompleto: true } : { centesimos: null, aviso: AVISO_HORAS_NEGATIVAS }
  if (/[^\d.,]/.test(t)) return { centesimos: null, aviso: AVISO_HORAS_CARACTERES }
  // termina em separador: incompleto se ainda dá para virar um número válido
  // ("1." → "1.000", "1.000," → "1.000,5"); senão já avisa ("1,2," → formato)
  if (/[.,]$/.test(t)) {
    const continuacoes = ['0', '000'].map(s => interpretarHoras(t + s))
    if (continuacoes.some(c => !c.aviso)) return { centesimos: null, incompleto: true }
    return { centesimos: null, aviso: continuacoes[0].aviso }
  }
  const n = /^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t) ? t.replace(/\./g, '') : t.replace(/\./g, ',')
  const partes = n.split(',')
  if (partes.length > 2) return { centesimos: null, aviso: AVISO_HORAS_FORMATO }
  const [inteiro, dec = ''] = partes
  if (dec.length > 2) return { centesimos: null, aviso: AVISO_HORAS_CASAS }
  return { centesimos: parseInt(inteiro || '0', 10) * 100 + parseInt(dec.padEnd(2, '0'), 10) }
}

/**
 * Centésimos de hora ("37,5" → 3750, "1.000" → 100000) pela mesma regra do
 * campo (interpretarHoras). Null para vazio, incompleto ou inválido.
 */
export function parseHorasCentesimos(texto: string): number | null {
  return interpretarHoras(texto).centesimos
}

/**
 * Converte um valor em reais ("120.00" do MoneyInput, "120,5" ou "1.234,56")
 * em centavos. Devolve null para vazio ou formato inválido.
 */
export function parseValorCentavos(texto: string): number | null {
  let t = (texto ?? '').trim()
  if (!t) return null
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.')
  const m = /^(\d+)(?:\.(\d{0,2}))?$/.exec(t)
  if (!m) return null
  return parseInt(m[1], 10) * 100 + parseInt((m[2] ?? '').padEnd(2, '0'), 10)
}

/** horas × valor da hora, em centavos, arredondado a 2 casas (meio para cima). */
export function calcularCentavos(horasCentesimos: number, valorHoraCentavos: number): number {
  const produto = horasCentesimos * valorHoraCentavos // em 1/10.000 de real
  return Math.floor((produto + 50) / 100)
}

export interface ErrosHoras {
  horas?: string
  valorHora?: string
}

/** Valida as entradas; sem erro, devolve também o valor calculado em centavos. */
export function validarHoras(horasTexto: string, valorHoraTexto: string): {
  erros: ErrosHoras
  horasCentesimos: number | null
  valorHoraCentavos: number | null
  totalCentavos: number | null
  /** Texto das horas ainda sendo digitado ("1.", "-"): a tela só acusa no envio. */
  horasIncompletas: boolean
} {
  const erros: ErrosHoras = {}
  const ih = interpretarHoras(horasTexto)
  const h = ih.centesimos
  const v = parseValorCentavos(valorHoraTexto)
  if (!horasTexto.trim()) erros.horas = 'Informe as horas trabalhadas'
  else if (ih.aviso) erros.horas = ih.aviso
  else if (ih.incompleto || h === null) erros.horas = ERRO_HORAS_INCOMPLETAS
  else if (h <= 0) erros.horas = 'As horas devem ser maiores que zero'
  if (!valorHoraTexto.trim()) erros.valorHora = 'Informe o valor da hora'
  else if (v === null) erros.valorHora = 'Valor da hora inválido'
  else if (v <= 0) erros.valorHora = 'O valor da hora deve ser maior que zero'
  let total = !erros.horas && !erros.valorHora && h !== null && v !== null ? calcularCentavos(h, v) : null
  // ex.: 0,25 h × R$ 0,01 arredonda para R$ 0,00 — a nota não pode sair zerada
  if (total === 0) {
    erros.valorHora = 'Horas × valor da hora dá R$ 0,00: aumente as horas ou o valor da hora'
    total = null
  }
  return {
    erros,
    horasCentesimos: h,
    valorHoraCentavos: v,
    totalCentavos: total,
    horasIncompletas: Boolean(ih.incompleto),
  }
}

/** Centavos → "1.234,56" (sem "R$" e sem espaço especial do Intl). */
export function formatarCentavos(centavos: number): string {
  const inteiro = Math.floor(centavos / 100)
  const dec = String(centavos % 100).padStart(2, '0')
  return `${String(inteiro).replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec}`
}

/** Centésimos de hora → "37,5", "40", "7,25". */
export function formatarHoras(centesimos: number): string {
  const inteiro = Math.floor(centesimos / 100)
  const dec = String(centesimos % 100).padStart(2, '0').replace(/0+$/, '')
  return dec ? `${inteiro},${dec}` : String(inteiro)
}

/** Centavos → "1234.56", o formato que o MoneyInput e o payload usam. */
export function centavosParaValorUS(centavos: number): string {
  return `${Math.floor(centavos / 100)}.${String(centavos % 100).padStart(2, '0')}`
}

/** "2026-12" → "12/2026". */
export function formatarCompetencia(competencia: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(competencia ?? '')
  return m ? `${m[2]}/${m[1]}` : ''
}

/** Texto padrão da descrição, ex.:
 *  "QUANTIDADE DE HORAS TRABALHADAS: 37,5 HORAS. VALOR DA HORA: R$ 120,00. COMPETÊNCIA: 12/2026." */
export function montarTrechoHoras(horasCentesimos: number, valorHoraCentavos: number, competencia: string): string {
  const comp = formatarCompetencia(competencia)
  return (
    `QUANTIDADE DE HORAS TRABALHADAS: ${formatarHoras(horasCentesimos)} HORAS. ` +
    `VALOR DA HORA: R$ ${formatarCentavos(valorHoraCentavos)}.` +
    (comp ? ` COMPETÊNCIA: ${comp}.` : '')
  )
}

// Trecho padrão no início da descrição, no formato exato que
// montarTrechoHoras gera (talvez com outros números).
const TRECHO_NO_INICIO =
  /^QUANTIDADE DE HORAS TRABALHADAS: \d+(?:,\d{1,2})? HORAS\. VALOR DA HORA: R\$ \d{1,3}(?:\.\d{3})*,\d{2}\.(?: COMPETÊNCIA: \d{2}\/\d{4}\.)?/
const PREFIXO_TRECHO = 'QUANTIDADE DE HORAS TRABALHADAS'

/**
 * Coloca o trecho padrão no início da descrição sem apagar o texto livre.
 * - Começa com um trecho no formato padrão: troca só o trecho.
 * - A primeira linha começa com "QUANTIDADE DE HORAS TRABALHADAS" mas foi
 *   alterada: troca essa primeira linha (é o "Reaplicar texto padrão").
 * - Senão: acrescenta o trecho numa linha acima do texto.
 * Também serve para descrições copiadas de uma nota anterior por horas.
 */
export function aplicarTrechoHoras(descricao: string, trecho: string): string {
  const atual = descricao ?? ''
  if (TRECHO_NO_INICIO.test(atual)) return atual.replace(TRECHO_NO_INICIO, trecho)
  if (atual.startsWith(PREFIXO_TRECHO)) {
    const quebra = atual.indexOf('\n')
    return quebra === -1 ? trecho : trecho + atual.slice(quebra)
  }
  if (!atual.trim()) return trecho
  return `${trecho}\n${atual}`
}

/**
 * Atualiza a descrição quando horas, valor ou competência mudam.
 * - ultimoTrecho null (primeiro cálculo): aplica o trecho (aplicarTrechoHoras).
 * - O último trecho gerado ainda está no texto: troca só ele.
 * - O usuário mexeu no trecho: não mexe na descrição (nada de um segundo
 *   trecho com valores conflitantes) e devolve editado = true, para a tela
 *   avisar e oferecer "Reaplicar texto padrão".
 */
export function atualizarDescricaoHoras(
  descricao: string,
  ultimoTrecho: string | null,
  novoTrecho: string,
): { descricao: string; editado: boolean } {
  const atual = descricao ?? ''
  if (ultimoTrecho === null) return { descricao: aplicarTrechoHoras(atual, novoTrecho), editado: false }
  const i = atual.indexOf(ultimoTrecho)
  if (i === -1) return { descricao: atual, editado: true }
  return { descricao: atual.slice(0, i) + novoTrecho + atual.slice(i + ultimoTrecho.length), editado: false }
}

/**
 * Tira da descrição o último trecho padrão gerado (e a quebra de linha que o
 * separa do texto livre). Se o usuário mexeu no trecho, não mexe em nada.
 */
export function removerTrechoHoras(descricao: string, ultimoTrecho: string | null): string {
  const atual = descricao ?? ''
  if (!ultimoTrecho) return atual
  const i = atual.indexOf(ultimoTrecho)
  if (i === -1) return atual
  const fim = i + ultimoTrecho.length
  return atual.slice(0, i) + atual.slice(atual[fim] === '\n' ? fim + 1 : fim)
}

// ── Último valor da hora por tomador (localStorage) ──────────────────────────
//
// Pseudonimização, não proteção criptográfica: a chave de cada tomador é o
// SHA-256 de `empresaId:documento`. O CPF/CNPJ não aparece digitado no
// storage e as entradas ficam separadas por conta, mas o hash é
// determinístico (quem tem o empresaId e um CPF/CNPJ candidato consegue
// conferir) e o valor da hora fica em claro. Por isso: no máximo 50
// tomadores, entradas com mais de 180 dias descartadas e a chave toda
// apagada no logout (limparValoresHora).

export const CHAVE_STORAGE_VALOR_HORA = 'notafacil:valor-hora'
export const MAX_TOMADORES_VALOR_HORA = 50
export const VALIDADE_VALOR_HORA_MS = 180 * 24 * 60 * 60 * 1000

type Mapa = Record<string, { v: string; t: number }>

function storagePadrao(): Storage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined
  } catch {
    return undefined
  }
}

function lerMapa(storage: Storage, agora: number): Mapa {
  try {
    const raw = storage.getItem(CHAVE_STORAGE_VALOR_HORA)
    const obj: unknown = raw ? JSON.parse(raw) : {}
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
    const mapa: Mapa = {}
    for (const [k, e] of Object.entries(obj as Record<string, unknown>)) {
      const ent = e as { v?: unknown; t?: unknown }
      if (typeof ent?.v !== 'string' || typeof ent?.t !== 'number') continue
      if (agora - ent.t > VALIDADE_VALOR_HORA_MS) continue
      mapa[k] = { v: ent.v, t: ent.t }
    }
    return mapa
  } catch {
    return {}
  }
}

/** SHA-256 (hex) de `empresaId:documento`, só com os dígitos do documento.
 *  Devolve null sem empresa, sem documento ou sem Web Crypto. */
export async function chaveTomador(empresaId: string, documento: string): Promise<string | null> {
  const doc = (documento ?? '').replace(/\D/g, '')
  const emp = (empresaId ?? '').trim()
  const subtle = globalThis.crypto?.subtle
  if (!doc || !emp || !subtle) return null
  const bytes = new TextEncoder().encode(`${emp}:${doc}`)
  const hash = await subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

/** Último valor da hora ("120.00") usado pela conta para o tomador, ou null. */
export async function lerValorHoraTomador(
  empresaId: string,
  documento: string,
  storage = storagePadrao(),
  agora = Date.now(),
): Promise<string | null> {
  if (!storage) return null
  const chave = await chaveTomador(empresaId, documento)
  if (!chave) return null
  return lerMapa(storage, agora)[chave]?.v ?? null
}

/** Guarda o valor da hora usado para o tomador. Falha em silêncio (modo privado, cota). */
export async function salvarValorHoraTomador(
  empresaId: string,
  documento: string,
  valorHoraUS: string,
  storage = storagePadrao(),
  agora = Date.now(),
): Promise<void> {
  if (!storage) return
  try {
    const chave = await chaveTomador(empresaId, documento)
    if (!chave) return
    const mapa = lerMapa(storage, agora) // já sem as vencidas
    mapa[chave] = { v: valorHoraUS, t: agora }
    const chaves = Object.keys(mapa)
    if (chaves.length > MAX_TOMADORES_VALOR_HORA) {
      chaves
        .sort((a, b) => mapa[a].t - mapa[b].t)
        .slice(0, chaves.length - MAX_TOMADORES_VALOR_HORA)
        .forEach(k => delete mapa[k])
    }
    storage.setItem(CHAVE_STORAGE_VALOR_HORA, JSON.stringify(mapa))
  } catch {
    /* silencioso */
  }
}

/** Apaga os valores da hora guardados neste navegador (chamado no logout). */
export function limparValoresHora(storage = storagePadrao()): void {
  try {
    storage?.removeItem(CHAVE_STORAGE_VALOR_HORA)
  } catch {
    /* silencioso */
  }
}
