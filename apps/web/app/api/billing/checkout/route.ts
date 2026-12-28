import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { empresaDaAcao, FORA_DA_CONTA, responderRecusa } from '@/lib/empresa-da-acao'
import { ultimaAssinatura } from '@/lib/plano-da-empresa'
import { assinaturaQueCobra, explicarAssinatura } from '@/lib/stripe/assinatura'

// Mapeia o slug enviado pelo frontend → nome canônico armazenado em planos.nome.
// Mantido em sync com apps/api/internal/billing/repository.go::slugToPlanoNome.
function slugToPlanoNome(slug: string): string {
  switch (slug.toLowerCase().trim()) {
    case 'trial-mei':
    case 'trial_mei':       return 'Trial MEI'
    case 'avulso':          return 'Avulso MEI'
    case 'mensal':
    case 'mei-mensal':      return 'MEI Mensal'
    case 'plus':
    case 'mei-plus':        return 'MEI Plus'
    case 'premium':
    case 'mei-premium':     return 'MEI Premium'
    case 'trial-me':
    case 'trial_me':        return 'Trial ME'
    case 'start':
    case 'me-start':        return 'ME Start'
    case 'pro':
    case 'me-pro':          return 'ME Pro'
    case 'business':
    case 'me-business':     return 'ME Business'
    // Legacy slugs (pre-2026-06)
    case 'starter':         return 'ME Start'
    case 'basic':           return 'MEI Plus'
  }
  return ''
}

// Preço reserva, pra rollback emergencial: usado só quando o plano está no banco
// sem preço. O tipo do plano vem sempre do banco; sem ele, não há checkout.
function precoReserva(slug: string): string | undefined {
  switch (slug) {
    case 'starter':  return process.env.STRIPE_PRICE_STARTER
    case 'basic':    return process.env.STRIPE_PRICE_BASIC
    case 'pro':      return process.env.STRIPE_PRICE_PRO
    case 'business': return process.env.STRIPE_PRICE_BUSINESS
  }
}

/**
 * O plano (`planos.tipo_empresa`) serve a este tipo de empresa? ALL serve a todos,
 * NULL é plano de MEI antigo e a EPP contrata os planos de ME.
 */
function planoServe(tipoDoPlano: string | null, tipoDaEmpresa: string): boolean {
  const tipo = tipoDoPlano ?? 'MEI'
  return tipo === 'ALL' || tipo === tipoDaEmpresa || (tipo === 'ME' && tipoDaEmpresa === 'EPP')
}

async function createStripeCheckoutSession(opts: {
  priceId:    string
  customerId: string | null
  email:      string
  successUrl: string
  cancelUrl:  string
  /** Metadata propagado pra Subscription e Customer — webhook lê isso pra atualizar o banco */
  metadata:   Record<string, string>
}): Promise<string> {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY não configurada')

  const body = new URLSearchParams({
    mode:                          'subscription',
    'line_items[0][price]':        opts.priceId,
    'line_items[0][quantity]':     '1',
    success_url:                   opts.successUrl,
    cancel_url:                    opts.cancelUrl,
  })

  if (opts.customerId) {
    body.set('customer', opts.customerId)
  } else {
    body.set('customer_email', opts.email)
  }

  // Metadata em 3 lugares pra garantir que o webhook sempre encontra:
  //   - session.metadata           → checkout.session.completed
  //   - subscription_data.metadata → customer.subscription.created/updated
  //   - customer.metadata (já vem via session ao criar customer novo)
  for (const [k, v] of Object.entries(opts.metadata)) {
    body.set(`metadata[${k}]`, v)
    body.set(`subscription_data[metadata][${k}]`, v)
  }

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization:  `Bearer ${key}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(
      (err as { error?: { message?: string } }).error?.message ??
        `Stripe respondeu ${res.status}`,
    )
  }

  const data = (await res.json()) as { url: string }
  return data.url
}

interface PlanoDoBanco {
  id:              string
  tipo_empresa:    string | null
  stripe_price_id: string | null
}

interface Contratante {
  kind:             'mei' | 'empresa'
  id:               string
  email:            string
  /** cliente do Stripe usado no checkout, o mesmo que o portal abre */
  stripeCustomerId: string | null
  /** todos os clientes do Stripe da empresa: quem passou de MEI para ME pode ter dois */
  clientes:         (string | null | undefined)[]
  tipo:             string
  /** tem linha em `empresas`; só o MEI antigo não tem */
  temEmpresa:       boolean
}

/**
 * Empresa que vai receber o plano: a que a tela mostrou (#378). Com uma empresa só,
 * é ela; sem linha em `empresas`, é o MEI antigo, que usa o próprio id do usuário.
 *
 * O `kind` decide onde o webhook grava a assinatura (handleCheckoutCompleted e
 * handleSubscription, em apps/api/internal/handler/stripe_webhook.go). O MEI da
 * conta tem o id do usuário e linha em `meis`.
 */
async function contratanteDaTela(
  supabase: SupabaseClient,
  userId: string,
  informada: unknown,
): Promise<Contratante | NextResponse> {
  const escolha = await empresaDaAcao(supabase, userId, informada)
  if ('recusa' in escolha) return responderRecusa(escolha.recusa)

  const daConta = supabase
    .from('empresas')
    .select('id, email, tipo, stripe_customer_id')
    .eq('user_id', userId)
  const { data: empresa, error } = await (escolha.empresaId ? daConta.eq('id', escolha.empresaId) : daConta)
    .maybeSingle<{ id: string; email: string; tipo: string; stripe_customer_id: string | null }>()
  if (error) return naoDeuParaConferir('a empresa', error.code)
  if (!empresa && escolha.empresaId) return responderRecusa(FORA_DA_CONTA)

  // A linha de `meis` é da empresa que tem o id do usuário, inclusive a que passou de
  // MEI para ME. Para as outras empresas da conta ela não conta.
  const { data: mei, error: erroMei } = empresa && empresa.id !== userId
    ? { data: null, error: null }
    : await supabase
      .from('meis')
      .select('id, email, stripe_customer_id')
      .eq('id', userId)
      .maybeSingle<{ id: string; email: string; stripe_customer_id: string | null }>()
  if (erroMei) return naoDeuParaConferir('o MEI', erroMei.code)

  const clientes = [mei?.stripe_customer_id, empresa?.stripe_customer_id]
  if (empresa && !(empresa.tipo === 'MEI' && empresa.id === userId)) {
    return {
      kind:             'empresa',
      id:               empresa.id,
      email:            empresa.email,
      stripeCustomerId: empresa.stripe_customer_id || mei?.stripe_customer_id || null,
      clientes,
      tipo:             empresa.tipo,
      temEmpresa:       true,
    }
  }
  if (!mei && !empresa) {
    return NextResponse.json(
      { error: 'NO_ACCOUNT', message: 'Conta não encontrada — refaça login.' },
      { status: 404 },
    )
  }
  return {
    kind:             'mei',
    id:               userId,
    email:            mei?.email ?? empresa?.email ?? '',
    stripeCustomerId: mei?.stripe_customer_id || empresa?.stripe_customer_id || null,
    clientes,
    tipo:             'MEI',
    temEmpresa:       !!empresa,
  }
}

type Consulta = 'a empresa' | 'o MEI' | 'o plano' | 'a assinatura'

function naoDeuParaConferir(consulta: Consulta, codigo?: string): NextResponse {
  console.error(`[checkout] falha ao consultar ${consulta}`, { code: codigo || 'sem código' })
  return NextResponse.json(
    {
      error:   'INTERNAL_ERROR',
      message: `Não foi possível conferir ${consulta === 'o MEI' ? 'a empresa' : consulta} agora. Nada foi enviado. Tente de novo em instantes.`,
    },
    { status: 503 },
  )
}

/**
 * Trocar de plano por aqui criaria uma segunda cobrança, então quem já assina não abre
 * outro checkout. Sem conseguir conferir, também não abre. null: pode contratar.
 */
async function recusarQuemJaAssina(supabase: SupabaseClient, owner: Contratante): Promise<NextResponse | null> {
  const { falhou, assinatura: gravada } = await ultimaAssinatura(
    supabase, { id: owner.temEmpresa ? owner.id : null, userId: owner.id },
  )
  if (falhou) return naoDeuParaConferir('a assinatura', 'banco')

  let atual
  try {
    atual = await assinaturaQueCobra({ empresaId: owner.id, clientes: owner.clientes, gravada })
  } catch (err) {
    return naoDeuParaConferir('a assinatura', err instanceof Error ? err.message : undefined)
  }
  return atual && NextResponse.json(
    { error: 'ASSINATURA_ATIVA', message: `${explicarAssinatura(atual)} Nada foi cobrado agora.` },
    { status: 409 },
  )
}

// POST /api/billing/checkout — cria uma sessão de checkout Stripe e retorna a URL
export async function POST(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  let body: { plano?: string; empresa_id?: unknown }
  try { body = await request.json() } catch { body = {} }

  const plano = (body.plano ?? '').toLowerCase()
  const planoNome = slugToPlanoNome(plano)

  // Preço, id e tipo do plano vêm da tabela planos (single source of truth).
  let planoRow: PlanoDoBanco | null = null
  if (planoNome) {
    const { data, error } = await supabase
      .from('planos')
      .select('id, tipo_empresa, stripe_price_id')
      .eq('nome', planoNome)
      .eq('ativo', true)
      .limit(1)
      .maybeSingle<PlanoDoBanco>()
    if (error) return naoDeuParaConferir('o plano', error.code)
    planoRow = data
  }

  const priceId = planoRow ? planoRow.stripe_price_id || precoReserva(plano) : undefined
  if (!planoRow || !priceId) {
    return NextResponse.json(
      {
        error:   'VALIDATION_ERROR',
        message: planoNome
          ? `Plano "${planoNome}" indisponível para assinatura no momento.`
          : `Plano inválido: ${plano}`,
      },
      { status: 422 },
    )
  }

  const owner = await contratanteDaTela(supabase, session.user.id, body.empresa_id)
  if (owner instanceof NextResponse) return owner

  if (!planoServe(planoRow.tipo_empresa, owner.tipo)) {
    const certo = owner.tipo === 'MEI' ? 'MEI' : 'ME'
    return NextResponse.json(
      {
        error:   'PLANO_DE_OUTRO_TIPO',
        message: `O plano ${planoNome} não atende empresa ${owner.tipo}. Recarregue a página e escolha um plano de ${certo}. Nada foi cobrado.`,
      },
      { status: 422 },
    )
  }

  const recusa = await recusarQuemJaAssina(supabase, owner)
  if (recusa) return recusa

  const baseUrl = process.env.NEXT_PUBLIC_API_URL
    ?.replace(/^https:\/\/api\./, 'https://www.')  // api.emitirnotafacil.com.br → www.
    ?? 'https://www.emitirnotafacil.com.br'

  // Metadata propagado pro webhook saber qual usuário/plano atualizar.
  const metadata: Record<string, string> = {
    plano_slug:   plano,
    plano_nome:   planoNome,
    tipo_empresa: owner.tipo,
    plano_id:     planoRow.id,
  }
  if (owner.kind === 'mei')     metadata.mei_id     = owner.id
  if (owner.kind === 'empresa') metadata.empresa_id = owner.id

  try {
    const checkoutUrl = await createStripeCheckoutSession({
      priceId,
      customerId: owner.stripeCustomerId,
      email:      owner.email || session.user.email || '',
      successUrl: `${baseUrl}/obrigado/assinatura?session_id={CHECKOUT_SESSION_ID}&plan=${encodeURIComponent(planoNome)}`,
      cancelUrl:  `${baseUrl}/billing?checkout=cancel`,
      metadata,
    })

    return NextResponse.json({ url: checkoutUrl })
  } catch (err) {
    console.error('[checkout] Stripe error:', err)
    return NextResponse.json(
      {
        error:   'STRIPE_ERROR',
        message: err instanceof Error ? err.message : 'Erro ao criar sessão de checkout.',
      },
      { status: 502 },
    )
  }
}
