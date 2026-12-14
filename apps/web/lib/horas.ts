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

/**
 * Trata o que foi digitado ou colado no campo de horas. Devolve o texto a
 * mostrar e, quando a entrada é recusada, o texto anterior com um aviso (nada
 * é cortado ou trocado em silêncio).
 * - "1.000" e "1.000,5": ponto de milhar (grupos de 3 dígitos) → 1000 / 1000,5
 * - "37.5": ponto como decimal (teclado do celular) → 37,5
 * - "-5", "1,555", "1,2,3": recusados com aviso
 * Outros caracteres (espaço, letras) são descartados.
 */
export function entradaHoras(raw: string, anterior: string): { texto: string; aviso?: string } {
  if (raw.includes('-')) return { texto: anterior, aviso: AVISO_HORAS_NEGATIVAS }
  let t = raw.replace(/[^\d,.]/g, '')
  if (/^\d{1,3}(\.\d{3})+(,\d*)?$/.test(t)) t = t.replace(/\./g, '')
  else t = t.replace(/\./g, ',')
  const partes = t.split(',')
  if (partes.length > 2) return { texto: anterior, aviso: AVISO_HORAS_FORMATO }
  if (partes.length === 2 && partes[1].length > 2) return { texto: anterior, aviso: AVISO_HORAS_CASAS }
  return { texto: t }
}

/**
 * Converte o texto das horas ("37,5", "40", "7.25") em centésimos de hora
 * (3750, 4000, 725). Devolve null para vazio, formato inválido ou mais de
 * 2 casas decimais.
 */
export function parseHorasCentesimos(texto: string): number | null {
  const t = (texto ?? '').trim().replace('.', ',')
  const m = /^(\d+)(?:,(\d{0,2}))?$/.exec(t)
  if (!m) return null
  const inteiro = parseInt(m[1], 10)
  const dec = (m[2] ?? '').padEnd(2, '0')
  return inteiro * 100 + parseInt(dec, 10)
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
} {
  const erros: ErrosHoras = {}
  const h = parseHorasCentesimos(horasTexto)
  const v = parseValorCentavos(valorHoraTexto)
  if (!horasTexto.trim()) erros.horas = 'Informe as horas trabalhadas'
  else if (h === null) erros.horas = 'Use até 2 casas decimais (ex.: 37,5)'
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
