import Link from 'next/link'
import type { cancelamentoNoPainel } from '@/lib/notas/cancelamento'

// Destino dos links antigos de "Substituir" (?acao=substituir e
// /notas/nova?substituir=), que prometiam uma troca que não acontecia (#339).
export function SubstituicaoIndisponivel({ notaId, status, cancelamento }: {
  notaId: string
  status: string
  cancelamento: ReturnType<typeof cancelamentoNoPainel>
}) {
  const emitirOutra = (
    <Link href={`/notas/nova?de=${notaId}`} className="font-semibold text-brand-cyan hover:underline">
      Emitir outra igual
    </Link>
  )
  return (
    <div
      role="status"
      className="mb-6 rounded-lg border border-nota-processando/30 bg-nota-processando/5 p-4"
    >
      <p className="text-sm font-semibold text-nota-processando mb-1">
        Substituir nota não está disponível no painel
      </p>
      {status === 'CANCELADA' ? (
        <p className="text-sm text-text-2">
          Esta nota já está cancelada. Para emitir a nota certa, use {emitirOutra} e corrija os dados.
        </p>
      ) : status === 'AUTORIZADA' ? (
        <p className="text-sm text-text-2">
          Nada foi alterado: esta nota continua valendo.
          {cancelamento === 'disponivel' && (
            <>
              {' '}Para corrigir, primeiro cancele a nota nesta página. Depois de cancelada,
              use {emitirOutra}, corrija os dados e emita de novo.
            </>
          )}
          {cancelamento === 'encerrado' && ' O prazo para cancelar pelo painel terminou.'}
        </p>
      ) : (
        <p className="text-sm text-text-2">Nada foi alterado nesta nota.</p>
      )}
    </div>
  )
}
