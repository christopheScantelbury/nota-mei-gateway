// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// #350 — evento recusado pelo Brevo: fila e log sem o e-mail do contato.
const CONTATO = 'fulana.teste@exemplo.com.br'
const atualizacoes: Record<string, unknown>[] = []
let tentativas = 0

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'or', 'lt', 'order', 'limit']) q[m] = () => q
      q.returns = async () => ({
        data: [{
          id: 7, event_id: `${CONTATO}:cert_pending:x`, event_name: 'cert_pending', email: CONTATO,
          properties: null, occurred_at: '2026-01-01T00:00:00Z', retry_count: tentativas,
        }],
        error: null,
      })
      q.update = (v: Record<string, unknown>) => { atualizacoes.push(v); return { eq: async () => ({}) } }
      return q
    },
  }),
}))

import { GET } from './route'

let log: ReturnType<typeof vi.spyOn>
let resposta: () => Response

beforeEach(() => {
  atualizacoes.length = 0
  vi.stubEnv('CRON_SECRET', '')
  vi.stubEnv('BREVO_API_KEY', 'chave-de-teste')
  vi.stubGlobal('fetch', vi.fn(async () => resposta()))
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); log.mockRestore() })

const rodar = () => GET(new NextRequest('https://site.test/api/cron/brevo-queue'))

describe('fila de eventos do Brevo — recusa do provedor', () => {
  it('última tentativa: log e last_error com status e código, sem o contato', async () => {
    tentativas = 4
    resposta = () => Response.json({ code: 'invalid_parameter', message: `${CONTATO} is not valid` }, { status: 400 })
    await rodar()
    expect(atualizacoes[0]).toMatchObject({ status: 'dead', retry_count: 5, last_error: 'HTTP 400 invalid_parameter' })
    expect(log.mock.calls).toEqual([
      ['[cron/brevo-queue] dead letter', { id: 7, event_name: 'cert_pending', last_error: 'HTTP 400 invalid_parameter' }],
    ])
  })

  it('corpo sem código conhecido: só o status, e a nova tentativa segue agendada', async () => {
    tentativas = 0
    for (const r of [new Response(`<html>${CONTATO}</html>`, { status: 503 }), Response.json({ code: CONTATO }, { status: 503 })]) {
      resposta = () => r
      await rodar()
    }
    for (const a of atualizacoes) expect(a).toMatchObject({ status: 'failed', retry_count: 1, last_error: 'HTTP 503' })
    expect(atualizacoes).toHaveLength(2)
  })
})
