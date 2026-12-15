// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// #341 — por qual empresa o painel manda emitir. Dados fictícios.
const USER = '00000000-0000-4000-8000-00000000000a'
const EMP_A = '00000000-0000-4000-8000-0000000000a1'
const EMP_B = '00000000-0000-4000-8000-0000000000b1'

let empresas: string[] = []
let ativa: string | null = null
let erroNaLista = false
const sessao = { access_token: 'token-de-teste', user: { id: USER } }

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({
    auth: { getSession: async () => ({ data: { session: sessao } }) },
    from: (tabela: string) => {
      const q = {
        select: () => q,
        eq: () => q,
        order: () => q,
        returns: async () => (erroNaLista
          ? { data: null, error: { message: 'falha' } }
          : { data: empresas.map(id => ({ id })), error: null }),
        maybeSingle: async () => ({
          data: tabela === 'user_preferences' && ativa ? { empresa_id: ativa } : null, error: null,
        }),
      }
      return q
    },
  }),
}))

import { POST } from './route'
import { POST as ENVIAR_CERTIFICADO } from '../certificate/route'

const chamadas: { caminho: string; body: unknown; auth: string | null }[] = []
let respostaAPI: () => Response

beforeEach(() => {
  empresas = [EMP_A, EMP_B]
  ativa = EMP_A
  erroNaLista = false
  chamadas.length = 0
  respostaAPI = () => Response.json({ nota_id: 'n-1', status: 'PROCESSANDO' }, { status: 202 })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    chamadas.push({
      caminho: new URL(url).pathname,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
      auth: new Headers(init.headers).get('Authorization'),
    })
    return respostaAPI()
  }))
})

const emitir = (body: Record<string, unknown>) => POST(new NextRequest('http://localhost/api/nfse', {
  method: 'POST', body: JSON.stringify(body),
}))

describe('POST /api/nfse — empresa da nota (#341)', () => {
  it('várias empresas: emite pela empresa que a tela mostrou, mesmo com outra ativa', async () => {
    const res = await emitir({ competencia: '2026-12', empresa_id: EMP_B })
    expect(res.status).toBe(202)
    expect(chamadas).toEqual([{
      caminho: `/v1/empresas/${EMP_B}/nfse`,
      body: { competencia: '2026-12' },
      auth: 'Bearer token-de-teste',
    }])
  })

  it('várias empresas e aba antiga, que não diz a empresa: não emite e pede para recarregar', async () => {
    const res = await emitir({ competencia: '2026-12' })
    expect(res.status).toBe(409)
    const d = await res.json()
    expect(d.error).toBe('EMPRESA_NAO_INFORMADA')
    expect(d.message).toMatch(/Recarregue a página/)
    expect(chamadas).toHaveLength(0)
  })

  it('API anterior, sem a rota nova: avisa que nada foi enviado e não tenta a rota antiga', async () => {
    respostaAPI = () => Response.json({ error: 'INTERNAL_ERROR', message: 'Cannot POST' }, { status: 404 })
    const res = await emitir({ empresa_id: EMP_B })
    expect(res.status).toBe(503)
    expect((await res.json()).message).toMatch(/Nada foi enviado/)
    expect(chamadas.map(c => c.caminho)).toEqual([`/v1/empresas/${EMP_B}/nfse`])
  })

  it('recusa da API (empresa de outra conta) chega à tela', async () => {
    respostaAPI = () => Response.json({ error: 'EMPRESA_NAO_AUTORIZADA', message: 'x' }, { status: 403 })
    const res = await emitir({ empresa_id: '00000000-0000-4000-8000-0000000000ff' })
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('EMPRESA_NAO_AUTORIZADA')
  })

  it('empresa_id com barras não sai da rota de empresas', async () => {
    respostaAPI = () => Response.json({ error: 'EMPRESA_NAO_AUTORIZADA' }, { status: 403 })
    await emitir({ empresa_id: '../nfse?x=' })
    expect(chamadas[0].caminho).toBe('/v1/empresas/..%2Fnfse%3Fx%3D/nfse')
  })

  it.each([
    ['com a empresa no corpo', { empresa_id: EMP_A }],
    ['de uma aba antiga, sem a empresa', {}],
  ])('uma empresa, %s: usa a rota de sempre', async (_nome, extra) => {
    empresas = [EMP_A]
    const res = await emitir({ competencia: '2026-12', ...extra })
    expect(res.status).toBe(202)
    expect(chamadas[0]).toMatchObject({ caminho: '/v1/nfse', body: { competencia: '2026-12' } })
  })

  it('segunda empresa apareceu antes de a API resolver: a recusa dela chega à tela, sem nova tentativa', async () => {
    empresas = [EMP_A]
    respostaAPI = () => Response.json({ error: 'EMPRESA_NAO_INFORMADA', message: 'Recarregue a página' }, { status: 409 })
    const res = await emitir({ empresa_id: EMP_A })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'EMPRESA_NAO_INFORMADA', message: 'Recarregue a página' })
    expect(chamadas.map(c => c.caminho)).toEqual(['/v1/nfse'])
  })

  it('MEI antigo, sem linha em empresas: usa a rota de sempre', async () => {
    empresas = []
    expect((await emitir({ empresa_id: USER })).status).toBe(202)
    expect(chamadas[0].caminho).toBe('/v1/nfse')
  })

  it('uma empresa, mas a tela mostrou outra: não emite', async () => {
    empresas = [EMP_A]
    const res = await emitir({ empresa_id: EMP_B })
    expect(res.status).toBe(409)
    expect(chamadas).toHaveLength(0)
  })

  it('lista de empresas fora do ar: não supõe uma empresa só', async () => {
    erroNaLista = true
    const res = await emitir({ empresa_id: EMP_B })
    expect(res.status).toBe(503)
    expect(chamadas).toHaveLength(0)
  })
})

describe('POST /api/certificate — empresa do certificado (#341)', () => {
  function enviar(empresaId?: string) {
    const fd = new FormData()
    fd.append('certificado', new Blob(['teste']), 'teste.pfx')
    fd.append('senha_certificado', 'senha-ficticia')
    if (empresaId) fd.append('empresa_id', empresaId)
    return ENVIAR_CERTIFICADO(new NextRequest('http://localhost/api/certificate', { method: 'POST', body: fd }))
  }

  it('várias empresas: grava na empresa mostrada na tela', async () => {
    await enviar(EMP_B)
    expect(chamadas[0].caminho).toBe(`/v1/empresas/${EMP_B}/certificate`)
    const fd = chamadas[0].body as FormData
    expect(Array.from(fd.keys())).toEqual(['certificado', 'senha_certificado'])
  })

  it('várias empresas sem dizer qual: não envia', async () => {
    expect((await enviar()).status).toBe(409)
    expect(chamadas).toHaveLength(0)
  })

  it('uma empresa: usa a rota de sempre', async () => {
    empresas = [EMP_A]
    await enviar(EMP_A)
    expect(chamadas[0].caminho).toBe('/v1/auth/certificate')
  })

  it('segunda empresa apareceu antes de a API resolver: a recusa dela chega à tela', async () => {
    empresas = [EMP_A]
    respostaAPI = () => Response.json({ error: 'EMPRESA_NAO_INFORMADA', message: 'Recarregue a página' }, { status: 409 })
    const res = await enviar(EMP_A)
    expect(res.status).toBe(409)
    expect((await res.json()).message).toBe('Recarregue a página')
    expect(chamadas).toHaveLength(1)
  })
})
