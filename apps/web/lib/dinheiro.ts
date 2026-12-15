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
  // "R$ 00012" aparece como 12,00, e não 00012,00
  return { tipo: 'valor', valor: completarCentavos(interno.replace(/^0+(?=\d)/, '')) }
}

/** O que o campo mostra em foco e o valor que sai desse texto. */
export interface Digitado {
  /** Como a pessoa digitou, com os pontos ("1.234,56" ou "1234.56"). */
  texto: string
  /** Formato interno: sem milhar, vírgula, até 2 casas ("1234,56"). */
  valor: string
  /** A pessoa precisa conferir o valor enquanto isto valer:
   *  - milhar: um ponto foi lido como milhar, e podia ser a vírgula;
   *  - virgula: a vírgula saiu do meio, e os centavos viraram reais. */
  conferir: 'milhar' | 'virgula' | null
}

export const VAZIO: Digitado = { texto: '', valor: '', conferir: null }

/** Valor já no formato interno, sem dúvida sobre o ponto. */
export const pronto = (valor: string): Digitado => ({ texto: valor, valor, conferir: null })

/** `descartou`: algum dígito não entrou no valor, e a tela precisa avisar. */
type Leitura = Digitado & { descartou: boolean }

const soDigitos = (texto: string) => texto.replace(/\D/g, '')
export const limparDigitado = (texto: string) => texto.replace(/[^\d.,]/g, '')

/** "1.234", "1.234.567" e, com mais dígitos no último grupo, "1.2345". */
const MILHAR = /^[1-9]\d{0,2}(?:\.\d{3})+\d*$/
const MILHAR_EXATO = /^[1-9]\d{0,2}(?:\.\d{3})+$/
/** O que pode vir antes do ponto dos centavos: "1234", "1.234". */
const REAIS = /^\d+(?:\.\d{3})*\d*$/

/**
 * Lê o texto do campo. O valor sai só do texto, sem lembrar como se chegou a
 * ele: por isso apagar um caractere volta ao valor que havia antes dele. A
 * regra do ponto é a mesma do texto colado:
 *
 * - com 1 ou 2 dígitos depois, é a vírgula dos centavos ("12.5", "1234.56");
 * - com 3 ou mais, é milhar ("12.505" é doze mil quinhentos e cinco), desde que
 *   o que vem antes seja um milhar válido (1 a 3 dígitos, sem começar com zero).
 *
 * A vírgula é sempre a dos centavos. Um dígito que não entra no valor também sai
 * do texto, para a tela não mostrar um número diferente do que será enviado.
 */
export function lerTexto(bruto: string): Leitura {
  const limpo = limparDigitado(bruto)
  const virgula = limpo.indexOf(',')
  if (virgula >= 0) {
    const antes = limpo.slice(0, virgula)
    const centavos = soDigitos(limpo.slice(virgula + 1))
    // "12.50,": a vírgula sobra, porque o ponto já separou os centavos
    if (!centavos && /\.\d{0,2}$/.test(antes)) {
      const lido = lerTexto(antes)
      return { ...lido, texto: `${lido.texto},` }
    }
    const duasCasas = centavos.slice(0, 2)
    return {
      texto: `${antes},${duasCasas}`,
      valor: `${soDigitos(antes)},${duasCasas}`,
      // "1.234,56" não deixa dúvida; "1.234," (ainda sem centavos) e "12.50,7" deixam
      conferir: /\.\d/.test(antes) && !(centavos && MILHAR_EXATO.test(antes)) ? 'milhar' : null,
      descartou: centavos.length > 2,
    }
  }

  if (!limpo.includes('.')) return { ...pronto(limpo), descartou: false }
  if (MILHAR.test(limpo)) {
    return { texto: limpo, valor: soDigitos(limpo), conferir: 'milhar', descartou: false }
  }

  // O último ponto separa os centavos ("1.234.56"). Se os pontos antes dele não
  // formam um milhar ("12.34.567"), vale o primeiro, para não aumentar o valor.
  const ultimo = limpo.lastIndexOf('.')
  const ponto = REAIS.test(limpo.slice(0, ultimo)) ? ultimo : limpo.indexOf('.')
  const antes = limpo.slice(0, ponto)
  const resto = limpo.slice(ponto + 1)
  const centavos = soDigitos(resto).slice(0, 2)
  // Ponto a mais no meio dos centavos é ignorado. Depois deles fica no texto:
  // sem ele, os dígitos seguintes de "12.34.567" virariam milhar.
  const sobra = /^(?:\.*\d){2}\d*\./.test(resto) ? '.' : ''
  return {
    texto: `${antes}.${centavos}${sobra}`,
    valor: `${soDigitos(antes)},${centavos}`,
    conferir: antes.includes('.') ? 'milhar' : null,
    descartou: soDigitos(resto).length > 2,
  }
}

const temCentavos = ({ valor }: Digitado) => /,\d/.test(valor)
const emReais = ({ valor }: Digitado) => parseFloat(valor.replace(',', '.')) || 0

/**
 * Lê o texto depois de uma mudança feita no campo, com o cursor em `cursor`. O
 * valor continua saindo só do texto; o que havia antes serve para duas coisas:
 * não perder dígitos e avisar quando a vírgula some do meio.
 */
export function lerDigitado(anterior: Digitado, bruto: string, cursor = bruto.length): Leitura {
  let lido = lerTexto(bruto)
  // Mexer no meio de um valor sem centavos pode deixar os pontos fora do lugar:
  // "1.234" sem o 1 é ".234", e "1234567" com um ponto novo é "1234.567". Os
  // dígitos ficam, e saem os pontos, que ali eram só milhar.
  if (lido.descartou && anterior.valor && !anterior.valor.includes(',')) {
    lido = lerTexto(bruto.replace(/\./g, ''))
  }
  if (lido.conferir || !lido.valor || temCentavos(lido)) return lido
  // Sobrou texto à direita do cursor, e nele estavam os centavos
  const juntou = temCentavos(anterior) && cursor < bruto.length && emReais(lido) > emReais(anterior)
  return juntou || anterior.conferir === 'virgula' ? { ...lido, conferir: 'virgula' } : lido
}

/**
 * Aplica o texto colado entre `antes` e `depois` (o que sobra do campo dos dois
 * lados do cursor ou da seleção). Devolve o novo conteúdo e a posição do
 * cursor, ou null quando o valor anterior deve ficar.
 */
export function colarValor(
  anterior: Digitado, antes: string, texto: string, depois: string,
): { digitado: Digitado; cursor: number } | null {
  const colado = interpretarTextoColado(texto)
  if (!colado) return null
  if (colado.tipo === 'valor') return { digitado: pronto(colado.valor), cursor: colado.valor.length }
  // um trecho vale o mesmo que digitar os caracteres dele
  const inicio = antes + colado.trecho
  const { descartou, ...digitado } = lerDigitado(anterior, inicio + depois, inicio.length)
  if (descartou || !cabeNoLimite(digitado.valor)) return null
  return { digitado, cursor: Math.min(inicio.length, digitado.texto.length) }
}
