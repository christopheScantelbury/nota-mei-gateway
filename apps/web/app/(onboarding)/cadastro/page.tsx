import type { Metadata } from 'next'
import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { CadastroPageInner } from './CadastroPageClient'
import CadastroSeletor from './CadastroSeletor'

export async function generateMetadata(
  props: {
    searchParams: Promise<{ produto?: string }>
  }
): Promise<Metadata> {
  const searchParams = await props.searchParams
  const isMei = searchParams.produto === 'mei'
  if (!searchParams.produto) {
    // Seletor genérico (CadastroSeletor) — antes era hardcoded "Nota Fácil
    // MEI" mesmo mostrando MEI + ME/EPP + Dev. Agora neutro.
    return { title: { absolute: 'Criar conta — NotaFácil' } }
  }
  return {
    title: {
      absolute: isMei ? 'Cadastrar — Nota Fácil MEI' : 'Cadastrar — NotaFácil API',
    },
  }
}

export default async function CadastroPage(
  props: {
    searchParams: Promise<{ produto?: string; plano?: string }>
  }
) {
  const searchParams = await props.searchParams
  // Bug R3-2: ?produto=gateway é rota legada — redirect pro fluxo dev simplificado.
  // Preserva ?plano= se vier junto.
  if (searchParams.produto === 'gateway') {
    const plano = searchParams.plano
    redirect(plano ? `/cadastro/dev?plano=${encodeURIComponent(plano)}` : '/cadastro/dev')
  }

  // No produto param → show type selector
  if (!searchParams.produto) {
    return <CadastroSeletor />
  }

  return (
    <Suspense>
      <CadastroPageInner />
    </Suspense>
  )
}
