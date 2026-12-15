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
    in: (col: string, vals: unknown[]) => { rs = rs.filter(l => vals.includes(l[col])); return q },
    order: () => q,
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
