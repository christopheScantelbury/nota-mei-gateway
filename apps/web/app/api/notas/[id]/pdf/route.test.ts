// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// O PDF abre em outra aba: o erro precisa ser uma frase legível, não JSON (#339).
let sessao: { access_token: string } | null = null
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({ auth: { getSession: async () => ({ data: { session: sessao } }) } }),
}))

import { GET } from './route'

const ID = '00000000-0000-4000-8000-000000000001'
const api = vi.fn()
const baixar = () => GET(new Request(`http://localhost/api/notas/${ID}/pdf`), { params: Promise.resolve({ id: ID }) })

beforeEach(() => {
  sessao = { access_token: 'token-de-teste' }
  api.mockReset()
  vi.stubGlobal('fetch', api)
})
afterEach(() => vi.unstubAllGlobals())

describe('GET /api/notas/[id]/pdf (#339)', () => {
  it('sucesso: pede à API com o token da sessão e entrega o PDF', async () => {
    api.mockResolvedValue(new Response('%PDF-1.4', { status: 200, headers: { 'content-type': 'application/pdf' } }))
    const res = await baixar()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(await res.text()).toBe('%PDF-1.4')
    expect(api.mock.calls[0][1].headers.Authorization).toBe('Bearer token-de-teste')
  })

  it('sem sessão: 401 com frase legível', async () => {
    sessao = null
    const res = await baixar()
    expect(res.status).toBe(401)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(await res.text()).toMatch(/sessão expirou/i)
    expect(api).not.toHaveBeenCalled()
  })

  it('a API recusa o token: 401 com a mesma frase', async () => {
    api.mockResolvedValue(new Response(JSON.stringify({ message: 'Invalid or expired session' }), { status: 401 }))
    const res = await baixar()
    expect(res.status).toBe(401)
    expect(await res.text()).toMatch(/sessão expirou/i)
  })

  it('erro da API: repassa o status e a mensagem, como texto', async () => {
    api.mockResolvedValue(new Response(JSON.stringify({ message: 'recurso não encontrado' }), { status: 404 }))
    const res = await baixar()
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(await res.text()).toMatch(/recurso não encontrado/)
  })

  it('API fora do ar: 503 com frase legível', async () => {
    api.mockRejectedValue(new TypeError('fetch failed'))
    const res = await baixar()
    expect(res.status).toBe(503)
    expect(await res.text()).toMatch(/tente de novo/i)
  })
})
