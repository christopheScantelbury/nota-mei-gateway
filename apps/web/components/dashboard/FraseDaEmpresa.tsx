import { formatCNPJ } from '@/lib/format'
import type { EmpresaDaTela } from '@/lib/empresa-da-tela'

/** "Notas de <empresa>, CNPJ …". Só aparece em conta com várias empresas (#347). */
export default function FraseDaEmpresa({ empresa, children, className = '' }: {
  empresa?: EmpresaDaTela
  /** começo da frase, ex.: "Notas de" */
  children: string
  className?: string
}) {
  if (!empresa?.nome) return null
  return (
    <p className={`text-sm text-text-2 ${className}`}>
      {children} <strong className="text-text-1">{empresa.nome}</strong>, CNPJ {formatCNPJ(empresa.cnpj ?? '')}
    </p>
  )
}
