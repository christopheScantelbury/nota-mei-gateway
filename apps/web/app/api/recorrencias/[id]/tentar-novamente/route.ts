import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { SESSAO_EXPIRADA } from '@/lib/notas/cancelamento'

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.emitirnotafacil.com.br'

// Repetir o pedido é seguro (a API responde 202 de novo).
const SEM_RESPOSTA = 'Não conseguimos registrar o pedido agora. Tente de novo em instantes.'

const erro = (status: number, message: string) => NextResponse.json({ message }, { status })

// POST /api/recorrencias/:id/tentar-novamente — repassa à API Go com o token da
// sessão. Quem confere o dono e grava os campos de controle é a API.
export async function POST(_req: Request, props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return erro(401, SESSAO_EXPIRADA)

  let res: Response
  try {
    res = await fetch(`${API_BASE}/v1/recorrencias/${encodeURIComponent(id)}/tentar-novamente`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
  } catch (err) {
    console.error('[api/recorrencias/tentar-novamente] API inacessível', err)
    return erro(503, SEM_RESPOSTA)
  }

  if (res.status === 202) return NextResponse.json({ ok: true }, { status: 202 })

  const body = await res.json().catch(() => null)
  if (res.status === 401) return erro(401, SESSAO_EXPIRADA)
  if (res.status === 404) {
    // Sem o código da API, é uma versão dela que ainda não tem a rota.
    return body?.error === 'NOT_FOUND'
      ? erro(404, 'Não encontramos essa automação. Atualize a página.')
      : erro(503, 'O sistema está sendo atualizado. Tente de novo em alguns minutos.')
  }
  if (res.status === 409) {
    return erro(409, body?.error !== 'NAO_RECUSADA' && body?.message
      ? body.message
      : 'Essa automação não precisa mais de uma nova tentativa. Atualize a página.')
  }
  return erro(502, SEM_RESPOSTA)
}
