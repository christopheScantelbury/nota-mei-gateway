import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.emitirnotafacil.com.br'

export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return NextResponse.json({ message: 'Não autorizado' }, { status: 401 })

  const body = await req.json().catch(() => ({}))
  const email = typeof body?.email === 'string' ? body.email.trim() : ''
  if (!email) {
    return NextResponse.json({ message: 'E-mail obrigatório' }, { status: 400 })
  }

  // Verify ownership — RLS isolates by empresa_id (filtering by mei_id here would
  // miss notas emitted via the unified DPS/ME path, where mei_id is NULL).
  const { data: nota } = await supabase
    .from('notas_fiscais')
    .select('id, status')
    .eq('id', params.id)
    .single()

  if (!nota) return NextResponse.json({ message: 'Nota não encontrada' }, { status: 404 })
  if (nota.status !== 'AUTORIZADA') {
    return NextResponse.json(
      { message: 'Apenas notas autorizadas podem ser enviadas por e-mail' },
      { status: 422 }
    )
  }

  // Delegate to the Go API which owns the email service
  const apiRes = await fetch(`${API_BASE}/v1/nfse/${params.id}/email`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email }),
  })

  if (!apiRes.ok) {
    const apiBody = await apiRes.json().catch(() => ({}))
    return NextResponse.json(
      { message: apiBody?.message ?? 'Falha ao enviar e-mail' },
      { status: apiRes.status }
    )
  }

  // 202 = não saiu agora, mas ficou na fila de e-mails e sai sozinho.
  const apiBody = await apiRes.json().catch(() => ({}))
  return NextResponse.json(
    { ok: true, enfileirado: apiBody?.enfileirado === true, message: apiBody?.message },
    { status: apiRes.status },
  )
}
