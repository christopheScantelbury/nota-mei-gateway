import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, fireEvent, cleanup } from '@testing-library/react'

// #384 — a lista mostra as empresas de cada conta e a troca é da empresa escolhida.
// Dados fictícios, banco simulado.
const CONTA_VARIAS = 'conta-varias'
const CONTA_ANTIGA = 'conta-antiga'

type Linha = Record<string, unknown>
let db: Record<string, Linha[]> = {}
let foraDoAr: string | null = null
const contas = [CONTA_VARIAS, CONTA_ANTIGA, 'conta-vazia'].map(id => ({
  id, email: `${id}@exemplo.test`, created_at: '2026-01-02T12:00:00Z', app_metadata: {},
}))

function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  const q = {
    select: () => q,
    order: () => q,
    returns: () => q,
    eq: (c: string, v: unknown) => { rs = rs.filter(l => l[c] === v); return q },
    then: (ok: (r: unknown) => unknown) => Promise.resolve(
      foraDoAr === tabela ? { data: null, error: { code: '57014', message: 'detalhe' } } : { data: rs, error: null },
    ).then(ok),
  }
  return q
}
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: consulta,
    auth: { admin: { listUsers: async () => ({ data: { users: contas }, error: null }) } },
  }),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

import AdminUsuariosPage from './page'

const plano = (id: string, nome: string, tipo_empresa: string | null, emissoes_limite: number, ativo = true) =>
  ({ id, nome, tipo_empresa, emissoes_limite, ativo })
const pedidos = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()

beforeEach(() => {
  const trialMe = plano('p-trial-me', 'Trial ME', 'ME', 5)
  const meiPlus = plano('p-mei', 'MEI Plus', 'MEI', 50)
  const competencia = new Date().toISOString().slice(0, 7)
  db = {
    planos: [trialMe, meiPlus, plano('p-antigo', 'Starter', null, 25), plano('p-me', 'ME Pro', 'ME', 100),
      plano('p-epp', 'Trial EPP', 'EPP', 5), plano('p-velho', 'ME Velho', 'ME', 9, false)],
    empresas: [
      { id: 'emp-mei', user_id: CONTA_VARIAS, tipo: 'MEI', razao_social: 'Mei Fictício', cnpj: '1', trial_me: true },
      { id: 'emp-epp', user_id: CONTA_VARIAS, tipo: 'EPP', razao_social: 'Epp Fictícia', cnpj: '2', trial_me: true },
      { id: CONTA_ANTIGA, user_id: null, tipo: 'MEI', razao_social: 'Antigo Fictício', cnpj: '3', trial_me: false },
    ],
    meis: [],
    emissoes_mensais: [
      { empresa_id: 'emp-mei', competencia, total_emitidas: 12, planos: meiPlus },
      { empresa_id: 'emp-epp', competencia, total_emitidas: 3, planos: trialMe },
      { empresa_id: CONTA_ANTIGA, competencia: '2020-01', total_emitidas: 9, planos: meiPlus },
    ],
  }
  foraDoAr = null
  refresh.mockClear()
  pedidos.mockReset()
  pedidos.mockResolvedValue(Response.json({ plano: 'ME Pro', vale_agora: true }))
  vi.stubGlobal('fetch', pedidos)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const abrirTela = async () => render(await AdminUsuariosPage())
const linhaDe = (nome: string) => screen.getByText(nome).closest('tr')!
async function abrirTroca(nome: string) {
  await abrirTela()
  fireEvent.click(screen.getByRole('button', { name: `Alterar plano de ${nome}` }))
  return within(screen.getByRole('dialog'))
}

describe('lista de usuários (#384)', () => {
  it('uma linha por empresa, com tipo, plano e uso dela', async () => {
    await abrirTela()
    expect(linhaDe('Mei Fictício').textContent).toContain('MEI Plus12/50')
    expect(linhaDe('Epp Fictícia').textContent).toContain('EPPTrial ME3/5')
    expect(linhaDe('Antigo Fictício').textContent).toContain('Sem plano')
    expect(screen.getByText(/3 usuários/)).toBeTruthy()
  })

  it('conta sem empresa aparece, sem o botão', async () => {
    await abrirTela()
    const linha = within(linhaDe('conta-vazia@exemplo.test'))
    expect(linha.getByText('Sem empresa cadastrada')).toBeTruthy()
    expect(linha.queryByRole('button')).toBeNull()
  })

  it('falha ao ler não passa por "Sem plano"', async () => {
    foraDoAr = 'emissoes_mensais'
    await abrirTela()
    expect(screen.getByRole('alert').textContent).toContain('lista pode estar incompleta')
    expect(screen.queryByText('Sem plano')).toBeNull()
  })
})

describe('trocar o plano (#384)', () => {
  it.each([
    ['Mei Fictício', ['MEI Plus', 'Starter']],
    ['Antigo Fictício', ['MEI Plus', 'Starter']],
    ['Epp Fictícia', ['ME Pro', 'Trial EPP', 'Trial ME']],
  ])('%s: só os planos ativos do tipo dela', async (nome, esperados) => {
    const d = await abrirTroca(nome)
    const nomes = d.getAllByRole('radio').map(r => r.parentElement!.querySelector('.font-medium')!.textContent)
    expect(nomes.sort()).toEqual(esperados)
  })

  it('manda a empresa e o plano escolhidos, confirma e atualiza a lista', async () => {
    const d = await abrirTroca('Epp Fictícia')
    expect(d.queryByText(/emite sem limite/)).toBeNull()
    fireEvent.click(d.getByLabelText(/ME Pro/))
    expect(d.getByText(/emite sem limite\. Com este plano ela passa a ter 100 notas/)).toBeTruthy()
    fireEvent.click(d.getByRole('button', { name: 'Salvar' }))
    expect((await d.findByRole('status')).textContent).toBe('Plano ME Pro gravado. Já vale para a próxima nota.')
    const [url, init] = pedidos.mock.calls[0]
    expect(url).toBe(`/api/admin/usuarios/${CONTA_VARIAS}/plano`)
    expect(JSON.parse(String(init.body))).toEqual({ empresa_id: 'emp-epp', plano_id: 'p-me' })
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('avisa quando o plano novo pode demorar a valer', async () => {
    pedidos.mockResolvedValue(Response.json({ plano: 'MEI Plus', vale_agora: false }))
    const d = await abrirTroca('Mei Fictício')
    fireEvent.click(d.getByRole('button', { name: 'Salvar' }))
    expect((await d.findByRole('status')).textContent).toMatch(/Plano MEI Plus gravado.*até 5 minutos/)
  })

  it('dá para salvar o mesmo plano, que libera quem teve a assinatura encerrada', async () => {
    const d = await abrirTroca('Mei Fictício')
    fireEvent.click(d.getByRole('button', { name: 'Salvar' }))
    await d.findByRole('status')
    expect(JSON.parse(String(pedidos.mock.calls[0][1].body))).toEqual({ empresa_id: 'emp-mei', plano_id: 'p-mei' })
  })

  it('sem plano escolhido, não salva', async () => {
    const d = await abrirTroca('Antigo Fictício')
    expect(d.getByRole('button', { name: 'Salvar' })).toHaveProperty('disabled', true)
  })

  it.each([
    ['a recusa do servidor', () => Promise.resolve(Response.json({ error: 'ASSINATURA_EM_ABERTO', message: 'Esta empresa tem uma assinatura ativa.' }, { status: 409 })), 'Esta empresa tem uma assinatura ativa.'],
    ['resposta que não é JSON', () => Promise.resolve(new Response('<html>', { status: 504 })), 'confira o plano atual'],
    ['queda de conexão', () => Promise.reject(new TypeError('Failed to fetch')), 'confira o plano atual'],
  ])('mostra %s', async (_caso, resposta, texto) => {
    pedidos.mockImplementation(resposta)
    const d = await abrirTroca('Mei Fictício')
    fireEvent.click(d.getByRole('button', { name: 'Salvar' }))
    expect((await d.findByRole('alert')).textContent).toContain(texto)
    expect(refresh).not.toHaveBeenCalled()
  })
})
