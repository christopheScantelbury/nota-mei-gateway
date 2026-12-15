import { describe, it, expect } from 'vitest'
import { colarValor, interpretarTextoColado, lerDigitado, lerTexto, pronto, VAZIO } from './dinheiro'

describe('interpretarTextoColado — "R$" marca um valor completo (#313)', () => {
  it.each([
    ['com espaço', 'R$ 1234', '1234,00'],
    ['sem espaço', 'R$1234', '1234,00'],
    ['minúsculo', 'r$ 1234', '1234,00'],
    ['espaço não separável', 'R$\u00a01234', '1234,00'],
    ['um dígito', 'R$ 5', '5,00'],
    ['milhar', 'R$ 1.234', '1234,00'],
    ['centavos', 'R$ 1234,56', '1234,56'],
    ['só centavos', 'R$ ,75', '0,75'],
    ['no limite', 'R$ 9999999999', '9999999999,00'],
  ])('%s', (_caso, texto, valor) => {
    expect(interpretarTextoColado(texto)).toEqual({ tipo: 'valor', valor })
  })

  it.each(['R$ 10000000000', 'R$', 'R$ -1234', 'R$ R$ 1234'])('%j não é um valor', texto => {
    expect(interpretarTextoColado(texto)).toBeNull()
  })

  it.each([
    ['1234', '1234'],
    [',75', ',75'],
  ])('%j, sem "R$", continua sendo um trecho', (texto, trecho) => {
    expect(interpretarTextoColado(texto)).toEqual({ tipo: 'trecho', trecho })
  })
})

describe('colarValor — "500,00" com seleção ou cursor', () => {
  it.each([
    ['parte selecionada', '', '00,00'],
    ['tudo selecionado', '', ''],
    ['cursor no meio', '5', '00,00'],
  ])('"R$ 1234" substitui o campo todo (%s)', (_caso, antes, depois) => {
    expect(colarValor(pronto('500,00'), antes, 'R$ 1234', depois)).toEqual({ digitado: pronto('1234,00'), cursor: 7 })
  })

  it('só dígitos entram no lugar da seleção', () => {
    expect(colarValor(pronto('500,00'), '', '12', '00,00')).toEqual({ digitado: pronto('1200,00'), cursor: 2 })
  })
})

describe('lerTexto — ponto de milhar ou de centavos (#333)', () => {
  it.each([
    // texto, valor, o que conferir
    ['1.234,56', '1234,56', null],
    ['1234,56', '1234,56', null],
    ['1234.56', '1234,56', null],
    ['12.5', '12,5', null],
    ['1.234', '1234', 'milhar'],
    ['12.505', '12505', 'milhar'],
    ['999.999', '999999', 'milhar'],
    ['1.2345', '12345', 'milhar'],
    ['1.234.56', '1234,56', 'milhar'],
    ['1.234.567,89', '1234567,89', null],
    ['9.999.999.999,99', '9999999999,99', null],
    ['1.234,', '1234,', 'milhar'], // até vir o primeiro centavo
    ['1234.567,00', '1234567,00', 'milhar'],
    ['12.50,', '12,50', null], // a vírgula a mais não muda o valor
    ['12.50,7', '1250,7', 'milhar'],
    ['12.34.', '12,34', null],
    ['', '', null],
  ])('%s vale %s e nada se perde', (texto, valor, conferir) => {
    expect(lerTexto(texto)).toEqual({ texto, valor, conferir, descartou: false })
  })

  it.each([
    ['12,345', '12,34', '12,34'],
    ['0.500', '0.50', '0,50'],
    ['.500', '.50', ',50'],
    ['1234.567', '1234.56', '1234,56'],
    ['1.2345.678', '1.2345.67', '12345,67'], // grupo com 4 dígitos no meio não é milhar
    ['12.34.567', '12.34.', '12,34'],
    ['1,234.56', '1,23', '1,23'],
  ])('%s fica em %s e avisa', (texto, fica, valor) => {
    expect(lerTexto(texto)).toMatchObject({ texto: fica, valor, descartou: true })
  })
})

describe('lerDigitado — o texto depois de cada tecla (#333)', () => {
  const ALFABETO = ['0', '1', '5', '.', ',']
  /** Todos os textos que se formam digitando até `n` teclas, com o caminho. */
  function caminhos(n: number) {
    let pontas = [[VAZIO]]
    const todos = [...pontas]
    for (let i = 0; i < n; i++) {
      pontas = pontas.flatMap(caminho => ALFABETO.map(tecla => {
        const { descartou: _, ...lido } = lerDigitado(caminho[0], caminho[0].texto + tecla)
        return [lido, ...caminho]
      }))
      todos.push(...pontas)
    }
    return todos
  }
  const inteiro = (valor: string) => Number(valor.split(',')[0])
  /** Quantas casas tem a parte em reais. */
  const casas = (valor: string) => valor.split(',')[0].length

  it('apagar no fim devolve o mesmo valor que havia antes da tecla, em toda sequência de até 6 teclas', () => {
    for (const [atual, anterior] of caminhos(6)) {
      if (!anterior || atual.texto.length !== anterior.texto.length + 1) continue // a tecla não entrou
      const { descartou: _, ...apagado } = lerDigitado(atual, atual.texto.slice(0, -1))
      expect(apagado, atual.texto).toEqual(anterior)
    }
  })

  it('nenhuma mudança, em nenhuma posição, aumenta a grandeza sem pedir para conferir', () => {
    const vistos = new Set<string>()
    for (const [atual] of caminhos(6)) {
      const { texto } = atual
      if (vistos.has(texto)) continue
      vistos.add(texto)
      for (let i = 0; i <= texto.length; i++) {
        const mudancas = ALFABETO.map(t => [texto.slice(0, i) + t + texto.slice(i), i + 1] as const)
        if (i < texto.length) mudancas.push([texto.slice(0, i) + texto.slice(i + 1), i])
        for (const [novo, cursor] of mudancas) {
          const lido = lerDigitado(atual, novo, cursor)
          // zero à esquerda não é grandeza: em "05,5", a casa nova é a do "105,5"
          if (lido.conferir || inteiro(lido.valor) <= inteiro(atual.valor)) continue
          // um dígito novo aumenta uma casa; ponto, vírgula ou apagar, nenhuma
          const casasNovas = /^\d$/.test(novo.length > texto.length ? novo[i] : '') ? 1 : 0
          expect(casas(lido.valor), `${texto} (${atual.valor}) → ${novo} (${lido.valor})`)
            .toBeLessThanOrEqual(casas(atual.valor) + casasNovas)
        }
      }
    }
  })

  it.each([
    // valor sem centavos: os dígitos ficam, mesmo com os pontos fora do lugar
    ['1234567', '1234.567', '1234567'],
    ['1.234', '.234', '234'],
    ['1.234.567', '1.24.567', '124567'],
    ['999.234', '9199.234', '9199234'],
  ])('%s mudado para %s vale %s', (antes, depois, valor) => {
    expect(lerDigitado(lerTexto(antes), depois)).toMatchObject({ valor, descartou: false })
  })

  it('tirar a vírgula do meio pede para conferir; tirar a do fim, não', () => {
    expect(lerDigitado(lerTexto('12,50'), '1250', 2)).toMatchObject({ valor: '1250', conferir: 'virgula' })
    expect(lerDigitado(lerTexto('12,'), '12', 2)).toMatchObject({ valor: '12', conferir: null })
    expect(lerDigitado(lerTexto('12,50'), '7', 1)).toMatchObject({ valor: '7', conferir: null }) // trocou tudo
  })
})
