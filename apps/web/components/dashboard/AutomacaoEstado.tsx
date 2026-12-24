'use client'

import { useState } from 'react'
import Link from 'next/link'
import { Badge } from '@/components/ui/Badge'
import { Button, buttonVariants } from '@/components/ui/Button'
import type { Acao, Estado } from '@/lib/recorrencia-estado'

// Texto escuro no tema claro e claro no escuro: os tons de status do tema não
// dão contraste em letra pequena.
const TOM: Record<Estado['tom'], string> = {
  verde:    'bg-nota-autorizada/10 border border-nota-autorizada/40 text-green-800 dark:text-green-300',
  neutro:   'bg-nota-cancelada/10 border border-nota-cancelada/40 text-text-1',
  ambar:    'bg-nota-processando/10 border border-nota-processando/40 text-amber-800 dark:text-amber-300',
  vermelho: 'bg-nota-rejeitada/10 border border-nota-rejeitada/40 text-red-800 dark:text-red-300',
}

export function SeloAutomacao({ estado }: { estado: Estado }) {
  return <Badge className={`whitespace-nowrap ${TOM[estado.tom]}`}>{estado.selo}</Badge>
}

const LINKS = {
  certificado: { href: '/configuracoes?aba=certificado', texto: 'Enviar certificado' },
  cadastro:    { href: '/configuracoes?aba=perfil',      texto: 'Cadastro da empresa' },
  notas:       { href: '/notas',                         texto: 'Ver as notas' },
}
const botao = buttonVariants({ variant: 'secondary', size: 'sm' })

interface Props {
  id:        string
  nome:      string
  estado:    Estado
  enviando:  boolean
  erro?:     string
  onTentar:  () => void
  onEditar:  () => void
}

export function AvisoAutomacao({ id, nome, estado, enviando, erro, onTentar, onEditar }: Props) {
  const [conferido, setConferido] = useState(false)
  const { aviso, tom } = estado
  if (!aviso) return null

  const acao = (a: Acao) => {
    switch (a.tipo) {
      case 'portal':
        return (
          <a key={a.tipo} href="https://www.nfse.gov.br/EmissorNacional" target="_blank" rel="noopener noreferrer" className={botao}>
            Abrir o portal nacional<span className="sr-only"> em nova aba</span>
          </a>
        )
      case 'editar':
        return (
          <Button key={a.tipo} variant="secondary" size="sm" onClick={onEditar} aria-label={`Corrigir os dados: ${nome}`}>
            Corrigir os dados
          </Button>
        )
      case 'tentar':
        return (
          <div key={a.tipo} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {a.conferirAntes && (
              <label className="inline-flex min-h-[44px] sm:min-h-0 items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={conferido}
                  onChange={e => setConferido(e.target.checked)}
                  className="h-4 w-4 shrink-0 accent-brand-cyan"
                />
                Já conferi no portal nacional
              </label>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={onTentar}
              loading={enviando}
              disabled={a.conferirAntes && !conferido}
              aria-label={`Tentar novamente: ${nome}`}
            >
              Tentar novamente
            </Button>
          </div>
        )
      default:
        return <Link key={a.tipo} href={LINKS[a.tipo].href} className={botao}>{LINKS[a.tipo].texto}</Link>
    }
  }

  return (
    <div
      data-aviso={id}
      tabIndex={-1}
      role="group"
      aria-label={`${nome}. ${aviso.titulo}`}
      className={`rounded-lg border p-3 text-sm text-text-1 break-words focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-cyan ${
        tom === 'vermelho' ? 'border-nota-rejeitada/40 bg-nota-rejeitada/5'
          : tom === 'ambar' ? 'border-nota-processando/40 bg-nota-processando/5'
          : 'border-navy-600'
      }`}
    >
      <p className="font-semibold">{aviso.titulo}</p>
      {aviso.motivo && (
        <p className="mt-1">
          {aviso.motivo}
          {aviso.codigo && <span className="font-mono text-xs"> (código {aviso.codigo})</span>}
        </p>
      )}
      <p className="mt-1">{aviso.texto}</p>
      {aviso.acoes.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">{aviso.acoes.map(acao)}</div>
      )}
      {erro && <p role="alert" className="mt-2 font-medium text-red-800 dark:text-red-300">{erro}</p>}
    </div>
  )
}
