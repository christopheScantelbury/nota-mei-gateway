import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { NextRequest } from 'next/server'

// #372 — listas, buscas, chaves de API, sino e início são da empresa ativa, ou da
// que a tela mostrou. Dados fictícios.
type Linha = Record<string, unknown>
const USER = 'u-1'
let db: Record<string, Linha[]> = {}
let usuario: Linha
let foraDoAr: string[] = []

// Banco falso com as regras do PostgREST usadas aqui e a regra de acesso da conta.
function consulta(tabela: string) {
  const daConta = (db.empresas ?? []).filter(e => e.user_id === USER).map(e => e.id)
  let rs = (db[tabela] ?? []).filter(l =>
    !('empresa_id' in l) || daConta.includes(l.empresa_id) || l.mei_id === USER
    || (!l.empresa_id && (l.user_id ?? USER) === USER))
  let gravar: Linha | null = null
  const ERRO = foraDoAr.includes(tabela) ? { code: '57014', message: 'fora do ar' } : null
  let corte = Infinity
  const unica = (aceitaVazio: boolean) => async () => {
    if (ERRO) return { data: null, error: ERRO }
    rs = rs.slice(0, corte)
    if (rs.length > 1 || (!aceitaVazio && !rs.length)) return { data: null, error: { code: 'PGRST116', message: 'linhas' } }
    return { data: rs[0] ?? null, error: null }
  }
  const condicao = (c: string) => (l: Linha) => {
    const [col, op, ...resto] = c.split('.')
    const val = resto.join('.')
    if (op === 'is') return (l[col] ?? null) === null
    if (op === 'ilike') return String(l[col] ?? '').toLowerCase().includes(val.replaceAll('%', '').toLowerCase())
    return l[col] === val
  }
  const q = {
    select: () => q,
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    in: (col: string, vals: unknown[]) => { rs = rs.filter(l => vals.includes(l[col])); return q },
    is: (col: string, val: unknown) => { rs = rs.filter(l => (l[col] ?? null) === val); return q },
    gte: (col: string, val: string) => { rs = rs.filter(l => String(l[col]) >= val); return q },
    not: () => q,
    or: (filtro: string) => {
      const cs = filtro.split(',').map(condicao)
      rs = rs.filter(l => cs.some(c => c(l)))
      return q
    },
    contains: (col: string, vals: string[]) => {
      rs = rs.filter(l => vals.every(v => (l[col] as string[]).includes(v)))
      return q
    },
    order: (col: string, opcoes?: { nullsFirst?: boolean }) => {
      if (opcoes?.nullsFirst === false) rs = [...rs].sort((a, b) => Number((a[col] ?? null) === null) - Number((b[col] ?? null) === null))
      return q
    },
    update: (linha: Linha) => { gravar = linha; return q },
    range: () => q,
    limit: (n: number) => { corte = n; return q },
    returns: () => q,
    overrideTypes: () => q,
    maybeSingle: unica(true),
    single: unica(false),
    then: (ok: (r: unknown) => unknown) => {
      rs = rs.slice(0, corte)
      if (gravar && !ERRO) rs.forEach(l => Object.assign(l, gravar))
      return Promise.resolve(
        ERRO ? { data: null, count: null, error: ERRO } : { data: rs, count: rs.length, error: null },
      ).then(ok)
    },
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

import { GET as LISTAR_CLIENTES } from './api/clientes/route'
import { GET as BUSCAR_CLIENTES } from './api/clientes/autocomplete/route'
import { GET as LISTAR_LINKS } from './api/emissao-links/route'
import { GET as LISTAR_AUTOMACOES } from './api/recorrencias/route'
import { GET as AVISOS } from './api/notifications/route'
import { DELETE as REVOGAR_CHAVE } from './api/keys/route'
import ClientesPage from './(dashboard)/clientes/page'
import LinksPage from './(dashboard)/links/page'
import RecorrenciasPage from './(dashboard)/recorrencias/page'
import ApiKeysPage from './(dashboard)/api-keys/page'
import ConfiguracoesPage from './(dashboard)/configuracoes/page'
import HomePage from './(dashboard)/home/page'

const AGORA = new Date().toISOString()
const MES = AGORA.slice(0, 7)
const emDias = (n: number) => new Date(Date.now() + n * 86400000 - 1000).toISOString()

const empresa = (id: string, tipo: string, extra: Linha = {}): Linha => ({
  id, user_id: USER, tipo, razao_social: `Exemplo ${id} LTDA`, cnpj: '11222333000181', email: 'contato@exemplo.com',
  municipio_ibge: '3550308', cert_valid_until: null, created_at: '2026-01-01', ...extra,
})
const SERVICO = { codigo_nbs: '01.01.01.10', valor: 100 }

/** Um item de cada tipo para a empresa, com o nome dela. */
function itens(id: string | null, nome: string): Record<string, Linha> {
  return {
    clientes: {
      id: `c-${nome}`, empresa_id: id, tipo: 'PJ', documento: '11444777000161', razao_social: `Cliente ${nome}`,
      tags: [`tag-${nome}`], ativo: true, total_notas: 0, total_emitido_brl: 0,
    },
    emissao_links: { id: `l-${nome}`, empresa_id: id, token: `t-${nome}`, nome: `Link ${nome}`, ativo: true, usos: 0, created_at: AGORA },
    nota_recorrencias: {
      id: `r-${nome}`, empresa_id: id, mei_id: USER, nome: `Automação ${nome}`, ativo: true, dia_vencimento: 5,
      proxima_emissao: '2027-01-05', servico: SERVICO, tomador: {}, created_at: AGORA,
    },
    api_keys: { id: `k-${nome}`, empresa_id: id, key_prefix: 'sk_live_', label: `Chave ${nome}`, created_at: AGORA, revoked_at: null },
    notas_fiscais: {
      id: `n-${nome}`, empresa_id: id, status: 'REJEITADA', numero_rps: '1', tomador_nome: `Tomador ${nome}`,
      valor_servico: 100, competencia: MES, created_at: AGORA, emitida_em: null,
    },
  }
}
function gravar(id: string | null, nome: string) {
  for (const [tabela, linha] of Object.entries(itens(id, nome))) (db[tabela] ??= []).push(linha)
}
const uso = (empresa_id: string | null, emitidas: number, limite: number, extra: Linha = {}): Linha => ({
  empresa_id, mei_id: null, competencia: MES, total_emitidas: emitidas, created_at: `${MES}-01`,
  planos: { nome: 'ME Pro', emissoes_limite: limite }, ...extra,
})

const ativar = (id: string) => { db.user_preferences = [{ user_id: USER, empresa_id: id }] }
const SEM_FILTRO = { params: Promise.resolve({}), searchParams: Promise.resolve({}) }
type Pagina = (p: never) => Promise<ReactElement>
async function abrir(pagina: Pagina) {
  cleanup()
  render(await pagina(SEM_FILTRO as never))
  return document.body.textContent ?? ''
}
async function pedir(rota: (r: NextRequest) => Promise<Response>, params: Record<string, string> = {}) {
  const res = await rota(new NextRequest(`http://localhost/api/x?${new URLSearchParams(params)}`))
  return { status: res.status, corpo: await res.json() as Record<string, Linha[]> & { error?: string; total?: number } }
}

// [rota, item, tabela, chave da lista na resposta]
const ROTAS: [string, (r: NextRequest) => Promise<Response>, string, string][] = [
  ['lista de clientes', LISTAR_CLIENTES, 'clientes', 'clientes'],
  ['busca de cliente', BUSCAR_CLIENTES, 'clientes', 'clientes'],
  ['lista de links', LISTAR_LINKS, 'emissao_links', 'links'],
  ['lista de automações', LISTAR_AUTOMACOES, 'nota_recorrencias', 'data'],
]
const PAGINAS: [string, Pagina, string][] = [
  ['clientes', ClientesPage, 'Clientes de'],
  ['links', LinksPage, 'Links de'],
  ['automações', RecorrenciasPage, 'Automações de'],
  ['chaves de API', ApiKeysPage, 'Chaves de'],
  ['minha empresa', ConfiguracoesPage, 'Chaves de'],
  ['início', HomePage, 'Resumo de'],
]
const ITEM: Record<string, string> = {
  clientes: 'Cliente', links: 'Link', automações: 'Automação', 'chaves de API': 'Chave', 'minha empresa': 'Chave', início: 'Tomador',
}

beforeEach(() => {
  usuario = { id: USER }
  foraDoAr = []
  db = {
    empresas: [empresa('e-a', 'ME'), empresa('e-b', 'ME')],
    emissoes_mensais: [uso('e-a', 3, 100), uso('e-b', 4, 100)],
  }
  gravar('e-a', 'A')
  gravar('e-b', 'B')
  gravar('e-de-outra-conta', 'C')
  ativar('e-b')
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe.each(ROTAS)('%s (#372)', (_nome, rota, tabela, chave) => {
  const nomes = (corpo: Record<string, Linha[]>) => corpo[chave].map(l => l.id)
  const id = (nome: string) => itens(null, nome)[tabela].id

  it('traz só o que é da empresa ativa e acompanha a troca', async () => {
    expect(nomes((await pedir(rota)).corpo)).toEqual([id('B')])
    ativar('e-a')
    expect(nomes((await pedir(rota)).corpo)).toEqual([id('A')])
  })

  it('duas abas: vale a empresa que a tela mostrou, mesmo com outra ativa', async () => {
    expect(nomes((await pedir(rota, { empresa_id: 'e-a' })).corpo)).toEqual([id('A')])
  })

  it('empresa que não é da conta: recusa', async () => {
    const { status, corpo } = await pedir(rota, { empresa_id: 'e-de-outra-conta' })
    expect([status, corpo.error]).toEqual([409, 'EMPRESA_NAO_AUTORIZADA'])
  })

  it('várias empresas sem escolha feita: pede a escolha', async () => {
    db.user_preferences = []
    const { status, corpo } = await pedir(rota)
    expect([status, corpo.error]).toEqual([409, 'EMPRESA_NAO_SELECIONADA'])
  })

  it('lista de empresas fora do ar: pede para tentar de novo', async () => {
    foraDoAr = ['empresas']
    expect((await pedir(rota)).status).toBe(503)
  })

  it('uma empresa: continua vendo tudo, com ou sem a empresa no pedido', async () => {
    db.empresas = [empresa('e-a', 'ME')]
    db.user_preferences = []
    expect(nomes((await pedir(rota)).corpo)).toEqual([id('A')])
    expect(nomes((await pedir(rota, { empresa_id: 'e-a' })).corpo)).toEqual([id('A')])
  })
})

it('MEI antigo, sem linha em empresas: as automações dele continuam na lista', async () => {
  db.empresas = []
  db.nota_recorrencias = [itens(null, 'antiga').nota_recorrencias]
  expect((await pedir(LISTAR_AUTOMACOES)).corpo.data).toHaveLength(1)
  expect((await pedir(LISTAR_AUTOMACOES, { empresa_id: USER })).corpo.data).toHaveLength(1)
})

it('a busca com texto continua dentro da empresa', async () => {
  const { corpo } = await pedir(BUSCAR_CLIENTES, { q: 'cliente', empresa_id: 'e-a' })
  expect(corpo.clientes.map(c => c.razao_social)).toEqual(['Cliente A'])
})

describe.each(PAGINAS)('tela %s (#372)', (nome, pagina, frase) => {
  const item = (dono: string) => `${ITEM[nome]} ${dono}`

  it('duas ME: mostra o que é da ativa, diz qual é e acompanha a troca', async () => {
    let tela = await abrir(pagina)
    expect(tela).toContain(item('B'))
    expect(tela).not.toContain(item('A'))
    expect(tela).not.toContain(item('C'))
    expect(tela).toContain(`${frase} Exemplo e-b LTDA, CNPJ 11.222.333/0001-81`)

    ativar('e-a')
    tela = await abrir(pagina)
    expect(tela).toContain(item('A'))
    expect(tela).not.toContain(item('B'))
    expect(tela).toContain(`${frase} Exemplo e-a LTDA`)
  })

  it('uma empresa: mostra o que é dela, sem a frase', async () => {
    db.empresas = [empresa('e-a', 'ME')]
    db.user_preferences = []
    const tela = await abrir(pagina)
    expect(tela).toContain(item('A'))
    expect(tela).not.toContain(`${frase} Exemplo`)
  })
})

describe('MEI e ME na mesma conta (#372)', () => {
  beforeEach(() => {
    db.empresas = [empresa(USER, 'MEI'), empresa('e-b', 'ME')]
    db.emissoes_mensais = [uso(USER, 3, 100, { mei_id: USER }), uso('e-b', 4, 100)]
    gravar(USER, 'do MEI')
  })

  it.each(PAGINAS.filter(([n]) => ['clientes', 'links', 'automações', 'início'].includes(n)))(
    'tela %s: cada uma com o que é seu', async (nome, pagina) => {
      ativar(USER)
      let tela = await abrir(pagina)
      expect(tela).toContain(`${ITEM[nome]} do MEI`)
      expect(tela).not.toContain(`${ITEM[nome]} B`)
      ativar('e-b')
      tela = await abrir(pagina)
      expect(tela).toContain(`${ITEM[nome]} B`)
      expect(tela).not.toContain(`${ITEM[nome]} do MEI`)
    })
})

describe('contagens e filtros da lista de clientes (#372)', () => {
  it('o total e as tags são da empresa da lista', async () => {
    const tela = await abrir(ClientesPage)
    expect(tela).toContain('1 cliente ativo')
    expect(tela).not.toContain('tag-A')
  })
})

describe('automação antiga, sem empresa gravada (#372)', () => {
  beforeEach(() => gravar(null, 'antiga'))

  it('aparece em todas as empresas, identificada', async () => {
    for (const id of ['e-a', 'e-b']) {
      ativar(id)
      const tela = await abrir(RecorrenciasPage)
      expect(tela).toContain('Automação antiga')
      // um por layout (celular e computador), e só na antiga
      expect(screen.getAllByText('Da conta toda')).toHaveLength(2)
      expect((await pedir(LISTAR_AUTOMACOES)).corpo.data.map(r => r.nome)).toContain('Automação antiga')
    }
  })

  it('conta com uma empresa: aparece sem a etiqueta', async () => {
    db.empresas = [empresa('e-a', 'ME')]
    expect(await abrir(RecorrenciasPage)).toContain('Automação antiga')
    expect(screen.queryByText('Da conta toda')).toBeNull()
  })
})

describe('início (#372)', () => {
  it('o resumo por status conta só as notas da ativa', async () => {
    db.notas_fiscais.push({ ...itens('e-a', 'A2').notas_fiscais }, { ...itens('e-a', 'A3').notas_fiscais })
    expect(await abrir(HomePage)).toContain('1 rejeitada')
    ativar('e-a')
    expect(await abrir(HomePage)).toContain('3 rejeitadas')
  })
})

it('conta de desenvolvedor continua vendo as chaves de teste', async () => {
  db.empresas = []
  db.api_keys = [{ id: 'k', empresa_id: null, user_id: USER, key_prefix: 'sk_test_', label: 'Chave de teste', created_at: AGORA, revoked_at: null }]
  usuario = { id: USER, user_metadata: { is_dev_account: true } }
  expect(await abrir(ApiKeysPage)).toContain('Chave de teste')
})

describe('chave da conta de desenvolvedor que depois cadastrou empresa (#372)', () => {
  const chaveDev = (id: string, user_id: string, label: string): Linha =>
    ({ id, empresa_id: null, user_id, key_prefix: 'sk_test_', label, created_at: AGORA, revoked_at: null })
  const SELO = 'Conta de desenvolvedor'
  const TELAS: [string, Pagina][] = [['chaves de API', ApiKeysPage], ['minha empresa', ConfiguracoesPage]]

  beforeEach(() => {
    db.api_keys.push(chaveDev('k-dev', USER, 'Chave do sandbox'), chaveDev('k-dev-outra', 'u-2', 'Chave de outra conta'))
    usuario = { id: USER, user_metadata: { is_dev_account: true } }
    // os botões das telas falam com a rota de verdade, sobre o banco falso
    global.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) =>
      REVOGAR_CHAVE(new NextRequest(`http://localhost${url}`, { method: init?.method })))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
  })

  it.each(TELAS)('%s, duas empresas: aparece nas duas, identificada; a da outra empresa não', async (_nome, pagina) => {
    for (const [id, dela, deOutra] of [['e-a', 'Chave A', 'Chave B'], ['e-b', 'Chave B', 'Chave A']]) {
      ativar(id)
      const tela = await abrir(pagina)
      expect(tela).toContain('Chave do sandbox')
      expect(tela).toContain(dela)
      expect(tela).not.toContain(deOutra)
      expect(tela).not.toContain('Chave de outra conta')
      expect(screen.getAllByText(SELO)).toHaveLength(1) // só na de desenvolvedor
    }
  })

  it.each(TELAS)('%s, uma empresa: aparece identificada e dá para revogar', async (nome, pagina) => {
    db.empresas = [empresa('e-a', 'ME')]
    db.user_preferences = []
    db.api_keys = db.api_keys.filter(k => k.id !== 'k-A')
    expect(await abrir(pagina)).toContain('Chave do sandbox')
    expect(screen.getAllByText(SELO)).toHaveLength(1)

    await userEvent.click(screen.getByRole('button', { name: 'Revogar' }))
    if (nome === 'chaves de API') {
      const modal = screen.getByText('Revogar API Key').parentElement!
      await userEvent.click(within(modal).getByRole('button', { name: 'Revogar' }))
    }
    await waitFor(() => expect(db.api_keys.find(k => k.id === 'k-dev')?.revoked_at).toBeTruthy())
    expect(db.api_keys.filter(k => k.revoked_at).map(k => k.id)).toEqual(['k-dev'])
  })

  it('início: conta como chave criada, e a da empresa vem antes quando há as duas', async () => {
    db.api_keys = db.api_keys.filter(k => k.id !== 'k-B').reverse()
    expect(await abrir(HomePage)).toContain('Chave do sandbox')
    ativar('e-a')
    const tela = await abrir(HomePage)
    expect(tela).toContain('Chave A')
    expect(tela).not.toContain('Chave do sandbox')
  })

  it('sem empresa: a lista não precisa do selo', async () => {
    db.empresas = []
    expect(await abrir(ApiKeysPage)).toContain('Chave do sandbox')
    expect(screen.queryByText(SELO)).toBeNull()
  })
})

describe('sino de notificações (#372)', () => {
  const avisos = async () => (await (await AVISOS()).json()).notifications as { id: string; title: string; body: string }[]
  const titulos = async () => (await avisos()).map(a => a.title)

  it('ME com uma empresa: avisa certificado vencendo, limite do plano dela e nota rejeitada', async () => {
    db.empresas = [empresa('e-a', 'ME', { cert_valid_until: emDias(10) })]
    db.emissoes_mensais = [uso('e-a', 85, 100)]
    const lista = await avisos()
    expect(lista.map(a => a.id)).toEqual(['cert_expiring_10', 'plan_80', 'nota_rej_n-A'])
    expect(lista[1].body).toContain('85 de 100')
    expect(lista[2].body).toContain('Tomador A')
  })

  it('duas empresas: segue a ativa, e dispensar o aviso de uma não esconde o da outra', async () => {
    db.empresas = [empresa('e-a', 'ME', { cert_valid_until: emDias(-3) }), empresa('e-b', 'EPP', { cert_valid_until: emDias(-3) })]
    db.emissoes_mensais = [uso('e-a', 100, 100), uso('e-b', 4, 100)]
    ativar('e-a')
    const a = await avisos()
    ativar('e-b')
    const b = await avisos()
    expect(a.map(x => x.title)).toEqual(['Certificado A1 expirado', 'Limite do plano atingido', 'NFS-e rejeitada'])
    expect(b.map(x => x.title)).toEqual(['Certificado A1 expirado', 'NFS-e rejeitada'])
    expect(a.map(x => x.id).filter(id => b.some(x => x.id === id))).toEqual([])
  })

  it('MEI, com ou sem linha em empresas: continua com a validade gravada em meis', async () => {
    db.meis = [{ id: USER, cert_valid_until: emDias(5) }]
    db.emissoes_mensais = [uso(USER, 5, 5, { mei_id: USER })]
    db.notas_fiscais = [{ ...itens(USER, 'do MEI').notas_fiscais, mei_id: USER }]
    const esperado = ['cert_expiring_5', 'plan_100', 'nota_rej_n-do MEI']
    db.empresas = []
    expect((await avisos()).map(a => a.id)).toEqual(esperado)
    db.empresas = [empresa(USER, 'MEI', { cert_valid_until: emDias(300) })]
    expect((await avisos()).map(a => a.id)).toEqual(esperado)
  })

  it('MEI e ME na conta: com a ME ativa, nada do MEI aparece', async () => {
    db.empresas = [empresa(USER, 'MEI'), empresa('e-b', 'ME')]
    db.meis = [{ id: USER, cert_valid_until: emDias(-1) }]
    db.notas_fiscais.push({ ...itens(USER, 'do MEI').notas_fiscais, mei_id: USER })
    expect((await avisos()).map(a => a.id)).toEqual(['nota_rej_n-B'])
  })

  it('consulta do plano falha: não avisa limite, e os outros avisos seguem', async () => {
    db.empresas = [empresa('e-a', 'ME', { cert_valid_until: emDias(10) })]
    foraDoAr = ['emissoes_mensais']
    expect(await titulos()).toEqual(['Certificado vence em 10 dias', 'NFS-e rejeitada'])
  })

  it('sem saber a empresa: não avisa nada', async () => {
    db.user_preferences = []
    expect(await avisos()).toEqual([])
    foraDoAr = ['empresas']
    expect(await avisos()).toEqual([])
  })
})
