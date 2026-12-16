'use client'

import { useSearchParams } from 'next/navigation'
import FalarComSuporte from '@/components/dashboard/FalarComSuporte'

const AVISOS: Record<string, { titulo: string; texto: string }> = {
  'sem-assinatura': {
    titulo: 'Não há assinatura para gerenciar nesta empresa',
    texto: 'Para assinar, escolha um dos planos abaixo. Se você já paga um plano,',
  },
  erro: {
    titulo: 'Não deu para abrir a sua assinatura agora',
    texto: 'Nada mudou no seu plano. Tente de novo daqui a pouco. Se o aviso continuar,',
  },
}

/** Aviso de quem clicou em "Gerenciar Plano" e voltou sem abrir o portal (#378). */
export default function AvisoDoPortal() {
  const motivo = useSearchParams().get('portal')
  const aviso = motivo && Object.hasOwn(AVISOS, motivo) ? AVISOS[motivo] : null
  if (!aviso) return null
  return (
    <div role="status" className="rounded-xl border border-nota-processando/40 bg-nota-processando/10 p-5 mb-6">
      <p className="font-semibold text-sm text-text-1">{aviso.titulo}</p>
      <p className="text-sm text-text-2 mt-1">
        {aviso.texto}{' '}
        <FalarComSuporte
          mensagem="Não consigo abrir a minha assinatura pelo painel."
          className="text-brand-cyan hover:underline"
        >
          fale com o suporte
        </FalarComSuporte>.
      </p>
    </div>
  )
}
