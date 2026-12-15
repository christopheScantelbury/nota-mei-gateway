import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// #341 — trocar de empresa só vale se a escolha foi gravada. Dados fictícios.
const m = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), upsert: vi.fn(), erro: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh, push: m.push }) }))
vi.mock('@/lib/notify', () => ({ notify: { error: m.erro } }))
vi.mock('@/lib/supabase/browser', () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) },
    from: () => ({ upsert: m.upsert }),
  }),
}))

import { EmpresaSwitcher } from './EmpresaSwitcher'
import { SeletorEmpresaClient } from '@/app/seletor-empresa/SeletorEmpresaClient'

const A = { id: 'e-a', tipo: 'ME', razao_social: 'Alfa Exemplo', cnpj: '11222333000181', regime_tributario: null, trial_me: null }
const B = { ...A, id: 'e-b', razao_social: 'Beta Exemplo', cnpj: '11444777000161' }

beforeEach(() => {
  Object.values(m).forEach(f => f.mockReset())
  m.upsert.mockResolvedValue({ error: null })
})

describe('EmpresaSwitcher', () => {
  async function trocar() {
    render(<EmpresaSwitcher empresaAtiva={A} todasEmpresas={[A, B]} />)
    await userEvent.click(screen.getByRole('button', { name: /Alfa/ }))
    await userEvent.click(screen.getByRole('option', { name: /Beta/ }))
  }

  it('grava a escolha e atualiza o painel', async () => {
    await trocar()
    await waitFor(() => expect(m.refresh).toHaveBeenCalled())
    expect(m.upsert.mock.calls[0][0]).toMatchObject({ user_id: 'u-1', empresa_id: 'e-b' })
    expect(m.erro).not.toHaveBeenCalled()
  })

  it('se a gravação falha, avisa e não atualiza', async () => {
    m.upsert.mockResolvedValue({ error: { message: 'falha' } })
    await trocar()
    await waitFor(() => expect(m.erro).toHaveBeenCalledWith('Não foi possível trocar de empresa', expect.any(String)))
    expect(m.refresh).not.toHaveBeenCalled()
  })
})

describe('SeletorEmpresaClient', () => {
  it('se a gravação falha, avisa e fica na tela', async () => {
    m.upsert.mockResolvedValue({ error: { message: 'falha' } })
    render(<SeletorEmpresaClient empresas={[A, B]} />)
    await userEvent.click(screen.getByRole('button', { name: /Beta/ }))
    await waitFor(() => expect(m.erro).toHaveBeenCalled())
    expect(m.push).not.toHaveBeenCalled()
  })
})
