import type { SupabaseClient } from '@supabase/supabase-js'

export interface EmpresasDaConta {
  /** ids das empresas do usuário, da mais antiga para a mais nova. */
  ids: string[]
  /** a empresa ativa no painel; null se não há empresa ou falta escolher. */
  ativaId: string | null
  /** a lista não pôde ser lida: `ids` vazio não quer dizer "sem empresa". */
  falhou: boolean
}

/**
 * Empresas do usuário e qual está ativa no painel.
 *
 *  1. Se tem 1 empresa → essa.
 *  2. Se tem várias → usa user_preferences.empresa_id.
 *  3. Se não tem preferência salva → null (quem chama pede a escolha).
 *
 * A API segue a mesma regra para ler (apps/api/internal/auth/empresa_ativa.go).
 * Para emitir nota ou enviar certificado, a empresa ativa não basta: com várias
 * empresas, a tela tem de dizer qual mostrou (lib/empresa-da-acao.ts, #341).
 */
export async function empresasDaConta(
  supabase: SupabaseClient,
  userId: string,
): Promise<EmpresasDaConta> {
  const { data: empresas, error } = await supabase
    .from('empresas')
    .select('id')
    .eq('user_id', userId)
    .order('created_at', { ascending: true })
    .returns<{ id: string }[]>()

  const ids = (empresas ?? []).map((e) => e.id)
  if (ids.length <= 1) return { ids, ativaId: ids[0] ?? null, falhou: Boolean(error) }

  const { data: prefs } = await supabase
    .from('user_preferences')
    .select('empresa_id')
    .eq('user_id', userId)
    .maybeSingle<{ empresa_id: string | null }>()

  const ativaId = ids.find((id) => id === prefs?.empresa_id) ?? null
  return { ids, ativaId, falhou: false }
}

/** Só o id da empresa ativa (null: sem empresa, ou falta escolher). */
export async function getActiveEmpresaId(
  supabase: SupabaseClient,
  userId: string,
): Promise<string | null> {
  return (await empresasDaConta(supabase, userId)).ativaId
}
