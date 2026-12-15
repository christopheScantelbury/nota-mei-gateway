import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, waitFor, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// #339, etapa 1: ações da nota na lista e na página, para MEI e ME.
// As páginas são componentes de servidor: aqui rodam com um banco falso.

const USER = 'usuario-1'
const NOTA = '00000000-0000-4000-8000-000000000001'
type Linha = Record<string, unknown>
let db: Record<string, Linha[]> = {}

function consulta(linhas: Linha[]) {
  let rs = [...linhas]
  const um = async () => ({ data: rs.length === 1 ? rs[0] : null, error: null })
  const q: Record<string, unknown> = {
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    single: um,
    maybeSingle: um,
    then: (ok: (r: unknown) => unknown) => Promise.resolve({ data: rs, count: rs.length, error: null }).then(ok),
  }
  for (const m of ['select', 'order', 'range', 'returns', 'or', 'in']) q[m] = () => q
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: USER } } }) },
    from: (tabela: string) => consulta(db[tabela] ?? []),
  }),
}))

const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/notas',
  redirect: (para: string) => { throw new Error(`redirect ${para}`) },
  notFound: () => { throw new Error('notFound') },
}))

const aviso = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast: aviso }))

import NotaDetailPage from './[id]/page'
import NotasPage from './page'

const haDias = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()

function montarBanco(
  tipo: 'MEI' | 'ME',
  { empresaId = tipo === 'MEI' ? USER : 'empresa-me', ...nota }: Linha & { empresaId?: string } = {},
) {
  db = {
    empresas: [{ id: empresaId, user_id: USER, tipo, razao_social: 'Prestador (exemplo)' }],
    notas_fiscais: [{
      id: NOTA, empresa_id: empresaId, mei_id: null, numero_rps: 12, status: 'AUTORIZADA',
      numero_nfse: '1'.repeat(50), tomador_nome: 'Tomador (exemplo)', tomador_doc: null, valor_servico: 100,
      competencia: '2026-12', regime_tributario: tipo === 'MEI' ? 'SIMPLES_MEI' : 'LUCRO_PRESUMIDO',
      iss_retido: false, emitida_em: haDias(2), created_at: haDias(2), updated_at: haDias(2),
      cancelada_em: null, webhook_url: null, erro_codigo: null, erro_descricao: null,
      ...nota,
    }],
  }
}

const abrirNota = async (acao?: string) =>
  render(await NotaDetailPage({ params: Promise.resolve({ id: NOTA }), searchParams: Promise.resolve({ acao }) }))
const abrirLista = async () => render(await NotasPage({ searchParams: Promise.resolve({}) }))

const api = vi.fn()
const json = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status })

beforeEach(() => {
  refresh.mockReset()
  Object.values(aviso).forEach(f => f.mockReset())
  api.mockReset()
  vi.stubGlobal('fetch', api)
  window.scrollTo = vi.fn() as never
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const CONTAS = [
  ['MEI', 'MEI', {}],
  ['ME cadastrada como ME', 'ME', {}],
  ['ME que migrou de MEI', 'ME', { empresaId: USER }],
] as const

describe.each(CONTAS)('Cancelar na página da nota — %s (#339)', (_nome, tipo, extra) => {
  beforeEach(() => montarBanco(tipo, extra))

  const botoes = () => screen.getAllByRole('button', { name: /^cancelar( nota)?$/i })

  async function confirmar(motivo?: string) {
    const user = userEvent.setup()
    await user.click(botoes()[0])
    if (motivo) await user.click(screen.getByRole('radio', { name: motivo }))
    await user.click(screen.getByRole('button', { name: /confirmar cancelamento/i }))
  }

  it('mostra um só botão de cancelar', async () => {
    await abrirNota()
    expect(botoes()).toHaveLength(1)
  })

  it('sucesso: vai pela rota do painel, com o motivo, e só então confirma', async () => {
    let responder: (r: Response) => void = () => {}
    api.mockReturnValue(new Promise<Response>(r => { responder = r }))
    await abrirNota()
    await confirmar('Duplicidade de nota')

    expect(api).toHaveBeenCalledTimes(1)
    const [url, init] = api.mock.calls[0]
    expect(url).toBe(`/api/notas/${NOTA}/cancelar`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ motivo: 3 })
    // ainda sem resposta da Receita: nada de "cancelada"
    expect(aviso.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()

    responder(json(200, { ok: true }))
    await waitFor(() => expect(aviso.success).toHaveBeenCalledTimes(1))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: /confirmar cancelamento/i })).toBeNull()
  })

  it.each([
    ['401', () => Promise.resolve(json(401, { message: 'Sua sessão expirou.' })), /sua sessão expirou/i],
    ['erro da Receita', () => Promise.resolve(json(422, { message: 'E0000: evento recusado' })), /E0000: evento recusado/],
    ['falha de rede', () => Promise.reject(new TypeError('Failed to fetch')), /não conseguimos confirmar/i],
  ])('%s: o erro fica na janela, sem confirmar, e dá para tentar de novo', async (_caso, resposta, texto) => {
    api.mockImplementation(resposta)
    await abrirNota()
    await confirmar()
    expect(await screen.findByText(texto)).toBeTruthy()
    expect(aviso.error).toHaveBeenCalledTimes(1)
    expect(aviso.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: /confirmar cancelamento/i }) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('Substituir fora do painel (#339)', () => {
  it.each(CONTAS)('%s: a página não oferece nem promete substituição', async (_nome, tipo, extra) => {
    montarBanco(tipo, extra)
    const { container } = await abrirNota()
    expect(screen.queryByRole('button', { name: /substituir/i })).toBeNull()
    expect(container.textContent).not.toMatch(/subst/i)
  })

  it('ME: no lugar, orienta cancelar e depois "Emitir outra igual"', async () => {
    montarBanco('ME')
    await abrirNota()
    expect(screen.getByText(/precisa corrigir esta nota/i).closest('div')!.textContent)
      .toMatch(/cancele.*depois.*emitir outra igual/i)
  })

  it.each(CONTAS)('%s: link antigo ?acao=substituir avisa que não existe e ensina a corrigir', async (_nome, tipo, extra) => {
    montarBanco(tipo, extra)
    await abrirNota('substituir')
    const quadro = screen.getByRole('status')
    expect(quadro.textContent).toMatch(/não está disponível/i)
    expect(quadro.textContent).toMatch(/cancele.*emitir outra igual/i)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText(/corrigir e substituir/i)).toBeNull()
  })

  // O aviso segue a mesma regra do botão: 90 dias, 365 para órgão público, MEI sem prazo na tela.
  const ORGAO = { tomador_tipo: 'ORGAO_PUBLICO' }
  it.each([
    ['ME no dia 89', 'ME', { emitida_em: haDias(89) }, true],
    ['ME no dia 91', 'ME', { emitida_em: haDias(91) }, false],
    ['ME que migrou de MEI, no dia 91', 'ME', { empresaId: USER, emitida_em: haDias(91) }, false],
    ['ME para órgão público no dia 91', 'ME', { ...ORGAO, emitida_em: haDias(91) }, true],
    ['ME para órgão público no dia 364', 'ME', { ...ORGAO, emitida_em: haDias(364) }, true],
    ['ME para órgão público no dia 366', 'ME', { ...ORGAO, emitida_em: haDias(366) }, false],
    ['MEI no dia 400', 'MEI', { emitida_em: haDias(400) }, true],
  ] as const)('link antigo, %s: só manda cancelar se a página oferece', async (_caso, tipo, nota, oferece) => {
    montarBanco(tipo, nota)
    await abrirNota('substituir')
    const botao = screen.getByRole('button', { name: /^cancelar( nota)?$/i }) as HTMLButtonElement
    expect(!botao.disabled).toBe(oferece)

    const quadro = screen.getByRole('status')
    expect(quadro.textContent).toMatch(/nada foi alterado: esta nota continua valendo/i)
    if (oferece) {
      expect(quadro.textContent).toMatch(/cancele a nota nesta página.*emitir outra igual/i)
      expect(quadro.textContent).not.toMatch(/prazo/i)
    } else {
      expect(quadro.textContent).toMatch(/o prazo para cancelar pelo painel terminou/i)
      expect(quadro.textContent).not.toMatch(/cancele|emitir|prefeitura/i)
      expect(within(quadro).queryByRole('link')).toBeNull()
    }
  })

  it('link antigo em nota de ME sem data de emissão: nem manda cancelar nem fala em prazo', async () => {
    montarBanco('ME', { emitida_em: null })
    await abrirNota('substituir')
    expect(screen.queryByRole('button', { name: /^cancelar( nota)?$/i })).toBeNull()
    const quadro = screen.getByRole('status')
    expect(quadro.textContent).toMatch(/nada foi alterado: esta nota continua valendo/i)
    expect(quadro.textContent).not.toMatch(/cancele|prazo/i)
  })

  it('link antigo em nota já cancelada: manda direto para "Emitir outra igual"', async () => {
    montarBanco('ME', { status: 'CANCELADA', cancelada_em: haDias(1) })
    await abrirNota('substituir')
    const quadro = screen.getByRole('status')
    expect(quadro.textContent).toMatch(/já está cancelada/i)
    expect(within(quadro).getByRole('link', { name: /emitir outra igual/i }).getAttribute('href'))
      .toBe(`/notas/nova?de=${NOTA}`)
  })

  it('link ?acao=cancelar continua abrindo a confirmação, mas não fora do prazo', async () => {
    montarBanco('ME')
    await abrirNota('cancelar')
    expect(screen.getByRole('button', { name: /confirmar cancelamento/i })).toBeTruthy()
    cleanup()
    montarBanco('ME', { emitida_em: haDias(120) })
    await abrirNota('cancelar')
    expect(screen.queryByRole('button', { name: /confirmar cancelamento/i })).toBeNull()
  })
})

describe('Menu ⋯ da lista (#339)', () => {
  it.each(CONTAS.slice(1))('%s: sem Substituir e com o PDF pela rota do painel', async (_nome, tipo, extra) => {
    montarBanco(tipo, extra)
    const { container } = await abrirLista()
    expect(container.textContent).not.toMatch(/subst/i)
    // a lista desenha o cartão do celular e a tabela: um menu em cada
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Ações da nota' })[0])
    expect(screen.queryByRole('link', { name: /substituir/i })).toBeNull()
    expect(screen.getByRole('link', { name: 'Cancelar' }).getAttribute('href')).toBe(`/notas/${NOTA}?acao=cancelar`)
    expect(screen.getByRole('link', { name: 'Baixar PDF' }).getAttribute('href')).toBe(`/api/notas/${NOTA}/pdf`)
  })

  it('MEI: a lista não promete substituição', async () => {
    montarBanco('MEI')
    const { container } = await abrirLista()
    expect(container.textContent).not.toMatch(/subst/i)
  })

  it.each(CONTAS)('%s: o PDF da página da nota também vai pela rota do painel', async (_nome, tipo, extra) => {
    montarBanco(tipo, extra)
    await abrirNota()
    expect(screen.getByRole('link', { name: /PDF/ }).getAttribute('href')).toBe(`/api/notas/${NOTA}/pdf`)
  })
})
