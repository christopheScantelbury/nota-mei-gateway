import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// #341 — a tela diz por qual empresa a nota vai sair e manda essa empresa.
// Arquivo à parte do page.test.tsx, que a PR #338 também muda.
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('de=nota-anterior'),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/notas/nova',
}))
const erros = vi.hoisted(() => vi.fn())
vi.mock('@/lib/notify', () => ({ notify: { error: erros, success: vi.fn() } }))

import NovaNota from './page'

const EMPRESA = {
  id: '00000000-0000-4000-8000-0000000000b1', tipo: 'MEI', regime_tributario: 'SIMPLES_MEI', plano: 'Pro',
  cnpj: '11222333000181', razao_social: 'Empresa B (exemplo)',
}
const RASCUNHO = {
  servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 100, aliquota_iss: null },
  tomador: { tipo: 'PJ', documento: '11444777000161', razao_social: 'Cliente Exemplo', email: 'cliente@exemplo.com', municipio_ibge: '3550308' },
  competencia: '2026-12', iss_retido: null, completo: true,
}

const enviados: Record<string, unknown>[] = []
let empresaMe: () => Response
let emissao: () => Response

beforeEach(() => {
  enviados.length = 0
  erros.mockClear()
  empresaMe = () => Response.json(EMPRESA)
  emissao = () => Response.json({ nota_id: 'n-1', status: 'PROCESSANDO' }, { status: 202 })
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/nfse' && init?.method === 'POST') {
      enviados.push(JSON.parse(String(init.body)))
      return emissao()
    }
    if (url === '/api/empresa/me') return empresaMe()
    if (url.endsWith('/rascunho')) return Response.json(RASCUNHO)
    return Response.json({}, { status: 404 })
  }) as unknown as typeof fetch
})

async function emitir() {
  await screen.findByDisplayValue('Suporte mensal')
  await userEvent.click(screen.getByRole('button', { name: 'Emitir nota' }))
  await waitFor(() => expect(enviados).toHaveLength(1))
}

describe('empresa da nota', () => {
  it('mostra nome e CNPJ da empresa e manda o id dela na emissão', async () => {
    render(<NovaNota />)
    const nome = await screen.findByText('Empresa B (exemplo)')
    expect(nome.parentElement?.textContent).toBe('A nota vai sair por Empresa B (exemplo), CNPJ 11.222.333/0001-81')
    await emitir()
    expect(enviados[0].empresa_id).toBe(EMPRESA.id)
  })

  it('a busca de cliente traz os da empresa mostrada (#372)', async () => {
    render(<NovaNota />)
    await waitFor(() => {
      const buscas = vi.mocked(global.fetch).mock.calls.map(c => String(c[0])).filter(u => u.startsWith('/api/clientes/autocomplete'))
      expect(buscas.at(-1)).toContain(`empresa_id=${EMPRESA.id}`)
    })
  })

  it('plano não conferido: não oferece upgrade, avisa e a emissão segue (#311)', async () => {
    empresaMe = () => Response.json({ ...EMPRESA, plano: null })
    render(<NovaNota />)
    expect(await screen.findByText(/Não deu para conferir o seu plano agora/)).toBeTruthy()
    expect(document.querySelector('a[href^="/billing"]')).toBeNull()
    await emitir()
    expect(enviados[0].empresa_id).toBe(EMPRESA.id)
  })

  it('sem empresa escolhida: pede a escolha antes de preencher', async () => {
    empresaMe = () => Response.json({ error: 'EMPRESA_NAO_SELECIONADA' }, { status: 409 })
    render(<NovaNota />)
    const link = await screen.findByRole('link', { name: /Escolha por qual delas a nota vai sair/ })
    expect(link.getAttribute('href')).toBe('/seletor-empresa')
  })

  it('emissão recusada por falta de empresa: explica e oferece recarregar', async () => {
    emissao = () => Response.json({ error: 'EMPRESA_NAO_INFORMADA', message: 'Recarregue a página' }, { status: 409 })
    render(<NovaNota />)
    await emitir()
    await waitFor(() => expect(erros).toHaveBeenCalled())
    const [titulo, mensagem, opcoes] = erros.mock.calls[0]
    expect(titulo).toBe('Confira a empresa da nota')
    expect(mensagem).toBe('Recarregue a página')
    expect(opcoes.action.label).toBe('Recarregar')
  })
})
