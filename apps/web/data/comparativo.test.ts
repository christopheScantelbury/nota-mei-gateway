import { describe, expect, it } from 'vitest'
import competitors from './competitors.json'

// O guia oficial do Emissor Nacional (v1.4, p. 29 e 90) diz que ele recupera os
// últimos tomadores. O comparativo já afirmou o contrário.
describe('comparativo com o Emissor Nacional', () => {
  const linha = (id: string) => competitors.features.find(f => f.id === id)

  it('não diz que o emissor público deixa de reaproveitar o cliente', () => {
    expect(linha('client_data_saved')?.values.emissor_nacional).toBe('Últimos tomadores')
  })

  it('não promete tempo por nota nem emissão recorrente', () => {
    expect(linha('fast_emission')).toBeUndefined()
    expect(linha('recurring_emission')).toBeUndefined()
  })
})
