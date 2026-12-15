'use client'

import { useState, useRef, useEffect, type CSSProperties } from 'react'
import { Button } from '@/components/ui/Button'

type Props = {
  nota: {
    id: string
    status: string
    emitida_em: string | null
    tomador_tipo?: string | null
  }
  empresaTipo: string
}

// Três itens de 44 px, mais folga.
const ALTURA_MENU = 150

function dentroDoPrazoDeCancelar(emitidaEm: string, tomadorPublico: boolean) {
  const limite = new Date(emitidaEm)
  limite.setDate(limite.getDate() + (tomadorPublico ? 365 : 90))
  return new Date() < limite
}

export function NotaActionsMenu({ nota, empresaTipo }: Props) {
  const [aberto, setAberto] = useState(false)
  const [posicao, setPosicao] = useState<CSSProperties>({})
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setAberto(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // O menu é fixo na janela: se algo rolar, ele se soltaria do botão.
  useEffect(() => {
    if (!aberto) return
    const fechar = () => setAberto(false)
    window.addEventListener('scroll', fechar, true)
    window.addEventListener('resize', fechar)
    return () => {
      window.removeEventListener('scroll', fechar, true)
      window.removeEventListener('resize', fechar)
    }
  }, [aberto])

  // Only for ME/EPP with authorized nota
  if (nota.status !== 'AUTORIZADA' || empresaTipo === 'MEI') return null
  if (!nota.emitida_em) return null

  const podeCancelar = dentroDoPrazoDeCancelar(nota.emitida_em, nota.tomador_tipo === 'ORGAO_PUBLICO')

  // position: fixed porque a tabela tem overflow e cortava o menu (#339). Perto do
  // fim da janela, abre para cima.
  const abrir = () => {
    const r = ref.current!.getBoundingClientRect()
    const { clientWidth, clientHeight } = document.documentElement
    const right = clientWidth - r.right
    setPosicao(
      clientHeight - r.bottom < ALTURA_MENU
        ? { right, bottom: clientHeight - r.top + 4 }
        : { right, top: r.bottom + 4 },
    )
    setAberto(true)
  }

  return (
    <div className="relative" ref={ref}>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={() => (aberto ? setAberto(false) : abrir())}
        aria-label="Ações da nota"
      >
        ⋯
      </Button>

      {aberto && (
        <div
          style={posicao}
          className="fixed z-20 w-48 rounded-xl border
                     border-navy-600 bg-navy-700 shadow-xl overflow-hidden"
        >
          <a
            href={`/notas/${nota.id}`}
            className="flex items-center gap-2.5 px-4 py-3 text-sm text-text-2
                       hover:bg-navy-600 hover:text-text-1 transition-colors"
          >
            Ver detalhes
          </a>

          {podeCancelar && (
            <a
              href={`/notas/${nota.id}?acao=cancelar`}
              className="flex items-center gap-2.5 px-4 py-3 text-sm text-nota-rejeitada
                         hover:bg-nota-rejeitada/10 transition-colors border-t border-navy-600"
            >
              Cancelar
            </a>
          )}

          <a
            href={`/api/notas/${nota.id}/pdf`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2.5 px-4 py-3 text-sm text-text-2
                       hover:bg-navy-600 hover:text-text-1 transition-colors
                       border-t border-navy-600"
          >
            Baixar PDF
          </a>
        </div>
      )}
    </div>
  )
}
