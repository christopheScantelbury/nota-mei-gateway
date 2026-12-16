export const metadata = { title: 'Usuários' }

import type { User } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { codigoErro } from '@/lib/supabase/codigoErro'
import { planoAtende } from '@/lib/admin/plano-da-troca'
import ChangePlanButton from './ChangePlanButton'

interface Empresa {
  id: string
  user_id: string | null
  tipo: string
  razao_social: string
  cnpj: string
  trial_me: boolean | null
}

interface UsoDoMes {
  empresa_id: string
  total_emitidas: number
  planos: { id: string; nome: string; emissoes_limite: number } | null
}

interface Plano {
  id: string
  nome: string
  emissoes_limite: number
  tipo_empresa: string | null
}

/** Uma linha por empresa. Conta sem empresa fica com uma linha, sem plano. */
interface Linha {
  id: string
  email: string
  created_at: string
  isAdmin: boolean
  empresa: Empresa | null
  razao_social: string | null
  cnpj: string | null
  uso: UsoDoMes | undefined
}

export default async function AdminUsuariosPage() {
  const supabase = createAdminClient()
  const competencia = new Date().toISOString().slice(0, 7)

  const [contas, empresas, meis, usos, planos] = await Promise.all([
    supabase.auth.admin.listUsers({ perPage: 200 }),
    supabase.from('empresas').select('id, user_id, tipo, razao_social, cnpj, trial_me')
      .order('created_at').returns<Empresa[]>(),
    supabase.from('meis').select('id, razao_social, cnpj')
      .returns<{ id: string; razao_social: string; cnpj: string }[]>(),
    supabase.from('emissoes_mensais').select('empresa_id, total_emitidas, planos(id, nome, emissoes_limite)')
      .eq('competencia', competencia).returns<UsoDoMes[]>(),
    supabase.from('planos').select('id, nome, emissoes_limite, tipo_empresa').eq('ativo', true)
      .order('emissoes_limite').returns<Plano[]>(),
  ])

  const falhas = Object.entries({ contas, empresas, meis, usos, planos }).filter(([, r]) => r.error)
  for (const [consulta, { error }] of falhas) {
    console.error(`[admin/usuarios] falha ao ler ${consulta}`, { code: codigoErro(error!) })
  }

  const usoDaEmpresa = new Map((usos.data ?? []).map(u => [u.empresa_id, u]))
  const meiDaConta = new Map((meis.data ?? []).map(m => [m.id, m]))
  const empresasDaConta = new Map<string, Empresa[]>()
  for (const e of empresas.data ?? []) {
    const conta = e.user_id ?? e.id // no MEI antigo a empresa tem o id da conta
    empresasDaConta.set(conta, [...(empresasDaConta.get(conta) ?? []), e])
  }

  const users: User[] = contas.data.users
  const rows = users.flatMap((u): Linha[] => {
    const conta = {
      id: u.id,
      email: u.email ?? '',
      created_at: u.created_at,
      isAdmin: u.app_metadata?.role === 'admin',
    }
    const daConta = empresasDaConta.get(u.id)
    if (!daConta) {
      const mei = meiDaConta.get(u.id)
      return [{ ...conta, empresa: null, razao_social: mei?.razao_social ?? null, cnpj: mei?.cnpj ?? null, uso: undefined }]
    }
    return daConta.map(e => ({
      ...conta, empresa: e, razao_social: e.razao_social, cnpj: e.cnpj, uso: usoDaEmpresa.get(e.id),
    }))
  })

  function formatDate(iso: string) {
    return new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeZone: 'America/Sao_Paulo' }).format(new Date(iso))
  }

  return (
    <div className="p-8">
      <div className="mb-8 flex items-center justify-between">
        <div>
          <h1 className="font-display text-3xl font-extrabold text-text-1">Usuários</h1>
          <p className="text-text-2 mt-1 text-sm">{users.length} usuários cadastrados, uma linha por empresa</p>
        </div>
      </div>

      {falhas.length > 0 && (
        <p role="alert" className="mb-4 rounded-lg border border-nota-rejeitada/40 bg-nota-rejeitada/10 px-4 py-3 text-sm text-nota-rejeitada">
          Parte dos dados não carregou, então a lista pode estar incompleta. Recarregue a página antes de trocar um plano.
        </p>
      )}

      <div className="rounded-xl border border-navy-600 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-navy-700 border-b border-navy-600 text-xs text-text-2 uppercase tracking-wider">
                <th className="px-4 py-3 text-left">Email / Razão Social</th>
                <th className="px-4 py-3 text-left">CNPJ</th>
                <th className="px-4 py-3 text-left">Tipo</th>
                <th className="px-4 py-3 text-left">Plano</th>
                <th className="px-4 py-3 text-left">Uso ({competencia})</th>
                <th className="px-4 py-3 text-left">Cadastro</th>
                <th className="px-4 py-3 text-left">Role</th>
                <th className="px-4 py-3 text-left">Ações</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((u) => {
                const { empresa } = u
                const plano = u.uso?.planos
                const emitidas = u.uso?.total_emitidas ?? 0
                const pct = plano?.emissoes_limite
                  ? Math.min(100, Math.round((emitidas / plano.emissoes_limite) * 100))
                  : 0
                return (
                  <tr key={empresa?.id ?? u.id} className="border-b border-navy-600 last:border-0 hover:bg-navy-700/50 transition-colors">
                    <td className="px-4 py-3">
                      <div className="font-medium text-text-1 truncate max-w-[200px]">{u.email}</div>
                      {u.razao_social && (
                        <div className="text-xs text-text-2 truncate max-w-[200px]">{u.razao_social}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-text-2">{u.cnpj ?? '—'}</td>
                    <td className="px-4 py-3 text-xs text-text-2">{empresa?.tipo ?? '—'}</td>
                    <td className="px-4 py-3">
                      <span className={[
                        'text-xs font-semibold px-2 py-0.5 rounded-full',
                        plano?.nome === 'Business' ? 'bg-nota-upgrade/10 text-nota-upgrade' :
                        plano?.nome === 'Pro'      ? 'bg-brand-cyan/10 text-brand-cyan' :
                        plano?.nome === 'Basic'    ? 'bg-nota-autorizada/10 text-nota-autorizada' :
                        plano?.nome === 'Starter'  ? 'bg-nota-processando/10 text-nota-processando' :
                                                  'bg-navy-600 text-text-2',
                      ].join(' ')}>
                        {plano?.nome ?? (usos.error ? '—' : 'Sem plano')}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {plano?.emissoes_limite ? (
                        <div className="flex items-center gap-2">
                          <div className="w-20 h-1.5 bg-navy-600 rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full ${pct >= 90 ? 'bg-nota-rejeitada' : pct >= 70 ? 'bg-nota-processando' : 'bg-nota-autorizada'}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="text-xs text-text-2">{emitidas}/{plano.emissoes_limite}</span>
                        </div>
                      ) : (
                        <span className="text-xs text-text-2">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-text-2">{formatDate(u.created_at)}</td>
                    <td className="px-4 py-3">
                      {u.isAdmin ? (
                        <span className="text-xs font-bold text-nota-upgrade">ADMIN</span>
                      ) : (
                        <span className="text-xs text-text-2">user</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {!u.isAdmin && empresa && (
                        <ChangePlanButton
                          userId={u.id}
                          empresa={{ id: empresa.id, nome: empresa.razao_social, tipo: empresa.tipo }}
                          planoAtual={plano ?? null}
                          planos={(planos.data ?? []).filter(p => planoAtende(p.tipo_empresa, empresa.tipo))}
                          semLimiteHoje={!!empresa.trial_me && empresa.tipo !== 'MEI'}
                        />
                      )}
                      {!u.isAdmin && !empresa && !empresas.error && (
                        <span className="text-xs text-text-2">Sem empresa cadastrada</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
