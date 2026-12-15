// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// #339: o motivo escolhido na tela precisa chegar à API, e a rota só pode
// responder "ok" quando a API confirma o cancelamento.
let sessao: { access_token: string } | null = null
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({ auth: { getSession: async () => ({ data: { session: sessao } }) } }),
}))

import { POST } from './route'

const ID = '00000000-0000-4000-8000-000000000001'
const api = vi.fn()
const json = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status })

const cancelar = (corpo: unknown = { motivo: 1 }) =>
  POST(
    new Request(`http://localhost/api/notas/${ID}/cancelar`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    }),
    { params: { id: ID } },
  )

beforeEach(() => {
  sessao = { access_token: 'token-de-teste' }
  api.mockReset().mockResolvedValue(json(200, { nota_id: ID, status: 'CANCELADA' }))
  vi.stubGlobal('fetch', api)
})
afterEach(() => vi.unstubAllGlobals())

describe('POST /api/notas/[id]/cancelar (#339)', () => {
  it.each([
    // opção da tela → cMotivo da Receita (1 erro na emissão, 2 não prestado, 9 outros)
    [1, '1', 'Erro na emissão da nota'],
    [2, '2', 'Serviço não prestado ao tomador'],
    [3, '9', 'Duplicidade de nota'],
    [4, '1', 'Erro na discriminação do serviço'],
  ])('motivo %i chega à API com o código %s, com o token da sessão', async (motivo, codigo, descricao) => {
    const res = await cancelar({ motivo })
    expect(res.status).toBe(200)
    expect(api).toHaveBeenCalledTimes(1)
    const [url, init] = api.mock.calls[0]
    const u = new URL(url)
    expect(u.pathname).toBe(`/v1/nfse/${ID}`)
    expect(u.searchParams.get('codigo_motivo')).toBe(codigo)
    expect(u.searchParams.get('descricao_motivo')).toBe(descricao)
    expect(init.method).toBe('DELETE')
    expect(init.headers.Authorization).toBe('Bearer token-de-teste')
  })

  it.each([[{}], [{ motivo: 7 }], [{ motivo: 'x' }], [null]])(
    'sem motivo válido (%j): 422 e nada vai para a API', async corpo => {
      const res = await cancelar(corpo)
      expect(res.status).toBe(422)
      expect(api).not.toHaveBeenCalled()
    })

  it('sem sessão: 401 em linguagem simples e nada vai para a API', async () => {
    sessao = null
    const res = await cancelar()
    expect(res.status).toBe(401)
    expect((await res.json()).message).toMatch(/sessão expirou/i)
    expect(api).not.toHaveBeenCalled()
  })

  it('a API recusa o token: 401 com a mesma mensagem, sem o texto em inglês', async () => {
    api.mockResolvedValue(json(401, { error: 'INVALID_JWT', message: 'Invalid or expired session' }))
    const res = await cancelar()
    expect(res.status).toBe(401)
    expect((await res.json()).message).toMatch(/sessão expirou/i)
  })

  it('recusa da Receita: repassa o status e a descrição', async () => {
    api.mockResolvedValue(json(422, { error: 'RECEITA_REJECTION', message: 'Prazo de cancelamento excedido', codigo: 'E0000' }))
    const res = await cancelar()
    expect(res.status).toBe(422)
    expect((await res.json()).message).toBe('Prazo de cancelamento excedido')
  })

  it('erro 500 da API: a Receita pode já ter cancelado, então orienta a conferir', async () => {
    api.mockResolvedValue(json(500, { error: 'INTERNAL_ERROR', message: 'erro ao atualizar status da nota' }))
    const res = await cancelar()
    expect(res.status).toBe(500)
    const { message } = await res.json()
    expect(message).toMatch(/não conseguimos confirmar/i)
    expect(message).toContain('erro ao atualizar status da nota')
  })

  it('API fora do ar: 503 e orienta a conferir antes de tentar de novo', async () => {
    api.mockRejectedValue(new TypeError('fetch failed'))
    const res = await cancelar()
    expect(res.status).toBe(503)
    expect((await res.json()).message).toMatch(/não conseguimos confirmar/i)
  })

  it('resposta 2xx sem status CANCELADA não vira sucesso', async () => {
    api.mockResolvedValue(new Response('<html>', { status: 200 }))
    const res = await cancelar()
    expect(res.status).toBe(502)
    expect((await res.json()).message).toMatch(/não conseguimos confirmar/i)
  })
})
