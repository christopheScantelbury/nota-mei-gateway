import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'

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
beforeEach(() => {
  global.fetch = vi.fn(async (input: RequestInfo | URL) =>
    String(input) === '/api/empresa/me' ? respostaEmpresa() : json({}, 404),
  ) as unknown as typeof fetch
})

async function abrir() {
  render(<TemplateModal open onClose={() => {}} onSaved={() => {}} />)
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
})
