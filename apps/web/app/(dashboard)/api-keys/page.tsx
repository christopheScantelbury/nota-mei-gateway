export const metadata = { title: 'API Keys' }

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { empresaDaTela } from '@/lib/empresa-da-tela'
import { planoDaEmpresa } from '@/lib/plano-da-empresa'
import PlanoIndisponivel from '@/components/dashboard/PlanoIndisponivel'
import APIKeysManager from '@/components/dashboard/APIKeysManager'
import PlanGate from '@/components/dashboard/PlanGate'
import { hasFeature } from '@/lib/plans'

export type APIKey = {
  id: string
  /** null: criada na conta de desenvolvedor, antes de haver empresa */
  empresa_id?: string | null
  key_prefix: string
  label: string | null
  created_at: string
  revoked_at: string | null
}

export default async function APIKeysPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const empresa = await empresaDaTela(supabase, user.id)

  // API Keys são feature do produto Gateway/ME — MEI usa o dashboard direto.
  // Bloqueia acesso direto via URL pra usuários MEI.
  //
  // Detecção robusta: checa as duas tabelas em paralelo. ARCH-03 invariant:
  // pra MEI legacy, existe row em meis com id = auth.uid(), e também em
  // empresas com tipo='MEI' apontando pro mesmo id. RLS pode bloquear a
  // query empresas se a policy não cobrir o caso — por isso checamos meis
  // também. Se qualquer uma indicar MEI, redireciona.
  const [{ data: meiRow }, { data: empresaRow }] = await Promise.all([
    supabase.from('meis').select('id').eq('id', user.id).maybeSingle<{ id: string }>(),
    supabase.from('empresas').select('tipo').eq('user_id', user.id).eq('id', empresa.id ?? user.id).maybeSingle<{ tipo: 'MEI' | 'ME' | 'EPP' }>(),
  ])
  // Com várias empresas, vale o tipo da ativa: ter um MEI na conta não fecha a
  // tela da ME (#311).
  const variasEmpresas = empresa.nome !== null
  if ((meiRow && !variasEmpresas) || empresaRow?.tipo === 'MEI') redirect('/home')

  // Conta de desenvolvedor (sem empresa): chaves sandbox são gratuitas — sem
  // PlanGate. Antes caía em "Trial" (sem emissoes_mensais) e o dev via um
  // paywall no lugar da própria chave sk_test_.
  const isDevAccount = !empresaRow && user.user_metadata?.is_dev_account === true

  // A RLS limita às chaves da conta; o filtro, às da empresa ativa (#372). As da
  // conta de desenvolvedor, sem empresa, continuam valendo e aparecem em todas.
  let query = supabase
    .from('api_keys')
    .select('id, empresa_id, key_prefix, label, created_at, revoked_at')
    .order('created_at', { ascending: false })
  if (empresa.id) query = query.or(`empresa_id.eq.${empresa.id},empresa_id.is.null`)
  const { data: keys } = await query.returns<APIKey[]>()

  if (isDevAccount) {
    return (
      <div className="p-4 sm:p-8 max-w-4xl">
        <div className="mb-8">
          <h1 className="font-display text-3xl font-extrabold text-text-1">API Keys</h1>
          <p className="text-text-2 mt-1 text-sm">
            Chaves de sandbox para integrar e testar a API — as notas são simuladas, nada vai para a Receita.
            Veja o <a href="/docs/quickstart" className="text-brand-cyan hover:underline">Quickstart</a>.
          </p>
        </div>
        <APIKeysManager initialKeys={keys ?? []} planName="Sandbox (desenvolvedor)" maxKeys={5} devMode />
      </div>
    )
  }

  const plano = await planoDaEmpresa(supabase, { id: empresa.id, userId: user.id }, { maisRecente: true })
  if (!plano) return <PlanoIndisponivel />
  const maxKeys = plano.nome === 'Trial' ? 2 : plano.nome === 'Starter' ? 5 : 10

  const podeCriar = hasFeature(plano.nome, 'webhooks')
  const tela = (
    <div className="p-4 sm:p-8 max-w-4xl">
      <div className="mb-8">
        <h1 className="font-display text-3xl font-extrabold text-text-1">API Keys</h1>
        <p className="text-text-2 mt-1 text-sm">
          Gerencie suas chaves de acesso à API. Nunca compartilhe chaves de produção.
        </p>
      </div>
      <APIKeysManager
        initialKeys={keys ?? []}
        planName={plano.nome}
        maxKeys={maxKeys}
        empresa={empresa}
        podeCriar={podeCriar}
      />
    </div>
  )

  // Ver e revogar chave existente vale em qualquer plano; criar depende dele (#395).
  if (!podeCriar && keys?.some(k => !k.revoked_at)) return tela

  return (
    <PlanGate
      planName={plano.nome}
      feature="webhooks"
      icon="🔑"
      title="API Keys disponíveis a partir do Starter"
      description="Crie chaves de acesso à API para integrar seu sistema com a Nota Fácil MEI de forma programática."
      requiredPlan="Starter"
    >
      {tela}
    </PlanGate>
  )
}
