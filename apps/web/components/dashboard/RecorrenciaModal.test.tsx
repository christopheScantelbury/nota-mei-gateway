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
