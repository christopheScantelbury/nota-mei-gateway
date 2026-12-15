import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { postarPelaEmpresa } from '@/lib/empresa-da-acao'

/**
 * Dashboard certificate-upload proxy.
 *
 * Authentication: the Go backend's /v1/auth/certificate endpoint accepts BOTH
 * `sk_…` API keys (B2B) and Supabase JWTs (dashboard) via the hybrid auth
 * middleware. We forward the user's session access_token so the user does not
 * need to know or paste their API key.
 *
 * Body: multipart/form-data with `certificado` and `senha_certificado` fields,
 * mais `empresa_id`: a empresa mostrada na tela, que decide a rota e não segue
 * para a API (ver lib/empresa-da-acao.ts, #341).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })
  }

  // Forward the multipart form data exactly as received so field names
  // stay in sync with the backend (`certificado` + `senha_certificado`).
  const formData = await request.formData()
  const informada = formData.get('empresa_id')
  formData.delete('empresa_id')

  return postarPelaEmpresa({
    supabase,
    session,
    informada,
    rota: '/v1/auth/certificate',
    acao: 'certificate',
    body: formData,
  })
}
