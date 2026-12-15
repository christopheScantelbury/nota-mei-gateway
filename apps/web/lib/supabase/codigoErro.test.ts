import { describe, expect, it } from 'vitest'
import { codigoErro } from './codigoErro'

describe('codigoErro', () => {
  it.each(['23505', '42P01', 'PGRST116'])('%s passa', (code) => {
    expect(codigoErro({ code })).toBe(code)
  })

  it.each([undefined, '', 'fulana.teste@exemplo.com.br', '23505 fulana', 23505])('%s vira SEM_CODIGO', (code) => {
    expect(codigoErro({ code })).toBe('SEM_CODIGO')
  })
})
