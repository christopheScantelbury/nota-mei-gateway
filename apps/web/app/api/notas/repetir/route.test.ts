// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// Dados fictícios.
const USER = '00000000-0000-4000-8000-00000000000a'
const EMP = '00000000-0000-4000-8000-0000000000a1'
const OUTRA = '00000000-0000-4000-8000-0000000000b1'

type Linha = Record<string, unknown>
let notas: Linha[] = []
let empresas: string[] = []
let sessao: unknown
let falhaNasTentativas = false

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getSession: async () => ({ data: { session: sessao } }) },
    from: (tabela: string) => {
      let rs = tabela === 'notas_fiscais' ? [...notas] : empresas.map(id => ({ id }) as Linha)
      let tentativas = false
      const q = {
        select: () => q,
        order: () => q,
        eq: (c: string, v: unknown) => { if (tabela === 'notas_fiscais') rs = rs.filter(l => l[c] === v); return q },
        like: (c: string, padrao: string) => {
          tentativas = true
          rs = rs.filter(l => String(l[c] ?? '').startsWith(padrao.slice(0, -1)))
          return q
        },
        returns: async () => (tentativas && falhaNasTentativas
          ? { data: null, error: { message: 'falha' } } : { data: rs, error: null }),
        maybeSingle: async () => ({ data: tabela === 'user_preferences' ? null : rs[0] ?? null, error: null }),
      }
      return q
    },
  }),
}))

import { POST } from './route'

const chamadas: { caminho: string; body: Linha }[] = []
const origem = () => ({
  id: 'n-dez', empresa_id: EMP, status: 'AUTORIZADA', competencia: '2026-12',
  dados_emissao: {
    servico: {
      codigo_nbs: '010701', codigo_tributacao_nacional: '010701', discriminacao: 'Suporte de dezembro',
      valor: 500, aliquota_iss: 2, ibs_cbs: { cst: '000' },
    },
    tomador: { tipo: 'PJ', documento: '11222333000181', razao_social: 'Cliente Exemplo', email: 'c@exemplo.com', municipio_ibge: '4202404', cep: '89010000' },
    competencia: '2026-12',
    iss_retido: true,
  },
})
const pedir = (mudanca: Linha = {}) => POST(new NextRequest('http://localhost/api/notas/repetir', {
  method: 'POST',
  body: JSON.stringify({ origem_id: 'n-dez', competencia: '2027-01', valor: '650.50', descricao: ' Suporte de janeiro ', enviar_email: true, ...mudanca }),
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-01-04T15:00:00Z'))
  notas = [origem()]
  empresas = [EMP]
  sessao = { access_token: 't', user: { id: USER } }
  falhaNasTentativas = false
  chamadas.length = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    chamadas.push({ caminho: new URL(url).pathname, body: JSON.parse(String(init.body)) })
    return Response.json({ nota_id: 'nova', status: 'AUTORIZADA' }, { status: 201 })
  }))
})
afterEach(() => vi.useRealTimers())

describe('POST /api/notas/repetir', () => {
  it('muda só valor, descrição e mês; o resto é o pedido original', async () => {
    const res = await pedir()
    expect(res.status).toBe(201)
    const o = origem().dados_emissao
    expect(chamadas).toEqual([{
      caminho: '/v1/nfse',
      body: {
        servico: { ...o.servico, discriminacao: 'Suporte de janeiro', valor: 650.5 },
        tomador: o.tomador,
        competencia: '2027-01',
        iss_retido: true,
        enviar_email_tomador: true,
        idempotency_key: 'repetir:n-dez:2027-01:1',
      },
    }])
  })

  it('a chave ignora o que vem da tela e só muda depois de uma recusa', async () => {
    await pedir({ idempotency_key: 'outra' })
    notas.push({ id: 'x', status: 'PROCESSANDO', idempotency_key: 'repetir:n-dez:2027-01:1' })
    await pedir()
    notas[1].status = 'REJEITADA'
    await pedir()
    expect(chamadas.map(c => c.body.idempotency_key)).toEqual([
      'repetir:n-dez:2027-01:1', 'repetir:n-dez:2027-01:1', 'repetir:n-dez:2027-01:2',
    ])
  })

  it('sem e-mail do cliente não pede envio', async () => {
    const o = origem()
    o.dados_emissao.tomador.email = ''
    notas = [o]
    await pedir()
    expect(chamadas[0].body.enviar_email_tomador).toBe(false)
  })

  it('conta com várias empresas emite pela empresa da tela', async () => {
    empresas = [EMP, OUTRA]
    await pedir({ empresa_id: EMP })
    expect(chamadas[0].caminho).toBe(`/v1/empresas/${EMP}/nfse`)
  })

  it.each([
    ['sem sessão', 401, () => { sessao = null }, {}],
    ['mês futuro', 422, () => {}, { competencia: '2027-02' }],
    ['mês distante', 422, () => {}, { competencia: '2026-10' }],
    ['valor zero', 422, () => {}, { valor: '0' }],
    ['valor que não é texto', 422, () => {}, { valor: 500 }],
    ['descrição vazia', 422, () => {}, { descricao: ' ' }],
    ['nota de outra conta', 404, () => { notas = [] }, {}],
    ['origem cancelada', 409, () => { notas[0].status = 'CANCELADA' }, {}],
    ['origem do mesmo mês', 409, () => {}, { competencia: '2026-12' }],
    ['empresa trocada em outra aba', 409, () => { empresas = [EMP, OUTRA] }, { empresa_id: OUTRA }],
    ['nota antiga sem o pedido', 409, () => { notas[0].dados_emissao = null }, {}],
    ['sem saber se já saiu', 503, () => { falhaNasTentativas = true }, {}],
  ])('recusa sem emitir: %s', async (_nome, status, preparar, mudanca) => {
    preparar()
    expect((await pedir(mudanca)).status).toBe(status)
    expect(chamadas).toEqual([])
  })
})
