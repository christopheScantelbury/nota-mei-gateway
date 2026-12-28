// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// O exemplo desta página já ficou publicado com campos que a API recusa (422).
const fonte = readFileSync(join(process.cwd(), 'app/(landing)/gateway/page.tsx'), 'utf8')
const corpo = JSON.parse(fonte.match(/-d '(\{[\s\S]*?\n {2}\})'`/)![1])

describe('exemplo de chamada do /gateway', () => {
  it('tem os campos que a API exige', () => {
    expect(corpo.competencia).toMatch(/^\d{4}-\d{2}$/)
    expect(corpo.tomador).toMatchObject({ tipo: 'PJ', documento: expect.stringMatching(/^\d{14}$/), razao_social: expect.any(String) })
    expect(corpo.servico).toMatchObject({ codigo_nbs: expect.any(String), discriminacao: expect.any(String), valor: expect.any(Number) })
  })
})
