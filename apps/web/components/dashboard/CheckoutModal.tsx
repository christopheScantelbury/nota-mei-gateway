'use client'

import { useState } from 'react'
import {
  DialogRoot,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/Dialog'
import { Button } from '@/components/ui/Button'
import FraseDaEmpresa from '@/components/dashboard/FraseDaEmpresa'
import type { EmpresaDaTela } from '@/lib/empresa-da-tela'
import { abrirSuporte } from '@/lib/suporte/abrir'

interface Props {
  planName:  string
  planPrice: string
  planLimit: number
  planoKey:  string   // starter | basic | pro | business
  /** a empresa que vai receber o plano */
  empresa:   EmpresaDaTela
}

/**
 * CheckoutModal — shows plan details in a confirmation dialog before
 * redirecting to Stripe Checkout. The button is disabled after the first
 * click to prevent double-submissions.
 */
export default function CheckoutModal({
  planName,
  planPrice,
  planLimit,
  planoKey,
  empresa,
}: Props) {
  const [open, setOpen]       = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError]     = useState('')
  // A empresa já assina: confirmar de novo não adianta, quem troca o plano é o suporte.
  const [jaAssina, setJaAssina] = useState(false)

  async function handleConfirm() {
    if (loading) return
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plano: planoKey, empresa_id: empresa.id }),
      })
      const data = await res.json() as { url?: string; error?: string; message?: string }
      if (!res.ok || !data.url) {
        setJaAssina(data.error === 'ASSINATURA_ATIVA')
        setError(data.message ?? 'Erro ao iniciar checkout. Tente novamente.')
        setLoading(false)
        return
      }
      window.location.href = data.url
    } catch {
      setError('Erro de conexão. Tente novamente.')
      setLoading(false)
    }
  }

  return (
    <>
      <Button
        variant="upgrade"
        size="sm"
        className="mt-auto"
        fullWidth
        onClick={() => setOpen(true)}
      >
        Assinar {planName}
      </Button>

      <DialogRoot open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirmar assinatura</DialogTitle>
          </DialogHeader>

          <div className="mt-4 space-y-4">
            <FraseDaEmpresa empresa={empresa}>Plano para</FraseDaEmpresa>

            {/* Plan summary */}
            <div className="rounded-lg bg-navy-900 border border-navy-600 divide-y divide-navy-600">
              {[
                { label: 'Plano',    value: planName },
                { label: 'Limite',   value: `${planLimit.toLocaleString('pt-BR')} notas/mês` },
                { label: 'Cobrança', value: planPrice, highlight: true },
              ].map(({ label, value, highlight }) => (
                <div key={label} className="flex justify-between items-center px-4 py-2.5">
                  <span className="text-sm text-text-2">{label}</span>
                  <span
                    className={`text-sm font-semibold ${
                      highlight ? 'text-brand-cyan' : 'text-text-1'
                    }`}
                  >
                    {value}
                  </span>
                </div>
              ))}
            </div>

            <p className="text-xs text-text-2 leading-relaxed">
              Você será redirecionado ao Stripe Checkout. Nenhuma cobrança é
              efetuada antes da confirmação do pagamento.
            </p>

            {error && (
              <p className="text-xs text-nota-rejeitada bg-nota-rejeitada/10 border border-nota-rejeitada/30 rounded-lg px-3 py-2">
                {error}
              </p>
            )}

            {/* Actions */}
            <div className="flex gap-3">
              {jaAssina ? (
                <Button
                  variant="upgrade"
                  className="flex-1"
                  onClick={() => {
                    setOpen(false)
                    abrirSuporte(`Quero trocar o plano da minha assinatura para ${planName}.`)
                  }}
                >
                  Falar com o suporte
                </Button>
              ) : (
                <Button
                  variant="upgrade"
                  className="flex-1"
                  onClick={handleConfirm}
                  loading={loading}
                >
                  {loading ? 'Redirecionando…' : 'Confirmar e ir ao pagamento →'}
                </Button>
              )}
              <Button
                variant="secondary"
                onClick={() => setOpen(false)}
                disabled={loading}
              >
                Cancelar
              </Button>
            </div>
          </div>
        </DialogContent>
      </DialogRoot>
    </>
  )
}
