import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { empresaDaAcao, responderRecusa } from '@/lib/empresa-da-acao'

// PATCH /api/profile
//
// Atualiza dados editáveis do perfil. Suporta tanto MEI legacy (meis table)
// quanto ME/EPP (empresas table). Aplica update em qualquer tabela onde o
// usuário tem row — auth.uid() bate via id (MEI legacy) ou user_id (ME/EPP).
//
// Body aceito (todos opcionais, pelo menos um obrigatório):
//   { razao_social, inscricao_municipal, regime_apuracao_sn }
// mais `empresa_id`, a empresa mostrada na tela: obrigatório em conta com várias
// empresas, senão os dados de uma iriam para todas (#341).
export async function PATCH(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })
  }

  let body: { empresa_id?: string; razao_social?: string; inscricao_municipal?: string; regime_apuracao_sn?: number }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'VALIDATION_ERROR', message: 'JSON inválido' }, { status: 422 })
  }

  // Monta o patch dinâmico — só inclui campos efetivamente enviados.
  const patch: Record<string, string | number | null> = {}

  if (body.razao_social !== undefined) {
    const v = body.razao_social.trim()
    if (!v) {
      return NextResponse.json(
        { error: 'VALIDATION_ERROR', message: 'Razão social não pode ser vazia' },
        { status: 422 },
      )
    }
    patch.razao_social = v
  }

  if (body.inscricao_municipal !== undefined) {
    const v = body.inscricao_municipal.trim()
    // IM vazia = limpar campo (null no banco). 1-15 dígitos/caracteres
    // alfanuméricos é o range comum pra IM municipal.
    if (v && !/^[\dA-Za-z./-]{1,30}$/.test(v)) {
      return NextResponse.json(
        {
          error: 'VALIDATION_ERROR',
          message: 'Inscrição Municipal inválida — use apenas dígitos, letras, ponto, barra ou hífen.',
        },
        { status: 422 },
      )
    }
    patch.inscricao_municipal = v || null
  }

  // #279 — regime de apuração do Simples (só ME/EPP optante; MEI ignora).
  if (body.regime_apuracao_sn !== undefined) {
    if (![1, 2, 3].includes(body.regime_apuracao_sn)) {
      return NextResponse.json(
        { error: 'VALIDATION_ERROR', message: 'Regime de apuração do Simples inválido (1, 2 ou 3).' },
        { status: 422 },
      )
    }
    patch.regime_apuracao_sn = body.regime_apuracao_sn
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json(
      { error: 'VALIDATION_ERROR', message: 'Nenhum campo enviado pra atualização.' },
      { status: 422 },
    )
  }

  const escolha = await empresaDaAcao(supabase, user.id, body.empresa_id)
  if ('recusa' in escolha) return responderRecusa(escolha.recusa)
  const { empresaId } = escolha // null = conta com uma empresa

  const nowISO = new Date().toISOString()

  // 1. Tenta atualizar em `empresas` (ME/EPP novo path) via user_id
  const atualizacao = supabase
    .from('empresas')
    .update({ ...patch, updated_at: nowISO })
    .eq('user_id', user.id)
  const { data: empUpdated, error: empErr } = await (
    empresaId ? atualizacao.eq('id', empresaId) : atualizacao
  ).select('id')

  if (empErr) {
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: empErr.message },
      { status: 500 },
    )
  }

  if (empresaId && !empUpdated?.length) {
    return responderRecusa({
      status: 403,
      error: 'EMPRESA_NAO_AUTORIZADA',
      message: 'Esta empresa não pertence à sua conta. Recarregue a página.',
    })
  }

  // 2. Tenta atualizar em `meis` (MEI legacy ARCH-03) onde id = auth.uid
  //    Mesmo se #1 já atualizou (caso de MEI com mirror), atualizamos
  //    o `meis` pro dashboard MEI ler. razao_social vai pros 2; IM só
  //    faz sentido no empresas (meis não tem essa coluna no schema).
  const meiPatch: Record<string, string | number | null> = {}
  if (patch.razao_social !== undefined) meiPatch.razao_social = patch.razao_social
  meiPatch.updated_at = nowISO

  // Em conta com várias empresas, só se a da tela for a MEI (mesmo id do usuário).
  const ehMei = !empresaId || empresaId === user.id
  if (ehMei && Object.keys(meiPatch).length > 1) { // > 1 porque updated_at sempre
    await supabase.from('meis').update(meiPatch).eq('id', user.id)
    // não falha se nada bater — caso ME/EPP puro sem meis mirror
  }

  return NextResponse.json({
    ok: true,
    updated: Object.keys(patch),
    empresas_updated: (empUpdated ?? []).length,
  })
}
