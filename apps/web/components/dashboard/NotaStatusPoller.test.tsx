import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, cleanup } from '@testing-library/react'

const refresh = vi.fn()
const roteador = { refresh, push: vi.fn() }
vi.mock('next/navigation', () => ({ useRouter: () => roteador }))

import NotaStatusPoller from './NotaStatusPoller'

// #339: o aviso ao vivo chamava a API direto, sem login, e mostrava "erro" em
// toda nota em processamento depois de 5 s.
const api = vi.fn()
beforeEach(() => {
  vi.useFakeTimers()
  refresh.mockReset()
  api.mockReset()
  vi.stubGlobal('fetch', api)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const passar = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

describe('NotaStatusPoller (#339)', () => {
  it('consulta a rota do painel e atualiza a página quando a nota é autorizada', async () => {
    api.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'PROCESSANDO' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'AUTORIZADA' })))
    render(<NotaStatusPoller notaId="n-1" status="PROCESSANDO" />)
    await passar(5_000)
    expect(api.mock.calls[0][0]).toBe('/api/notas/n-1/status')
    expect(refresh).not.toHaveBeenCalled()
    await passar(5_000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('erro na consulta: para e avisa', async () => {
    api.mockResolvedValue(new Response('{}', { status: 401 }))
    render(<NotaStatusPoller notaId="n-1" status="PROCESSANDO" />)
    await passar(5_000)
    expect(screen.queryByText(/atualizando status/i)).toBeNull()
    await passar(20_000)
    expect(api).toHaveBeenCalledTimes(1)
  })
})
