import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

// Falha na consulta não pode virar "Sem automações ainda": a pessoa criaria outra.
let resposta: { data: unknown; error: unknown } = { data: null, error: { code: 'X' } }
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => ({ select: () => ({ order: () => ({ returns: async () => resposta }) }) }),
  }),
}))
vi.mock('@/lib/empresa-da-tela', () => ({ empresaDaTela: async () => ({ id: 'e1', nome: null, cnpj: null }) }))
vi.mock('@/lib/plano-da-empresa', () => ({ planoDaEmpresa: async () => ({ nome: 'Starter' }) }))
vi.mock('@/components/dashboard/PlanGate', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))

import RecorrenciasPage from './page'

describe('página de automações', () => {
  it('erro na consulta: avisa e não mostra o vazio', async () => {
    render(await RecorrenciasPage())
    expect(screen.getByRole('alert')).toHaveTextContent('Não foi possível carregar suas automações')
    expect(screen.queryByText('Sem automações ainda')).not.toBeInTheDocument()
  })

  it('sem automações: mostra o vazio', async () => {
    resposta = { data: [], error: null }
    render(await RecorrenciasPage())
    expect(screen.getByText('Sem automações ainda')).toBeInTheDocument()
  })
})
