import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { CANCELAMENTO_SEM_CONFIRMACAO, MOTIVOS_CANCELAMENTO, SESSAO_EXPIRADA } from '@/lib/notas/cancelamento'

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.emitirnotafacil.com.br'

const erro = (status: number, message: string) => NextResponse.json({ message }, { status })

const lerJSON = (texto: string) => {
  try { return JSON.parse(texto) } catch { return null }
}

// POST /api/notas/:id/cancelar — corpo { motivo: 1..4 } (MOTIVOS_CANCELAMENTO).
// Sem corpo nenhum é a aba aberta antes de existir motivo: vale o padrão da API.
// Repassa à API Go com o token da sessão; só responde ok quando ela confirma.
export async function POST(
  req: Request,
  props: { params: Promise<{ id: string }> }
) {
  const params = await props.params
  const supabase = await createClient()
  const {
    data: { session },
  } = await supabase.auth.getSession()

  if (!session) return erro(401, SESSAO_EXPIRADA)

  // null = não deu para ler o corpo; é diferente de vazio.
  const texto = await req.text().catch(() => null)
  let qs = ''
  if (texto !== '') {
    const corpo = texto === null ? null : lerJSON(texto)
    const motivo = MOTIVOS_CANCELAMENTO.find(m => m.valor === corpo?.motivo)
    if (!motivo) return erro(422, 'Escolha o motivo do cancelamento. Se ele não aparecer, atualize a página.')
    qs = '?' + new URLSearchParams({
      codigo_motivo: String(motivo.codigo),
      descricao_motivo: motivo.descricao,
    })
  }

  let apiRes: Response
  try {
    apiRes = await fetch(`${API_BASE}/v1/nfse/${params.id}${qs}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
  } catch (err) {
    console.error('[api/notas/cancelar] API inacessível', err)
    return erro(503, CANCELAMENTO_SEM_CONFIRMACAO)
  }

  const body = await apiRes.json().catch(() => null)
  if (apiRes.status === 401) return erro(401, SESSAO_EXPIRADA)
  // 5xx pode vir depois de a Receita já ter cancelado: não afirma que falhou.
  if (apiRes.status >= 500) {
    const detalhe = body?.message ? ` (${body.message})` : ''
    return erro(apiRes.status, CANCELAMENTO_SEM_CONFIRMACAO + detalhe)
  }
  if (!apiRes.ok) return erro(apiRes.status, body?.message ?? CANCELAMENTO_SEM_CONFIRMACAO)
  if (body?.status !== 'CANCELADA') return erro(502, CANCELAMENTO_SEM_CONFIRMACAO)

  return NextResponse.json({ ok: true })
}
