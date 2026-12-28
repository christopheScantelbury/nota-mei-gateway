// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// #378 — o portal e as faturas do Stripe são os da empresa ativa. Dados fictícios,
// banco e Stripe simulados.
const SITE = 'https://painel.exemplo'
const USER = '00000000-0000-4000-8000-00000000000a'
const OUTRO_USER = '00000000-0000-4000-8000-00000000000b'
const EMP_A = '00000000-0000-4000-8000-0000000000a1'
const EMP_B = '00000000-0000-4000-8000-0000000000a2'
const EMP_DE_OUTRA_CONTA = '00000000-0000-4000-8000-0000000000b1'

type Linha = Record<string, unknown>
let db: Record<string, Linha[]> = {}
let logado = true
let foraDoAr: string | null = null

// Segue o PostgREST: linha única com nenhuma ou várias linhas é erro.
function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  let colunas = ''
  const resposta = (data: unknown) =>
    foraDoAr === tabela || foraDoAr === `${tabela}:${colunas}`
      ? { data: null, error: { code: '57014', message: 'detalhe que não vai para o log' } }
      : { data, error: null }
  const unica = (aceitaVazio: boolean) => async () =>
    rs.length > 1 || (!aceitaVazio && rs.length === 0)
      ? { data: null, error: { code: 'PGRST116', message: 'linhas' } }
      : resposta(rs[0] ?? null)
  const q = {
    select: (c: string) => { colunas = c; return q },
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    order: () => q,
    returns: () => q,
    maybeSingle: unica(true),
    single: unica(false),
    then: (ok: (r: unknown) => unknown) => Promise.resolve(resposta(rs)).then(ok),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getSession: async () => ({ data: { session: logado ? { user: { id: USER } } : null } }) },
    from: consulta,
  }),
}))

import { GET as PORTAL } from './portal/route'
import { GET as FATURAS } from './invoices/route'

// Stripe simulado: só responde às duas chamadas usadas e recusa o que a API recusa.
const CLIENTES = ['cus_mei', 'cus_empresa_mei', 'cus_a', 'cus_b', 'cus_outra_conta']
let stripeForaDoAr = false
const stripe = vi.fn(async (url: string, init?: RequestInit) => {
  if (stripeForaDoAr) throw new TypeError('fetch failed')
  const u = new URL(url)
  const p = u.pathname === '/v1/invoices' ? u.searchParams : new URLSearchParams(String(init?.body))
  const cliente = p.get('customer') ?? ''
  if (p.has('expand')) return Response.json({ error: { type: 'invalid_request_error', message: 'Invalid array' } }, { status: 400 })
  if (!CLIENTES.includes(cliente)) {
    return Response.json(
      { error: { type: 'invalid_request_error', code: 'resource_missing', message: `No such customer: '${cliente}'` } },
      { status: 400 },
    )
  }
  if (u.pathname === '/v1/invoices') return Response.json({ data: [{ id: `in_${cliente}`, status: 'paid' }] })
  if (u.pathname === '/v1/billing_portal/sessions') return Response.json({ url: `https://billing.stripe.com/p/${cliente}` })
  throw new Error(`chamada inesperada: ${url}`)
})

const empresa = (id: string, tipo: string, cliente: string | null, dono = USER): Linha =>
  ({ id, user_id: dono, tipo, stripe_customer_id: cliente })
const mei = (cliente: string | null, id = USER): Linha => ({ id, stripe_customer_id: cliente })

const abrirPortal = async (busca = '') => {
  const res = await PORTAL(new Request(`${SITE}/api/billing/portal${busca}`))
  return { status: res.status, destino: res.headers.get('location') }
}
const pedirFaturas = async () => {
  const res = await FATURAS()
  return { status: res.status, corpo: await res.json() }
}
async function esperarCliente(cliente: string) {
  expect(await abrirPortal()).toEqual({ status: 307, destino: `https://billing.stripe.com/p/${cliente}` })
  const { status, corpo } = await pedirFaturas()
  expect(status).toBe(200)
  expect(corpo.invoices.map((i: Linha) => i.id)).toEqual([`in_${cliente}`])
}
async function esperarSemAssinatura() {
  expect(await abrirPortal()).toEqual({ status: 307, destino: `${SITE}/billing?portal=sem-assinatura` })
  expect(await pedirFaturas()).toEqual({ status: 200, corpo: { invoices: [] } })
  expect(stripe).not.toHaveBeenCalled()
}

let log: ReturnType<typeof vi.spyOn>
const textoDoLog = () => JSON.stringify(log.mock.calls)

beforeEach(() => {
  // Outra conta assinante, sempre presente: nunca pode aparecer.
  db = {
    empresas: [empresa(EMP_DE_OUTRA_CONTA, 'ME', 'cus_outra_conta', OUTRO_USER)],
    meis: [mei('cus_outra_conta', OUTRO_USER)],
    user_preferences: [],
  }
  logado = true
  foraDoAr = null
  stripeForaDoAr = false
  stripe.mockClear()
  vi.stubGlobal('fetch', stripe)
  vi.stubEnv('STRIPE_SECRET_KEY', 'chave-de-teste')
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('portal e faturas da empresa ativa (#378)', () => {
  it.each(['ME', 'EPP'])('%s assinante, com uma empresa só', async (tipo) => {
    db.empresas.push(empresa(EMP_A, tipo, 'cus_a'))
    await esperarCliente('cus_a')
  })

  it('MEI: o cliente é o de meis, onde o webhook grava', async () => {
    db.empresas.push(empresa(USER, 'MEI', 'cus_empresa_mei'))
    db.meis.push(mei('cus_mei'))
    await esperarCliente('cus_mei')
  })

  it('MEI com o cliente só em empresas', async () => {
    db.empresas.push(empresa(USER, 'MEI', 'cus_empresa_mei'))
    db.meis.push(mei(null))
    await esperarCliente('cus_empresa_mei')
  })

  it('MEI antigo, sem linha em empresas', async () => {
    db.meis.push(mei('cus_mei'))
    await esperarCliente('cus_mei')
  })

  it('MEI que virou ME mantém a assinatura antiga até assinar como ME', async () => {
    db.empresas.push(empresa(USER, 'ME', null))
    db.meis.push(mei('cus_mei'))
    await esperarCliente('cus_mei')

    db.empresas[1].stripe_customer_id = 'cus_a'
    await esperarCliente('cus_a')
  })

  it('duas empresas: segue a escolhida no painel', async () => {
    db.empresas.push(empresa(EMP_A, 'ME', 'cus_a'), empresa(EMP_B, 'ME', 'cus_b'))
    db.user_preferences = [{ user_id: USER, empresa_id: EMP_B }]
    await esperarCliente('cus_b')
    db.user_preferences = [{ user_id: USER, empresa_id: EMP_A }]
    await esperarCliente('cus_a')
  })

  it('MEI + ME: a ME sem assinatura não abre a do MEI', async () => {
    db.empresas.push(empresa(USER, 'MEI', null), empresa(EMP_A, 'ME', null))
    db.meis.push(mei('cus_mei'))
    db.user_preferences = [{ user_id: USER, empresa_id: EMP_A }]
    await esperarSemAssinatura()

    db.user_preferences = [{ user_id: USER, empresa_id: USER }]
    await esperarCliente('cus_mei')
  })

  it('duas empresas e nenhuma escolhida: pede a escolha', async () => {
    db.empresas.push(empresa(EMP_A, 'ME', 'cus_a'), empresa(EMP_B, 'ME', 'cus_b'))
    expect(await abrirPortal()).toEqual({ status: 307, destino: `${SITE}/seletor-empresa` })
    expect(await pedirFaturas()).toEqual({ status: 409, corpo: { error: 'EMPRESA_NAO_SELECIONADA' } })
    expect(stripe).not.toHaveBeenCalled()
  })

  it.each([
    ['uma empresa', [empresa(EMP_A, 'ME', null)], `${SITE}/billing?portal=sem-assinatura`],
    ['duas empresas', [empresa(EMP_A, 'ME', 'cus_a'), empresa(EMP_B, 'ME', 'cus_b')], `${SITE}/seletor-empresa`],
  ])('empresa de outra conta não é usada, com %s', async (_caso, empresas, destino) => {
    db.empresas.push(...empresas)
    db.user_preferences = [{ user_id: USER, empresa_id: EMP_DE_OUTRA_CONTA }]
    const busca = `?empresa_id=${EMP_DE_OUTRA_CONTA}&customer=cus_outra_conta`
    expect((await abrirPortal(busca)).destino).toBe(destino)
    await pedirFaturas()
    expect(stripe).not.toHaveBeenCalled()
  })
})

describe('sem assinatura, sem login e falhas (#378)', () => {
  it('sem assinatura: volta à tela com aviso e a lista vem vazia', async () => {
    db.empresas.push(empresa(EMP_A, 'ME', null))
    await esperarSemAssinatura()
  })

  it('sem login', async () => {
    logado = false
    expect((await abrirPortal()).destino).toBe(`${SITE}/`)
    expect((await pedirFaturas()).status).toBe(401)
  })

  it.each(['empresas:id', 'empresas:tipo, stripe_customer_id', 'meis'])('falha ao ler %s não vira "sem assinatura"', async (onde) => {
    db.empresas.push(empresa(USER, 'MEI', 'cus_empresa_mei'))
    db.meis.push(mei('cus_mei'))
    foraDoAr = onde
    expect((await abrirPortal()).destino).toBe(`${SITE}/billing?portal=erro`)
    expect(await pedirFaturas()).toEqual({ status: 503, corpo: { error: 'INTERNAL_ERROR' } })
    expect(stripe).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(2)
    expect(textoDoLog()).not.toContain('detalhe')
  })

  it.each([
    ['recusa o cliente', 'cus_apagado', () => {}],
    ['não responde', 'cus_a', () => { stripeForaDoAr = true }],
    ['está sem chave', 'cus_a', () => { vi.stubEnv('STRIPE_SECRET_KEY', '') }],
  ])('Stripe %s: aviso na tela e log sem o cliente', async (_caso, cliente, preparar) => {
    db.empresas.push(empresa(EMP_A, 'ME', cliente))
    preparar()
    expect((await abrirPortal()).destino).toBe(`${SITE}/billing?portal=erro`)
    expect(await pedirFaturas()).toEqual({ status: 502, corpo: { error: 'STRIPE_ERROR' } })
    expect(log).toHaveBeenCalledTimes(2)
    expect(textoDoLog()).not.toContain('cus_')
  })
})

describe('volta do portal (#378)', () => {
  it.each(['', '?return_url=https://outro.exemplo/x', '?return_url=//outro.exemplo'])('é sempre Plano & Faturamento neste site: "%s"', async (busca) => {
    db.empresas.push(empresa(USER, 'MEI', null))
    db.meis.push(mei('cus_mei'))
    await abrirPortal(busca)
    const corpo = new URLSearchParams(String(stripe.mock.calls[0][1]?.body))
    expect(corpo.get('return_url')).toBe(`${SITE}/billing`)
  })
})
