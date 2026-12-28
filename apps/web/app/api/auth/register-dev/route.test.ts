// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const createUser = vi.fn()
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    auth: { admin: { createUser, deleteUser: vi.fn() } },
    from: () => ({ insert: async () => ({ error: null }) }),
  }),
}))

import { POST } from './route'

const cadastrar = (extra: Record<string, unknown> = {}) =>
  POST(new NextRequest('http://localhost/api/auth/register-dev', {
    method: 'POST',
    body: JSON.stringify({ nome: 'Dev Exemplo', email: 'dev@empresa.example', ...extra }),
  }))
const criado = () => createUser.mock.calls[0][0]

beforeEach(() => {
  createUser.mockReset().mockResolvedValue({ data: { user: { id: 'u-1' } }, error: null })
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
})

describe('origem no cadastro de desenvolvedor', () => {
  it('grava a campanha, com a página de entrada sem a query', async () => {
    const res = await cadastrar({
      atribuicao: {
        gclid: 'abc', utm_source: 'google', utm_campaign: 'API NFS-e',
        landing_page: '/sandbox?gclid=abc&utm_source=google',
      },
    })
    expect(res.status).toBe(201)
    expect(criado().app_metadata).toEqual({
      atribuicao: { gclid: 'abc', utm_source: 'google', utm_campaign: 'API NFS-e', landing_page: '/sandbox' },
    })
  })

  it('sem campanha, o cadastro segue sem origem', async () => {
    expect((await cadastrar()).status).toBe(201)
    expect(criado()).not.toHaveProperty('app_metadata')
  })

  it('campo desconhecido não entra: role no app_metadata daria acesso de admin', async () => {
    await cadastrar({ role: 'admin', app_metadata: { role: 'admin' }, atribuicao: { role: 'admin', utm_source: 'google' } })
    expect(criado().app_metadata).toEqual({ atribuicao: { utm_source: 'google' } })
  })

  it.each([['texto'], [[1, 2]], [{ gclid: 123, utm_source: '  ' }], [null]])(
    'origem malformada (%j) não impede o cadastro', async atribuicao => {
      expect((await cadastrar({ atribuicao })).status).toBe(201)
      expect(criado()).not.toHaveProperty('app_metadata')
    })

  it('corta valor gigante', async () => {
    await cadastrar({ atribuicao: { utm_campaign: 'ç'.repeat(5000) } })
    expect(criado().app_metadata.atribuicao.utm_campaign).toBe('ç'.repeat(100))
  })
})
