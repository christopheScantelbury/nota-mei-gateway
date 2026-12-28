export const metadata = { title: 'Plano & Faturamento' }

import { redirect } from 'next/navigation'
import type { SupabaseClient } from '@supabase/supabase-js'
import FalarComSuporte from '@/components/dashboard/FalarComSuporte'
import { createClient } from '@/lib/supabase/server'
import { empresaDaTela } from '@/lib/empresa-da-tela'
import { historicoDaEmpresa, planoDaEmpresa, ultimaAssinatura } from '@/lib/plano-da-empresa'
import { assinaturaCobra, explicarAssinatura } from '@/lib/stripe/assinatura'
import FraseDaEmpresa from '@/components/dashboard/FraseDaEmpresa'
import PlanoIndisponivel from '@/components/dashboard/PlanoIndisponivel'
import UsageChart from '@/components/dashboard/UsageChart'
import AvisoDoPortal from '@/components/dashboard/AvisoDoPortal'
import InvoiceList from '@/components/dashboard/InvoiceList'
import CheckoutModal from '@/components/dashboard/CheckoutModal'
import { formatBRL } from '@/lib/format'
import { getBillingPlans } from '@/lib/pricing/billing-plans'


function currentCompetencia() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

function formatCompetenciaShort(comp: string) {
  const [year, month] = comp.split('-')
  const names = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez']
  return `${names[parseInt(month, 10) - 1]}/${year.slice(2)}`
}

/** Generate last N months as "AAAA-MM" strings (most recent first) */
function lastMonths(n: number): string[] {
  const result: string[] = []
  const now = new Date()
  for (let i = 0; i < n; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
    result.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`)
  }
  return result
}

// Catálogo de planos vem do banco via getBillingPlans() (2026-06-25).
// Antes eram arrays hardcoded que defasavam do banco/Stripe — ex: ME Pro
// mostrava R$149,90/50 notas enquanto o Stripe já cobrava R$129,90/100.

interface HistoricoRow {
  competencia: string
  plano_nome: string
  total_emitidas: number
  emissoes_limite: number
}

/** Tipo da empresa da tela. Sem linha em empresas é o MEI antigo. null: a consulta falhou. */
async function tipoDaEmpresa(
  supabase: SupabaseClient,
  dono: { id: string | null; userId: string },
): Promise<string | null> {
  if (!dono.id) return 'MEI'
  const { data, error } = await supabase
    .from('empresas')
    .select('tipo')
    .eq('user_id', dono.userId)
    .eq('id', dono.id)
    .maybeSingle<{ tipo: string }>()
  if (error || !data) {
    console.error('[billing] falha ao consultar o tipo da empresa', { code: error?.code || 'sem código' })
    return null
  }
  return data.tipo
}

export default async function BillingPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const competencia = currentCompetencia()
  const months6 = lastMonths(6)
  const empresa = await empresaDaTela(supabase, user.id)
  const dono = { id: empresa.id, userId: user.id }

  // Parallel fetches
  const [plano, historico6, tipo, ultima] = await Promise.all([
    planoDaEmpresa(supabase, dono),
    historicoDaEmpresa(supabase, dono, months6), // chart + history table
    tipoDaEmpresa(supabase, dono),
    ultimaAssinatura(supabase, dono),
  ])

  // Sem saber o plano, a assinatura ou o tipo da empresa, a tela não mostra uso nem oferece
  // contratação: quem já assina poderia contratar de novo, ou ver o catálogo errado.
  if (!plano || !tipo || ultima.falhou) {
    return (
      <div className="p-4 sm:p-8 max-w-4xl">
        <h1 className="font-display text-3xl font-extrabold mb-8">Plano &amp; Faturamento</h1>
        <PlanoIndisponivel className="" />
      </div>
    )
  }

  // Contratar com uma assinatura cobrando abriria uma segunda cobrança. O servidor
  // recusa; a tela já explica e leva ao suporte (#383).
  const assinatura = assinaturaCobra(ultima.assinatura?.status) ? ultima.assinatura : null
  const temAssinatura = !!(plano.assinaturaId || assinatura)

  // Os planos à venda são os do tipo da empresa da tela, a mesma que o checkout usa.
  const planosDisponiveis = await getBillingPlans(tipo === 'MEI')

  const { nome: planoNome, limite, emitidas: totalEmitidas, assinaturaStatus: subStatus } = plano
  const usagePct = Math.min(100, Math.round((totalEmitidas / limite) * 100))

  // Build chart data (last 6 months, oldest→newest for left-to-right display)
  const histMap = new Map((historico6 ?? []).map(r => [r.competencia, r]))
  const chartData = [...months6].reverse().map(m => {
    const row = histMap.get(m)
    return {
      mes:      formatCompetenciaShort(m),
      emitidas: row?.emitidas ?? 0,
      limite:   row?.plano?.limite ?? limite,
    }
  })

  // History table (sorted newest first)
  const historyRows: HistoricoRow[] = (historico6 ?? []).map(r => ({
    competencia:    r.competencia,
    plano_nome:     r.plano?.nome ?? '—',
    total_emitidas: r.emitidas,
    emissoes_limite: r.plano?.limite ?? 0,
  }))

  return (
    <div className="p-4 sm:p-8 max-w-4xl">
      <h1 className="font-display text-3xl font-extrabold mb-2">Plano &amp; Faturamento</h1>
      <p className="text-text-2 text-sm mb-8">
        Competência atual: <span className="text-text-1 font-medium">{competencia}</span>
      </p>

      <AvisoDoPortal />

      {/* Usage card */}
      <div className="rounded-xl border border-navy-600 bg-navy-700 p-6 mb-6">
        <div className="flex items-start justify-between mb-4">
          <div>
            <p className="text-xs text-text-2 uppercase tracking-wider font-semibold mb-1">Plano atual</p>
            <p className="font-display text-2xl font-extrabold">{planoNome}</p>
          </div>
          {subStatus && <SubStatusBadge status={subStatus} />}
        </div>
        <div className="mb-2 flex justify-between text-sm">
          <span className="text-text-2">Notas emitidas este mês</span>
          <span className="font-mono font-semibold">{totalEmitidas} / {limite}</span>
        </div>
        <div className="h-2 rounded-full bg-navy-600 overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${
              usagePct >= 100 ? 'bg-nota-rejeitada'
              : usagePct >= 80 ? 'bg-nota-processando'
              : 'bg-brand-cyan'
            }`}
            style={{ width: `${usagePct}%` }}
          />
        </div>
        <p className="text-xs text-text-2 mt-1.5">{usagePct}% do limite mensal utilizado</p>
        {plano.renovacaoEm && (
          <p className="text-xs text-text-2 mt-3">
            Renova em{' '}
            <span className="text-text-1">
              {new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long', timeZone: 'America/Sao_Paulo' }).format(new Date(plano.renovacaoEm))}
            </span>
          </p>
        )}
        {usagePct >= 100 && (
          <p className="text-xs text-nota-rejeitada mt-2">
            🔴 Limite atingido. <a href="/billing#planos" className="underline text-nota-upgrade">Faça upgrade</a> para continuar emitindo.
          </p>
        )}
      </div>

      {/* Portal button */}
      {temAssinatura && (
        <div className="rounded-xl border border-navy-600 p-5 mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <p className="font-medium mb-0.5">Gerenciar assinatura</p>
            <p className="text-sm text-text-2">Troque o método de pagamento ou cancele.</p>
          </div>
          <a
            href="/api/billing/portal"
            className="shrink-0 text-sm bg-navy-600 text-text-1 font-semibold px-4 py-2 rounded-lg hover:bg-navy-600/70 transition text-center"
          >
            Gerenciar Plano →
          </a>
        </div>
      )}

      {/* Usage chart — last 6 months */}
      <div className="rounded-xl border border-navy-600 bg-navy-700 p-6 mb-6">
        <h2 className="font-display text-lg font-bold mb-1">Emissões nos últimos 6 meses</h2>
        <p className="text-xs text-text-2 mb-4">Linha tracejada = limite do plano</p>
        {!historico6 ? (
          <div className="flex items-center justify-center h-32 text-text-2 text-sm">
            Não deu para carregar o histórico agora. Recarregue a página daqui a pouco.
          </div>
        ) : chartData.every(d => d.emitidas === 0) ? (
          <div className="flex items-center justify-center h-32 text-text-2 text-sm">
            Nenhuma emissão registrada nos últimos 6 meses.
          </div>
        ) : (
          <UsageChart data={chartData} />
        )}
      </div>

      {/* History — table on desktop, cards on mobile */}
      {historyRows.length > 0 && (
        <div className="rounded-xl border border-navy-600 overflow-hidden mb-8">
          <div className="bg-navy-700 px-5 py-3 border-b border-navy-600">
            <h2 className="font-display text-base font-bold">Histórico por competência</h2>
          </div>

          {/* ── Mobile: card list (< sm) ── */}
          <div className="sm:hidden divide-y divide-navy-600">
            {historyRows.map((r) => {
              const pct = r.emissoes_limite > 0 ? Math.min(100, Math.round((r.total_emitidas / r.emissoes_limite) * 100)) : 0
              const barColor = pct >= 100 ? 'bg-nota-rejeitada' : pct >= 80 ? 'bg-nota-processando' : 'bg-brand-cyan'
              return (
                <div key={r.competencia} className="p-4">
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-mono text-brand-cyan text-sm">{r.competencia}</span>
                    <span className="text-xs text-text-2">{r.plano_nome}</span>
                  </div>
                  <div className="flex items-baseline gap-1 mb-2">
                    <span className="font-mono text-lg font-semibold">{r.total_emitidas}</span>
                    <span className="text-xs text-text-2">/ {r.emissoes_limite} notas</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="flex-1 h-1.5 rounded-full bg-navy-600 overflow-hidden">
                      <div className={`h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
                    </div>
                    <span className="text-xs text-text-2 tabular-nums">{pct}%</span>
                  </div>
                </div>
              )
            })}
          </div>

          {/* ── Desktop: table (≥ sm) ── */}
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-navy-600">
                  {['Competência', 'Plano', 'Emitidas', 'Limite', 'Utilizado'].map(h => (
                    <th key={h} className="px-4 py-3 text-left text-xs font-semibold text-text-2 uppercase tracking-wider">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {historyRows.map((r, i) => {
                  const pct = r.emissoes_limite > 0 ? Math.min(100, Math.round((r.total_emitidas / r.emissoes_limite) * 100)) : 0
                  return (
                    <tr key={r.competencia} className={`border-b border-navy-600 last:border-0 ${i % 2 === 0 ? '' : 'bg-navy-700/30'}`}>
                      <td className="px-4 py-3 font-mono text-brand-cyan text-sm">{r.competencia}</td>
                      <td className="px-4 py-3 text-text-2">{r.plano_nome}</td>
                      <td className="px-4 py-3 font-mono">{r.total_emitidas}</td>
                      <td className="px-4 py-3 font-mono text-text-2">{r.emissoes_limite}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <div className="w-16 h-1.5 rounded-full bg-navy-600 overflow-hidden">
                            <div
                              className={`h-full rounded-full ${pct >= 100 ? 'bg-nota-rejeitada' : pct >= 80 ? 'bg-nota-processando' : 'bg-brand-cyan'}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="text-xs text-text-2">{pct}%</span>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Stripe invoices — client component, loads async */}
      {temAssinatura && <InvoiceList key={empresa.id} />}

      {/* Plan cards */}
      <div className="mb-4" id="planos">
        <h2 className="font-display text-xl font-bold">
          {assinatura ? 'Trocar de plano' : 'Escolha seu plano'}
        </h2>
        <FraseDaEmpresa empresa={empresa} className="mt-1">Planos para</FraseDaEmpresa>
        {assinatura && (
          <div role="status" className="mt-3 rounded-xl border border-navy-600 bg-navy-700 p-5">
            <p className="text-sm text-text-2">{explicarAssinatura(assinatura)}</p>
            <FalarComSuporte
              mensagem="Quero trocar o plano da minha assinatura."
              className="mt-2 text-sm text-brand-cyan hover:underline font-medium"
            />
          </div>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {planosDisponiveis.map((p) => {
          const isCurrent = p.name.toLowerCase() === planoNome.toLowerCase()
          return (
            <div
              key={p.key}
              className={`rounded-xl border p-5 flex flex-col gap-3 transition ${
                isCurrent
                  ? 'border-brand-cyan bg-brand-cyan/5'
                  : 'border-navy-600 hover:border-navy-600/70'
              }`}
            >
              <div className="flex items-center justify-between">
                <p className="font-semibold">{p.name}</p>
                {isCurrent && (
                  <span className="text-xs text-brand-cyan font-semibold border border-brand-cyan/30 rounded-full px-2 py-0.5">
                    Atual
                  </span>
                )}
              </div>
              <p className="text-2xl font-display font-extrabold">{p.price}</p>
              <p className="text-sm text-text-2">Até {p.limit.toLocaleString('pt-BR')} notas / mês</p>
              {!isCurrent && !assinatura && (
                <CheckoutModal
                  planName={p.name}
                  planPrice={p.price}
                  planLimit={p.limit}
                  planoKey={p.key}
                  empresa={empresa}
                />
              )}
            </div>
          )
        })}
      </div>

      <p className="mt-8 text-sm text-text-2">
        Dúvidas sobre plano, cobrança ou nota fiscal da assinatura?{' '}
        <FalarComSuporte
          mensagem="Tenho uma dúvida sobre meu plano/cobrança."
          className="text-brand-cyan hover:underline font-medium"
        >
          Fale com o suporte
        </FalarComSuporte>
      </p>
    </div>
  )
}

function SubStatusBadge({ status }: { status: string }) {
  const map: Record<string, { label: string; cls: string }> = {
    active:   { label: 'Ativa',     cls: 'text-nota-autorizada border-nota-autorizada/30 bg-nota-autorizada/10'   },
    past_due: { label: 'Em atraso', cls: 'text-nota-processando border-nota-processando/30 bg-nota-processando/10' },
    canceled: { label: 'Cancelada', cls: 'text-nota-cancelada border-nota-cancelada/30 bg-nota-cancelada/10'       },
    trialing: { label: 'Trial',     cls: 'text-brand-cyan border-brand-cyan/30 bg-brand-cyan/10'                   },
  }
  const { label, cls } = map[status] ?? { label: status, cls: 'text-text-2 border-navy-600' }
  return (
    <span className={`text-xs font-semibold border rounded-full px-2.5 py-0.5 ${cls}`}>
      {label}
    </span>
  )
}
