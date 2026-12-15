'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { ModalConfirmarCancelamento } from '@/app/(dashboard)/notas/[id]/components/ModalConfirmarCancelamento'

interface Props {
  notaId: string
  numeroRps: number
}

/** Cancelar da nota de MEI. ME/EPP usa AcoesDaNota, com prazo; a janela é a mesma. */
export default function CancelarNotaButton({ notaId, numeroRps }: Props) {
  const [open, setOpen] = useState(false)

  return (
    <>
      <Button variant="destructive" size="sm" onClick={() => setOpen(true)}>
        Cancelar nota
      </Button>

      {open && (
        <ModalConfirmarCancelamento
          nota={{ id: notaId, numero_rps: numeroRps }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}
