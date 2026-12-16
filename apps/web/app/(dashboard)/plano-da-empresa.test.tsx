import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { ReactElement } from 'react'

// #311 — o plano e os limites de cada tela são os da empresa ativa. Dados fictícios.
type Linha = Record<string, unknown>
const USER = 'u-1'
let db: Record<string, Linha[]> = {}
let usuario: { id: string; email?: string; user_metadata?: Linha }
let emissoesForaDoAr = false
let historicoForaDoAr = false
const menu = vi.hoisted(() => vi.fn())
const grafico = vi.hoisted(() => vi.fn())

// Banco falso que segue as regras do PostgREST usadas aqui: filtro, ordem, limite e
// erro quando um pedido de linha única encontra várias.
function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  let falhou = tabela === 'emissoes_mensais' && emissoesForaDoAr
  const ERRO = { code: '57014', message: 'detalhe que não pode ir para o log' }
  const unica = (aceitaVazio: boolean) => async () => {
    if (falhou) return { data: null, error: ERRO }
    if (rs.length > 1 || (!aceitaVazio && rs.length === 0)) return { data: null, error: { code: 'PGRST116', message: 'linhas' } }
    return { data: rs[0] ?? null, error: null }
  }
  const q = {
    select: () => q,
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    neq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] != null && l[col] !== val); return q },
    in: (col: string, vals: unknown[]) => {
      if (col === 'competencia' && historicoForaDoAr) falhou = true
      rs = rs.filter(l => vals.includes(l[col]))
      return q
    },
    is: (col: string, val: unknown) => { rs = rs.filter(l => (l[col] ?? null) === val); return q },
    not: () => q,
    or: () => q,
    contains: () => q,
    order: (col: string, o?: { ascending?: boolean }) => {
      const s = o?.ascending === false ? -1 : 1
      rs.sort((a, b) => s * String(a[col] ?? '').localeCompare(String(b[col] ?? '')))
      return q
    },
    limit: (n: number) => { rs = rs.slice(0, n); return q },
    returns: () => q,
    overrideTypes: () => q,
    maybeSingle: unica(true),
    single: unica(false),
    then: (ok: (r: unknown) => unknown) => Promise.resolve(
      falhou ? { data: null, count: null, error: ERRO } : { data: rs, count: rs.length, error: null },
    ).then(ok),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: usuario } }) }, from: consulta }),
}))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`redirect ${url}`) },
  notFound: () => { throw new Error('notFound') },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/configuracoes',
  useSearchParams: () => new URLSearchParams('aba=api-keys'),
}))
vi.mock('@/lib/pricing/billing-plans', () => ({
  getBillingPlans: async () => [{ key: 'pro', name: 'ME Pro', limit: 100, price: 'R$ 10,00/mês' }],
}))
vi.mock('@/components/dashboard/UsageChart', () => ({
  default: ({ data }: { data: unknown }) => { grafico(data); return null },
}))
vi.mock('@/components/dashboard/InvoiceList', () => ({ default: () => null }))
vi.mock('@/components/dashboard/CheckoutModal', () => ({
  default: ({ planName }: { planName: string }) => <button>Assinar {planName}</button>,
}))
vi.mock('@/components/dashboard/Sidebar', async importOriginal => {
  const { default: Sidebar } = await importOriginal<{ default: (p: Linha) => ReactElement }>()
  return { default: (p: Linha) => { menu(p.planTier); return <Sidebar {...p} /> } }
})
vi.mock('@/components/dashboard/EmpresaSwitcher', () => ({ EmpresaSwitcher: () => null }))
vi.mock('@/components/dashboard/NotificationBell', () => ({ default: () => null }))
vi.mock('@/components/dashboard/SupportChat', () => ({ default: () => null }))
vi.mock('@/lib/admin/permissions', () => ({ getAdminContext: async () => ({ isAdmin: false }) }))
vi.mock('@/lib/auth/link-empresa', () => ({ linkUnlinkedEmpresa: async () => false }))

import ClientesPage from './clientes/page'
import NovoClientePage from './clientes/novo/page'
import ClientePage from './clientes/[id]/page'
import EditarClientePage from './clientes/[id]/editar/page'
import LinksPage from './links/page'
import RecorrenciasPage from './recorrencias/page'
import TemplatesPage from './templates/page'
import ConfiguracoesPage from './configuracoes/page'
import HomePage from './home/page'
import BillingPage from './billing/page'
import ApiKeysPage from './api-keys/page'
import WebhooksPage from './webhooks/page'
import DashboardLayout from './layout'

const MES = new Date().toISOString().slice(0, 7)
const mesAntes = (n: number) => {
  const d = new Date()
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1)).toISOString().slice(0, 7)
}
const empresa = (id: string, tipo: string, extra: Linha = {}): Linha => ({
  id, user_id: USER, tipo, razao_social: `Exemplo ${id} LTDA`, cnpj: '11222333000181', email: 'contato@exemplo.com',
  municipio_ibge: '3550308', cert_valid_until: null, created_at: '2026-01-01', ...extra,
})
const PLANOS = {
  trial: { nome: 'Trial ME', emissoes_limite: 5, preco_mensal_brl: 0 },
  pro: { nome: 'ME Pro', emissoes_limite: 100, preco_mensal_brl: 10 },
}
const uso = (empresa_id: string, planos: Linha | null, extra: Linha = {}): Linha => ({
  empresa_id, mei_id: null, competencia: MES, total_emitidas: 3, renovacao_em: null, created_at: `${MES}-01`,
  stripe_subscription_id: null, stripe_subscription_status: null, planos, ...extra,
})
const CLIENTE = {
  id: 'c-1', tipo: 'PJ', documento: '11222333000181', razao_social: 'Cliente Exemplo', tags: [], ativo: true,
  total_notas: 0, total_emitido_brl: 0,
}
const props = { params: Promise.resolve({ id: 'c-1' }), searchParams: Promise.resolve({}) }

const ativar = (id: string) => { db.user_preferences = [{ user_id: USER, empresa_id: id }] }
async function abrir(pagina: (p: never) => Promise<ReactElement>) {
  cleanup()
  return render(await pagina(props as never))
}

const UPGRADE = /fazer upgrade|Ver planos/i
const AVISO = 'Não deu para conferir o seu plano agora'

// O que cada tela mostra com o plano Pro e não mostra no Trial.
const TELAS: [string, (p: never) => Promise<ReactElement>, () => HTMLElement | null][] = [
  ['clientes', ClientesPage, () => screen.queryByRole('link', { name: '+ Novo cliente' })],
  ['novo cliente', NovoClientePage, () => screen.queryByRole('heading', { name: 'Novo cliente' })],
  ['cliente', ClientePage, () => screen.queryByRole('link', { name: 'Editar' })],
  ['editar cliente', EditarClientePage, () => screen.queryByRole('heading', { name: 'Editar Cliente Exemplo' })],
  ['links', LinksPage, () => screen.queryByRole('heading', { name: 'Links de Emissão' })],
  ['automações', RecorrenciasPage, () => screen.queryByRole('heading', { name: 'Automações' })],
  ['templates', TemplatesPage, () => screen.queryByRole('heading', { name: 'Templates' })],
  ['minha empresa', ConfiguracoesPage, () => screen.queryByRole('button', { name: '+ Criar nova API Key' })],
  ['início', HomePage, () => screen.queryByText('/ 100 emissões')],
  ['plano e faturamento', BillingPage, () => screen.queryByText('3 / 100')],
  ['chaves de API', ApiKeysPage, () => screen.queryByText('Plano ME Pro')],
  ['webhooks', WebhooksPage, () => screen.queryByRole('heading', { name: 'Webhooks' })],
]

let log: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  menu.mockClear()
  grafico.mockClear()
  emissoesForaDoAr = false
  historicoForaDoAr = false
  usuario = { id: USER }
  db = {
    empresas: [empresa('e-a', 'ME'), empresa('e-b', 'ME')],
    emissoes_mensais: [uso('e-a', PLANOS.trial), uso('e-b', PLANOS.pro)],
    clientes: [CLIENTE],
  }
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => log.mockRestore())

describe.each(TELAS)('tela %s (#311)', (_nome, pagina, soNoPro) => {
  it('duas empresas com registro no mesmo mês: o plano é o da ativa e acompanha a troca', async () => {
    ativar('e-b')
    await abrir(pagina)
    expect(soNoPro()).not.toBeNull()

    ativar('e-a')
    await abrir(pagina)
    expect(soNoPro()).toBeNull()
    expect(log).not.toHaveBeenCalled()
  })

  it('consulta do plano falha: avisa e registra, sem liberar o recurso nem oferecer upgrade', async () => {
    ativar('e-b')
    emissoesForaDoAr = true
    await abrir(pagina)
    expect(screen.getAllByText(AVISO)).toHaveLength(1)
    expect(soNoPro()).toBeNull()
    expect(screen.queryByText(UPGRADE)).toBeNull()
    expect(document.body.textContent).not.toMatch(/Trial/)
    expect(log).toHaveBeenCalledWith('[plano] falha ao consultar o plano do mês', { code: '57014' })
    expect(JSON.stringify(log.mock.calls)).not.toContain('detalhe que não pode')
  })

  it('uma empresa: continua vendo o plano dela', async () => {
    db.empresas = [empresa('e-b', 'ME')]
    db.emissoes_mensais = [uso('e-b', PLANOS.pro)]
    await abrir(pagina)
    expect(soNoPro()).not.toBeNull()

    db.emissoes_mensais = []
    await abrir(pagina)
    expect(soNoPro()).toBeNull()
    expect(screen.queryByText(AVISO)).toBeNull()
  })

  it('várias empresas sem escolha feita: pede a escolha', async () => {
    await expect(abrir(pagina)).rejects.toThrow('redirect /seletor-empresa')
  })
})

describe('MEI e ME na mesma conta (#311)', () => {
  beforeEach(() => {
    db.empresas = [empresa(USER, 'MEI'), empresa('e-b', 'ME')]
    db.meis = [{ id: USER, razao_social: 'Exemplo MEI', cnpj: '11222333000181' }]
    db.emissoes_mensais = [uso(USER, { nome: 'Trial MEI', emissoes_limite: 5 }, { mei_id: USER }), uso('e-b', PLANOS.pro)]
  })

  it.each([['chaves de API', ApiKeysPage, 'API Keys'], ['webhooks', WebhooksPage, 'Webhooks']] as const)(
    '%s: abre com a ME ativa e volta ao início com o MEI ativo', async (_n, pagina, titulo) => {
      ativar('e-b')
      await abrir(pagina)
      expect(screen.getByRole('heading', { name: titulo })).toBeTruthy()
      ativar(USER)
      await expect(abrir(pagina)).rejects.toThrow('redirect /home')
    })

  it('início: o nome e o plano são os da ativa', async () => {
    ativar('e-b')
    db.empresas[1].razao_social = 'Segunda LTDA'
    await abrir(HomePage)
    expect(screen.getByText('Bom dia, Segunda')).toBeTruthy()
    expect(screen.getByText('ME Pro')).toBeTruthy()
  })
})

describe('histórico do faturamento (#311)', () => {
  it('traz só os meses da empresa ativa e acompanha a troca', async () => {
    db.emissoes_mensais.push(
      uso('e-a', PLANOS.trial, { competencia: mesAntes(1), total_emitidas: 4 }),
      uso('e-b', PLANOS.pro, { competencia: mesAntes(1), total_emitidas: 77 }),
    )
    ativar('e-b')
    await abrir(BillingPage)
    expect(screen.getAllByRole('row')).toHaveLength(3)
    expect(grafico.mock.lastCall![0].map((m: { emitidas: number }) => m.emitidas)).toEqual([0, 0, 0, 0, 77, 3])

    ativar('e-a')
    await abrir(BillingPage)
    expect(grafico.mock.lastCall![0].map((m: { emitidas: number }) => m.emitidas)).toEqual([0, 0, 0, 0, 4, 3])
  })

  it('só o histórico falha: mostra o plano e avisa, sem dizer que não houve emissão', async () => {
    ativar('e-b')
    historicoForaDoAr = true
    await abrir(BillingPage)
    expect(screen.getByText('3 / 100')).toBeTruthy()
    expect(screen.getByText(/Não deu para carregar o histórico agora/)).toBeTruthy()
    expect(screen.queryByText(/Nenhuma emissão registrada/)).toBeNull()
    expect(log).toHaveBeenCalledWith('[plano] falha ao consultar o histórico', { code: '57014' })
  })

  it('plano fora do ar: não oferece contratação', async () => {
    ativar('e-b')
    emissoesForaDoAr = true
    await abrir(BillingPage)
    expect(screen.queryByRole('button', { name: /Assinar/ })).toBeNull()
  })
})

describe('menu do painel (#311)', () => {
  const abrirMenu = async () => {
    cleanup()
    render(await DashboardLayout({ children: null }))
  }

  it('usa o plano da empresa ativa', async () => {
    ativar('e-b')
    await abrirMenu()
    expect(menu).toHaveBeenLastCalledWith('pro')
    ativar('e-a')
    await abrirMenu()
    expect(menu).toHaveBeenLastCalledWith('trial')
  })

  it('consulta do plano falha: não põe cadeado nem chamada de upgrade', async () => {
    ativar('e-b')
    emissoesForaDoAr = true
    await abrirMenu()
    expect(document.querySelector('a[href^="/billing?upgrade"]')).toBeNull()
    expect(log).toHaveBeenCalled()
  })
})

describe('contas que continuam iguais (#311)', () => {
  it('MEI antigo, sem linha em empresas: lê pela coluna mei_id e, sem registro, segue no Trial', async () => {
    db.empresas = []
    db.meis = [{ id: USER, razao_social: 'Exemplo MEI', cnpj: '11222333000181' }]
    db.emissoes_mensais = [uso('e-x', PLANOS.pro), uso('e-y', { nome: 'MEI Plus', emissoes_limite: 60 }, { mei_id: USER })]
    await abrir(HomePage)
    expect(screen.getByText('MEI Plus')).toBeTruthy()
    expect(screen.getByText('/ 60 emissões')).toBeTruthy()

    db.emissoes_mensais = []
    await abrir(HomePage)
    expect(screen.getByText('Trial')).toBeTruthy()
    expect(screen.getByText('/ 5 emissões')).toBeTruthy()
    expect(screen.queryByText(AVISO)).toBeNull()
  })

  it('conta de desenvolvedor: vê as chaves de teste, mesmo sem dar para conferir o plano', async () => {
    db.empresas = []
    usuario = { id: USER, user_metadata: { is_dev_account: true } }
    emissoesForaDoAr = true
    await abrir(ApiKeysPage)
    expect(screen.getByText('Plano Sandbox (desenvolvedor)')).toBeTruthy()
    await expect(abrir(HomePage)).rejects.toThrow('redirect /api-keys')
  })

  it.each([['chaves de API', ApiKeysPage, 'API Keys'], ['webhooks', WebhooksPage, 'Webhooks']] as const)(
    '%s: sem registro no mês, vale o último da empresa', async (_n, pagina, titulo) => {
      db.empresas = [empresa('e-b', 'ME')]
      db.emissoes_mensais = [
        uso('e-b', PLANOS.trial, { competencia: mesAntes(2), created_at: '2026-01-01' }),
        uso('e-b', PLANOS.pro, { competencia: mesAntes(1), created_at: '2026-02-01' }),
      ]
      await abrir(pagina)
      expect(screen.getByRole('heading', { name: titulo })).toBeTruthy()
    })
})
