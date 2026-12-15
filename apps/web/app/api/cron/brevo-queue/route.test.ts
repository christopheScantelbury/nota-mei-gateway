// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// #350 — evento recusado pelo Brevo: fila e log sem o e-mail do contato.
const CONTATO = 'fulana.teste@exemplo.com.br'
const atualizacoes: Record<string, unknown>[] = []
const atualizados: unknown[] = []
let tentativas = 0
let ids = [7]

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'or', 'lt', 'order', 'limit']) q[m] = () => q
      q.returns = async () => ({
        data: ids.map((id) => ({
          id, event_id: `${CONTATO}:cert_pending:${id}`, event_name: 'cert_pending', email: CONTATO,
          properties: null, occurred_at: '2026-01-01T00:00:00Z', retry_count: tentativas,
        })),
        error: null,
      })
      q.update = (v: Record<string, unknown>) => { atualizacoes.push(v); return { eq: async (_: string, id: unknown) => { atualizados.push(id); return {} } } }
      return q
    },
  }),
}))

import { GET } from './route'

let log: ReturnType<typeof vi.spyOn>
let resposta: () => Response

beforeEach(() => {
  atualizacoes.length = 0
  atualizados.length = 0
  ids = [7]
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

  it('falha de rede: conta a tentativa com um código fixo e o lote segue', async () => {
    tentativas = 4
    ids = [7, 8]
    let pedidos = 0
    resposta = () => {
      if (++pedidos === 1) throw new TypeError('fetch failed', { cause: new Error(`envio para ${CONTATO} interrompido`) })
      return new Response(null, { status: 204 })
    }
    const r = await rodar()
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ processed: 2, ok: 1, fail: 1 })
    expect(atualizados).toEqual([7, 8])
    expect(atualizacoes[0]).toMatchObject({ status: 'dead', retry_count: 5, last_error: 'FALHA_DE_REDE' })
    expect(atualizacoes[1]).toMatchObject({ status: 'sent', last_error: null })
    expect(log.mock.calls).toEqual([
      ['[cron/brevo-queue] dead letter', { id: 7, event_name: 'cert_pending', last_error: 'FALHA_DE_REDE' }],
    ])
  })
})
