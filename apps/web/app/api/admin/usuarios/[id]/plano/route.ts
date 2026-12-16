import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.emitirnotafacil.com.br'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const ehUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v)

const SEM_CONFIRMACAO = 'Não deu para confirmar a troca. Recarregue a página e confira o plano atual.'

const recusar = (status: number, error: string, message: string) =>
  NextResponse.json({ error, message }, { status })

/**
 * PATCH /api/admin/usuarios/[id]/plano
 * Body: { empresa_id, plano_id }
 *
 * Dá um plano, sem cobrança, a uma empresa da conta [id]. Repassa à API com a sessão de
 * quem pediu: é ela que confere a permissão e a assinatura, e que grava (#384).
 */
export async function PATCH(request: NextRequest, props: { params: Promise<{ id: string }> }) {
  const { id: contaId } = await props.params
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return recusar(401, 'UNAUTHORIZED', 'Sua sessão acabou. Entre de novo.')

  const body = (await request.json().catch(() => null)) as { empresa_id?: unknown; plano_id?: unknown } | null
  const empresaId = body?.empresa_id
  const planoId = body?.plano_id
  if (!ehUuid(contaId) || !ehUuid(empresaId) || !ehUuid(planoId)) {
    return recusar(422, 'VALIDATION_ERROR', 'Informe a empresa e o plano.')
  }

  let res: Response
  try {
    res = await fetch(`${API_BASE}/v1/auth/admin/empresas/${empresaId}/plano`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ conta_id: contaId, plano_id: planoId }),
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    console.error('[admin/plano] a API não respondeu')
    return recusar(503, 'SEM_CONFIRMACAO', SEM_CONFIRMACAO)
  }

  const resposta = (await res.json().catch(() => null)) as
    { plano?: string; vale_agora?: boolean; error?: string; message?: string } | null
  if (res.status === 401) return recusar(401, 'UNAUTHORIZED', 'Sua sessão acabou. Entre de novo.')
  if (res.ok && resposta?.plano) {
    return NextResponse.json({ plano: resposta.plano, vale_agora: resposta.vale_agora === true })
  }
  // INTERNAL_ERROR é o erro genérico da API, com texto que não é para a tela.
  if (!res.ok && resposta?.error && resposta.message && resposta.error !== 'INTERNAL_ERROR') {
    return recusar(res.status, resposta.error, resposta.message)
  }
  console.error('[admin/plano] resposta inesperada da API', { status: res.status })
  return recusar(502, 'SEM_CONFIRMACAO', SEM_CONFIRMACAO)
}
