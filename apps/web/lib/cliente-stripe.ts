import type { SupabaseClient } from '@supabase/supabase-js'
import { empresasDaConta } from '@/lib/empresa'

export type ClienteStripe =
  | { situacao: 'ok'; clienteId: string }
  /** a empresa ativa nunca assinou */
  | { situacao: 'sem-assinatura' }
  /** várias empresas e nenhuma escolhida no painel */
  | { situacao: 'escolher-empresa' }
  /** a consulta falhou: não quer dizer "sem assinatura" */
  | { situacao: 'erro' }

type Linha = { stripe_customer_id: string | null }

/**
 * Cliente do Stripe da empresa ativa, para o portal e as faturas (#378).
 *
 * O webhook grava o cliente de ME/EPP em `empresas` e o de MEI em `meis`
 * (handleCheckoutCompleted, apps/api/internal/handler/stripe_webhook.go).
 *
 * A linha de `meis` tem o id do usuário, e a empresa MEI da conta tem esse mesmo
 * id. Quem migrou de MEI para ME continua com o id, então o cliente antigo ainda
 * é da mesma empresa. Para as outras empresas da conta, `meis` não é consultada.
 */
export async function clienteStripeDaEmpresa(
  supabase: SupabaseClient,
  userId: string,
): Promise<ClienteStripe> {
  const { ids, ativaId, falhou } = await empresasDaConta(supabase, userId)
  if (falhou) {
    console.error('[cliente-stripe] falha ao ler as empresas da conta')
    return { situacao: 'erro' }
  }
  if (ids.length > 1 && !ativaId) return { situacao: 'escolher-empresa' }

  let daEmpresa: string | null = null
  if (ativaId) {
    const { data, error } = await supabase
      .from('empresas')
      .select('tipo, stripe_customer_id')
      .eq('id', ativaId)
      .eq('user_id', userId)
      .maybeSingle<Linha & { tipo: string }>()
    if (error || !data) {
      console.error('[cliente-stripe] falha ao ler a empresa ativa', error?.code)
      return { situacao: 'erro' }
    }
    daEmpresa = data.stripe_customer_id
    if (daEmpresa && data.tipo !== 'MEI') return { situacao: 'ok', clienteId: daEmpresa }
  }

  let doMei: string | null = null
  if (!ativaId || ativaId === userId) {
    const { data, error } = await supabase
      .from('meis')
      .select('stripe_customer_id')
      .eq('id', userId)
      .maybeSingle<Linha>()
    if (error) {
      console.error('[cliente-stripe] falha ao ler o MEI', error.code)
      return { situacao: 'erro' }
    }
    doMei = data?.stripe_customer_id ?? null
  }

  const clienteId = doMei ?? daEmpresa
  return clienteId ? { situacao: 'ok', clienteId } : { situacao: 'sem-assinatura' }
}

/** Status e código do erro do Stripe. A mensagem fica de fora: ela cita o cliente. */
export async function erroDoStripe(res: Response): Promise<string> {
  const corpo = (await res.json().catch(() => null)) as { error?: { code?: string; type?: string } } | null
  return [res.status, corpo?.error?.type, corpo?.error?.code].filter(Boolean).join(' ')
}
