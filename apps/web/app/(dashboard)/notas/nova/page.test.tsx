import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/notas/nova',
}))

import NovaNota from './page'

const TRECHO = 'QUANTIDADE DE HORAS TRABALHADAS: 37,5 HORAS. VALOR DA HORA: R$ 120,00. COMPETÊNCIA: 12/2026.'

describe('#308 — nova nota calculada por horas', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 13))
    window.localStorage.clear()
    global.fetch = vi.fn(async () => new Response('{}', { status: 404 })) as unknown as typeof fetch
  })

  it('calcula o valor, põe o trecho padrão no início e atualiza quando as horas mudam', async () => {
    const user = userEvent.setup()
    render(<NovaNota />)

    const descricao = screen.getByPlaceholderText(/Descreva o serviço/) as HTMLTextAreaElement
    await user.type(descricao, 'Suporte ao sistema')

    await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
    await user.type(screen.getByPlaceholderText('37,5'), '37,5')
    await user.type(screen.getByLabelText('Valor da hora'), '120')

    expect(descricao.value).toBe(`${TRECHO}\nSuporte ao sistema`)
    expect((screen.getByLabelText('Valor do serviço') as HTMLInputElement).value).toBe('4.500,00')

    const horas = screen.getByPlaceholderText('37,5')
    await user.clear(horas)
    await user.type(horas, '40')
    expect(descricao.value).toBe(
      'QUANTIDADE DE HORAS TRABALHADAS: 40 HORAS. VALOR DA HORA: R$ 120,00. COMPETÊNCIA: 12/2026.\nSuporte ao sistema',
    )
    expect((screen.getByLabelText('Valor do serviço') as HTMLInputElement).value).toBe('4.800,00')
  })

  it('horas zero mostra erro no campo e não calcula', async () => {
    const user = userEvent.setup()
    render(<NovaNota />)
    await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
    await user.type(screen.getByPlaceholderText('37,5'), '0')
    await user.type(screen.getByLabelText('Valor da hora'), '120')
    expect(screen.getByText('As horas devem ser maiores que zero')).toBeTruthy()
    expect((screen.getByPlaceholderText(/Descreva o serviço/) as HTMLTextAreaElement).value).toBe('')
  })

  it('avisa quando a descrição passa do limite da DPS', async () => {
    render(<NovaNota />)
    const descricao = screen.getByPlaceholderText(/Descreva o serviço/) as HTMLTextAreaElement
    const user = userEvent.setup()
    await user.click(descricao)
    await user.paste('x'.repeat(2001))
    expect(screen.getByRole('alert').textContent).toMatch(/limite de 2000 caracteres/)
  })
})
