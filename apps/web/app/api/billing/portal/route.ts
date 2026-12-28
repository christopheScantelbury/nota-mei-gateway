import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { clienteStripeDaEmpresa, erroDoStripe } from '@/lib/cliente-stripe'

// Stripe billing portal session via REST (no SDK dependency needed).
async function createStripePortalSession(
  customerId: string,
  returnUrl: string,
): Promise<string> {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY não configurada')

  const body = new URLSearchParams({
    customer: customerId,
    return_url: returnUrl,
  })

  const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  })

  if (!res.ok) throw new Error(`Stripe respondeu ${await erroDoStripe(res)}`)

  const data = (await res.json()) as { url: string }
  return data.url
}

/**
 * GET /api/billing/portal — leva ao portal do Stripe da empresa ativa.
 *
 * É aberto por um link da tela, então toda resposta é um redirecionamento: sem
 * portal, a pessoa volta a Plano & Faturamento com um aviso (AvisoDoPortal). A
 * volta do portal é sempre para essa tela, neste site.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const irPara = (caminho: string) => NextResponse.redirect(new URL(caminho, request.url))

  const supabase = await createClient()
  const {
    data: { session },
  } = await supabase.auth.getSession()

  if (!session) return irPara('/')

  const cliente = await clienteStripeDaEmpresa(supabase, session.user.id)
  if (cliente.situacao === 'escolher-empresa') return irPara('/seletor-empresa')
  if (cliente.situacao !== 'ok') return irPara(`/billing?portal=${cliente.situacao}`)

  try {
    const voltarPara = new URL('/billing', request.url).toString()
    return NextResponse.redirect(await createStripePortalSession(cliente.clienteId, voltarPara))
  } catch (err) {
    console.error('[portal] Stripe error:', err instanceof Error ? err.message : 'desconhecido')
    return irPara('/billing?portal=erro')
  }
}
