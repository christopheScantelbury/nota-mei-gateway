import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { NextRequest } from 'next/server'

// #395 — a chave criada na tela já pode ser revogada, e ver e revogar valem em
// qualquer plano. As telas chamam as rotas de verdade. Dados fictícios.
type Linha = Record<string, unknown>
const USER = 'u-1'
const UUID = /^[0-9a-f]{8}-/
let db: Record<string, Linha[]> = {}
let planoForaDoAr = false
let usuario: Linha

// Banco falso com a regra de acesso da conta e os erros do Postgres usados aqui.
function consulta(tabela: string) {
  const daConta = db.empresas.filter(e => e.user_id === USER).map(e => e.id)
  let rs = (db[tabela] ?? []).filter(l =>
    !('empresa_id' in l) || daConta.includes(l.empresa_id) || l.user_id === USER)
  let gravar: Linha | null = null
  let erro = tabela === 'emissoes_mensais' && planoForaDoAr ? { code: '57014', message: 'fora do ar' } : null
  const executar = () => {
    if (erro) return { data: null, error: erro }
    if (gravar) rs.forEach(l => Object.assign(l, gravar))
    return { data: rs, error: null }
  }
  const unica = async () => {
    const r = executar()
    return { data: r.data?.[0] ?? null, error: r.error }
  }
  const q = {
    select: () => q,
    eq: (col: string, val: unknown) => {
      if (tabela === 'api_keys' && col === 'id' && !UUID.test(String(val))) erro = { code: '22P02', message: 'invalid input syntax for type uuid' }
      rs = rs.filter(l => l[col] === val)
      return q
    },
    is: (col: string, val: unknown) => { rs = rs.filter(l => (l[col] ?? null) === val); return q },
    or: () => q,
    order: () => q,
    limit: () => q,
    returns: () => q,
    update: (linha: Linha) => { gravar = linha; return q },
    insert: (linha: Linha) => {
      const nova = { id: crypto.randomUUID(), created_at: new Date().toISOString(), revoked_at: null, ...linha }
      db[tabela].push(nova)
      rs = [nova]
      return q
    },
    maybeSingle: unica,
    single: unica,
    then: (ok: (r: unknown) => unknown) => Promise.resolve(executar()).then(ok),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: usuario } }),
      getSession: async () => ({ data: { session: { user: usuario } } }),
    },
    from: consulta,
  }),
}))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`redirect ${url}`) },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/x',
  useSearchParams: () => new URLSearchParams('aba=api-keys'),
}))

import { POST, DELETE } from './api/keys/route'
import ApiKeysPage from './(dashboard)/api-keys/page'
import ConfiguracoesPage from './(dashboard)/configuracoes/page'

type Pagina = () => Promise<ReactElement>
const TELAS: { tela: string; pagina: Pagina; criar: string; bloqueio: string }[] = [
  { tela: 'API Keys', pagina: ApiKeysPage, criar: 'Criar chave', bloqueio: 'API Keys disponíveis a partir do Starter' },
  { tela: 'Minha empresa', pagina: ConfiguracoesPage, criar: 'Criar', bloqueio: 'Chaves de API disponível no Pro' },
]

const K_ATIVA = '00000000-0000-4000-8000-000000000001'
const K_REVOGADA = '00000000-0000-4000-8000-000000000002'
const K_DE_OUTRA_CONTA = '00000000-0000-4000-8000-000000000003'
const ONTEM = '2026-12-10T12:00:00Z'
const chave = (id: string, extra: Linha = {}): Linha => ({
  id, empresa_id: 'e-a', key_prefix: 'sk_live_', label: 'ERP da loja', created_at: ONTEM, revoked_at: null, ...extra,
})

const pedir = (url: string, init?: RequestInit) => {
  const req = new NextRequest(`http://localhost${url}`, { method: init?.method, body: init?.body as string })
  return init?.method === 'DELETE' ? DELETE(req) : POST(req)
}
const linha = (id: string) => db.api_keys.find(k => k.id === id)!
const comPlano = (nome: string) => {
  db.emissoes_mensais = [{
    empresa_id: 'e-a', competencia: new Date().toISOString().slice(0, 7), total_emitidas: 0,
    planos: { nome, emissoes_limite: 100 },
  }]
}

beforeEach(() => {
  planoForaDoAr = false
  usuario = { id: USER, user_metadata: {} }
  db = {
    empresas: [
      { id: 'e-a', user_id: USER, tipo: 'ME', razao_social: 'Exemplo A LTDA', cnpj: '11222333000181', email: 'contato@exemplo.com', municipio_ibge: '3550308', cert_valid_until: null, created_at: '2026-01-01' },
      { id: 'e-x', user_id: 'u-2' },
    ],
    meis: [],
    api_keys: [chave(K_DE_OUTRA_CONTA, { empresa_id: 'e-x', label: 'De outra conta' })],
  }
  comPlano('ME Pro')
  vi.stubGlobal('fetch', vi.fn((url: RequestInfo | URL, init?: RequestInit) => pedir(String(url), init)))
  vi.stubGlobal('confirm', () => true)
})

const abrir = async (pagina: Pagina) => render(await pagina())

/** Clica em Revogar na única chave ativa e confirma, no modal ou no confirm() do navegador. */
async function revogar() {
  await userEvent.click(screen.getByRole('button', { name: 'Revogar' }))
  const modal = screen.queryByText('Revogar API Key')?.parentElement
  if (modal) await userEvent.click([...modal.querySelectorAll('button')].find(b => b.textContent === 'Revogar')!)
}

describe.each(TELAS)('$tela (#395)', ({ pagina, criar, bloqueio }) => {
  it('criar e revogar em seguida revoga a chave criada', async () => {
    await abrir(pagina)
    await userEvent.click(screen.getByRole('button', { name: '+ Criar nova API Key' }))
    await userEvent.click(screen.getByRole('button', { name: criar }))
    await screen.findByText(/Sua nova API Key/)
    const criada = db.api_keys.at(-1)!
    expect(criada).toMatchObject({ empresa_id: 'e-a', revoked_at: null })

    await revogar()
    await screen.findByText(/API Key revogada/)
    expect(criada.revoked_at).not.toBeNull()
    expect(linha(K_DE_OUTRA_CONTA).revoked_at).toBeNull()
  })

  it('a chave que não dá para revogar continua ativa na tela, com o erro', async () => {
    db.api_keys.push(chave(K_ATIVA))
    await abrir(pagina)
    db.api_keys = db.api_keys.filter(k => k.id !== K_ATIVA)

    await revogar()
    expect(await screen.findByText(/não foi encontrada ou já estava revogada/)).toBeTruthy()
    expect(screen.queryByText(/API Key revogada/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Revogar' })).toBeTruthy()
  })

  it('sem conexão: mostra o erro e a chave continua ativa', async () => {
    db.api_keys.push(chave(K_ATIVA))
    await abrir(pagina)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))

    await revogar()
    expect(await screen.findByText('Falha de conexão.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Revogar' })).toBeTruthy()
  })

  it('plano sem o recurso, com chave ativa: vê e revoga, mas não cria', async () => {
    comPlano('Trial ME')
    db.api_keys.push(chave(K_ATIVA))
    await abrir(pagina)
    expect(document.body.textContent).toContain('ERP da loja')
    expect(document.body.textContent).toContain('sk_live_')
    expect(document.body.textContent).toMatch(/Criada (em )?10\/12\/2026/)
    expect(document.body.textContent).not.toContain('De outra conta')
    expect(screen.queryByRole('button', { name: '+ Criar nova API Key' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Ver planos' }).getAttribute('href')).toBe('/billing')

    await revogar()
    await screen.findByText(/API Key revogada/)
    expect(linha(K_ATIVA).revoked_at).not.toBeNull()
  })

  it.each([
    ['sem chave', []],
    ['só com chave revogada', [chave(K_REVOGADA, { revoked_at: ONTEM })]],
  ])('plano sem o recurso, %s: o bloqueio de sempre', async (_nome, chaves) => {
    comPlano('Trial ME')
    db.api_keys.push(...chaves)
    await abrir(pagina)
    expect(screen.getByText(bloqueio)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Revogar' })).toBeNull()
  })

  it('a consulta do plano falha: continua o aviso, mesmo com chave ativa', async () => {
    planoForaDoAr = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.api_keys.push(chave(K_ATIVA))
    await abrir(pagina)
    await waitFor(() => expect(screen.getByText('Não deu para conferir o seu plano agora')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Revogar' })).toBeNull()
  })
})

describe('/api/keys (#395)', () => {
  const criar = () => pedir('/api/keys', { method: 'POST', body: JSON.stringify({ label: 'ERP' }) })

  it('criar devolve o id da chave', async () => {
    const res = await criar()
    expect(res.status).toBe(201)
    expect((await res.json()).id).toBe(db.api_keys.at(-1)!.id)
  })

  it('criar na conta de desenvolvedor também devolve o id', async () => {
    db.empresas = []
    usuario = { id: USER, user_metadata: { is_dev_account: true } }
    const res = await criar()
    expect(res.status).toBe(201)
    const criada = db.api_keys.at(-1)!
    expect(criada).toMatchObject({ user_id: USER, key_prefix: 'sk_test_' })
    expect((await res.json()).id).toBe(criada.id)
  })

  it('revogar a própria chave: 204', async () => {
    db.api_keys.push(chave(K_ATIVA))
    const res = await pedir(`/api/keys?id=${K_ATIVA}`, { method: 'DELETE' })
    expect(res.status).toBe(204)
    expect(linha(K_ATIVA).revoked_at).not.toBeNull()
  })

  it('id inexistente, de outra conta, já revogado ou malformado: 404 com a mesma resposta', async () => {
    db.api_keys.push(chave(K_REVOGADA, { revoked_at: ONTEM }))
    const corpos = new Set<string>()
    for (const id of ['00000000-0000-4000-8000-0000000000ff', K_DE_OUTRA_CONTA, K_REVOGADA, 'new']) {
      const res = await pedir(`/api/keys?id=${id}`, { method: 'DELETE' })
      expect(res.status, id).toBe(404)
      corpos.add(await res.text())
    }
    expect(corpos.size).toBe(1)
    expect(linha(K_DE_OUTRA_CONTA).revoked_at).toBeNull()
    expect(linha(K_REVOGADA).revoked_at).toBe(ONTEM)
  })
})
