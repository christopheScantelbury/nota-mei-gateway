export const metadata = { title: 'Webhooks' }

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { empresaDaTela } from '@/lib/empresa-da-tela'
import { planoDaEmpresa } from '@/lib/plano-da-empresa'
import PlanoIndisponivel from '@/components/dashboard/PlanoIndisponivel'
import WebhooksConfig from '@/components/dashboard/WebhooksConfig'
import PlanGate from '@/components/dashboard/PlanGate'

type WebhookRow = {
  id: string
  tomador_nome: string | null
  valor_servico: number | null
  webhook_url: string | null
  webhook_entregue: boolean
  webhook_tentativas: number
  status: string
  created_at: string
  emitida_em: string | null
}

export default async function WebhooksPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const empresa = await empresaDaTela(supabase, user.id)

  // Webhooks são feature de integração (produto Gateway/ME). MEI usa o
  // dashboard sem integração externa — bloqueia acesso direto via URL.
  //
  // Detecção robusta: checa as duas tabelas em paralelo (ver comentário em
  // /api-keys/page.tsx). RLS pode bloquear a query empresas, então meis
  // serve como fallback confiável pra MEI legacy.
  const [{ data: meiRow }, { data: empresaRow }] = await Promise.all([
    supabase.from('meis').select('id').eq('id', user.id).maybeSingle<{ id: string }>(),
    supabase.from('empresas').select('tipo').eq('user_id', user.id).eq('id', empresa.id ?? user.id).maybeSingle<{ tipo: 'MEI' | 'ME' | 'EPP' }>(),
  ])
  // Com várias empresas, vale o tipo da ativa: ter um MEI na conta não fecha a
  // tela da ME (#311).
  const variasEmpresas = empresa.nome !== null
  if ((meiRow && !variasEmpresas) || empresaRow?.tipo === 'MEI') redirect('/home')

  const plano = await planoDaEmpresa(supabase, { id: empresa.id, userId: user.id }, { maisRecente: true })
  if (!plano) return <PlanoIndisponivel />

  const { data: rows } = await supabase
    .from('notas_fiscais')
    .select('id, tomador_nome, valor_servico, webhook_url, webhook_entregue, webhook_tentativas, status, created_at, emitida_em')
    .not('webhook_url', 'is', null)
    .order('created_at', { ascending: false })
    .limit(50)
    .returns<WebhookRow[]>()

  return (
    <PlanGate
      planName={plano.nome}
      feature="webhooks"
      icon="🔗"
      title="Webhooks disponíveis a partir do Starter"
      description="Receba notificações em tempo real no seu sistema quando uma nota for autorizada, rejeitada ou cancelada."
      requiredPlan="Starter"
    >
      <div className="p-4 sm:p-8 max-w-4xl">
        <div className="mb-8">
          <h1 className="font-display text-3xl font-extrabold text-text-1">Webhooks</h1>
          <p className="text-text-2 mt-1 text-sm">
            Configure e monitore a entrega de eventos para seu endpoint.
          </p>
        </div>
        <WebhooksConfig deliveries={rows ?? []} />
      </div>
    </PlanGate>
  )
}
