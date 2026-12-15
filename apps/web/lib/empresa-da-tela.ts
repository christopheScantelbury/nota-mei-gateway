import { redirect } from 'next/navigation'
import type { SupabaseClient } from '@supabase/supabase-js'
import { empresasDaConta } from '@/lib/empresa'

/** A empresa que a tela mostra e que os formulários dela mandam no pedido (#347). */
export interface EmpresaDaTela {
  /** null só no MEI antigo, que não tem linha em empresas. */
  id: string | null
  /** nome e CNPJ só vêm com várias empresas: com uma, não há o que esclarecer. */
  nome: string | null
  cnpj: string | null
}

/**
 * Empresa ativa, para as páginas do painel. Com várias empresas e nenhuma
 * escolhida, leva à escolha. Se a lista não puder ser lida, para com aviso: abrir
 * sem saber a empresa misturaria os dados delas.
 */
export async function empresaDaTela(supabase: SupabaseClient, userId: string): Promise<EmpresaDaTela> {
  const { ids, ativaId, falhou } = await empresasDaConta(supabase, userId)
  if (falhou) throw new Error('Não foi possível conferir a empresa agora. Tente de novo em instantes.')
  if (ids.length <= 1) return { id: ativaId, nome: null, cnpj: null }
  if (!ativaId) redirect('/seletor-empresa')

  const { data } = await supabase
    .from('empresas')
    .select('razao_social, cnpj')
    .eq('id', ativaId)
    .maybeSingle<{ razao_social: string; cnpj: string }>()
  if (!data) throw new Error('Não foi possível conferir a empresa agora. Tente de novo em instantes.')
  return { id: ativaId, nome: data.razao_social, cnpj: data.cnpj }
}
