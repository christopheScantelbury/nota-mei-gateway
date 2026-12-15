// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import net from 'node:net'

// #350 — o log do relay traz tipo, etapa e código, sem o texto do servidor SMTP.
// Dados fictícios.
const DESTINO = 'fulana.teste@exemplo.com.br'

const { enviar } = vi.hoisted(() => ({ enviar: vi.fn() }))
vi.mock('@/lib/email/smtp', async (original) => {
  const real = await original<typeof import('@/lib/email/smtp')>()
  enviar.mockImplementation(real.enviarSmtp)
  return { ...real, enviarSmtp: enviar }
})

import { ErroSmtp } from '@/lib/email/smtp'
import { POST } from './route'

const chamar = (extra: Record<string, unknown> = { tipo: 'nota_tomador' }) =>
  POST(new NextRequest('https://site.test/api/interno/email', {
    method: 'POST',
    headers: { authorization: 'Bearer segredo-de-teste' },
    body: JSON.stringify({ to: DESTINO, subject: 'Assunto', html: '<p>oi</p>', ...extra }),
  }))

let log: ReturnType<typeof vi.spyOn>
let servidor: net.Server | null = null

beforeEach(() => {
  vi.stubEnv('EMAIL_RELAY_SECRET', 'segredo-de-teste')
  vi.stubEnv('SMTP_USER', 'u')
  vi.stubEnv('SMTP_PASS', 'p')
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  servidor?.close()
  servidor = null
  vi.unstubAllEnvs()
  log.mockRestore()
})

const semDestino = (texto: string) => expect(texto).not.toMatch(/fulana|exemplo\.com|@|texto-do-servidor/)

describe('relay de e-mail — falha de envio', () => {
  it('recusa do destinatário: tipo, etapa e código no log e na resposta, sem o endereço', async () => {
    enviar.mockRejectedValueOnce(new ErroSmtp('RCPT TO', `550 5.1.1 <${DESTINO}> texto-do-servidor`))
    const res = await chamar()
    const corpo = await res.json()

    expect(res.status).toBe(502)
    expect(corpo).toEqual({ error: 'SMTP_FALHOU', etapa: 'RCPT TO', codigo: '550 5.1.1' })
    expect(log.mock.calls).toEqual([
      ['[email-relay] falha SMTP', { tipo: 'nota_tomador', etapa: 'RCPT TO', codigo: '550 5.1.1' }],
    ])
  })

  it('servidor que repete o endereço na resposta (conexão real)', async () => {
    servidor = net.createServer((s) => { s.on('error', () => {}); s.write(`554-texto-do-servidor\r\n554 5.7.1 ${DESTINO}\r\n`) })
    await new Promise<void>((ok) => servidor!.listen(0, '127.0.0.1', ok))
    vi.stubEnv('SMTP_HOST', '127.0.0.1')
    vi.stubEnv('SMTP_PORT', String((servidor.address() as net.AddressInfo).port))

    const res = await chamar()
    const corpo = await res.json()
    expect(res.status).toBe(502)
    expect(corpo).toEqual({ error: 'SMTP_FALHOU', etapa: 'saudação', codigo: '554' })
    semDestino(JSON.stringify([corpo, log.mock.calls]))
  })

  it('falha de rede: só o código do Node', async () => {
    enviar.mockRejectedValueOnce(Object.assign(new Error(`falha ${DESTINO}`), { code: 'ECONNREFUSED' }))
    expect(await (await chamar()).json()).toEqual({ error: 'SMTP_FALHOU', codigo: 'ECONNREFUSED' })
    semDestino(JSON.stringify(log.mock.calls))
  })

  it('tipo ausente ou fora do padrão não vai para o log como veio', async () => {
    for (const extra of [{}, { tipo: DESTINO }]) {
      enviar.mockRejectedValueOnce(new Error(DESTINO))
      await chamar(extra)
    }
    expect(log.mock.calls.map((c: unknown[]) => c[1])).toEqual([{ tipo: 'desconhecido' }, { tipo: 'desconhecido' }])
  })

  it('envio aceito continua igual', async () => {
    enviar.mockResolvedValueOnce('<m1>')
    const res = await chamar()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, message_id: '<m1>' })
    expect(enviar).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ to: DESTINO, subject: 'Assunto' }))
    expect(log).not.toHaveBeenCalled()
  })
})
