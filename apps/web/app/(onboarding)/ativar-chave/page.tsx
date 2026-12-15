import type { Metadata } from 'next'
import AtivarChaveClient from './AtivarChaveClient'

export const metadata: Metadata = {
  title: { absolute: 'Ativar chave de API — NotaFácil' },
  robots: { index: false, follow: false },
}

export default function AtivarChavePage() {
  return <AtivarChaveClient />
}
