import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { empresasDaConta } from '@/lib/empresa'
import { planoDaEmpresa } from '@/lib/plano-da-empresa'

export type Notification = {
  id: string
  type: 'cert_expiring' | 'plan_limit_80' | 'plan_limit_100' | 'nota_autorizada' | 'nota_rejeitada'
  title: string
  body: string
  href: string
  createdAt: string
}

/** Avisos da empresa ativa no painel (#372). */
export async function GET(): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  const userId = session.user.id
  const { ids, ativaId, falhou } = await empresasDaConta(supabase, userId)
  // Sem saber a empresa, não há aviso certo para dar.
  if (falhou || (ids.length > 1 && !ativaId)) return NextResponse.json({ notifications: [] })

  const dono: [string, string] = ativaId ? ['empresa_id', ativaId] : ['mei_id', userId]
  const validade = (tabela: 'meis' | 'empresas', id: string) => supabase
    .from(tabela)
    .select('cert_valid_until')
    .eq('id', id)
    .maybeSingle<{ cert_valid_until: string | null }>()

  // O envio do certificado grava a validade do MEI em meis e a da ME e EPP em empresas.
  const ehMei = !ativaId || ativaId === userId
  const [certMei, certEmpresa, plano, recentNotasResult] = await Promise.all([
    ehMei ? validade('meis', userId) : null,
    ativaId ? validade('empresas', ativaId) : null,
    planoDaEmpresa(supabase, { id: ativaId, userId }),
    supabase
      .from('notas_fiscais')
      .select('id, status, tomador_nome, created_at')
      .eq(...dono)
      .in('status', ['AUTORIZADA', 'REJEITADA'])
      .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
      .order('created_at', { ascending: false })
      .limit(10)
      .returns<{ id: string; status: string; tomador_nome: string | null; created_at: string }[]>(),
  ])

  // O sino guarda no navegador os avisos dispensados. Com várias empresas, o de uma
  // não pode esconder o da outra.
  const daEmpresa = (id: string) => (ids.length > 1 ? `${id}_${ativaId}` : id)

  const notifications: Notification[] = []
  const now = new Date()

  // Cert expiry alerts
  const certUntil = certMei?.data?.cert_valid_until ?? certEmpresa?.data?.cert_valid_until
  if (certUntil) {
    const daysLeft = Math.ceil((new Date(certUntil).getTime() - now.getTime()) / 86400000)
    if (daysLeft <= 0) {
      notifications.push({
        id: daEmpresa('cert_expired'),
        type: 'cert_expiring',
        title: 'Certificado A1 expirado',
        body: 'Seu certificado expirou. Renove agora para continuar emitindo notas.',
        href: '/configuracoes?aba=certificado',
        createdAt: now.toISOString(),
      })
    } else if (daysLeft <= 30) {
      notifications.push({
        id: daEmpresa(`cert_expiring_${daysLeft}`),
        type: 'cert_expiring',
        title: `Certificado vence em ${daysLeft} dia${daysLeft !== 1 ? 's' : ''}`,
        body: 'Renove antes do prazo para evitar interrupção nas emissões.',
        href: '/configuracoes?aba=certificado',
        createdAt: now.toISOString(),
      })
    }
  }

  // Plan usage alerts. Consulta que falhou não vira aviso de limite.
  const totalEmitidas = plano?.emitidas ?? 0
  const limite = plano?.limite ?? 0
  const pct = limite > 0 ? (totalEmitidas / limite) * 100 : 0

  if (pct >= 100) {
    notifications.push({
      id: daEmpresa('plan_100'),
      type: 'plan_limit_100',
      title: 'Limite do plano atingido',
      body: `${totalEmitidas} de ${limite} emissões utilizadas. Faça upgrade para continuar.`,
      href: '/billing',
      createdAt: now.toISOString(),
    })
  } else if (pct >= 80) {
    notifications.push({
      id: daEmpresa('plan_80'),
      type: 'plan_limit_80',
      title: '80% do limite utilizado',
      body: `${totalEmitidas} de ${limite} emissões este mês. Considere fazer upgrade.`,
      href: '/billing',
      createdAt: now.toISOString(),
    })
  }

  // Recent nota events (last 24h)
  for (const nota of (recentNotasResult.data ?? [])) {
    if (nota.status === 'AUTORIZADA') {
      notifications.push({
        id: `nota_auth_${nota.id}`,
        type: 'nota_autorizada',
        title: 'NFS-e autorizada',
        body: nota.tomador_nome ? `Nota para ${nota.tomador_nome} foi aprovada.` : 'Nota aprovada pela Receita Federal.',
        href: `/notas/${nota.id}`,
        createdAt: nota.created_at,
      })
    } else if (nota.status === 'REJEITADA') {
      notifications.push({
        id: `nota_rej_${nota.id}`,
        type: 'nota_rejeitada',
        title: 'NFS-e rejeitada',
        body: nota.tomador_nome ? `Nota para ${nota.tomador_nome} foi rejeitada.` : 'Nota rejeitada pela Receita Federal.',
        href: `/notas/${nota.id}`,
        createdAt: nota.created_at,
      })
    }
  }

  return NextResponse.json({ notifications })
}
