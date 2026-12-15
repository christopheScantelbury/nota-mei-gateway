// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// #350 — o banco recusa com uma mensagem que cita a linha: resposta e log só com o código.
const CONTATO = 'fulana.teste@exemplo.com.br'
const RECUSA = { code: '23514', message: `recusado: ${CONTATO}`, details: `Failing row contains (${CONTATO})`, hint: null }
const EMPRESA = { id: 'e1', user_id: 'u1', email: CONTATO, razao_social: null, tipo: 'MEI', created_at: '2026-01-01T00:00:00Z' }
let recusados: string[] = []

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (tabela: string) => {
      const erro = recusados.includes(tabela) ? RECUSA : null
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'or', 'lt', 'is', 'not', 'lte', 'gte', 'neq', 'order', 'limit']) q[m] = () => q
      q.returns = async () => ({ data: erro ? null : [EMPRESA], error: erro })
      q.insert = q.upsert = async () => ({ error: erro })
      q.delete = () => ({ eq: () => ({ eq: async () => ({}) }) })
      return q
    },
  }),
}))

import { GET as brevoQueue } from './brevo-queue/route'
import { GET as reativacaoCert } from './reativacao-cert/route'

let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.stubEnv('CRON_SECRET', '')
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); log.mockRestore() })

const pedido = () => new NextRequest('https://site.test/api/cron')

describe('crons — erro do banco', () => {
  it.each([
    ['brevo-queue', brevoQueue, 'brevo_event_queue'],
    ['reativacao-cert', reativacaoCert, 'empresas'],
  ])('%s: leitura recusada responde 500 DB_ERROR, sem a mensagem', async (nome, rota, tabela) => {
    recusados = [tabela]
    const r = await rota(pedido())
    expect(r.status).toBe(500)
    expect(await r.json()).toEqual({ error: 'DB_ERROR' })
    expect(log.mock.calls).toEqual([[`[cron/${nome}] select failed`, { code: '23514' }]])
  })

  it('reativacao-cert: marca recusada conta como falha', async () => {
    recusados = ['email_dispatch_log']
    const r = await reativacaoCert(pedido())
    expect(await r.json()).toEqual({ cohort: 1, enqueued: 0, skipped: 0, failed: 1 })
    expect(log.mock.calls).toEqual([['[cron/reativacao-cert] log insert failed', { empresa_id: 'e1', code: '23514' }]])
  })

  it('evento recusado pela fila conta como falha', async () => {
    recusados = ['brevo_event_queue']
    const r = await reativacaoCert(pedido())
    expect(await r.json()).toEqual({ cohort: 1, enqueued: 0, skipped: 0, failed: 1 })
    expect(log.mock.calls).toEqual([['[brevo/events] enqueue failed', { event_name: 'cert_pending', code: '23514' }]])
  })
})
