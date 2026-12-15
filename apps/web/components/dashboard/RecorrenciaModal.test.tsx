import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RecorrenciaModal from './RecorrenciaModal'

const gravacoes: Record<string, unknown>[] = []
beforeEach(() => {
  gravacoes.length = 0
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const gravou = String(input).startsWith('/api/recorrencias') && init?.method === 'PUT'
    if (gravou) gravacoes.push(JSON.parse(String(init!.body)))
    return new Response(JSON.stringify(gravou ? AUTOMACAO : {}), { status: gravou ? 200 : 404 })
  }) as unknown as typeof fetch
})

// Automação fictícia (CNPJ de exemplo com dígitos válidos)
const AUTOMACAO = {
  id: 'rec-1', nome: 'Mensal', ativo: true, dia_vencimento: 5, proxima_emissao: '2027-01-05',
  servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 999.9 },
  tomador: { tipo: 'PJ', documento: '11222333000181', razao_social: 'Cliente Exemplo LTDA', municipio_ibge: '3550308' },
  enviar_email_tomador: false, email_tomador: null,
}

describe('RecorrenciaModal — valor (#313)', () => {
  it('999,90 aparece com duas casas, e o valor colado é o que é salvo', async () => {
    const onSaved = vi.fn()
    render(<RecorrenciaModal existing={AUTOMACAO} onClose={() => {}} onSaved={onSaved} />)
    const campo = screen.getByDisplayValue('999,90') as HTMLInputElement
    const user = userEvent.setup()
    await user.tripleClick(campo)
    await user.paste('1.234,56')
    await user.click(screen.getByRole('button', { name: 'Salvar' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(campo.value).toBe('1.234,56')
    expect((gravacoes[0].servico as { valor: number }).valor).toBe(1234.56)
  })
})

describe('RecorrenciaModal — digitar o valor (#333)', () => {
  it.each([
    ['1.234,56', 'Valor: R$ 1.234,56', 1234.56],
    ['1.234', 'Valor: R$ 1.234,00', 1234],
  ])('"%s" tecla a tecla é o que aparece e o que é salvo', async (teclas, resumo, salvo) => {
    const onSaved = vi.fn()
    render(<RecorrenciaModal existing={AUTOMACAO} onClose={() => {}} onSaved={onSaved} />)
    const campo = screen.getByDisplayValue('999,90') as HTMLInputElement
    const user = userEvent.setup()
    await user.clear(campo)
    await user.type(campo, teclas)
    expect(screen.getByText(/^Valor: /).textContent!.replace(/\u00a0/g, ' ')).toBe(resumo)
    await user.click(screen.getByRole('button', { name: 'Salvar' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect((gravacoes[0].servico as { valor: number }).valor).toBe(salvo)
  })

  it('"12.505" avisa que é milhar; Backspace volta a 12,50, na tela e no que é salvo', async () => {
    const onSaved = vi.fn()
    render(<RecorrenciaModal existing={AUTOMACAO} onClose={() => {}} onSaved={onSaved} />)
    const campo = screen.getByDisplayValue('999,90') as HTMLInputElement
    const user = userEvent.setup()
    await user.clear(campo)
    await user.type(campo, '12.505')
    expect(screen.getByRole('alert').textContent).toMatch(/^Ponto lido como milhar: R\$\s12\.505,00\. Confira o valor\.$/)
    await user.keyboard('{Backspace}')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText(/^Valor: /).textContent).toMatch(/R\$\s12,50$/)
    await user.click(screen.getByRole('button', { name: 'Salvar' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect((gravacoes[0].servico as { valor: number }).valor).toBe(12.5)
  })

  it('colar texto recusado avisa; Ctrl+Z depois de colar salva o valor anterior', async () => {
    const onSaved = vi.fn()
    render(<RecorrenciaModal existing={AUTOMACAO} onClose={() => {}} onSaved={onSaved} />)
    const campo = screen.getByDisplayValue('999,90') as HTMLInputElement
    const user = userEvent.setup()
    await user.tripleClick(campo)
    await user.paste('-1.234,56')
    expect(screen.getByRole('alert').textContent).toMatch(/^Texto não colado/)
    await user.paste('1.234,56')
    await user.keyboard('{Control>}z{/Control}')
    expect(campo.value).toBe('999,90')
    await user.click(screen.getByRole('button', { name: 'Salvar' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect((gravacoes[0].servico as { valor: number }).valor).toBe(999.9)
  })
})
