import { describe, it, expect } from 'vitest'
import { situacaoErroTemporario, TEXTO_ERRO_TEMPORARIO } from './erro-temporario'

describe('ERRO_TEMPORARIO/E0014 (#410)', () => {
  it('não diz que estamos tentando de novo, e manda conferir no portal', () => {
    const sit = situacaoErroTemporario('E0014')
    expect(sit).toBe('conferir_portal')
    const t = TEXTO_ERRO_TEMPORARIO[sit]
    expect(t.texto).not.toMatch(/tentando de novo/i)
    expect(t.texto).toContain('Não estamos enviando de novo')
    expect(t.texto).toContain('portal nacional')
  })

  it('os outros códigos continuam como estavam', () => {
    expect(situacaoErroTemporario('AGUARDANDO_RECEITA')).toBe('aguardando')
    expect(situacaoErroTemporario('NAO_RECEBIDA')).toBe('nao_recebida')
    expect(situacaoErroTemporario(null)).toBe('generico')
  })
})
