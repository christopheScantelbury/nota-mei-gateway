import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NextRequest } from 'next/server'

// #378, parte 2 — os planos à venda e o checkout são os da empresa da tela. A página
// manda o pedido para a rota de verdade; banco e Stripe são simulados. Dados fictícios.
const USER = '00000000-0000-4000-8000-00000000000a'
const OUTRO_USER = '00000000-0000-4000-8000-00000000000b'
const EMP_A = '00000000-0000-4000-8000-0000000000a1'
const EMP_B = '00000000-0000-4000-8000-0000000000a2'
const EMP_DE_OUTRA_CONTA = '00000000-0000-4000-8000-0000000000b1'

type Linha = Record<string, unknown>
let db: Record<string, Linha[]> = {}
let foraDoAr: string | null = null

// Segue o PostgREST: linha única com várias linhas é erro.
function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  let colunas = ''
  const resposta = (data: unknown) =>
    foraDoAr === `${tabela}:${colunas}`
      ? { data: null, error: { code: '57014', message: 'detalhe que não vai para o log' } }
      : { data, error: null }
  const q = {
    select: (c: string) => { colunas = c; return q },
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    neq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] != null && l[col] !== val); return q },
    in: (col: string, vals: unknown[]) => { rs = rs.filter(l => vals.includes(l[col])); return q },
    order: (col: string, o?: { ascending?: boolean }) => {
      rs.sort((a, b) => String(a[col]).localeCompare(String(b[col])) * (o?.ascending === false ? -1 : 1))
      return q
    },
    limit: (n: number) => { rs = rs.slice(0, n); return q },
    returns: () => q,
    maybeSingle: async () => rs.length > 1
      ? { data: null, error: { code: 'PGRST116', message: 'linhas' } }
      : resposta(rs[0] ?? null),
    then: (ok: (r: unknown) => unknown) => Promise.resolve(resposta(rs)).then(ok),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: USER } } }),
      getSession: async () => ({ data: { session: { user: { id: USER, email: 'login@exemplo.com' } } } }),
    },
    from: consulta,
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: consulta }) }))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`redirect ${url}`) },
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/dashboard/UsageChart', () => ({ default: () => null }))

import BillingPage from './page'
import { POST as CHECKOUT } from '@/app/api/billing/checkout/route'

const plano = (id: string, nome: string, tipo_empresa: string | null): Linha => ({
  id, nome, tipo_empresa, ativo: true, stripe_price_id: `price_${id}`,
  preco_mensal_brl: 10, preco_excedente_brl: 0, emissoes_limite: 100,
})
const empresa = (id: string, tipo: string, extra: Linha = {}): Linha => ({
  id, user_id: USER, tipo, razao_social: `Exemplo ${id.slice(-2).toUpperCase()} LTDA`, cnpj: '11222333000181',
  email: `${id.slice(-2)}@exemplo.com`, stripe_customer_id: null, created_at: '2026-01-01', ...extra,
})
const mei = (extra: Linha = {}): Linha => ({ id: USER, email: 'mei@exemplo.com', stripe_customer_id: null, ...extra })
const ativar = (id: string) => { db.user_preferences = [{ user_id: USER, empresa_id: id }] }

// Stripe simulado: guarda o que o checkout pediu. Qualquer outra chamada falha.
let pedidos: URLSearchParams[] = []
// Assinaturas no Stripe, por cliente. 'fora do ar' responde erro, como o Stripe faz.
type Assinatura = { id: string; status: string; cancel_at?: number | null; metadata?: Record<string, string> }
let noStripe: Record<string, Assinatura[]> | 'fora do ar' = {}
let consultas: string[] = []
const lerAssinaturas = (url: URL) => {
  consultas.push(url.pathname.replace('/v1/', '') + url.search)
  if (noStripe === 'fora do ar') {
    return Response.json({ error: { type: 'api_error', message: 'detalhe que não vai para o log' } }, { status: 500 })
  }
  const cliente = url.searchParams.get('customer')
  if (cliente) {
    const todas = noStripe[cliente] ?? []
    const inicio = todas.findIndex(a => a.id === url.searchParams.get('starting_after')) + 1
    const data = todas.slice(inicio, inicio + 100)
    return Response.json({ data, has_more: inicio + 100 < todas.length })
  }
  const achada = Object.values(noStripe).flat().find(a => url.pathname.endsWith(`/${a.id}`))
  return achada
    ? Response.json(achada)
    : Response.json({ error: { type: 'invalid_request_error', code: 'resource_missing' } }, { status: 404 })
}
let resposta: { status: number; corpo: Linha } | null = null
const postar = async (corpo: unknown) => {
  const res = await CHECKOUT(new Request('https://painel.exemplo/api/billing/checkout', {
    method: 'POST', body: JSON.stringify(corpo),
  }) as NextRequest)
  resposta = { status: res.status, corpo: await res.clone().json() }
  return res
}

let log: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  pedidos = []
  resposta = null
  foraDoAr = null
  noStripe = {}
  consultas = []
  db = {
    planos: [plano('mei-plus', 'MEI Plus', 'MEI'), plano('me-pro', 'ME Pro', 'ME')],
    empresas: [], meis: [], emissoes_mensais: [],
  }
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_simulada')
  vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://api.exemplo')
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/billing/checkout') return postar(JSON.parse(String(init?.body)))
    if (url === 'https://api.stripe.com/v1/checkout/sessions') {
      pedidos.push(new URLSearchParams(String(init?.body)))
      // Sem URL, a tela não sai da página: aqui só interessa o pedido.
      return Response.json({ url: '' })
    }
    if (url.startsWith('https://api.stripe.com/v1/subscriptions') && !init?.method) return lerAssinaturas(new URL(url))
    throw new Error(`chamada inesperada: ${url}`)
  }))
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  log.mockRestore()
})

async function abrir() {
  cleanup()
  return render(await BillingPage())
}
/** Abre o modal do plano, confere o texto dele e confirma. */
async function assinar(nome: string) {
  await userEvent.click(screen.getByRole('button', { name: `Assinar ${nome}` }))
  const modal = screen.getByRole('dialog')
  const texto = modal.textContent ?? ''
  await userEvent.click(within(modal).getByRole('button', { name: /Confirmar e ir ao pagamento/ }))
  await waitFor(() => expect(resposta).not.toBeNull())
  return texto
}
const oferecidos = () => screen.queryAllByRole('button', { name: /^Assinar/ }).map(b => b.textContent)

/** metadata da sessão; a da assinatura tem de ser igual, porque o webhook lê as duas. */
function metadata() {
  expect(pedidos).toHaveLength(1)
  const de = (re: RegExp) => Object.fromEntries(
    [...pedidos[0]].flatMap(([k, v]) => { const m = re.exec(k); return m ? [[m[1], v]] : [] }),
  )
  const sessao = de(/^metadata\[(\w+)\]$/)
  expect(de(/^subscription_data\[metadata\]\[(\w+)\]$/)).toEqual(sessao)
  return sessao
}

describe('conta com várias empresas', () => {
  it('duas ME: o plano vai para a empresa da tela, que aparece no catálogo e na confirmação', async () => {
    db.empresas = [empresa(EMP_A, 'ME', { stripe_customer_id: 'cus_a' }), empresa(EMP_B, 'ME', { stripe_customer_id: 'cus_b' })]
    ativar(EMP_B)
    await abrir()
    expect(document.body.textContent).toContain('Planos para Exemplo A2 LTDA, CNPJ 11.222.333/0001-81')
    expect(await assinar('ME Pro')).toContain('Plano para Exemplo A2 LTDA, CNPJ 11.222.333/0001-81')
    expect(metadata()).toEqual({
      empresa_id: EMP_B, tipo_empresa: 'ME', plano_slug: 'pro', plano_nome: 'ME Pro', plano_id: 'me-pro',
    })
    expect(pedidos[0].get('customer')).toBe('cus_b')
    expect(pedidos[0].get('line_items[0][price]')).toBe('price_me-pro')
  })

  it('troca feita em outra aba: vale a empresa que a tela mostrou', async () => {
    db.empresas = [empresa(EMP_A, 'ME'), empresa(EMP_B, 'ME')]
    ativar(EMP_B)
    await abrir()
    ativar(EMP_A)
    await assinar('ME Pro')
    expect(metadata().empresa_id).toBe(EMP_B)
    expect(pedidos[0].get('customer_email')).toBe('a2@exemplo.com')
  })

  it('MEI e ME: o catálogo e o destino acompanham a empresa ativa', async () => {
    db.meis = [mei({ stripe_customer_id: 'cus_mei' })]
    db.empresas = [empresa(USER, 'MEI'), empresa(EMP_B, 'EPP')]
    ativar(EMP_B)
    await abrir()
    expect(oferecidos()).toEqual(['Assinar ME Pro'])
    await assinar('ME Pro')
    expect(metadata()).toMatchObject({ empresa_id: EMP_B, tipo_empresa: 'EPP' })
    expect(metadata()).not.toHaveProperty('mei_id')
    expect(pedidos[0].has('customer')).toBe(false)

    pedidos = []
    resposta = null
    ativar(USER)
    await abrir()
    expect(oferecidos()).toEqual(['Assinar MEI Plus'])
    await assinar('MEI Plus')
    expect(metadata()).toMatchObject({ mei_id: USER, tipo_empresa: 'MEI' })
    expect(metadata()).not.toHaveProperty('empresa_id')
    expect(pedidos[0].get('customer')).toBe('cus_mei')
  })

  it('nenhuma escolhida: a página leva à escolha', async () => {
    db.empresas = [empresa(EMP_A, 'ME'), empresa(EMP_B, 'ME')]
    await expect(abrir()).rejects.toThrow('redirect /seletor-empresa')
  })

  it('página aberta antes da mudança, sem a empresa no pedido: pede para recarregar e não chama o Stripe', async () => {
    db.empresas = [empresa(EMP_A, 'ME'), empresa(EMP_B, 'ME')]
    ativar(EMP_B)
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject({ status: 409, corpo: { error: 'EMPRESA_NAO_INFORMADA' } })
    expect(pedidos).toHaveLength(0)
  })

  it('empresa de outra conta: recusa e não chama o Stripe', async () => {
    db.empresas = [empresa(EMP_A, 'ME'), empresa(EMP_B, 'ME'), empresa(EMP_DE_OUTRA_CONTA, 'ME', { user_id: OUTRO_USER })]
    ativar(EMP_B)
    await postar({ plano: 'pro', empresa_id: EMP_DE_OUTRA_CONTA })
    expect(resposta).toMatchObject({ status: 409, corpo: { error: 'EMPRESA_NAO_AUTORIZADA' } })

    db.empresas = [empresa(EMP_A, 'ME'), empresa(EMP_DE_OUTRA_CONTA, 'ME', { user_id: OUTRO_USER })]
    await postar({ plano: 'pro', empresa_id: EMP_DE_OUTRA_CONTA })
    expect(resposta).toMatchObject({ status: 409, corpo: { error: 'EMPRESA_NAO_AUTORIZADA' } })
    expect(pedidos).toHaveLength(0)
  })
})

describe('conta com uma empresa', () => {
  it.each(['ME', 'EPP'])('%s: contrata como antes, sem a frase da empresa', async tipo => {
    db.empresas = [empresa(EMP_A, tipo, { stripe_customer_id: 'cus_a' })]
    await abrir()
    expect(oferecidos()).toEqual(['Assinar ME Pro'])
    expect(await assinar('ME Pro')).not.toContain('Plano para')
    expect(document.body.textContent).not.toContain('Planos para')
    expect(metadata()).toMatchObject({ empresa_id: EMP_A, tipo_empresa: tipo })
    expect(pedidos[0].get('customer')).toBe('cus_a')
  })

  it.each([
    ['MEI', () => [empresa(USER, 'MEI')]],
    ['MEI antigo, sem linha em empresas', () => []],
  ])('%s: contrata como antes', async (_nome, empresas) => {
    db.meis = [mei({ stripe_customer_id: 'cus_mei' })]
    db.empresas = empresas()
    await abrir()
    expect(oferecidos()).toEqual(['Assinar MEI Plus'])
    await assinar('MEI Plus')
    expect(metadata()).toMatchObject({ mei_id: USER, tipo_empresa: 'MEI' })
    expect(pedidos[0].get('customer')).toBe('cus_mei')
  })

  it('MEI que virou ME: vê e contrata os planos de ME', async () => {
    db.meis = [mei()]
    db.empresas = [empresa(USER, 'ME')]
    await abrir()
    expect(oferecidos()).toEqual(['Assinar ME Pro'])
    await assinar('ME Pro')
    expect(metadata()).toMatchObject({ empresa_id: USER, tipo_empresa: 'ME' })
  })

  it('pedido sem a empresa continua valendo', async () => {
    db.empresas = [empresa(EMP_A, 'ME')]
    await postar({ plano: 'pro' })
    expect(metadata().empresa_id).toBe(EMP_A)
  })

  it('login sem empresa nem MEI: 404, sem chamar o Stripe', async () => {
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject({ status: 404, corpo: { error: 'NO_ACCOUNT' } })
    expect(pedidos).toHaveLength(0)
  })
})

describe('tipo do plano', () => {
  const recusado = { status: 422, corpo: { error: 'PLANO_DE_OUTRO_TIPO' } }
  const contratar = async (tipo: string, slug: string) => {
    db.meis = tipo === 'MEI' ? [mei()] : []
    db.empresas = [empresa(tipo === 'MEI' ? USER : EMP_A, tipo)]
    await postar({ plano: slug })
  }

  it.each([
    ['ME', 'mei-plus', 'O plano MEI Plus não atende empresa ME.', 'um plano de ME'],
    ['EPP', 'mei-plus', 'O plano MEI Plus não atende empresa EPP.', 'um plano de ME'],
    ['MEI', 'pro', 'O plano ME Pro não atende empresa MEI.', 'um plano de MEI'],
  ])('%s com %s: recusa com aviso e não chama o Stripe', async (tipo, slug, aviso, sugestao) => {
    await contratar(tipo, slug)
    expect(resposta).toMatchObject(recusado)
    expect(resposta?.corpo.message).toContain(aviso)
    expect(resposta?.corpo.message).toContain(sugestao)
    expect(pedidos).toHaveLength(0)
  })

  it('conta com MEI e ME: vale o tipo da empresa da tela', async () => {
    db.meis = [mei()]
    db.empresas = [empresa(USER, 'MEI'), empresa(EMP_B, 'ME')]
    await postar({ plano: 'mei-plus', empresa_id: EMP_B })
    expect(resposta).toMatchObject(recusado)
    await postar({ plano: 'pro', empresa_id: USER })
    expect(resposta).toMatchObject(recusado)
    expect(pedidos).toHaveLength(0)
  })

  it('MEI antigo, sem linha em empresas, com plano de ME: recusa', async () => {
    db.meis = [mei()]
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject(recusado)
    expect(pedidos).toHaveLength(0)
  })

  it('EPP com plano de ME: abre o checkout', async () => {
    await contratar('EPP', 'pro')
    expect(pedidos[0].get('line_items[0][price]')).toBe('price_me-pro')
  })

  it.each(['MEI', 'ME', 'EPP'])('plano ALL: serve a %s', async tipo => {
    db.planos = [plano('todos', 'ME Pro', 'ALL')]
    await contratar(tipo, 'pro')
    expect(metadata()).toMatchObject({ plano_id: 'todos', tipo_empresa: tipo })
  })

  it('plano sem tipo é de MEI', async () => {
    db.planos = [plano('antigo', 'MEI Plus', null)]
    await contratar('ME', 'mei-plus')
    expect(resposta).toMatchObject(recusado)
    expect(pedidos).toHaveLength(0)
    await contratar('MEI', 'mei-plus')
    expect(metadata()).toMatchObject({ plano_id: 'antigo' })
  })

  it('plano só de EPP ou de API: ME não contrata', async () => {
    for (const tipo of ['EPP', 'API']) {
      db.planos = [plano('outro', 'ME Pro', tipo)]
      await contratar('ME', 'pro')
      expect(resposta).toMatchObject(recusado)
    }
    expect(pedidos).toHaveLength(0)
  })

  describe('preço reserva', () => {
    beforeEach(() => {
      vi.stubEnv('STRIPE_PRICE_BASIC', 'price_reserva_mei')
      vi.stubEnv('STRIPE_PRICE_PRO', 'price_reserva_me')
      db.planos.forEach(p => { p.stripe_price_id = null })
    })

    it('segue a mesma regra', async () => {
      await contratar('ME', 'basic')
      expect(resposta).toMatchObject(recusado)
      await contratar('MEI', 'pro')
      expect(resposta).toMatchObject(recusado)
      expect(pedidos).toHaveLength(0)

      await contratar('EPP', 'pro')
      expect(pedidos[0].get('line_items[0][price]')).toBe('price_reserva_me')
    })

    it('plano fora do banco, sem tipo conhecido: não abre o checkout', async () => {
      db.planos = []
      await contratar('ME', 'pro')
      expect(resposta).toMatchObject({ status: 422, corpo: { error: 'VALIDATION_ERROR' } })
      expect(pedidos).toHaveLength(0)
    })

    it('consulta do plano fora do ar: 503 e não abre o checkout', async () => {
      foraDoAr = 'planos:id, tipo_empresa, stripe_price_id'
      await contratar('ME', 'pro')
      expect(resposta).toMatchObject({ status: 503, corpo: { error: 'INTERNAL_ERROR' } })
      expect(resposta?.corpo.message).toContain('conferir o plano')
      expect(pedidos).toHaveLength(0)
    })
  })
})

describe('consulta falha', () => {
  beforeEach(() => { db.empresas = [empresa(EMP_A, 'ME')] })

  it('tipo da empresa: a tela avisa e não oferece plano', async () => {
    foraDoAr = 'empresas:tipo'
    await abrir()
    expect(screen.getByText('Não deu para conferir o seu plano agora')).toBeTruthy()
    expect(oferecidos()).toEqual([])
    expect(log).toHaveBeenCalledWith('[billing] falha ao consultar o tipo da empresa', { code: '57014' })
  })

  it.each([
    ['lista de empresas', 'empresas:id', () => {}],
    ['empresa', 'empresas:id, email, tipo, stripe_customer_id', () => {}],
    ['MEI', 'meis:id, email, stripe_customer_id', () => { db.empresas = []; db.meis = [mei()] }],
  ])('%s, no checkout: responde 503 e não chama o Stripe', async (_nome, qual, preparar) => {
    preparar()
    foraDoAr = qual
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject({ status: 503, corpo: { error: 'INTERNAL_ERROR' } })
    expect(pedidos).toHaveLength(0)
    expect(JSON.stringify(log.mock.calls)).not.toContain('detalhe que não vai para o log')
  })
})

// #383 — contratar com uma assinatura cobrando abriria uma segunda cobrança.
describe('empresa que já assina', () => {
  const MES = new Date().toISOString().slice(0, 7)
  const linha = (extra: Linha = {}): Linha => ({
    empresa_id: EMP_A, competencia: MES, total_emitidas: 3, renovacao_em: null,
    stripe_subscription_id: 'sub_1', stripe_subscription_status: 'active',
    planos: { nome: 'ME Start', emissoes_limite: 30 }, ...extra,
  })
  const umaME = (extra: Linha = {}) => { db.empresas = [empresa(EMP_A, 'ME', { stripe_customer_id: 'cus_a', ...extra })] }
  const jaAssina = { status: 409, corpo: { error: 'ASSINATURA_ATIVA' } }

  // O servidor confere com o Stripe: no banco a empresa ainda está sem assinatura.
  const tipos: [string, string, string, () => void][] = [
    ['MEI', 'mei-plus', USER, () => { db.meis = [mei({ stripe_customer_id: 'cus_a' })]; db.empresas = [empresa(USER, 'MEI')] }],
    ['MEI antigo, sem linha em empresas', 'mei-plus', USER, () => { db.meis = [mei({ stripe_customer_id: 'cus_a' })] }],
    ['ME', 'pro', EMP_A, () => umaME()],
    ['EPP', 'pro', EMP_A, () => { db.empresas = [empresa(EMP_A, 'EPP', { stripe_customer_id: 'cus_a' })] }],
  ]
  describe.each(tipos)('%s', (_tipo, slug, _id, preparar) => {
    beforeEach(preparar)

    it.each(['active', 'trialing', 'past_due', 'unpaid', 'paused'])('assinatura %s: o servidor recusa', async status => {
      noStripe = { cus_a: [{ id: 'sub_1', status }] }
      await postar({ plano: slug })
      expect(resposta).toMatchObject(jaAssina)
      expect(resposta?.corpo.message).toContain('Nada foi cobrado agora.')
      expect(pedidos).toHaveLength(0)
    })

    it.each(['canceled', 'incomplete_expired', 'incomplete'])('assinatura %s: pode contratar', async status => {
      noStripe = { cus_a: [{ id: 'sub_1', status }] }
      await postar({ plano: slug })
      expect(pedidos).toHaveLength(1)
    })

    it('Stripe fora do ar: 503, não abre o checkout e o log não leva a mensagem dele', async () => {
      noStripe = 'fora do ar'
      await postar({ plano: slug })
      expect(resposta).toMatchObject({ status: 503, corpo: { error: 'INTERNAL_ERROR' } })
      expect(resposta?.corpo.message).toContain('conferir a assinatura')
      expect(pedidos).toHaveLength(0)
      expect(log).toHaveBeenCalledWith('[checkout] falha ao consultar a assinatura', { code: 'Stripe 500 api_error' })
    })
  })

  it('assinatura no banco, sem o cliente gravado: confere a assinatura pelo id', async () => {
    umaME({ stripe_customer_id: null })
    db.emissoes_mensais = [linha({ competencia: '2026-01' })]
    noStripe = { cus_sem_registro: [{ id: 'sub_1', status: 'active' }] }
    await postar({ plano: 'pro' })
    expect(consultas).toEqual(['subscriptions/sub_1'])
    expect(resposta).toMatchObject(jaAssina)

    noStripe = {}
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject({ status: 503 })
    expect(pedidos).toHaveLength(0)
  })

  it('encerrada no Stripe e ainda ativa no banco: pode contratar', async () => {
    umaME()
    db.emissoes_mensais = [linha()]
    noStripe = { cus_outro: [{ id: 'sub_1', status: 'canceled' }] }
    await postar({ plano: 'pro' })
    expect(consultas).toEqual(['subscriptions?customer=cus_a&limit=100', 'subscriptions/sub_1'])
    expect(pedidos).toHaveLength(1)
  })

  it('nunca assinou: abre sem consultar o Stripe', async () => {
    umaME({ stripe_customer_id: null })
    await postar({ plano: 'pro' })
    expect(consultas).toEqual([])
    expect(pedidos).toHaveLength(1)
  })

  it('consulta da assinatura no banco fora do ar: 503 e não abre o checkout', async () => {
    umaME()
    foraDoAr = 'emissoes_mensais:stripe_subscription_id, stripe_subscription_status'
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject({ status: 503, corpo: { error: 'INTERNAL_ERROR' } })
    expect(pedidos).toHaveLength(0)
  })

  it('a assinatura é de outra empresa da conta: não impede', async () => {
    db.empresas = [empresa(EMP_A, 'ME', { stripe_customer_id: 'cus_a' }), empresa(EMP_B, 'ME', { stripe_customer_id: 'cus_a' })]
    noStripe = { cus_a: [{ id: 'sub_1', status: 'active', metadata: { empresa_id: EMP_A } }] }
    await postar({ plano: 'pro', empresa_id: EMP_A })
    expect(resposta).toMatchObject(jaAssina)
    await postar({ plano: 'pro', empresa_id: EMP_B })
    expect(pedidos).toHaveLength(1)
    expect(metadata().empresa_id).toBe(EMP_B)
  })

  it('MEI que virou ME: vale a assinatura do cliente antigo, e o checkout reaproveita o cliente', async () => {
    db.meis = [mei({ stripe_customer_id: 'cus_mei' })]
    db.empresas = [empresa(USER, 'ME')]
    noStripe = { cus_mei: [{ id: 'sub_mei', status: 'active', metadata: { mei_id: USER } }] }
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject(jaAssina)

    noStripe = {}
    await postar({ plano: 'pro' })
    expect(pedidos[0].get('customer')).toBe('cus_mei')
  })

  it('passa por todas as páginas do Stripe', async () => {
    umaME()
    const antigas = Array.from({ length: 100 }, (_, i) => ({ id: `sub_velha_${i}`, status: 'incomplete' }))
    noStripe = { cus_a: [...antigas, { id: 'sub_1', status: 'active' }] }
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject(jaAssina)
  })

  it('cancelamento marcado: diz até quando vale, no horário de Brasília', async () => {
    umaME()
    const fim = Date.parse('2027-01-11T02:00:00Z') / 1000
    noStripe = { cus_a: [{ id: 'sub_1', status: 'active', cancel_at: fim }] }
    await postar({ plano: 'pro' })
    expect(resposta).toMatchObject(jaAssina)
    expect(resposta?.corpo.message).toContain('vale até 10/01/2027')

    // Com outra sem data para acabar, é ela que impede.
    noStripe = { cus_a: [{ id: 'sub_1', status: 'active', cancel_at: fim }, { id: 'sub_2', status: 'active' }] }
    await postar({ plano: 'pro' })
    expect(resposta?.corpo.message).not.toContain('vale até')
  })

  describe('tela', () => {
    it.each([
      ['deste mês', MES],
      ['de um mês anterior, com a linha do mês sem a assinatura', '2026-01'],
    ])('assinatura %s: explica, oferece o suporte e não mostra botão de contratar', async (_nome, competencia) => {
      umaME()
      db.emissoes_mensais = [linha({ competencia })]
      if (competencia !== MES) {
        db.emissoes_mensais.push(linha({ stripe_subscription_id: null, stripe_subscription_status: null, planos: null }))
      }
      await abrir()
      expect(oferecidos()).toEqual([])
      const aviso = screen.getByText('A empresa já tem uma assinatura. Para trocar de plano, fale com o suporte.')
      expect(screen.getByText('Trocar de plano')).toBeTruthy()
      expect(screen.getByRole('link', { name: /Gerenciar Plano/ })).toBeTruthy()
      expect(document.body.textContent).not.toContain('Altere o plano')

      const pedidosDeSuporte: unknown[] = []
      const ouvir = (e: Event) => pedidosDeSuporte.push((e as CustomEvent).detail)
      window.addEventListener('nf:abrir-suporte', ouvir)
      await userEvent.click(within(aviso.parentElement!).getByRole('button', { name: 'Falar com o suporte' }))
      window.removeEventListener('nf:abrir-suporte', ouvir)
      expect(pedidosDeSuporte).toEqual([{ mensagem: 'Quero trocar o plano da minha assinatura.' }])
    })

    it('pagamento em atraso: pede para regularizar', async () => {
      umaME()
      db.emissoes_mensais = [linha({ stripe_subscription_status: 'past_due' })]
      await abrir()
      expect(oferecidos()).toEqual([])
      expect(screen.getByText(/pagamento em atraso\. Regularize em Gerenciar assinatura/)).toBeTruthy()
    })

    it('duas ME: só a empresa que assina fica sem os botões', async () => {
      db.empresas = [empresa(EMP_A, 'ME'), empresa(EMP_B, 'ME')]
      db.emissoes_mensais = [linha()]
      ativar(EMP_A)
      await abrir()
      expect(oferecidos()).toEqual([])
      ativar(EMP_B)
      await abrir()
      expect(oferecidos()).toEqual(['Assinar ME Pro'])
    })

    it.each(['canceled', 'incomplete_expired'])('assinatura %s: mostra os planos', async status => {
      umaME()
      db.emissoes_mensais = [linha({ stripe_subscription_status: status, planos: { nome: 'Trial ME', emissoes_limite: 5 } })]
      await abrir()
      expect(oferecidos()).toEqual(['Assinar ME Pro'])
      expect(screen.getByText('Escolha seu plano')).toBeTruthy()
    })

    it('consulta da assinatura falha: avisa e não oferece plano', async () => {
      umaME()
      foraDoAr = 'emissoes_mensais:stripe_subscription_id, stripe_subscription_status'
      await abrir()
      expect(screen.getByText('Não deu para conferir o seu plano agora')).toBeTruthy()
      expect(oferecidos()).toEqual([])
    })

    it('o servidor recusa depois que a tela abriu: mostra o motivo e troca a confirmação pelo suporte', async () => {
      umaME()
      await abrir()
      noStripe = { cus_a: [{ id: 'sub_1', status: 'active' }] }
      await assinar('ME Pro')
      const modal = screen.getByRole('dialog')
      await waitFor(() => expect(modal.textContent).toContain('A empresa já tem uma assinatura.'))
      expect(within(modal).queryByRole('button', { name: /Confirmar e ir ao pagamento/ })).toBeNull()
      await userEvent.click(within(modal).getByRole('button', { name: 'Falar com o suporte' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(pedidos).toHaveLength(0)
    })
  })
})
