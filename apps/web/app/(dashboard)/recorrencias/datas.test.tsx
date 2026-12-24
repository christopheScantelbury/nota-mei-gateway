import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import RecorrenciasList from './RecorrenciasList'

// Data sem hora ("2026-12-05") não passa por fuso: aparecia como 04/12.
const rec = {
  id: 'r1', nome: 'Mensalidade Exemplo', ativo: true, dia_vencimento: 5,
  proxima_emissao: '2026-12-05', servico: { valor: 100 }, tomador: {},
}
const linha = (agora: string) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(agora))
  render(<RecorrenciasList initialData={[rec]} empresa={{ id: 'e1', nome: null, cnpj: null }} />)
  return within(screen.getByRole('list', { name: 'Automações' })).getByRole('listitem')
}
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('automações: próxima emissão', () => {
  it('mostra o dia gravado, no computador e no celular', () => {
    const li = linha('2026-11-20T12:00:00-03:00')
    expect(li).toHaveTextContent('05/12/2026')
    expect(screen.getByText(/📅/)).toHaveTextContent('05/12/2026')
    expect(screen.queryByText(/04\/12\/2026/)).not.toBeInTheDocument()
  })

  it.each([
    ['2026-12-04T10:00:00-03:00', '(1d)'],
    ['2026-12-04T22:00:00-03:00', '(1d)'],
    ['2026-12-05T00:30:00-03:00', '(hoje)'],
    ['2026-12-05T23:30:00-03:00', '(hoje)'],
    ['2026-11-28T23:00:00-03:00', '(7d)'],
  ])('conta os dias pelo calendário de Brasília (%s)', (agora, texto) => {
    expect(linha(agora)).toHaveTextContent(texto)
  })

  it('dia que já passou não diz "hoje"', () => {
    expect(linha('2026-12-06T10:00:00-03:00')).not.toHaveTextContent('hoje')
  })
})
