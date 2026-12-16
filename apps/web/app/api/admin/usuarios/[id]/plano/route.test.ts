// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// #384 — a rota do painel só repassa a troca à API, que confere e grava. Dados fictícios.
const CONTA = '00000000-0000-4000-8000-00000000000a'
const EMPRESA = '00000000-0000-4000-8000-0000000000a1'
const PLANO = '10000000-0000-4000-8000-000000000003'

let sessao: { access_token: string } | null
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getSession: async () => ({ data: { session: sessao } }) } }),
}))

import { PATCH } from './route'

const api = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()

beforeEach(() => {
  sessao = { access_token: 'token-do-admin' }
  api.mockReset()
  api.mockImplementation(async () => Response.json({ plano: 'ME Pro', vale_agora: true }))
  vi.stubGlobal('fetch', api)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function trocar(corpo: unknown = { empresa_id: EMPRESA, plano_id: PLANO }, conta = CONTA) {
  const req = new Request('http://painel.test', {
    method: 'PATCH', body: typeof corpo === 'string' ? corpo : JSON.stringify(corpo),
  })
  const res = await PATCH(req as never, { params: Promise.resolve({ id: conta }) })
  return { status: res.status, corpo: await res.json() }
}

describe('PATCH /api/admin/usuarios/[id]/plano (#384)', () => {
  it('repassa a conta, a empresa e o plano com a sessão de quem pediu', async () => {
    expect(await trocar()).toEqual({ status: 200, corpo: { plano: 'ME Pro', vale_agora: true } })
    expect(api).toHaveBeenCalledOnce()
    const [url, init] = api.mock.calls[0]
    expect(new URL(url).pathname).toBe(`/v1/auth/admin/empresas/${EMPRESA}/plano`)
    expect(init.method).toBe('PATCH')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer token-do-admin')
    expect(JSON.parse(String(init.body))).toEqual({ conta_id: CONTA, plano_id: PLANO })
  })

  it.each([
    ['a API não limpou o cache', { plano: 'ME Pro', vale_agora: false }],
    ['a API não disse', { plano: 'ME Pro' }],
  ])('não promete que já vale quando %s', async (_caso, resposta) => {
    api.mockResolvedValue(Response.json(resposta))
    expect((await trocar()).corpo.vale_agora).toBe(false)
  })

  it('sem sessão, não chama a API', async () => {
    sessao = null
    expect((await trocar()).status).toBe(401)
    expect(api).not.toHaveBeenCalled()
  })

  it.each([
    ['sem corpo', '', CONTA],
    ['sem empresa', { plano_id: PLANO }, CONTA],
    ['sem plano', { empresa_id: EMPRESA }, CONTA],
    ['empresa que não é id', { empresa_id: '../../nfse', plano_id: PLANO }, CONTA],
    ['conta que não é id', { empresa_id: EMPRESA, plano_id: PLANO }, 'x'],
  ])('%s: recusa sem chamar a API', async (_caso, corpo, conta) => {
    expect((await trocar(corpo, conta)).status).toBe(422)
    expect(api).not.toHaveBeenCalled()
  })

  it.each([
    [403, 'FORBIDDEN', 'Você não tem permissão para trocar planos.'],
    [404, 'NOT_FOUND', 'Empresa não encontrada nesta conta.'],
    [409, 'ASSINATURA_EM_ABERTO', 'Esta empresa tem uma assinatura ativa. Nada foi alterado.'],
    [422, 'PLANO_DE_OUTRO_TIPO', 'O plano MEI Plus não atende empresa ME.'],
    [500, 'DB_ERROR', 'Não foi possível trocar o plano agora. Nada foi alterado.'],
    [502, 'STRIPE_ERROR', 'Não foi possível conferir a assinatura desta empresa.'],
  ])('%i: mostra o motivo que a API deu', async (status, error, message) => {
    api.mockResolvedValue(Response.json({ error, message, request_id: 'r1' }, { status }))
    expect(await trocar()).toEqual({ status, corpo: { error, message } })
  })

  it('sessão recusada pela API pede para entrar de novo', async () => {
    api.mockResolvedValue(Response.json({ error: 'UNAUTHORIZED', message: 'Invalid or expired token' }, { status: 401 }))
    expect(await trocar()).toEqual({ status: 401, corpo: { error: 'UNAUTHORIZED', message: 'Sua sessão acabou. Entre de novo.' } })
  })

  it.each([
    ['API fora do ar', () => Promise.reject(new TypeError('fetch failed')), 503],
    ['resposta que não é JSON', async () => new Response('<html>', { status: 504 }), 502],
    ['sucesso sem o plano', async () => Response.json({}), 502],
    ['API sem a rota', async () => Response.json({ error: 'INTERNAL_ERROR', message: 'Cannot PATCH /v1' }, { status: 404 }), 502],
  ])('%s: não diz que trocou nem que deixou de trocar', async (_caso, resposta, status) => {
    api.mockImplementation(resposta)
    const r = await trocar()
    expect(r.status).toBe(status)
    expect(r.corpo.message).toContain('confira o plano atual')
  })
})
