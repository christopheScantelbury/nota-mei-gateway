import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { postarPelaEmpresa } from '@/lib/empresa-da-acao'

// The dashboard emits notas AS THE LOGGED-IN USER by forwarding their Supabase
// JWT to the backend. The /v1 group uses the hybrid middleware, which accepts
// either an sk_… API key (B2B) or a Supabase JWT (dashboard) and resolves the
// same MEI/empresa context. This guarantees the nota is persisted under the
// user's own empresa_id — NOT a shared/sandbox key (which returns simulated,
// non-persisted notas).
//
// A tela manda junto `empresa_id`, a empresa que ela mostrou à pessoa. O campo
// decide a rota e não segue para a API (ver lib/empresa-da-acao.ts, #341).

export async function POST(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()

  if (!session) {
    return NextResponse.json({ error: 'UNAUTHORIZED', message: 'Sessão inválida' }, { status: 401 })
  }

  let body: Record<string, unknown> | null
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'VALIDATION_ERROR', message: 'JSON inválido' }, { status: 422 })
  }

  const { empresa_id: informada, ...nota } = body ?? {}
  return postarPelaEmpresa({
    supabase,
    session,
    informada,
    rota: '/v1/nfse',
    acao: 'nfse',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(nota),
  })
}
