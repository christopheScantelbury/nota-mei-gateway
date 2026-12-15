// Cliente HTTP mínimo do Brevo (Transactional API + Track Event API).
//
// Doc: https://developers.brevo.com/reference/sendtransacemail
// Doc: https://developers.brevo.com/reference/createevent
//
// Spec: HIST-6.1.
//
// Variáveis necessárias:
//   BREVO_API_KEY — chave xkeysib-... (API v3 HTTP, NÃO a chave SMTP)
//   BREVO_EVENTS_API_KEY — alguns endpoints de Tracker exigem chave Events;
//     se ausente, usa BREVO_API_KEY como fallback.

const BASE = 'https://api.brevo.com/v3'

function getKey(): string | null {
  return process.env.BREVO_API_KEY ?? null
}

/**
 * Resume uma recusa do Brevo: status HTTP e código ("HTTP 400 invalid_parameter").
 * A mensagem do provedor fica de fora, porque pode repetir o e-mail do contato.
 */
async function resumoDoErro(res: Response): Promise<string> {
  const corpo = (await res.json().catch(() => null)) as { code?: unknown } | null
  const code = corpo?.code
  return typeof code === 'string' && /^[A-Za-z][\w-]{0,49}$/.test(code)
    ? `HTTP ${res.status} ${code}`
    : `HTTP ${res.status}`
}

/** Falha de rede: código fixo, porque o texto do erro pode citar o que ia no pedido. */
const SEM_RESPOSTA = { ok: false, status: 0, message: 'FALHA_DE_REDE' }

/** POST na API do Brevo. Devolve null se a chamada falhar antes da resposta. */
async function postar(rota: string, key: string, corpo: unknown): Promise<Response | null> {
  try {
    return await fetch(`${BASE}/${rota}`, {
      method: 'POST',
      headers: {
        'api-key': key,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(corpo),
    })
  } catch {
    return null
  }
}

export interface TrackEventInput {
  event_name: string
  identifiers: { email_id: string }
  contact_properties?: Record<string, unknown>
  event_properties?: Record<string, unknown>
}

/** Envia evento custom pro Brevo Tracker (não dispara e-mail por si só). */
export async function trackEvent(input: TrackEventInput): Promise<{ ok: boolean; status: number; message?: string }> {
  const key = process.env.BREVO_EVENTS_API_KEY ?? getKey()
  if (!key) return { ok: false, status: 0, message: 'BREVO_API_KEY ausente' }

  const res = await postar('events', key, input)
  if (!res) return SEM_RESPOSTA

  if (res.ok) return { ok: true, status: res.status }
  return { ok: false, status: res.status, message: await resumoDoErro(res) }
}

export interface SendTemplateInput {
  templateId: number
  to: Array<{ email: string; name?: string }>
  params?: Record<string, unknown>
  tags?: string[]
}

/** Envia e-mail via template do Brevo. */
export async function sendTransactionalEmail(input: SendTemplateInput): Promise<{ ok: boolean; status: number; messageId?: string; message?: string }> {
  const key = getKey()
  if (!key) return { ok: false, status: 0, message: 'BREVO_API_KEY ausente' }

  const res = await postar('smtp/email', key, {
    templateId: input.templateId,
    to: input.to,
    params: input.params,
    tags: input.tags,
  })
  if (!res) return SEM_RESPOSTA

  if (res.ok) {
    const json = await res.json().catch(() => ({})) as { messageId?: string }
    return { ok: true, status: res.status, messageId: json.messageId }
  }
  return { ok: false, status: res.status, message: await resumoDoErro(res) }
}

export interface SendHtmlInput {
  to: Array<{ email: string; name?: string }>
  subject: string
  htmlContent: string
  replyTo?: { email: string; name?: string }
  tags?: string[]
}

/**
 * Envia e-mail com HTML próprio (sem template). Remetente padrão:
 * noreply@emitirnotafacil.com.br (domínio autenticado no Brevo).
 */
export async function sendHtmlEmail(input: SendHtmlInput): Promise<{ ok: boolean; status: number; messageId?: string; message?: string }> {
  const key = getKey()
  if (!key) return { ok: false, status: 0, message: 'BREVO_API_KEY ausente' }

  const res = await postar('smtp/email', key, {
    sender: {
      email: process.env.BREVO_SENDER_EMAIL ?? 'noreply@emitirnotafacil.com.br',
      name: process.env.BREVO_SENDER_NAME ?? 'NotaFácil',
    },
    to: input.to,
    subject: input.subject,
    htmlContent: input.htmlContent,
    replyTo: input.replyTo,
    tags: input.tags,
  })
  if (!res) return SEM_RESPOSTA

  if (res.ok) {
    const json = await res.json().catch(() => ({})) as { messageId?: string }
    return { ok: true, status: res.status, messageId: json.messageId }
  }
  return { ok: false, status: res.status, message: await resumoDoErro(res) }
}
