import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { SESSAO_EXPIRADA } from '@/lib/notas/cancelamento'

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.emitirnotafacil.com.br'

// O PDF abre em outra aba: o erro é uma frase legível, não JSON (#339).
const erro = (status: number, texto: string) =>
  new NextResponse(texto, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })

const INDISPONIVEL = 'Não foi possível abrir o PDF agora. Feche esta aba e tente de novo em alguns minutos.'

// Proxies GET /v1/nfse/:id/pdf forwarding the user's Supabase JWT. The backend
// either 3xx-redirects to a presigned S3 URL / public consulta page (no auth
// needed once there) or streams the PDF bytes directly. We can't link the
// browser straight at the API because <a href> navigations carry no auth header.
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return erro(401, SESSAO_EXPIRADA)

  let backendRes: Response
  try {
    backendRes = await fetch(`${API_BASE}/v1/nfse/${params.id}/pdf`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
      redirect: 'manual',
    })
  } catch (err) {
    console.error('[api/notas/pdf] API inacessível', err)
    return erro(503, INDISPONIVEL)
  }

  // Backend redirected to a presigned S3 URL or the public consultation page.
  if (backendRes.status >= 300 && backendRes.status < 400) {
    const location = backendRes.headers.get('location')
    if (location) return NextResponse.redirect(location)
  }

  if (backendRes.status === 401) return erro(401, SESSAO_EXPIRADA)
  if (!backendRes.ok) {
    const body = (await backendRes.json().catch(() => ({}))) as { message?: string }
    return erro(backendRes.status, body.message ? `Não foi possível abrir o PDF: ${body.message}.` : INDISPONIVEL)
  }

  // Backend streamed the PDF bytes directly.
  const buf = await backendRes.arrayBuffer()
  return new NextResponse(buf, {
    status: 200,
    headers: {
      'Content-Type': backendRes.headers.get('content-type') ?? 'application/pdf',
      'Content-Disposition':
        backendRes.headers.get('content-disposition') ?? `inline; filename="nfse-${params.id}.pdf"`,
    },
  })
}
