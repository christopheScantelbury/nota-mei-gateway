/** Mostrado a quem tem chave ativa num plano que não inclui a API (#395). */
export default function AvisoSemCriacao({ requiredPlan }: { requiredPlan: string }) {
  return (
    <p className="rounded-xl border border-navy-600 bg-navy-700 px-4 py-3 text-sm text-text-2">
      Você pode ver e revogar as chaves que já existem. Para criar novas, é preciso ter o plano{' '}
      {requiredPlan} ou superior.{' '}
      <a href="/billing" className="text-brand-cyan hover:underline">Ver planos</a>
    </p>
  )
}
