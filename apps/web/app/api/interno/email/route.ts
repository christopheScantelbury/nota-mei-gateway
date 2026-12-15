// POST /api/interno/email — relay de e-mail usado SÓ pela API Go como último
// fallback (o Railway bloqueia SMTP de saída; a API HTTP do Brevo pode recusar
// por bloqueio de IP). Entrega pelo SMTP do Brevo a partir do Vercel.
//
// Auth: Authorization: Bearer <EMAIL_RELAY_SECRET> (mesmo valor no Railway).
// O remetente é fixo (EMAIL_FROM) — o relay não aceita "from" de fora.
import { NextResponse, type NextRequest } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import { enviarSmtp, ErroSmtp } from '@/lib/email/smtp'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 30

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const TIPO_RE = /^[a-z_]{1,40}$/

/** Etapa e código da falha, sem o texto do servidor (pode ter o destinatário). */
function resumoDaFalha(e: unknown): { etapa?: string; codigo?: string } {
  if (e instanceof ErroSmtp) return { etapa: e.etapa, codigo: e.codigo || undefined }
  // Falha de rede ou TLS: o Node dá um código fixo (ECONNREFUSED, CERT_HAS_EXPIRED…).
  const codigo = (e as { code?: unknown } | null)?.code
  return { codigo: typeof codigo === 'string' ? codigo : undefined }
}

function autorizado(req: NextRequest): boolean {
  const segredo = process.env.EMAIL_RELAY_SECRET
  if (!segredo) return false // sem segredo configurado o relay fica fechado
  const got = Buffer.from(req.headers.get('authorization') ?? '')
  const want = Buffer.from(`Bearer ${segredo}`)
  return got.length === want.length && timingSafeEqual(got, want)
}

export async function POST(req: NextRequest) {
  if (!autorizado(req)) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  let body: { to?: unknown; subject?: unknown; html?: unknown; tipo?: unknown }
  try { body = await req.json() } catch { body = {} }
  const to = typeof body.to === 'string' ? body.to.trim() : ''
  const subject = typeof body.subject === 'string' ? body.subject.slice(0, 300) : ''
  const html = typeof body.html === 'string' ? body.html : ''
  const tipo = typeof body.tipo === 'string' && TIPO_RE.test(body.tipo) ? body.tipo : 'desconhecido'
  if (!EMAIL_RE.test(to) || !subject || !html || html.length > 1_000_000) {
    return NextResponse.json({ error: 'VALIDATION_ERROR' }, { status: 422 })
  }

  const host = process.env.SMTP_HOST ?? 'smtp-relay.brevo.com'
  const user = process.env.SMTP_USER
  const pass = process.env.SMTP_PASS
  if (!user || !pass) {
    return NextResponse.json({ error: 'SMTP_NAO_CONFIGURADO' }, { status: 503 })
  }
  const from = process.env.EMAIL_FROM ?? 'NotaFácil <noreply@emitirnotafacil.com.br>'

  try {
    const messageId = await enviarSmtp(
      { host, port: Number(process.env.SMTP_PORT ?? 587), user, pass },
      { from, to, subject, html },
    )
    return NextResponse.json({ ok: true, message_id: messageId })
  } catch (e) {
    const falha = resumoDaFalha(e)
    console.error('[email-relay] falha SMTP', { tipo, ...falha })
    return NextResponse.json({ error: 'SMTP_FALHOU', ...falha }, { status: 502 })
  }
}
