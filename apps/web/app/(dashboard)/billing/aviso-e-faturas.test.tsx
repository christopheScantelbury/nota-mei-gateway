import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// #378 — aviso de quem não conseguiu abrir o portal e lista de faturas. Dados fictícios.
type Linha = Record<string, unknown>
let db: Record<string, Linha[]> = {}
let motivo: string | undefined

function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  const unica = async () => ({ data: rs.length === 1 ? rs[0] : null, error: null })
  const q = {
    select: () => q,
    eq: (col: string, val: unknown) => {
      if (col !== 'competencia') rs = rs.filter(l => l[col] === val)
      return q
    },
    neq: (col: string, val: unknown) => {
      rs = rs.filter(l => l[col] != null && l[col] !== val)
      return q
    },
    in: () => q,
    order: () => q,
    limit: (n: number) => {
      rs = rs.slice(0, n)
      return q
    },
    returns: () => q,
    maybeSingle: unica,
    single: unica,
    then: (ok: (r: unknown) => unknown) => Promise.resolve({ data: rs, error: null }).then(ok),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) }, from: consulta }),
}))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`redirect ${url}`) },
  useSearchParams: () => new URLSearchParams(motivo ? { portal: motivo } : {}),
}))
vi.mock('@/lib/pricing/billing-plans', () => ({ getBillingPlans: async () => [] }))
vi.mock('@/components/dashboard/UsageChart', () => ({ default: () => null }))

import BillingPage from './page'

const FATURA = {
  id: 'in_1', number: 'F-0001', status: 'paid', amount_due: 1000, amount_paid: 1000, currency: 'brl',
  created: 1767225600, invoice_pdf: null, hosted_invoice_url: null, period_start: 1767225600, period_end: 1769904000,
}
let faturas: () => Promise<Response>

async function abrirTela(portal?: string) {
  motivo = portal
  render(await BillingPage())
}

beforeEach(() => {
  db = {
    empresas: [{ id: 'e-1', user_id: 'u-1', tipo: 'ME' }],
    emissoes_mensais: [{ empresa_id: 'e-1', competencia: '2026-12', total_emitidas: 1, stripe_subscription_id: 'sub_1' }],
  }
  faturas = async () => Response.json({ invoices: [FATURA] })
  vi.stubGlobal('fetch', vi.fn(() => faturas()))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('aviso do portal em Plano & Faturamento (#378)', () => {
  it('sem assinatura', async () => {
    await abrirTela('sem-assinatura')
    expect(screen.getByText('Não há assinatura para gerenciar nesta empresa')).toBeTruthy()
  })

  it('falha ao abrir', async () => {
    await abrirTela('erro')
    expect(screen.getByText('Não deu para abrir a sua assinatura agora')).toBeTruthy()
  })

  it.each([undefined, 'qualquer-coisa', 'constructor'])('sem aviso com portal=%s', async (portal) => {
    await abrirTela(portal)
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('lista de faturas (#378)', () => {
  it('mostra as faturas', async () => {
    await abrirTela()
    expect((await screen.findAllByText('F-0001')).length).toBeGreaterThan(0)
  })

  it('sem faturas', async () => {
    faturas = async () => Response.json({ invoices: [] })
    await abrirTela()
    expect(await screen.findByText(/Nenhuma fatura encontrada/)).toBeTruthy()
  })

  it.each([
    ['resposta de erro', async () => Response.json({ error: 'STRIPE_ERROR' }, { status: 502 })],
    ['sem conexão', async () => { throw new TypeError('fetch failed') }],
  ])('%s: avisa, sem dizer que não há fatura', async (_caso, resposta) => {
    faturas = resposta
    await abrirTela()
    expect(await screen.findByText(/Não deu para carregar as faturas agora/)).toBeTruthy()
    expect(screen.queryByText(/Nenhuma fatura encontrada/)).toBeNull()
  })
})
