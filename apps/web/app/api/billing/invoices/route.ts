import { createClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'
import { clienteStripeDaEmpresa, erroDoStripe } from '@/lib/cliente-stripe'

export interface StripeInvoice {
  id: string
  number: string | null
  status: 'draft' | 'open' | 'paid' | 'uncollectible' | 'void'
  amount_due: number
  amount_paid: number
  currency: string
  created: number
  invoice_pdf: string | null
  hosted_invoice_url: string | null
  period_start: number
  period_end: number
}

/**
 * GET /api/billing/invoices
 * Últimas 12 faturas do Stripe da empresa ativa. `invoices: []` é só para quem
 * nunca assinou: falha de consulta responde erro, e a tela avisa.
 */
export async function GET() {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const cliente = await clienteStripeDaEmpresa(supabase, session.user.id)
  if (cliente.situacao === 'sem-assinatura') return NextResponse.json({ invoices: [] })
  if (cliente.situacao === 'escolher-empresa') {
    return NextResponse.json({ error: 'EMPRESA_NAO_SELECIONADA' }, { status: 409 })
  }
  if (cliente.situacao === 'erro') return NextResponse.json({ error: 'INTERNAL_ERROR' }, { status: 503 })

  const stripeKey = process.env.STRIPE_SECRET_KEY
  if (!stripeKey) {
    console.error('[invoices] STRIPE_SECRET_KEY não configurada')
    return NextResponse.json({ error: 'STRIPE_ERROR' }, { status: 502 })
  }

  try {
    const params = new URLSearchParams({
      customer: cliente.clienteId,
      limit: '12',
    })
    const res = await fetch(`https://api.stripe.com/v1/invoices?${params}`, {
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        'Stripe-Version': '2023-10-16',
      },
      next: { revalidate: 60 }, // cache 1 minute
    })

    if (!res.ok) {
      console.error('[invoices] Stripe respondeu', await erroDoStripe(res))
      return NextResponse.json({ error: 'STRIPE_ERROR' }, { status: 502 })
    }

    const data = await res.json() as { data: StripeInvoice[] }
    const invoices: StripeInvoice[] = (data.data ?? []).map((inv) => ({
      id:                 inv.id,
      number:             inv.number,
      status:             inv.status,
      amount_due:         inv.amount_due,
      amount_paid:        inv.amount_paid,
      currency:           inv.currency,
      created:            inv.created,
      invoice_pdf:        inv.invoice_pdf,
      hosted_invoice_url: inv.hosted_invoice_url,
      period_start:       inv.period_start,
      period_end:         inv.period_end,
    }))

    return NextResponse.json({ invoices })
  } catch (err) {
    console.error('[invoices] falha ao consultar o Stripe:', err instanceof Error ? err.name : 'desconhecido')
    return NextResponse.json({ error: 'STRIPE_ERROR' }, { status: 502 })
  }
}
