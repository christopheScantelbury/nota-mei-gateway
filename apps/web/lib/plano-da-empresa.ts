import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePlanTier, type PlanTier } from '@/lib/plan-tier'

/**
 * Plano da empresa ativa (#311). É o único lugar do painel que lê o plano:
 * `emissoes_mensais` tem uma linha por empresa e mês, e sem o filtro de empresa a
 * consulta traz as de todas as empresas da conta. É a mesma linha que a API usa
 * para liberar a emissão.
 */
export interface PlanoDaEmpresa {
  nome: string
  tier: PlanTier
  /** notas por mês */
  limite: number
  emitidas: number
  renovacaoEm: string | null
  assinaturaId: string | null
  assinaturaStatus: string | null
}

export interface MesDoHistorico {
  competencia: string
  emitidas: number
  /** null: mês sem plano gravado */
  plano: { nome: string; limite: number } | null
}

/** De quem é o plano. `id` null só no MEI antigo, sem linha em empresas. */
interface Dono {
  id: string | null
  userId: string
}

interface Linha {
  total_emitidas: number
  renovacao_em: string | null
  stripe_subscription_id: string | null
  stripe_subscription_status: string | null
  planos: { nome: string; emissoes_limite: number } | null
}

const colunaDoDono = (dono: Dono): [string, string] =>
  dono.id ? ['empresa_id', dono.id] : ['mei_id', dono.userId]

/** Só o código: a mensagem do banco pode trazer dados da linha. */
function registrarFalha(consulta: string, erro: { code?: string }) {
  console.error(`[plano] falha ao consultar ${consulta}`, { code: erro.code || 'sem código' })
}

/** Mês atual em UTC ("AAAA-MM"), como a API grava. */
const competenciaAtual = () => new Date().toISOString().slice(0, 7)

/**
 * Plano do mês atual. Sem linha no mês, é o grátis (Trial, 5 notas).
 *
 * Devolve null quando a consulta falha. Não é Trial: quem chama mostra
 * <PlanoIndisponivel />, sem liberar o recurso pago nem oferecer upgrade a quem
 * já paga.
 *
 * `maisRecente` usa o último registro da empresa, de qualquer mês. É a regra das
 * telas de API Keys e Webhooks.
 */
export async function planoDaEmpresa(
  supabase: SupabaseClient,
  dono: Dono,
  { maisRecente = false }: { maisRecente?: boolean } = {},
): Promise<PlanoDaEmpresa | null> {
  const daEmpresa = supabase
    .from('emissoes_mensais')
    .select('total_emitidas, renovacao_em, stripe_subscription_id, stripe_subscription_status, planos(nome, emissoes_limite)')
    .eq(...colunaDoDono(dono))
  const { data, error } = await (maisRecente
    ? daEmpresa.order('created_at', { ascending: false }).limit(1)
    : daEmpresa.eq('competencia', competenciaAtual())
  ).maybeSingle<Linha>()

  if (error) {
    registrarFalha('o plano do mês', error)
    return null
  }
  const nome = data?.planos?.nome ?? 'Trial'
  return {
    nome,
    tier: resolvePlanTier(nome),
    limite: data?.planos?.emissoes_limite ?? 5,
    emitidas: data?.total_emitidas ?? 0,
    renovacaoEm: data?.renovacao_em ?? null,
    assinaturaId: data?.stripe_subscription_id ?? null,
    assinaturaStatus: data?.stripe_subscription_status ?? null,
  }
}

/**
 * Última assinatura gravada para a empresa, de qualquer mês: a linha do mês novo pode
 * ter nascido sem os dados dela. `assinatura` null: a empresa nunca assinou.
 */
export async function ultimaAssinatura(
  supabase: SupabaseClient,
  dono: Dono,
): Promise<{ falhou: boolean; assinatura: { id: string; status: string | null } | null }> {
  const { data, error } = await supabase
    .from('emissoes_mensais')
    .select('stripe_subscription_id, stripe_subscription_status')
    .eq(...colunaDoDono(dono))
    .neq('stripe_subscription_id', '')
    .order('competencia', { ascending: false })
    .limit(1)
    .maybeSingle<{ stripe_subscription_id: string; stripe_subscription_status: string | null }>()

  if (error) registrarFalha('a assinatura', error)
  return {
    falhou: !!error,
    assinatura: data && { id: data.stripe_subscription_id, status: data.stripe_subscription_status },
  }
}

/** Uso da empresa nos meses pedidos, do mais novo para o mais antigo. null: a consulta falhou. */
export async function historicoDaEmpresa(
  supabase: SupabaseClient,
  dono: Dono,
  competencias: string[],
): Promise<MesDoHistorico[] | null> {
  const { data, error } = await supabase
    .from('emissoes_mensais')
    .select('competencia, total_emitidas, planos(nome, emissoes_limite)')
    .eq(...colunaDoDono(dono))
    .in('competencia', competencias)
    .order('competencia', { ascending: false })
    .returns<{ competencia: string; total_emitidas: number; planos: Linha['planos'] }[]>()

  if (error) {
    registrarFalha('o histórico', error)
    return null
  }
  return (data ?? []).map(l => ({
    competencia: l.competencia,
    emitidas: l.total_emitidas,
    plano: l.planos && { nome: l.planos.nome, limite: l.planos.emissoes_limite },
  }))
}
