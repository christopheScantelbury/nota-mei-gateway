import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { empresaDaLista, responderRecusa } from '@/lib/empresa-da-acao'
import type { ClienteAutocomplete } from '@/lib/types-cliente'

/**
 * GET /api/clientes/autocomplete?q=...&empresa_id=...
 *
 * Devolve até 10 clientes ativos que casam com o termo (razao_social, nome_fantasia ou documento).
 * Ordena por `ultima_emissao_em DESC` — clientes recentes aparecem primeiro.
 *
 * Traz só os clientes da empresa mostrada na tela; sem `empresa_id`, os da ativa (#372).
 *
 * Usado pelo combobox de nova nota, automação e template.
 */
export async function GET(request: NextRequest) {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  const sp = new URL(request.url).searchParams
  const escolha = await empresaDaLista(supabase, session.user.id, sp.get('empresa_id'))
  if ('recusa' in escolha) return responderRecusa(escolha.recusa)

  const q = sp.get('q')?.trim() ?? ''

  let query = supabase
    .from('clientes')
    .select('id, tipo, documento, razao_social, email, municipio_ibge, total_notas, ultima_emissao_em')
    .eq('ativo', true)
    .order('ultima_emissao_em', { ascending: false, nullsFirst: false })
    .order('razao_social', { ascending: true })
    .limit(10)
  if (escolha.empresaId) query = query.eq('empresa_id', escolha.empresaId)

  if (q.length > 0) {
    const numeric = q.replace(/\D/g, '')
    if (numeric.length >= 3) {
      query = query.or(`razao_social.ilike.%${q}%,nome_fantasia.ilike.%${q}%,documento.ilike.%${numeric}%`)
    } else {
      query = query.or(`razao_social.ilike.%${q}%,nome_fantasia.ilike.%${q}%`)
    }
  }

  const { data, error } = await query.returns<ClienteAutocomplete[]>()
  if (error) {
    console.error('[clientes/autocomplete]', error)
    return NextResponse.json({ error: 'INTERNAL_ERROR', message: error.message }, { status: 500 })
  }

  return NextResponse.json({ clientes: data ?? [] })
}
