import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NotaTemplate } from '@/app/api/templates/route'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/templates',
}))

import TemplateModal from './TemplateModal'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let respostaEmpresa: () => Response
const gravacoes: { url: string; method: string; body: Record<string, unknown> }[] = []
beforeEach(() => {
  gravacoes.length = 0
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/empresa/me') return respostaEmpresa()
    if (url.startsWith('/api/templates') && (init?.method === 'POST' || init?.method === 'PUT')) {
      const body = JSON.parse(String(init.body))
      gravacoes.push({ url, method: init.method, body })
      return json({ template: { ...TEMPLATE, ...body } })
    }
    return json({}, 404)
  }) as unknown as typeof fetch
})

// Template fictício, já preenchido (modo edição)
const TEMPLATE: NotaTemplate = {
  id: 'tpl-1', mei_id: 'x', nome: 'Mensal', descricao: null,
  servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Desenvolvimento de software', valor: 150, aliquota_iss: 3 },
  tomador: null, webhook_url: null, ativo: true, created_at: '', updated_at: '',
}

async function abrir(initial?: NotaTemplate, onSaved: (t: NotaTemplate) => void = () => {}) {
  render(<TemplateModal open onClose={() => {}} onSaved={onSaved} initial={initial} />)
  await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/empresa/me'))
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

describe('TemplateModal — persona da empresa (#308)', () => {
  it('409 EMPRESA_NAO_SELECIONADA: persona não resolvida, sem campos de não-MEI', async () => {
    respostaEmpresa = () => json({ error: 'EMPRESA_NAO_SELECIONADA' }, 409)
    await abrir()
    expect(screen.queryByText('URL de webhook (opcional)')).toBeNull()
    expect(screen.queryByText('Alíquota ISS (%)')).toBeNull()
  })

  it('empresa ME fora do Simples: mostra os campos de não-MEI (controle)', async () => {
    respostaEmpresa = () => json({ isMei: false, isSimplesNacional: false })
    await abrir()
    await waitFor(() => expect(screen.getByText('URL de webhook (opcional)')).toBeTruthy())
    expect(screen.getByText('Alíquota ISS (%)')).toBeTruthy()
  })

  it('409: botão desabilitado, aviso na tela e nenhum POST/PUT, mesmo forçando o submit', async () => {
    respostaEmpresa = () => json({ error: 'EMPRESA_NAO_SELECIONADA' }, 409)
    await abrir(TEMPLATE)
    const salvar = screen.getByRole('button', { name: 'Salvar alterações' }) as HTMLButtonElement
    expect(salvar.disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toMatch(/Selecione a empresa antes de criar o template/)

    fireEvent.submit(document.getElementById('template-modal-form')!)
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(gravacoes).toHaveLength(0)
  })

  it('409 em template novo: "Criar template" desabilitado e nenhum POST', async () => {
    respostaEmpresa = () => json({ error: 'EMPRESA_NAO_SELECIONADA' }, 409)
    await abrir()
    const criar = screen.getByRole('button', { name: 'Criar template' }) as HTMLButtonElement
    expect(criar.disabled).toBe(true)
    fireEvent.submit(document.getElementById('template-modal-form')!)
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    expect(gravacoes).toHaveLength(0)
  })

  it('MEI continua salvando (alíquota 0, sem webhook)', async () => {
    respostaEmpresa = () => json({ isMei: true, isSimplesNacional: true })
    const onSaved = vi.fn()
    await abrir(TEMPLATE, onSaved)
    const salvar = screen.getByRole('button', { name: 'Salvar alterações' }) as HTMLButtonElement
    await waitFor(() => expect(salvar.disabled).toBe(false))
    fireEvent.click(salvar)
    await waitFor(() => expect(gravacoes).toHaveLength(1))
    expect(gravacoes[0].method).toBe('PUT')
    expect((gravacoes[0].body.servico as { aliquota_iss: number }).aliquota_iss).toBe(0)
    expect(gravacoes[0].body.webhook_url).toBeNull()
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
  })

  it('ME fora do Simples continua salvando com a alíquota digitada', async () => {
    respostaEmpresa = () => json({ isMei: false, isSimplesNacional: false })
    await abrir(TEMPLATE)
    const salvar = screen.getByRole('button', { name: 'Salvar alterações' }) as HTMLButtonElement
    await waitFor(() => expect(salvar.disabled).toBe(false))
    fireEvent.click(salvar)
    await waitFor(() => expect(gravacoes).toHaveLength(1))
    expect((gravacoes[0].body.servico as { aliquota_iss: number }).aliquota_iss).toBe(3)
  })
})

describe('TemplateModal — valor padrão (#313)', () => {
  it('999,90 aparece com duas casas, e o valor colado é o que é salvo', async () => {
    respostaEmpresa = () => json({ isMei: true, isSimplesNacional: true })
    await abrir({ ...TEMPLATE, servico: { ...TEMPLATE.servico, valor: 999.9 } })
    const campo = screen.getByDisplayValue('999,90') as HTMLInputElement
    const user = userEvent.setup()
    await user.tripleClick(campo)
    await user.paste('1.234,56')
    await user.click(screen.getByRole('button', { name: 'Salvar alterações' }))
    await waitFor(() => expect(gravacoes).toHaveLength(1))
    expect(campo.value).toBe('1.234,56')
    expect((gravacoes[0].body.servico as { valor: number }).valor).toBe(1234.56)
  })
})

describe('TemplateModal — digitar o valor (#333)', () => {
  async function abrirComValor() {
    respostaEmpresa = () => json({ isMei: true, isSimplesNacional: true })
    await abrir({ ...TEMPLATE, servico: { ...TEMPLATE.servico, valor: 999.9 } })
    return { user: userEvent.setup(), campo: screen.getByDisplayValue('999,90') as HTMLInputElement }
  }
  async function salvar(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: 'Salvar alterações' }))
    await waitFor(() => expect(gravacoes).toHaveLength(1))
    return (gravacoes[0].body.servico as { valor: number }).valor
  }

  it.each([
    ['1.234,56', 'Valor: R$ 1.234,56', 1234.56],
    ['1.234', 'Valor: R$ 1.234,00', 1234],
  ])('"%s" tecla a tecla é o que aparece e o que é salvo', async (teclas, resumo, salvo) => {
    const { user, campo } = await abrirComValor()
    await user.clear(campo)
    await user.type(campo, teclas)
    expect(screen.getByText(/^Valor: /).textContent!.replace(/\u00a0/g, ' ')).toBe(resumo)
    expect(await salvar(user)).toBe(salvo)
  })

  it('"12.505" avisa que é milhar; Backspace volta a 12,50, na tela e no que é salvo', async () => {
    const { user, campo } = await abrirComValor()
    await user.clear(campo)
    await user.type(campo, '12.505')
    expect(screen.getByRole('alert').textContent).toMatch(/^Ponto lido como milhar: R\$\s12\.505,00\. Confira o valor\.$/)
    await user.keyboard('{Backspace}')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText(/^Valor: /).textContent).toMatch(/R\$\s12,50$/)
    expect(await salvar(user)).toBe(12.5)
  })

  it('colar texto recusado avisa; Ctrl+Z depois de colar salva o valor anterior', async () => {
    const { user, campo } = await abrirComValor()
    await user.tripleClick(campo)
    await user.paste('-1.234,56')
    expect(screen.getByRole('alert').textContent).toMatch(/^Texto não colado/)
    await user.paste('1.234,56')
    await user.keyboard('{Control>}z{/Control}')
    expect(campo.value).toBe('999,90')
    expect(await salvar(user)).toBe(999.9)
  })
})
