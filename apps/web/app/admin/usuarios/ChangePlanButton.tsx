'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/Button'
import { planoGratis } from '@/lib/admin/plano-da-troca'

interface Plano {
  id: string
  nome: string
  emissoes_limite: number
}

interface Props {
  userId: string
  empresa: { id: string; nome: string; tipo: string }
  planoAtual: { id: string; nome: string } | null
  /** os que atendem o tipo da empresa */
  planos: Plano[]
  /** empresa no período grátis, que emite sem limite até ter um plano pago */
  semLimiteHoje: boolean
}

export default function ChangePlanButton({ userId, empresa, planoAtual, planos, semLimiteHoje }: Props) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [salvo, setSalvo] = useState<{ plano: string; valeAgora: boolean } | null>(null)
  const router = useRouter()

  const escolhido = planos.find(p => p.id === selected)
  const titulo = `trocar-plano-${empresa.id}`

  function abrir() {
    setSelected(planos.some(p => p.id === planoAtual?.id) ? planoAtual!.id : null)
    setError(null)
    setSalvo(null)
    setOpen(true)
  }

  function handleSave() {
    setError(null)
    startTransition(async () => {
      try {
        const res = await fetch(`/api/admin/usuarios/${userId}/plano`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ empresa_id: empresa.id, plano_id: selected }),
        })
        const body = (await res.json().catch(() => null)) as { plano?: string; vale_agora?: boolean; message?: string } | null
        if (!res.ok) {
          setError(body?.message ?? 'Não foi possível trocar o plano. Recarregue a página e confira o plano atual.')
          return
        }
        setSalvo({ plano: body?.plano ?? escolhido?.nome ?? '', valeAgora: body?.vale_agora === true })
        router.refresh()
      } catch {
        setError('A conexão caiu antes da resposta. Recarregue a página e confira o plano atual.')
      }
    })
  }

  return (
    <>
      <button
        onClick={abrir}
        aria-label={`Alterar plano de ${empresa.nome}`}
        className="text-xs text-brand-cyan hover:underline"
      >
        Alterar plano
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-navy-900/80 backdrop-blur-sm p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={titulo}
            className="bg-navy-700 border border-navy-600 rounded-xl p-6 w-96 max-w-full max-h-full overflow-y-auto shadow-xl"
          >
            <h3 id={titulo} className="font-display font-bold text-lg">Alterar plano</h3>
            <p className="text-sm text-text-2 mb-4 break-words">{empresa.nome} ({empresa.tipo})</p>

            {salvo ? (
              <>
                <p role="status" className="text-sm text-text-1 mb-4">
                  {salvo.valeAgora
                    ? `Plano ${salvo.plano} gravado. Já vale para a próxima nota.`
                    : `Plano ${salvo.plano} gravado. A emissão pode levar até 5 minutos para usar o plano novo.`}
                </p>
                <Button variant="primary" className="w-full" onClick={() => setOpen(false)}>Fechar</Button>
              </>
            ) : (
              <>
                <div className="space-y-2 mb-4">
                  {planos.length === 0 && (
                    <p className="text-sm text-text-2">Nenhum plano ativo atende empresa {empresa.tipo}.</p>
                  )}
                  {planos.map((plano) => (
                    <label
                      key={plano.id}
                      className={[
                        'flex items-center gap-3 px-3 py-2.5 rounded-lg border cursor-pointer transition-colors',
                        'focus-within:ring-2 focus-within:ring-brand-cyan/60',
                        selected === plano.id
                          ? 'border-brand-cyan bg-brand-cyan/10 text-brand-cyan'
                          : 'border-navy-600 text-text-2 hover:border-navy-500',
                      ].join(' ')}
                    >
                      <input
                        type="radio"
                        name={`plano-${empresa.id}`}
                        value={plano.id}
                        checked={selected === plano.id}
                        onChange={() => setSelected(plano.id)}
                        className="sr-only"
                      />
                      <span className="font-medium text-sm">{plano.nome}</span>
                      <span className="ml-auto text-xs text-text-2">
                        {plano.emissoes_limite} notas/mês{plano.id === planoAtual?.id && ' · atual'}
                      </span>
                    </label>
                  ))}
                </div>

                <p className="text-xs text-text-2 mb-3">
                  O plano é dado sem cobrança e continua nos próximos meses. As notas já emitidas no mês continuam contando.
                </p>
                {semLimiteHoje && escolhido && !planoGratis(escolhido.nome) && (
                  <p className="text-xs text-nota-processando mb-3">
                    Hoje esta empresa está no período grátis e emite sem limite. Com este plano ela passa a ter {escolhido.emissoes_limite} notas por mês.
                  </p>
                )}
                {error && <p role="alert" className="text-xs text-nota-rejeitada mb-3">{error}</p>}

                <div className="flex gap-2">
                  <Button variant="secondary" className="flex-1" disabled={isPending} onClick={() => setOpen(false)}>
                    Cancelar
                  </Button>
                  <Button variant="primary" className="flex-1" loading={isPending} disabled={isPending || !escolhido} onClick={handleSave}>
                    {isPending ? 'Salvando…' : 'Salvar'}
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}
