import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

// #347 — a lista é da empresa ativa, e a tela diz qual é. Dados fictícios.
type Linha = Record<string, unknown>
const USER = 'u-1'
let db: Record<string, Linha[]> = {}
let erroNaLista = false
const exportadas = vi.hoisted(() => vi.fn())

// Banco falso com filtro, ordem e página, e a regra de acesso da conta.
function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  let erro: { code?: string; message: string } | null =
    tabela === 'empresas' && erroNaLista ? { message: 'falha' } : null
  let total = 0
  if (tabela === 'notas_fiscais') {
    const daConta = (db.empresas ?? []).filter(e => e.user_id === USER).map(e => e.id)
    rs = rs.filter(n => daConta.includes(n.empresa_id))
  }
  const q = {
    select: () => q,
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    or: (filtro: string) => {
      const termo = /tomador_nome\.ilike\.%(.*?)%/.exec(filtro)![1].toLowerCase()
      rs = rs.filter(l => String(l.tomador_nome).toLowerCase().includes(termo))
      return q
    },
    order: () => q,
    range: (de: number, ate: number) => {
      total = rs.length
      if (de > total) erro = { code: 'PGRST103', message: 'Requested range not satisfiable' }
      rs = rs.slice(de, ate + 1)
      return q
    },
    returns: () => q,
    maybeSingle: async () => ({ data: rs[0] ?? null, error: null }),
    single: async () => ({ data: rs[0] ?? null, error: null }),
    then: (ok: (r: unknown) => unknown) => Promise.resolve(
      erro ? { data: null, count: null, error: erro } : { data: rs, count: total || rs.length, error: null },
    ).then(ok),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: USER } } }) },
    from: consulta,
  }),
}))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`redirect ${url}`) },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/notas',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/dashboard/ExportCSVButton', () => ({
  default: ({ notas }: { notas: { id: string }[] }) => { exportadas(notas.map(n => n.id)); return null },
}))
vi.mock('./components/NotaActionsMenu', () => ({ NotaActionsMenu: () => null }))

import NotasPage from './page'

const MEI = { id: USER, user_id: USER, tipo: 'MEI', razao_social: 'Exemplo MEI', cnpj: '11222333000181' }
const ME_A = { id: 'e-a', user_id: USER, tipo: 'ME', razao_social: 'Exemplo A LTDA', cnpj: '11444777000161' }
const ME_B = { id: 'e-b', user_id: USER, tipo: 'ME', razao_social: 'Exemplo B LTDA', cnpj: '11222333000181' }
const DE_OUTRA_CONTA = { id: 'e-x', user_id: 'u-2', tipo: 'ME', razao_social: 'Outra conta', cnpj: '11444777000161' }

const nota = (id: string, empresa_id: string, extra: Linha = {}): Linha => ({
  id, empresa_id, numero_rps: 1, status: 'AUTORIZADA', tomador_nome: `Tomador ${id}`, tomador_doc: null,
  valor_servico: 10, competencia: '2026-12', created_at: '2026-12-01T12:00:00Z', ...extra,
})

async function abrir(searchParams: Record<string, string> = {}) {
  return render(await NotasPage({ searchParams: Promise.resolve(searchParams) }))
}
const naTela = () => exportadas.mock.calls.at(-1)![0]

beforeEach(() => {
  exportadas.mockClear()
  erroNaLista = false
  db = { empresas: [], user_preferences: [], notas_fiscais: [] }
})

const ativar = (empresa_id: string) => { db.user_preferences = [{ user_id: USER, empresa_id }] }

describe('lista de notas — empresa ativa (#347)', () => {
  it('MEI e ME: mostra as notas da ME quando ela é a ativa, e diz o nome e o CNPJ', async () => {
    db.empresas = [MEI, ME_A]
    db.notas_fiscais = [nota('n-mei', USER), nota('n-me', 'e-a')]
    ativar('e-a')
    await abrir()
    expect(naTela()).toEqual(['n-me'])
    expect(screen.getByText('1 nota encontrada')).toBeTruthy()
    expect(screen.getByText('Exemplo A LTDA').parentElement?.textContent)
      .toBe('Notas de Exemplo A LTDA, CNPJ 11.444.777/0001-61')
  })

  it('MEI e ME: mostra só as do MEI quando ele é o ativo', async () => {
    db.empresas = [MEI, ME_A]
    db.notas_fiscais = [nota('n-mei', USER), nota('n-me', 'e-a')]
    ativar(USER)
    await abrir()
    expect(naTela()).toEqual(['n-mei'])
    expect(screen.getByText('Exemplo MEI')).toBeTruthy()
  })

  it('duas ME: não mistura; trocar a empresa em outra aba troca a lista e o nome juntos', async () => {
    db.empresas = [ME_A, ME_B]
    db.notas_fiscais = [nota('n-a', 'e-a'), nota('n-b', 'e-b')]
    ativar('e-a')
    const { unmount } = await abrir()
    expect(naTela()).toEqual(['n-a'])
    unmount()
    ativar('e-b')
    await abrir()
    expect(naTela()).toEqual(['n-b'])
    expect(screen.getByText('Exemplo B LTDA')).toBeTruthy()
    expect(screen.queryByText('Exemplo A LTDA')).toBeNull()
  })

  it('filtro, busca, total, exportação e página contam só a empresa ativa', async () => {
    db.empresas = [ME_A, ME_B]
    db.notas_fiscais = [
      ...Array.from({ length: 21 }, (_, i) => nota(`a-${i}`, 'e-a')),
      ...Array.from({ length: 30 }, (_, i) => nota(`b-${i}`, 'e-b')),
      nota('a-rejeitada', 'e-a', { status: 'REJEITADA', tomador_nome: 'Padaria Exemplo' }),
      nota('b-rejeitada', 'e-b', { status: 'REJEITADA', tomador_nome: 'Padaria Exemplo' }),
    ]
    ativar('e-a')

    const pagina2 = await abrir({ page: '2' })
    expect(screen.getByText('22 notas encontradas')).toBeTruthy()
    expect(screen.getByText('Página 2 de 2')).toBeTruthy()
    expect(naTela()).toHaveLength(2)
    pagina2.unmount()

    const filtro = await abrir({ status: 'REJEITADA' })
    expect(naTela()).toEqual(['a-rejeitada'])
    filtro.unmount()

    await abrir({ q: 'padaria' })
    expect(naTela()).toEqual(['a-rejeitada'])
  })

  it('página que a empresa ativa não tem: volta para a primeira, com os filtros', async () => {
    db.empresas = [ME_A, ME_B]
    db.notas_fiscais = [nota('n-a', 'e-a')]
    ativar('e-a')
    await expect(abrir({ page: '3', status: 'AUTORIZADA' })).rejects.toThrow('redirect /notas?status=AUTORIZADA')

    db.notas_fiscais = Array.from({ length: 20 }, (_, i) => nota(`a-${i}`, 'e-a'))
    await expect(abrir({ page: '2' })).rejects.toThrow('redirect /notas')
  })

  it('várias empresas sem escolha feita: pede a escolha', async () => {
    db.empresas = [ME_A, ME_B]
    await expect(abrir()).rejects.toThrow('redirect /seletor-empresa')
  })

  it('lista de empresas fora do ar: avisa, sem mostrar notas misturadas', async () => {
    erroNaLista = true
    await expect(abrir()).rejects.toThrow(/Não foi possível conferir a empresa/)
  })

  it('notas de outra conta não aparecem', async () => {
    db.empresas = [ME_A, ME_B, DE_OUTRA_CONTA]
    db.notas_fiscais = [nota('n-a', 'e-a'), nota('n-x', 'e-x')]
    ativar('e-x')
    await expect(abrir()).rejects.toThrow('redirect /seletor-empresa')
  })
})

describe('lista de notas — contas que continuam iguais (#347)', () => {
  it('uma ME com id próprio: mostra as notas dela, sem a linha da empresa', async () => {
    db.empresas = [ME_A]
    db.notas_fiscais = [nota('n-a', 'e-a')]
    await abrir()
    expect(naTela()).toEqual(['n-a'])
    expect(screen.queryByText(/^Notas de/)).toBeNull()
  })

  it('MEI antigo, sem linha em empresas: abre sem erro e sem pedir escolha', async () => {
    await abrir()
    expect(naTela()).toEqual([])
    expect(screen.getByText('Nenhuma nota emitida')).toBeTruthy()
  })
})
