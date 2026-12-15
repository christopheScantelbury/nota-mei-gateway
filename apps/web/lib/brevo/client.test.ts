// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sendHtmlEmail, sendTransactionalEmail, trackEvent } from './client'

// #350 — sem resposta do Brevo, o envio devolve uma falha com código fixo.
const CONTATO = 'fulana.teste@exemplo.com.br'

beforeEach(() => {
  vi.stubEnv('BREVO_API_KEY', 'chave-de-teste')
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError(`fetch failed: ${CONTATO}`) }))
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('cliente do Brevo — falha de rede', () => {
  it.each([
    ['trackEvent', () => trackEvent({ event_name: 'cert_pending', identifiers: { email_id: CONTATO } })],
    ['sendTransactionalEmail', () => sendTransactionalEmail({ templateId: 1, to: [{ email: CONTATO }] })],
    ['sendHtmlEmail', () => sendHtmlEmail({ to: [{ email: CONTATO }], subject: 'Teste', htmlContent: '<p>oi</p>' })],
  ])('%s devolve FALHA_DE_REDE, sem lançar', async (_nome, enviar) => {
    await expect(enviar()).resolves.toEqual({ ok: false, status: 0, message: 'FALHA_DE_REDE' })
  })
})
