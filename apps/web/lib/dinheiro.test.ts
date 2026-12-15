import { describe, it, expect } from 'vitest'
import { colarValor, interpretarTextoColado } from './dinheiro'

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
