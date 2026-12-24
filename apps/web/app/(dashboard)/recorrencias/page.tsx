export const metadata = { title: 'Automações' }

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { empresaDaTela } from '@/lib/empresa-da-tela'
import { planoDaEmpresa } from '@/lib/plano-da-empresa'
import PlanoIndisponivel from '@/components/dashboard/PlanoIndisponivel'
import PlanGate from '@/components/dashboard/PlanGate'
import RecorrenciasList from './RecorrenciasList'
import type { RecorrenciaRow } from '@/lib/types-recorrencia'

export default async function RecorrenciasPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const empresa = await empresaDaTela(supabase, user.id)
  // Plan gate: Starter+ tem acesso (antes era só Business).
  // Tipos: MEI + ME + EPP (antes era só ME/EPP).
  const plano = await planoDaEmpresa(supabase, { id: empresa.id, userId: user.id })
  if (!plano) return <PlanoIndisponivel />

  // Carrega automações diretamente do Supabase (RLS filtra)
  const { data: rows, error } = await supabase
    .from('nota_recorrencias')
    .select('*')
    .order('created_at', { ascending: false })
    .returns<RecorrenciaRow[]>()

  return (
    <PlanGate
      planName={plano.nome}
      feature="webhooks"  /* reaproveita gate "Starter+" — atualizar quando criar feature dedicada */
      icon="🔄"
      title="Automações de emissão"
      description="Configure regras pra emitir notas automaticamente — todo mês no dia que você escolher, sem precisar abrir o sistema. Opção de enviar a nota por email pro cliente automaticamente após a autorização."
      requiredPlan="Starter"
    >
      <div className="p-4 sm:p-8 max-w-5xl">
        {error ? (
          // Lista vazia aqui faria a pessoa criar a automação de novo.
          <p role="alert" className="rounded-xl border border-nota-rejeitada/40 bg-nota-rejeitada/5 p-4 text-sm text-text-1">
            Não foi possível carregar suas automações. Recarregue a página em instantes.
          </p>
        ) : (
          <RecorrenciasList
            initialData={(rows ?? []) as unknown as Parameters<typeof RecorrenciasList>[0]['initialData']}
            empresa={empresa}
          />
        )}
      </div>
    </PlanGate>
  )
}
