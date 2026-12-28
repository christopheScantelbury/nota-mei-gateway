/**
 * Assinatura que a empresa já tem (#383). Contratar outro plano abriria uma segunda
 * cobrança, então o checkout só abre para quem não tem assinatura cobrando. A API
 * segue a mesma regra (FindAssinaturaQueCobra, apps/api/internal/billing/assinatura.go).
 */

/** A assinatura ainda gera cobrança? `incomplete` fica de fora: não foi paga e expira sozinha. */
export const assinaturaCobra = (status: string | null | undefined): boolean =>
  ['active', 'trialing', 'past_due', 'unpaid', 'paused'].includes(status ?? '')

const encerrada = (status: string | null): boolean =>
  status === 'canceled' || status === 'incomplete_expired'

interface AssinaturaStripe {
  id: string
  status: string
  /** segundos; preenchido quando o cancelamento está marcado */
  cancel_at: number | null
  metadata?: Record<string, string>
}

async function lerDoStripe<T>(caminho: string): Promise<T> {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY não configurada')
  const res = await fetch(`https://api.stripe.com/v1/${caminho}`, {
    headers: { Authorization: `Bearer ${key}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    // A mensagem do Stripe fica de fora: ela cita o cliente.
    const corpo = (await res.json().catch(() => null)) as { error?: { type?: string; code?: string } } | null
    throw new Error(['Stripe', res.status, corpo?.error?.type, corpo?.error?.code].filter(Boolean).join(' '))
  }
  return (await res.json()) as T
}

/**
 * Procura no Stripe a assinatura da empresa que ainda cobra. null: não há nenhuma.
 * Qualquer falha vira erro, para "não sei" não passar por "não tem".
 *
 * `clientes`: quem passou de MEI para ME pode ter um cliente do Stripe em cada tabela.
 * `gravada`: a última assinatura no banco, conferida à parte se não vier nas listas.
 */
export async function assinaturaQueCobra({ empresaId, clientes, gravada }: {
  empresaId: string
  clientes: (string | null | undefined)[]
  gravada: { id: string; status: string | null } | null
}): Promise<AssinaturaStripe | null> {
  const achadas: AssinaturaStripe[] = []
  for (const cliente of new Set(clientes)) {
    if (!cliente) continue
    let depoisDe = ''
    for (;;) {
      const pagina = await lerDoStripe<{ data: AssinaturaStripe[]; has_more?: boolean }>(
        `subscriptions?customer=${encodeURIComponent(cliente)}&limit=100${depoisDe}`,
      )
      achadas.push(...pagina.data)
      if (!pagina.has_more || pagina.data.length === 0) break
      depoisDe = `&starting_after=${encodeURIComponent(pagina.data[pagina.data.length - 1].id)}`
    }
  }
  if (gravada && !encerrada(gravada.status) && !achadas.some(a => a.id === gravada.id)) {
    achadas.push(await lerDoStripe<AssinaturaStripe>(`subscriptions/${encodeURIComponent(gravada.id)}`))
  }

  const cobrando = achadas.filter(a => {
    // O mesmo cliente do Stripe pode ter assinatura de outra empresa.
    const dono = a.metadata?.empresa_id || a.metadata?.mei_id
    return assinaturaCobra(a.status) && (!dono || dono.toLowerCase() === empresaId.toLowerCase())
  })
  return cobrando.find(a => !a.cancel_at) ?? cobrando[0] ?? null
}

/** Por que a empresa não pode contratar agora, e o que fazer. */
export function explicarAssinatura({ status, cancel_at }: { status: string | null; cancel_at?: number | null }): string {
  if (status === 'past_due' || status === 'unpaid') {
    return 'A empresa já tem uma assinatura, com pagamento em atraso. Regularize em Gerenciar assinatura, nesta página. ' +
      'Para trocar de plano, fale com o suporte.'
  }
  if (cancel_at) {
    const ate = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(new Date(cancel_at * 1000))
    return `A assinatura atual foi cancelada e vale até ${ate}. Depois dessa data você pode contratar outro plano. ` +
      'Se precisar trocar antes, fale com o suporte.'
  }
  return 'A empresa já tem uma assinatura. Para trocar de plano, fale com o suporte.'
}
