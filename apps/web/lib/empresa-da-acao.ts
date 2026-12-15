import { NextResponse } from 'next/server'
import type { Session, SupabaseClient } from '@supabase/supabase-js'
import { empresasDaConta } from '@/lib/empresa'

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.emitirnotafacil.com.br'

type Recusa = { status: number; error: string; message: string }

/**
 * Confere por qual empresa a ação da tela vale (#341).
 *
 * `informada` é a empresa que a tela mostrou à pessoa. Numa conta com várias, ela
 * é obrigatória: a preferência gravada pode ter mudado em outra aba, e o que vale
 * é o que a pessoa viu. Quem confirma que a empresa é da conta é a API.
 *
 * Devolve a empresa a usar, ou null quando a conta tem uma só e não há escolha. Se
 * a segunda empresa aparecer logo depois desta conferência, a API recusa com o
 * mesmo 409 EMPRESA_NAO_INFORMADA, sem emitir nem gravar.
 */
export async function empresaDaAcao(
  supabase: SupabaseClient,
  userId: string,
  informada: unknown,
): Promise<{ empresaId: string | null } | { recusa: Recusa }> {
  const { ids, falhou } = await empresasDaConta(supabase, userId)
  return conferirEmpresa(ids, falhou, userId, informada)
}

/**
 * Empresa em que o cadastro da tela (cliente, link, automação) é gravado (#347).
 *
 * A regra é a mesma de `empresaDaAcao`, mas aqui o painel grava direto no banco:
 * devolve sempre o id, e só de empresa que está na conta.
 */
export async function empresaDoCadastro(
  supabase: SupabaseClient,
  userId: string,
  informada: unknown,
): Promise<{ empresaId: string } | { recusa: Recusa }> {
  const { ids, falhou } = await empresasDaConta(supabase, userId)
  if (!falhou && ids.length === 0) {
    return { recusa: { status: 400, error: 'NO_EMPRESA', message: 'Empresa ativa não resolvida' } }
  }

  const escolha = conferirEmpresa(ids, falhou, userId, informada)
  if ('recusa' in escolha) return escolha
  const empresaId = escolha.empresaId ?? ids[0]
  return ids.includes(empresaId) ? { empresaId } : { recusa: FORA_DA_CONTA }
}

const FORA_DA_CONTA: Recusa = {
  status: 409,
  error: 'EMPRESA_NAO_AUTORIZADA',
  message: 'A empresa mostrada na tela não está mais na sua conta. Recarregue a página. Nada foi enviado.',
}

function conferirEmpresa(
  ids: string[],
  falhou: boolean,
  userId: string,
  informada: unknown,
): { empresaId: string | null } | { recusa: Recusa } {
  if (falhou) {
    return { recusa: {
      status: 503,
      error: 'INTERNAL_ERROR',
      message: 'Não foi possível conferir a empresa agora. Nada foi enviado. Tente de novo em instantes.',
    } }
  }

  const id = typeof informada === 'string' && informada ? informada : null
  if (ids.length > 1) {
    if (id) return { empresaId: id }
    return { recusa: {
      status: 409,
      error: 'EMPRESA_NAO_INFORMADA',
      message: 'Sua conta tem mais de uma empresa. Recarregue a página e confira por qual delas quer continuar. Nada foi enviado.',
    } }
  }

  // Sem linha em empresas é o MEI antigo, que usa o próprio id do usuário.
  const unica = ids[0] ?? userId
  if (id && id !== unica) return { recusa: FORA_DA_CONTA }
  return { empresaId: null }
}

/**
 * Empresa cujos itens uma lista ou busca do painel traz (#372).
 *
 * Vale a que a tela mostrou (`informada`), se for da conta; sem ela, a ativa.
 * Devolve null só no MEI antigo, sem linha em empresas: não há o que separar.
 */
export async function empresaDaLista(
  supabase: SupabaseClient,
  userId: string,
  informada: string | null,
): Promise<{ empresaId: string | null } | { recusa: Recusa }> {
  const { ids, ativaId, falhou } = await empresasDaConta(supabase, userId)
  if (falhou) {
    return { recusa: {
      status: 503,
      error: 'INTERNAL_ERROR',
      message: 'Não foi possível conferir a empresa agora. Tente de novo em instantes.',
    } }
  }
  if (ids.length === 0 && (!informada || informada === userId)) return { empresaId: null }
  if (informada && !ids.includes(informada)) {
    return { recusa: {
      status: 409,
      error: 'EMPRESA_NAO_AUTORIZADA',
      message: 'A empresa mostrada na tela não está mais na sua conta. Recarregue a página.',
    } }
  }
  const empresaId = informada || ativaId
  if (empresaId) return { empresaId }
  return { recusa: {
    status: 409,
    error: 'EMPRESA_NAO_SELECIONADA',
    message: 'Escolha a empresa no menu do painel e tente de novo.',
  } }
}

export function responderRecusa({ status, error, message }: Recusa): NextResponse {
  return NextResponse.json({ error, message }, { status })
}

/**
 * Faz o POST na API pela empresa da tela. Conta com uma empresa usa a rota de
 * sempre; com várias, a rota que leva a empresa no caminho. Uma API anterior à
 * #341 não tem essa rota e responde 404, sem emitir nem gravar nada.
 */
export async function postarPelaEmpresa(p: {
  supabase: SupabaseClient
  session: Session
  informada: unknown
  /** rota de conta com uma empresa, ex.: /v1/nfse */
  rota: string
  /** final da rota com a empresa no caminho, ex.: nfse */
  acao: 'nfse' | 'certificate'
  body: BodyInit
  headers?: Record<string, string>
}): Promise<NextResponse> {
  const escolha = await empresaDaAcao(p.supabase, p.session.user.id, p.informada)
  if ('recusa' in escolha) return responderRecusa(escolha.recusa)

  const { empresaId } = escolha
  const caminho = empresaId ? `/v1/empresas/${encodeURIComponent(empresaId)}/${p.acao}` : p.rota

  let res: Response
  try {
    res = await fetch(`${API_BASE}${caminho}`, {
      method: 'POST',
      headers: { ...p.headers, Authorization: `Bearer ${p.session.access_token}` },
      body: p.body,
    })
  } catch (err) {
    console.error(`[api/${p.acao}] backend unreachable`, err)
    return NextResponse.json(
      { error: 'INTERNAL_ERROR', message: 'Serviço temporariamente indisponível' },
      { status: 503 },
    )
  }

  if (empresaId && res.status === 404) {
    return responderRecusa({
      status: 503,
      error: 'INTERNAL_ERROR',
      message: 'O sistema está sendo atualizado. Nada foi enviado. Tente de novo em alguns minutos.',
    })
  }

  const data = await res.json().catch(() => ({}))
  return NextResponse.json(data, { status: res.status })
}
