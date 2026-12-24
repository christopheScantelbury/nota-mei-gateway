// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// #410: o pedido vai à API com o token da sessão, e só responde ok com o 202.
let sessao: { access_token: string } | null = null
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({ auth: { getSession: async () => ({ data: { session: sessao } }) } }),
}))

import { POST } from './route'

const ID = '00000000-0000-4000-8000-000000000001'
const api = vi.fn()
const json = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status })
const pedir = async () => {
  const res = await POST(new Request('http://localhost/x', { method: 'POST' }), { params: Promise.resolve({ id: ID }) })
  return { status: res.status, corpo: await res.json() }
}

beforeEach(() => {
  sessao = { access_token: 'token-de-teste' }
  api.mockReset().mockResolvedValue(new Response(null, { status: 202 }))
  vi.stubGlobal('fetch', api)
})
afterEach(() => vi.unstubAllGlobals())

describe('POST /api/recorrencias/[id]/tentar-novamente', () => {
  it('202 da API vira 202', async () => {
    expect((await pedir()).status).toBe(202)
    const [url, init] = api.mock.calls[0]
    expect(new URL(url).pathname).toBe(`/v1/recorrencias/${ID}/tentar-novamente`)
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer token-de-teste')
  })

  it('sem sessão: 401 e nada vai para a API', async () => {
    sessao = null
    expect((await pedir()).status).toBe(401)
    expect(api).not.toHaveBeenCalled()
  })

  it.each([
    [404, { error: 'NOT_FOUND' }, 404, /Não encontramos essa automação/],
    // API anterior à rota: 404 do próprio servidor, sem o código dela
    [404, 'Cannot POST', 503, /sendo atualizado/],
    [409, { error: 'NAO_RECUSADA' }, 409, /não precisa mais/],
    [409, { error: 'EMPRESA_NAO_SELECIONADA', message: 'Escolha a empresa.' }, 409, /Escolha a empresa/],
    [500, { error: 'INTERNAL_ERROR' }, 502, /Não conseguimos registrar o pedido/],
    [200, {}, 502, /Não conseguimos registrar o pedido/],
  ])('API responde %i %j: %i', async (daApi, corpo, status, texto) => {
    api.mockResolvedValue(typeof corpo === 'string' ? new Response(corpo, { status: daApi }) : json(daApi, corpo))
    const res = await pedir()
    expect(res.status).toBe(status)
    expect(res.corpo.message).toMatch(texto)
  })

  it('API fora do ar: 503', async () => {
    api.mockRejectedValue(new Error('rede'))
    const res = await pedir()
    expect(res.status).toBe(503)
    expect(res.corpo.message).toMatch(/Não conseguimos registrar o pedido/)
  })
})
