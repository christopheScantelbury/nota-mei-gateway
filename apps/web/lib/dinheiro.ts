/**
 * Leitura de valores em reais colados no MoneyInput (#313).
 *
 * Digitar e colar são coisas diferentes: digitando, o ponto é atalho para a
 * vírgula (teclado numérico); colando, o texto já vem pronto e o ponto quase
 * sempre é separador de milhar. "1.234,56" lido como digitação virava 1,23.
 */

/** Dígitos antes da vírgula que cabem em notas_fiscais.valor_servico
 *  (DECIMAL(12,2)): até R$ 9.999.999.999,99. */
export const MAX_DIGITOS_REAIS = 10

/** Formato interno do MoneyInput: sem milhar, vírgula opcional, até 2 casas. */
const VALOR_INTERNO = /^\d*(?:,\d{0,2})?$/

export type TextoColado =
  /** Valor completo ("1.234,56", "R$ 1234"): troca o campo todo. Sem milhar, 2 casas. */
  | { tipo: 'valor'; valor: string }
  /** Só dígitos ou só centavos (",75"), sem "R$": entra na posição do cursor. */
  | { tipo: 'trecho'; trecho: string }

/** Centavos com zero à direita: "999,9" → "999,90", "150" → "150,00".
 *  Com mais de 2 casas, ou fora do formato, devolve como veio. */
export function completarCentavos(interno: string): string {
  const m = /^(\d+)(?:,(\d{0,2}))?$/.exec(interno)
  return m ? `${m[1]},${(m[2] ?? '').padEnd(2, '0')}` : interno
}

export function cabeNoLimite(interno: string): boolean {
  return interno.split(',')[0].replace(/^0+/, '').length <= MAX_DIGITOS_REAIS
}

/**
 * Lê um texto colado. Devolve null para o que não é, sem dúvida, um valor em
 * reais (sem número, negativo, mais de 2 casas, milhar mal formado, acima do
 * limite, número no meio de outro texto): quem chama mantém o valor anterior.
 */
export function interpretarTextoColado(texto: string): TextoColado | null {
  const limpo = texto
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '') // marcas invisíveis de sites e PDFs
    .trim() // inclui o espaço não separável e a quebra de linha da planilha
  const t = limpo.replace(/^R\$\s*/i, '')
  // "R$" diz que o texto é um valor inteiro: "R$ 1234" colado sobre o "5" de
  // "500,00" é 1.234,00, e não 123.400,00
  const temSimbolo = t !== limpo

  let interno: string | null = null
  const centavos = /^[.,](\d{1,2})$/.exec(t)
  if (/^\d+$/.test(t)) {
    if (!temSimbolo) return { tipo: 'trecho', trecho: t }
    interno = t
  } else if (centavos) {
    if (!temSimbolo) return { tipo: 'trecho', trecho: `,${centavos[1]}` }
    interno = `0,${centavos[1]}`
  } else if (/^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d{1,2})?$/.test(t)) {
    interno = t.replace(/\./g, '') // 1.234 ou 1.234,56
  } else if (/^\d+[.,]\d{1,2}$/.test(t)) {
    interno = t.replace('.', ',') // 1234,56 ou 1234.56
  } else if (/^[1-9]\d{0,2}(?:,\d{3})+\.\d{1,2}$/.test(t)) {
    interno = t.replace(/,/g, '').replace('.', ',') // 1,234.56
  }
  if (interno === null || !cabeNoLimite(interno)) return null
  return { tipo: 'valor', valor: completarCentavos(interno) }
}

/**
 * Aplica o texto colado entre `antes` e `depois` (o que sobra do campo dos dois
 * lados do cursor ou da seleção). Devolve o novo valor interno e a posição do
 * cursor, ou null quando o valor anterior deve ficar.
 */
export function colarValor(antes: string, texto: string, depois: string): { valor: string; cursor: number } | null {
  const colado = interpretarTextoColado(texto)
  if (!colado) return null
  if (colado.tipo === 'valor') return { valor: colado.valor, cursor: colado.valor.length }
  // fora de foco o campo mostra o milhar; o valor interno não tem
  const inicio = antes.replace(/\./g, '') + colado.trecho
  const valor = inicio + depois.replace(/\./g, '')
  return VALOR_INTERNO.test(valor) && cabeNoLimite(valor) ? { valor, cursor: inicio.length } : null
}
