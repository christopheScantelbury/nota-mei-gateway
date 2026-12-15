import { describe, it, expect } from 'vitest'
import { colarValor, interpretarTextoColado, lerDigitado, VAZIO } from './dinheiro'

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
    expect(colarValor(antes, 'R$ 1234', depois)).toEqual({ valor: '1234,00', cursor: 7 })
  })

  it('só dígitos entram no lugar da seleção', () => {
    expect(colarValor('', '12', '00,00')).toEqual({ valor: '1200,00', cursor: 2 })
  })
})

describe('lerDigitado — ponto de milhar ou de centavos (#333)', () => {
  /** Digita tecla a tecla, sempre no fim, e conta os dígitos que não entraram. */
  function digitar(teclas: string) {
    let atual = VAZIO
    let descartados = 0
    for (const tecla of teclas) {
      const { descartou, ...lido } = lerDigitado(atual, atual.valor + tecla)
      atual = lido
      if (descartou) descartados++
    }
    return { valor: atual.valor, descartados }
  }

  it.each([
    ['1.234,56', '1234,56'],
    ['1234,56', '1234,56'],
    ['1234.56', '1234,56'],
    ['12.5', '12,5'],
    ['1.234', '1234'],
    ['999.999', '999999'],
    ['1.234.567,89', '1234567,89'],
    ['9.999.999.999,99', '9999999999,99'],
  ])('%s vira %s e nada se perde', (teclas, valor) => {
    expect(digitar(teclas)).toEqual({ valor, descartados: 0 })
  })

  it.each([
    ['12,345', '12,34', 1],
    ['0.500', '0,50', 1],
    ['.500', ',50', 1],
    ['1234.567', '1234,56', 1],
    ['1.2345.678', '12345,67', 1], // grupo com 4 dígitos não é milhar
    ['9.999.999.999.999', '9999999999,99', 1], // passaria do limite da nota
  ])('%s fica em %s e avisa', (teclas, valor, descartados) => {
    expect(digitar(teclas)).toEqual({ valor, descartados })
  })

  it.each([
    ['1.234,56', '1234,56'],
    ['1.234567', '1234567'],
    ['1234.567', '1234567'],
  ])('ponto posto no meio de um valor pronto (%s) não muda o valor', (texto, valor) => {
    const anterior = { ...VAZIO, valor: texto.replace('.', '') }
    expect(lerDigitado(anterior, texto)).toMatchObject({ valor, descartou: false })
  })
})
