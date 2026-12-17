export const metadata = { title: 'Notas Fiscais' }

import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { empresaDaTela } from '@/lib/empresa-da-tela'
import StatusBadge from '@/components/ui/StatusBadge'
import FraseDaEmpresa from '@/components/dashboard/FraseDaEmpresa'
import NotasFilterBar from '@/components/dashboard/NotasFilterBar'
import ExportCSVButton from '@/components/dashboard/ExportCSVButton'
import ISSBadge from '@/components/nota/ISSBadge'
import { EmptyStateME } from './components/EmptyStateME'
import { NotaActionsMenu } from './components/NotaActionsMenu'
import type { Nota, NotaStatus } from '@/lib/types'
import { formatBRL } from '@/lib/format'

const PAGE_SIZE = 20

const VALID_STATUSES: NotaStatus[] = ['PROCESSANDO', 'AUTORIZADA', 'REJEITADA', 'CANCELADA', 'ERRO_TEMPORARIO']

const SORT_COLUMNS: Record<string, string> = {
  data:    'created_at',
  tomador: 'tomador_nome',
  valor:   'valor_servico',
  status:  'status',
}

function formatDate(iso: string | null) {
  if (!iso) return '—'
  return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' }).format(new Date(iso))
}

function buildParams(base: Record<string, string | undefined>, overrides: Record<string, string>): string {
  const p = new URLSearchParams()
  Object.entries({ ...base, ...overrides }).forEach(([k, v]) => {
    if (v) p.set(k, v)
  })
  return p.toString() ? `?${p.toString()}` : ''
}

interface SortLinkProps {
  col: string
  label: string
  currentSort?: string
  currentOrder?: string
  base: Record<string, string | undefined>
}

function SortLink({ col, label, currentSort, currentOrder, base }: SortLinkProps) {
  const isActive = currentSort === col
  const nextOrder = isActive && currentOrder === 'asc' ? 'desc' : 'asc'
  const href = `/notas${buildParams(base, { sort: col, order: nextOrder, page: '1' })}`
  return (
    <Link href={href} className="flex items-center gap-1 hover:text-brand-cyan transition group">
      {label}
      <span className={`text-xs ${isActive ? 'text-brand-cyan' : 'text-navy-600 group-hover:text-brand-cyan'}`}>
        {isActive ? (currentOrder === 'asc' ? '↑' : '↓') : '↕'}
      </span>
    </Link>
  )
}

export default async function NotasPage(
  props: {
    searchParams: Promise<{ page?: string; status?: string; q?: string; sort?: string; order?: string; competencia?: string }>
  }
) {
  const searchParams = await props.searchParams
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const tela = await empresaDaTela(supabase, user.id)

  // Dados do aviso de lista vazia, que só existe para conta com uma empresa.
  const { data: empresa } = await supabase
    .from('empresas')
    .select('id, razao_social, regime_tributario, trial_me, cert_secret_arn, tipo')
    .eq('id', user.id)
    .single()

  const page = Math.max(1, Number(searchParams.page ?? '1'))
  const from = (page - 1) * PAGE_SIZE
  const to   = from + PAGE_SIZE - 1

  const statusFilter = VALID_STATUSES.includes(searchParams.status as NotaStatus)
    ? (searchParams.status as NotaStatus)
    : undefined
  const q           = searchParams.q?.trim()
  const sortKey     = searchParams.sort && SORT_COLUMNS[searchParams.sort] ? searchParams.sort : 'data'
  const sortCol     = SORT_COLUMNS[sortKey]
  const ascending   = searchParams.order === 'asc'
  const competencia = searchParams.competencia

  let query = supabase
    .from('notas_fiscais')
    .select('*', { count: 'exact' })

  // A lista é da empresa ativa (#347). O MEI antigo, sem linha em empresas, fica
  // só com a regra de acesso do banco.
  if (tela.id) query = query.eq('empresa_id', tela.id)

  if (statusFilter)  query = query.eq('status', statusFilter)
  if (competencia)   query = query.eq('competencia', competencia)
  if (q) {
    const isNumeric = /^\d+$/.test(q)
    if (isNumeric) {
      query = query.or(`tomador_nome.ilike.%${q}%,tomador_doc.ilike.%${q}%,numero_rps.eq.${q}`)
    } else {
      query = query.or(`tomador_nome.ilike.%${q}%,tomador_doc.ilike.%${q}%`)
    }
  }

  query = query.order(sortCol, { ascending }).range(from, to)

  const { data: notas, count, error } = await query.returns<Nota[]>()

  // Base params for pagination links (preserve all filters)
  const filterBase: Record<string, string | undefined> = {
    status: statusFilter,
    q: q || undefined,
    sort: sortKey !== 'data' ? sortKey : undefined,
    order: searchParams.order,
    competencia,
  }

  // Página que a empresa ativa não tem, como depois de trocar de empresa. O banco
  // responde com erro, ou com a lista vazia quando o total acaba na página anterior.
  const foraDaLista = error ? error.code === 'PGRST103' : !notas?.length
  if (page > 1 && foraDaLista) redirect(`/notas${buildParams(filterBase, {})}`)

  // Tipo da empresa que emitiu cada nota, para as ações do menu. A consulta acima
  // (id = usuário) não acha a ME cadastrada como ME, que tem id próprio (#339).
  const { data: empresas } = await supabase
    .from('empresas')
    .select('id, tipo')
    .returns<{ id: string; tipo: string }[]>()
  const tipoDaEmpresa = new Map<string | null, string>(empresas?.map(e => [e.id, e.tipo]))

  const totalPages = Math.ceil((count ?? 0) / PAGE_SIZE)
  const rows = notas ?? []

  return (
    <div className="p-4 sm:p-8">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
        <div>
          <h1 className="font-display text-3xl font-extrabold">Notas Fiscais</h1>
          <p className="text-text-2 mt-1 text-sm">
            {count ?? 0} nota{count !== 1 ? 's' : ''} encontrada{count !== 1 ? 's' : ''}
          </p>
          <FraseDaEmpresa empresa={tela} className="mt-1">Notas de</FraseDaEmpresa>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <ExportCSVButton notas={rows} />
          <Link
            href="/notas/repetir"
            className="text-sm border border-navy-600 text-text-1 font-medium px-4 py-2 rounded-lg hover:border-brand-cyan transition whitespace-nowrap"
          >
            Virada do mês
          </Link>
          <Link
            href="/notas/nova"
            className="text-sm bg-brand-cyan text-navy-900 font-semibold px-4 py-2 rounded-lg hover:opacity-90 transition whitespace-nowrap"
          >
            + Emitir nova nota
          </Link>
        </div>
      </div>

      <NotasFilterBar
        currentStatus={statusFilter}
        currentQ={q}
        currentCompetencia={competencia}
      />

      {rows.length === 0 ? (
        empresa && !tela.nome && !statusFilter && !q && !competencia ? (
          <EmptyStateME empresa={{
            razaoSocial: empresa.razao_social,
            regimeTributario: empresa.regime_tributario ?? 'SIMPLES_NACIONAL',
            trialMe: empresa.trial_me ?? false,
            certSecretArn: empresa.cert_secret_arn,
          }} />
        ) : (
          <EmptyState hasFilters={!!(statusFilter || q || competencia)} />
        )
      ) : (
        <>
          {/* ── Mobile: card list (< sm) ── */}
          <div className="sm:hidden space-y-3">
            {rows.map((n) => (
              <div key={n.id} className="rounded-xl border border-navy-600 bg-navy-700/50 p-4">
                {/* Top row: tomador + valor */}
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium truncate">{n.tomador_nome ?? '—'}</p>
                    {n.tomador_doc && (
                      <p className="text-xs text-text-2 mt-0.5">{n.tomador_doc}</p>
                    )}
                  </div>
                  <p className="font-mono text-sm shrink-0 text-right">{formatBRL(n.valor_servico)}</p>
                </div>

                {/* Badges */}
                <div className="flex flex-wrap items-center gap-1.5 mb-3">
                  <StatusBadge status={n.status} erroCodigo={n.erro_codigo} />
                  <ISSBadge regime={n.regime_tributario} issRetido={n.iss_retido} compact />
                </div>

                {/* Footer row: competência/date + actions */}
                <div className="flex items-center justify-between text-xs text-text-2">
                  <span>
                    <span className="font-mono text-brand-cyan">#{n.numero_rps}</span>
                    {' · '}{n.competencia ?? '—'}
                    {' · '}{formatDate(n.emitida_em ?? n.created_at)}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <Link href={`/notas/${n.id}`} className="text-brand-cyan hover:underline">
                      Detalhes →
                    </Link>
                    <NotaActionsMenu
                      nota={{
                        id: n.id,
                        status: n.status,
                        emitida_em: n.emitida_em,
                        tomador_tipo: (n as any).tomador_tipo,
                      }}
                      empresaTipo={tipoDaEmpresa.get(n.empresa_id) ?? 'MEI'}
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* ── Desktop: table (≥ sm) ── */}
          <div className="hidden sm:block overflow-x-auto rounded-xl border border-navy-600">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-navy-700 border-b border-navy-600">
                  <th className="px-4 py-3 text-left text-xs font-semibold text-text-2 uppercase tracking-wider">
                    Nº RPS
                  </th>
                  <th className="px-4 py-3 text-left text-xs font-semibold text-text-2 uppercase tracking-wider">
                    <SortLink col="tomador" label="Tomador" currentSort={sortKey} currentOrder={searchParams.order} base={filterBase} />
                  </th>
                  <th className="px-4 py-3 text-left text-xs font-semibold text-text-2 uppercase tracking-wider">
                    <SortLink col="valor" label="Valor" currentSort={sortKey} currentOrder={searchParams.order} base={filterBase} />
                  </th>
                  <th className="px-4 py-3 text-left text-xs font-semibold text-text-2 uppercase tracking-wider">
                    Competência
                  </th>
                  <th className="px-4 py-3 text-left text-xs font-semibold text-text-2 uppercase tracking-wider">
                    <SortLink col="status" label="Status" currentSort={sortKey} currentOrder={searchParams.order} base={filterBase} />
                  </th>
                  <th className="px-4 py-3 text-left text-xs font-semibold text-text-2 uppercase tracking-wider">
                    <SortLink col="data" label="Emitida em" currentSort={sortKey} currentOrder={searchParams.order} base={filterBase} />
                  </th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody>
                {rows.map((n) => (
                  <tr
                    key={n.id}
                    className="border-b border-navy-600 last:border-0 hover:bg-navy-700/50 transition-colors"
                  >
                    <td className="px-4 py-3 font-mono text-brand-cyan">#{n.numero_rps}</td>
                    <td className="px-4 py-3">
                      <div className="font-medium truncate max-w-[180px]">{n.tomador_nome ?? '—'}</div>
                      {n.tomador_doc && <div className="text-xs text-text-2">{n.tomador_doc}</div>}
                    </td>
                    <td className="px-4 py-3 font-mono">{formatBRL(n.valor_servico)}</td>
                    <td className="px-4 py-3 text-text-2">{n.competencia ?? '—'}</td>
                    <td className="px-4 py-3">
                      <div className="flex flex-col gap-1">
                        <StatusBadge status={n.status} erroCodigo={n.erro_codigo} />
                        {/* ME-42: ISS recolhimento badge (compact) */}
                        <ISSBadge regime={n.regime_tributario} issRetido={n.iss_retido} compact />
                      </div>
                    </td>
                    <td className="px-4 py-3 text-text-2">{formatDate(n.emitida_em ?? n.created_at)}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <Link href={`/notas/${n.id}`} className="text-xs text-brand-cyan hover:underline">
                          Detalhes →
                        </Link>
                        <NotaActionsMenu
                          nota={{
                            id: n.id,
                            status: n.status,
                            emitida_em: n.emitida_em,
                            tomador_tipo: (n as any).tomador_tipo,
                          }}
                          empresaTipo={tipoDaEmpresa.get(n.empresa_id) ?? 'MEI'}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between mt-4 text-sm text-text-2">
              <span>Página {page} de {totalPages}</span>
              <div className="flex gap-2">
                {page > 1 && (
                  <Link
                    href={`/notas${buildParams(filterBase, { page: String(page - 1) })}`}
                    className="px-3 py-1 rounded border border-navy-600 hover:border-brand-cyan hover:text-brand-cyan transition"
                  >
                    ← Anterior
                  </Link>
                )}
                {page < totalPages && (
                  <Link
                    href={`/notas${buildParams(filterBase, { page: String(page + 1) })}`}
                    className="px-3 py-1 rounded border border-navy-600 hover:border-brand-cyan hover:text-brand-cyan transition"
                  >
                    Próxima →
                  </Link>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function EmptyState({ hasFilters }: { hasFilters: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center rounded-xl border border-navy-600 border-dashed">
      <span className="text-5xl mb-4">🧾</span>
      <h3 className="font-display font-bold text-xl mb-2">
        {hasFilters ? 'Nenhuma nota encontrada' : 'Nenhuma nota emitida'}
      </h3>
      <p className="text-text-2 text-sm max-w-xs">
        {hasFilters
          ? 'Tente ajustar os filtros ou limpar a busca.'
          : 'Emita sua primeira NFS-e pelo dashboard ou via API.'}
      </p>
      {!hasFilters && (
        <Link
          href="/notas/nova"
          className="mt-6 text-sm bg-brand-cyan text-navy-900 font-semibold px-5 py-2.5 rounded-lg hover:opacity-90 transition"
        >
          + Emitir nova nota
        </Link>
      )}
    </div>
  )
}
