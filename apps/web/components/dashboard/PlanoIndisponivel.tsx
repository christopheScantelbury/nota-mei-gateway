import FalarComSuporte from '@/components/dashboard/FalarComSuporte'

/** Aviso para quando a consulta do plano falha (#311). Não libera nem oferece upgrade. */
export default function PlanoIndisponivel({ className = 'm-4 sm:m-8 max-w-2xl' }: { className?: string }) {
  return (
    <div role="status" className={`rounded-xl border border-nota-processando/40 bg-nota-processando/10 p-5 ${className}`}>
      <p className="font-semibold text-sm text-text-1">Não deu para conferir o seu plano agora</p>
      <p className="text-sm text-text-2 mt-1">
        A consulta falhou, mas o seu plano continua o mesmo. Recarregue a página daqui a pouco.
        Se o aviso não sumir,{' '}
        <FalarComSuporte
          mensagem="O painel não consegue conferir o meu plano."
          className="text-brand-cyan hover:underline"
        >
          fale com o suporte
        </FalarComSuporte>.
      </p>
    </div>
  )
}
