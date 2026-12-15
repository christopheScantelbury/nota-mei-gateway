// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// #341 — salvar o perfil muda só a empresa mostrada na tela. Dados fictícios.
type Linha = Record<string, unknown>
const USER = 'u-1'
let db: Record<string, Linha[]> = {}

function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  let patch: Linha | null = null
  const q = {
    select: () => q,
    update: (p: Linha) => { patch = p; return q },
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    order: () => q,
    returns: () => q,
    maybeSingle: async () => ({ data: rs[0] ?? null, error: null }),
    then: (ok: (r: { data: Linha[]; error: null }) => unknown) => {
      if (patch) rs.forEach(l => Object.assign(l, patch))
      return Promise.resolve({ data: rs, error: null }).then(ok)
    },
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: USER } } }) },
    from: consulta,
  }),
}))

import { PATCH } from './route'

const salvar = (body: Linha) => PATCH(new NextRequest('http://localhost/api/profile', {
  method: 'PATCH', body: JSON.stringify(body),
}))
const inscricoes = () => db.empresas.map(e => e.inscricao_municipal)

beforeEach(() => {
  // A MEI usa o id do usuário; a ME tem id próprio.
  db = {
    empresas: [
      { id: USER, user_id: USER, razao_social: 'Exemplo MEI', inscricao_municipal: '111' },
      { id: 'e-me', user_id: USER, razao_social: 'Exemplo ME', inscricao_municipal: '222' },
    ],
    meis: [{ id: USER, razao_social: 'Exemplo MEI' }],
    user_preferences: [],
  }
})

describe('PATCH /api/profile com várias empresas', () => {
  it('muda só a empresa da tela', async () => {
    const res = await salvar({ empresa_id: 'e-me', razao_social: 'Novo nome', inscricao_municipal: '999' })
    expect(res.status).toBe(200)
    expect(inscricoes()).toEqual(['111', '999'])
    expect(db.empresas[0].razao_social).toBe('Exemplo MEI')
    expect(db.meis[0].razao_social).toBe('Exemplo MEI')
  })

  it('na MEI, o nome muda também em meis', async () => {
    await salvar({ empresa_id: USER, razao_social: 'Novo nome' })
    expect(db.meis[0].razao_social).toBe('Novo nome')
    expect(db.empresas[1].razao_social).toBe('Exemplo ME')
  })

  it('sem dizer a empresa (aba antiga): não grava nada', async () => {
    expect((await salvar({ inscricao_municipal: '999' })).status).toBe(409)
    expect(inscricoes()).toEqual(['111', '222'])
  })

  it('empresa de outra conta: 403 e não grava nada', async () => {
    db.empresas.push({ id: 'e-x', user_id: 'u-2', inscricao_municipal: '333' })
    expect((await salvar({ empresa_id: 'e-x', inscricao_municipal: '999' })).status).toBe(403)
    expect(inscricoes()).toEqual(['111', '222', '333'])
  })
})

it('PATCH /api/profile com uma empresa: funciona sem dizer qual, como antes', async () => {
  db.empresas = [db.empresas[0]]
  expect((await salvar({ razao_social: 'Novo nome', inscricao_municipal: '999' })).status).toBe(200)
  expect(inscricoes()).toEqual(['999'])
  expect(db.meis[0].razao_social).toBe('Novo nome')
})
