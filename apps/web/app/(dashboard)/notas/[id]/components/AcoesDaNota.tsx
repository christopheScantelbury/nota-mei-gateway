'use client'

import { useEffect, useState } from 'react'
import { ModalConfirmarCancelamento } from './ModalConfirmarCancelamento'
import { Button } from '@/components/ui/Button'

type Props = {
  nota: {
    id: string
    numero_rps: number
    status: string
    emitida_em: string | null
    tomador_tipo?: string | null
  }
  empresaTipo: string
  /** Veio do menu da lista (?acao=cancelar): abre a confirmação direto. */
  abrirCancelamento?: boolean
}

function calcPrazo(emitidaEm: string, tomadorPublico: boolean) {
  const agora  = new Date()
  const limite = new Date(emitidaEm)
  limite.setDate(limite.getDate() + (tomadorPublico ? 365 : 90))

  const msPerDay = 1000 * 60 * 60 * 24
  return {
    podeCancelar: agora < limite,
    diasCancel: Math.max(0, Math.ceil((limite.getTime() - agora.getTime()) / msPerDay)),
  }
}

export function AcoesDaNota({ nota, empresaTipo, abrirCancelamento = false }: Props) {
  const [modalCancel, setModalCancel] = useState(abrirCancelamento)

  // Sync when the prop changes (navigation via query param)
  useEffect(() => {
    if (abrirCancelamento) setModalCancel(true)
  }, [abrirCancelamento])

  // Only for ME/EPP with authorized nota
  if (nota.status !== 'AUTORIZADA') return null
  if (empresaTipo === 'MEI')        return null
  if (!nota.emitida_em)             return null

  const tomadorPublico = nota.tomador_tipo === 'ORGAO_PUBLICO'
  const { podeCancelar, diasCancel } = calcPrazo(nota.emitida_em, tomadorPublico)

  return (
    <>
      <div className="rounded-xl border border-navy-600 bg-navy-700 p-5 mb-6">
        <h3 className="text-sm font-medium text-text-1 mb-4">Ações disponíveis</h3>

        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-text-1">Cancelar nota</p>
            {podeCancelar ? (
              <p className="text-xs text-text-2 mt-0.5">
                {diasCancel} dia{diasCancel !== 1 ? 's' : ''} restante{diasCancel !== 1 ? 's' : ''}
                {tomadorPublico && ' (setor público: 365 dias)'}
              </p>
            ) : (
              <p className="text-xs text-nota-cancelada mt-0.5">
                Prazo encerrado. Para cancelar agora, abra processo administrativo na prefeitura
                do município.
              </p>
            )}
          </div>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => setModalCancel(true)}
            disabled={!podeCancelar}
          >
            Cancelar
          </Button>
        </div>

        {podeCancelar && (
          <div className="mt-4 pt-4 border-t border-navy-600">
            <p className="text-sm font-medium text-text-1">Precisa corrigir esta nota?</p>
            <p className="text-xs text-text-2 mt-0.5">
              Cancele a nota aqui. Depois de cancelada, use “Emitir outra igual”, corrija os dados e
              emita de novo. Sem cancelar antes, as duas notas ficam valendo.
            </p>
          </div>
        )}
      </div>

      {modalCancel && podeCancelar && (
        <ModalConfirmarCancelamento
          nota={nota}
          avisoISS
          onClose={() => setModalCancel(false)}
        />
      )}
    </>
  )
}
