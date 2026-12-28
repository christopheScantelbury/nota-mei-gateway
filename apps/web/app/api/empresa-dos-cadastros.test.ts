// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// #347, #372 — cliente, link, automação e chave de API são criados na empresa que a
// tela mostrou.
// Dados fictícios.
const USER = '00000000-0000-4000-8000-00000000000a'
const EMP_A = '00000000-0000-4000-8000-0000000000a1'
const EMP_B = '00000000-0000-4000-8000-0000000000b1'
const EMP_DE_OUTRA_CONTA = '00000000-0000-4000-8000-0000000000c1'

type Linha = Record<string, unknown>
let db: Record<string, Linha[]> = {}
let gravados: { tabela: string; linha: Linha }[] = []
let erroNaLista = false
let dados: Linha = {}

function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  const falha = () => (tabela === 'empresas' && erroNaLista ? { message: 'falha' } : null)
  const q = {
    select: () => q,
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    order: () => q,
    limit: () => q,
    returns: () => q,
    update: (linha: Linha) => {
      gravados.push({ tabela, linha })
      return q
    },
    insert: (linha: Linha) => {
      gravados.push({ tabela, linha })
      rs = [{ id: `${tabela}-1`, ...linha }]
      return q
    },
    maybeSingle: async () => ({ data: rs[0] ?? null, error: null }),
    single: async () => ({ data: rs[0] ?? null, error: null }),
    then: (ok: (r: { data: Linha[] | null; error: unknown }) => unknown) =>
      Promise.resolve({ data: falha() ? null : rs, error: falha() }).then(ok),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: USER, user_metadata: dados } } } }) },
    from: consulta,
  }),
}))

import { POST as CRIAR_CLIENTE } from './clientes/route'
import { POST as CRIAR_LINK } from './emissao-links/route'
import { POST as CRIAR_AUTOMACAO } from './recorrencias/route'
import { POST as CRIAR_CHAVE } from './keys/route'
import { PATCH as EDITAR_CLIENTE } from './clientes/[id]/route'

const SERVICO = { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 100 }
const TOMADOR = { tipo: 'PJ', documento: '11222333000181', razao_social: 'Cliente Exemplo' }

const CADASTROS = [
  { nome: 'cliente', tabela: 'clientes', rota: CRIAR_CLIENTE, body: TOMADOR },
  { nome: 'link', tabela: 'emissao_links', rota: CRIAR_LINK, body: { nome: 'Atalho', template_id: 't-1' } },
  {
    nome: 'automação', tabela: 'nota_recorrencias', rota: CRIAR_AUTOMACAO,
    body: { nome: 'Mensal', dia_vencimento: 5, proxima_emissao: '2027-01-05', servico: SERVICO, tomador: TOMADOR },
  },
  { nome: 'chave de API', tabela: 'api_keys', rota: CRIAR_CHAVE, body: { label: 'ERP' }, semEmpresa: [404, 'NOT_FOUND'] },
]

const criar = (rota: typeof CRIAR_CLIENTE, body: Linha) =>
  rota(new NextRequest('http://localhost/api/x', { method: 'POST', body: JSON.stringify(body) }))

function contaCom(...ids: string[]) {
  db.empresas = ids.map(id => ({ id, user_id: USER }))
}

beforeEach(() => {
  gravados = []
  erroNaLista = false
  dados = {}
  db = {
    nota_templates: [{ id: 't-1', nome: 'Modelo', servico: SERVICO, tomador: TOMADOR }],
    nota_recorrencias: [],
    user_preferences: [{ user_id: USER, empresa_id: EMP_A }],
  }
})

describe.each(CADASTROS)('criar $nome — empresa da tela (#347)', ({ tabela, rota, body, semEmpresa = [400, 'NO_EMPRESA'] }) => {
  it('duas abas: grava na empresa que a tela mostrou, mesmo com outra ativa', async () => {
    contaCom(EMP_A, EMP_B)
    const res = await criar(rota, { ...body, empresa_id: EMP_B })
    expect(res.status).toBe(201)
    expect(gravados.map(g => g.linha.empresa_id)).toEqual(gravados.map(() => EMP_B))
    expect(gravados.at(-1)?.tabela).toBe(tabela)
  })

  it('várias empresas e pedido sem a empresa: recusa e não grava', async () => {
    contaCom(EMP_A, EMP_B)
    const res = await criar(rota, body)
    expect(res.status).toBe(409)
    const d = await res.json()
    expect(d.error).toBe('EMPRESA_NAO_INFORMADA')
    expect(d.message).toMatch(/Recarregue a página/)
    expect(gravados).toHaveLength(0)
  })

  it('várias empresas e uma que não é da conta: recusa e não grava', async () => {
    contaCom(EMP_A, EMP_B)
    const res = await criar(rota, { ...body, empresa_id: EMP_DE_OUTRA_CONTA })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('EMPRESA_NAO_AUTORIZADA')
    expect(gravados).toHaveLength(0)
  })

  it('uma empresa: grava nela, com ou sem a empresa no pedido', async () => {
    contaCom(EMP_A)
    expect((await criar(rota, body)).status).toBe(201)
    expect((await criar(rota, { ...body, empresa_id: EMP_A })).status).toBe(201)
    expect(gravados.map(g => g.linha.empresa_id)).toEqual(gravados.map(() => EMP_A))
  })

  it('uma empresa e outra no pedido: recusa e não grava', async () => {
    contaCom(EMP_A)
    const res = await criar(rota, { ...body, empresa_id: EMP_DE_OUTRA_CONTA })
    expect(res.status).toBe(409)
    expect(gravados).toHaveLength(0)
  })

  it('MEI antigo, sem linha em empresas: continua com a mesma resposta', async () => {
    contaCom()
    const res = await criar(rota, body)
    expect([res.status, (await res.json()).error]).toEqual(semEmpresa)
    expect(gravados).toHaveLength(0)
  })

  it('lista de empresas fora do ar: pede para tentar de novo e não grava', async () => {
    erroNaLista = true
    const res = await criar(rota, { ...body, empresa_id: EMP_A })
    expect(res.status).toBe(503)
    expect(gravados).toHaveLength(0)
  })
})

describe('chave de API (#372)', () => {
  it('conta de desenvolvedor, sem empresa: só chave de teste, no nome do usuário', async () => {
    contaCom()
    dados = { is_dev_account: true }
    const res = await criar(CRIAR_CHAVE, { label: 'Teste', env: 'live' })
    expect(res.status).toBe(201)
    expect((await res.json()).key).toMatch(/^sk_test_/)
    expect(gravados[0].linha).toMatchObject({ user_id: USER, empresa_id: null, key_prefix: 'sk_test_' })
  })
})

describe('o cadastro de cliente grava só os campos dele (#372)', () => {
  const DE_FORA = {
    id: 'outro', empresa_id: EMP_B, total_emitido_brl: 999, total_notas: 99, ativo: false, arquivado_em: '2026-01-01',
    ultima_emissao_em: '2026-01-01', created_at: '2020-01-01', campo_que_nao_existe: 1,
  }
  beforeEach(() => contaCom(EMP_A, EMP_B))

  it('criar: a empresa é a que o servidor conferiu, e o resto fica de fora', async () => {
    expect((await criar(CRIAR_CLIENTE, { ...TOMADOR, tags: [' vip '], ...DE_FORA })).status).toBe(201)
    expect(gravados[0].linha).toEqual({ ...TOMADOR, tags: ['vip'], empresa_id: EMP_B })
  })

  const editar = (body: Linha) => {
    db.clientes = [{ id: 'c-1', empresa_id: EMP_A }]
    return EDITAR_CLIENTE(
      new NextRequest('http://localhost/api/clientes/c-1', { method: 'PATCH', body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: 'c-1' }) },
    )
  }

  it('editar: grava o campo do cadastro e deixa o resto de fora', async () => {
    expect((await editar({ telefone: ' 11999990000 ', email: '', ...DE_FORA })).status).toBe(200)
    expect(gravados[0].linha).toEqual({ telefone: '11999990000', email: null })
  })

  it('editar só com campos de fora: recusa e não grava', async () => {
    expect((await editar(DE_FORA)).status).toBe(422)
    expect(gravados).toHaveLength(0)
  })
})

describe('link criado a partir de uma automação (#347)', () => {
  const pedir = () => criar(CRIAR_LINK, { nome: 'Atalho', recorrencia_id: 'r-1', empresa_id: EMP_A })
  const automacao = (empresa_id: string | null) => {
    db.nota_recorrencias = [{ id: 'r-1', nome: 'Mensal', servico: SERVICO, tomador: TOMADOR, empresa_id }]
  }

  beforeEach(() => contaCom(EMP_A, EMP_B))

  it('automação da mesma empresa: cria', async () => {
    automacao(EMP_A)
    expect((await pedir()).status).toBe(201)
  })

  it('automação antiga, sem empresa gravada: cria na empresa da tela', async () => {
    automacao(null)
    expect((await pedir()).status).toBe(201)
    expect(gravados.map(g => g.linha.empresa_id)).toEqual(gravados.map(() => EMP_A))
    expect(gravados.at(-1)?.tabela).toBe('emissao_links')
  })

  it('automação de outra empresa da conta: recusa e não grava', async () => {
    automacao(EMP_B)
    const res = await pedir()
    expect(res.status).toBe(422)
    expect((await res.json()).error).toBe('AUTOMACAO_DE_OUTRA_EMPRESA')
    expect(gravados).toHaveLength(0)
  })
})
