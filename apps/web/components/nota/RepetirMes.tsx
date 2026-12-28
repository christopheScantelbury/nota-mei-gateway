'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import MoneyInput from '@/components/ui/MoneyInput'
import StatusBadge from '@/components/ui/StatusBadge'
import { Button } from '@/components/ui/Button'
import { DialogRoot, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog'
import { formatBRL, formatCNPJ, formatCPF } from '@/lib/format'
import type { NotaStatus } from '@/lib/types'
import { mesPorExtenso, problemaNaLinha, STATUS_VIVOS, type LinhaRepetir } from '@/lib/repetir-mes'

interface Estado {
  marcada: boolean
  valor: string
  descricao: string
  aberta: boolean
  enviando: boolean
  nota: { id: string; status: NotaStatus } | null
  erro: string | null
}

interface Parada {
  texto: string
  link?: { href: string; rotulo: string }
}

const LINKS_DE_ERRO: Record<string, { href: string; rotulo: string }> = {
  PLAN_LIMIT_REACHED: { href: '/billing', rotulo: 'Ver planos' },
  CERTIFICADO_AUSENTE: { href: '/configuracoes?aba=certificado', rotulo: 'Enviar certificado' },
  INSCRICAO_MUNICIPAL_OBRIGATORIA: { href: '/configuracoes?aba=perfil', rotulo: 'Cadastrar inscrição' },
}

const documento = (d: string) => (d.length === 11 ? formatCPF(d) : formatCNPJ(d))
const plural = (n: number) => `${n} nota${n === 1 ? '' : 's'}`

/**
 * Lista da Virada do mês. Emite uma nota por vez, na ordem da tela, e para no
 * primeiro problema: uma rejeição costuma valer para todas as seguintes. Tentar
 * de novo é seguro, porque a rota devolve a nota que já saiu (ver chaveDeRepeticao).
 */
export default function RepetirMes({ linhas, para, empresaId }: {
  linhas: LinhaRepetir[]
  para: string
  empresaId: string | null
}) {
  const [estados, setEstados] = useState<Record<string, Estado>>(() => Object.fromEntries(linhas.map(l => [l.origemId, {
    marcada: l.situacao === 'pronta' && !l.conferirMes,
    valor: l.valor,
    descricao: l.descricao,
    aberta: l.conferirMes && l.situacao === 'pronta',
    enviando: false,
    nota: null,
    erro: null,
  }])))
  const [enviarEmail, setEnviarEmail] = useState(true)
  const [confirmando, setConfirmando] = useState(false)
  const [emitindo, setEmitindo] = useState(false)
  const [parada, setParada] = useState<Parada | null>(null)
  const pararRef = useRef(false)
  const avisoRef = useRef<HTMLDivElement>(null)

  const mudar = (id: string, parte: Partial<Estado>) =>
    setEstados(e => ({ ...e, [id]: { ...e[id], ...parte } }))

  const prontas = linhas.filter(l => l.situacao === 'pronta')
  const emAberto = prontas.filter(l => !estados[l.origemId].nota)
  const escolhidas = emAberto.filter(l => estados[l.origemId].marcada)
  const comProblema = escolhidas.filter(l => problemaNaLinha(estados[l.origemId].valor, estados[l.origemId].descricao))
  const emitidas = prontas.filter(l => estados[l.origemId].nota)
  const total = escolhidas.reduce((s, l) => s + (Number(estados[l.origemId].valor) || 0), 0)

  // Fechar a aba no meio não duplica nada, mas deixa notas por emitir.
  useEffect(() => {
    if (!emitindo) return
    const avisar = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', avisar)
    return () => window.removeEventListener('beforeunload', avisar)
  }, [emitindo])

  // O aviso nasce no fim da lista, fora da vista de quem está no topo dela.
  useEffect(() => { if (parada) avisoRef.current?.focus() }, [parada])

  /** Emite uma linha. Devolve o motivo para parar, ou null para seguir. */
  async function emitir(linha: LinhaRepetir): Promise<Parada | null> {
    const id = linha.origemId
    const { valor, descricao } = estados[id]
    mudar(id, { enviando: true, erro: null })
    try {
      const res = await fetch('/api/notas/repetir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          origem_id: id, competencia: para, valor, descricao, enviar_email: enviarEmail,
          ...(empresaId ? { empresa_id: empresaId } : {}),
        }),
      })
      const data = await res.json().catch(() => ({}))

      if (res.ok && STATUS_VIVOS.includes(data.status) && (data.nota_id ?? data.id)) {
        mudar(id, { enviando: false, nota: { id: data.nota_id ?? data.id, status: data.status } })
        return null
      }
      const erro = data.message ?? data.erro_descricao ?? 'Não foi possível emitir esta nota.'
      const rejeitada = data.error === 'RECEITA_REJECTION' || data.status === 'REJEITADA'
      mudar(id, { enviando: false, erro, marcada: !rejeitada })
      if (rejeitada) {
        return {
          texto: `A Receita recusou a nota de ${linha.tomadorNome}: ${erro}`,
          link: data.nota_id ? { href: `/notas/nova?de=${data.nota_id}`, rotulo: 'Corrigir essa nota' } : undefined,
        }
      }
      return { texto: `${linha.tomadorNome}: ${erro}`, link: LINKS_DE_ERRO[data.error] }
    } catch {
      const erro = 'A conexão caiu e não sabemos se esta nota saiu. Pode emitir de novo: se ela já saiu, não sai outra.'
      mudar(id, { enviando: false, erro })
      return { texto: `${linha.tomadorNome}: ${erro}` }
    }
  }

  async function emitirTodas() {
    setConfirmando(false)
    setParada(null)
    setEmitindo(true)
    pararRef.current = false
    for (const linha of escolhidas) {
      if (pararRef.current) break
      const motivo = await emitir(linha)
      if (motivo) {
        setParada(motivo)
        break
      }
    }
    setEmitindo(false)
  }

  return (
    <div className={`mt-6 ${emAberto.length > 0 ? 'pb-44 sm:pb-24' : ''}`}>
      <ul className="space-y-3">
        {linhas.map(l => (
          <li key={l.origemId} className="rounded-xl border border-navy-600 bg-navy-700/50 p-4">
            <Linha linha={l} estado={estados[l.origemId]} para={para} travada={emitindo} mudar={p => mudar(l.origemId, p)} />
          </li>
        ))}
      </ul>

      {parada && (
        <div ref={avisoRef} tabIndex={-1} role="alert" className="mt-4 scroll-mb-40 rounded-xl border border-nota-rejeitada/30 bg-nota-rejeitada/10 p-4 text-sm">
          <p className="font-semibold text-nota-rejeitada">Paramos aqui</p>
          <p className="mt-1">{parada.texto}</p>
          <p className="mt-1 text-text-2">
            {emitidas.length ? `${plural(emitidas.length)} já saíram. ` : ''}As outras continuam na lista.
          </p>
          {parada.link && (
            <Link href={parada.link.href} className="inline-block mt-2 text-brand-cyan hover:underline">{parada.link.rotulo} →</Link>
          )}
        </div>
      )}

      {emitidas.length > 0 && emAberto.length === 0 && !emitindo && (
        <div role="status" className="mt-4 rounded-xl border border-nota-autorizada/30 bg-nota-autorizada/10 p-4 text-sm">
          <p className="font-semibold">{mesPorExtenso(para)[0].toUpperCase() + mesPorExtenso(para).slice(1)} fechado: {plural(emitidas.length)}.</p>
          <Link href={`/notas?competencia=${para}`} className="inline-block mt-1 text-brand-cyan hover:underline">Ver as notas →</Link>
        </div>
      )}

      {/* Fixa na janela, ao lado do menu (w-60) e sem cobrir o botão de ajuda. */}
      {emAberto.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 lg:left-60 border-t border-navy-600 bg-navy-700 px-4 pt-3 pb-20 sm:px-8 sm:pb-3 sm:pr-40 flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="flex-1 text-sm">
            <p aria-live="polite">
              {emitindo
                ? <>Emitindo: {plural(emitidas.length)} até agora. Deixe esta página aberta.</>
                : <><strong>{plural(escolhidas.length)}</strong>, total de <strong>{formatBRL(total)}</strong></>}
            </p>
            <label className="mt-1 flex items-center gap-2 text-text-2">
              <input type="checkbox" checked={enviarEmail} disabled={emitindo} onChange={e => setEnviarEmail(e.target.checked)} />
              Enviar cada nota por e-mail ao cliente
            </label>
          </div>
          {emitindo
            ? <Button type="button" variant="secondary" onClick={() => { pararRef.current = true }}>Parar depois desta</Button>
            : (
              <Button type="button" disabled={!escolhidas.length || comProblema.length > 0} onClick={() => setConfirmando(true)}>
                Emitir {plural(escolhidas.length)}
              </Button>
            )}
        </div>
      )}

      <DialogRoot open={confirmando} onOpenChange={setConfirmando}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Emitir {plural(escolhidas.length)}?</DialogTitle>
            <DialogDescription>
              Competência {mesPorExtenso(para)}, total de {formatBRL(total)}. As notas vão para a Receita agora.
              Para desfazer, só cancelando uma por uma.
              {enviarEmail && ' Cada cliente com e-mail cadastrado recebe a dele.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setConfirmando(false)}>Voltar</Button>
            <Button type="button" onClick={emitirTodas}>Emitir agora</Button>
          </DialogFooter>
        </DialogContent>
      </DialogRoot>
    </div>
  )
}

function Linha({ linha, estado, para, travada, mudar }: {
  linha: LinhaRepetir
  estado: Estado
  para: string
  travada: boolean
  mudar: (p: Partial<Estado>) => void
}) {
  const nome = linha.tomadorNome || 'Cliente sem nome'
  // Sem a caixa de marcar ao lado, o nome ocupa a linha toda no celular.
  const cabecalho = (largura = '') => (
    <div className={`min-w-0 flex-1 ${largura}`}>
      <p className="font-medium truncate">{nome}</p>
      <p className="text-xs text-text-2 mt-0.5">{documento(linha.tomadorDoc)}</p>
    </div>
  )

  const pronta = estado.nota ?? (linha.situacao === 'ja_emitida' ? linha.existente! : null)
  if (pronta) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        {cabecalho('basis-full sm:basis-0')}
        <p className="font-mono text-sm">{formatBRL(Number(estado.valor))}</p>
        <StatusBadge status={pronta.status} erroCodigo={linha.existente?.erroCodigo} />
        <Link href={`/notas/${pronta.id}`} className="text-sm text-brand-cyan hover:underline">Ver nota</Link>
        {!estado.nota && <p className="w-full text-xs text-text-2">Este cliente já tem nota de {mesPorExtenso(para)}.</p>}
      </div>
    )
  }

  if (linha.situacao !== 'pronta') {
    return (
      <div className="flex flex-wrap items-center gap-3">
        {cabecalho('basis-full sm:basis-0')}
        <p className="font-mono text-sm">{formatBRL(Number(linha.valor))}</p>
        <Link href={`/notas/nova?de=${linha.origemId}&competencia=${para}`} className="text-sm text-brand-cyan hover:underline">Abrir no formulário →</Link>
        <p className="w-full text-xs text-text-2">
          {linha.situacao === 'por_horas'
            ? 'Cobrada por horas: informe as horas deste mês no formulário.'
            : 'Nota antiga, sem todos os dados guardados: confira no formulário.'}
        </p>
      </div>
    )
  }

  const problema = problemaNaLinha(estado.valor, estado.descricao)
  const bloqueada = travada || estado.enviando
  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <input
          type="checkbox"
          aria-label={`Emitir nota de ${nome}`}
          className="h-5 w-5 shrink-0"
          checked={estado.marcada}
          disabled={bloqueada}
          onChange={e => mudar({ marcada: e.target.checked })}
        />
        {cabecalho()}
        <div className="w-full sm:w-40">
          <MoneyInput
            aria-label={`Valor da nota de ${nome}`}
            value={estado.valor}
            disabled={bloqueada}
            onChange={valor => mudar({ valor })}
            className="w-full rounded-lg border border-navy-600 bg-navy-900 px-3 py-2 text-sm text-right font-mono"
          />
        </div>
      </div>

      {estado.aberta ? (
        <label className="block mt-3 text-xs text-text-2">
          Descrição do serviço
          <textarea
            value={estado.descricao}
            disabled={bloqueada}
            onChange={e => mudar({ descricao: e.target.value })}
            rows={3}
            className="mt-1 w-full rounded-lg border border-navy-600 bg-navy-900 px-3 py-2 text-sm text-text-1"
          />
        </label>
      ) : (
        <div className="mt-2 flex items-start gap-2 text-xs text-text-2">
          <p className="min-w-0 flex-1 line-clamp-2">{estado.descricao}</p>
          <button type="button" disabled={bloqueada} onClick={() => mudar({ aberta: true })} className="shrink-0 text-brand-cyan hover:underline">
            Mudar descrição
          </button>
        </div>
      )}

      {linha.conferirMes && estado.descricao === linha.descricao
        ? <p className="mt-2 text-xs text-nota-processando">A descrição ainda cita o mês anterior. Corrija e marque a nota.</p>
        : linha.mesTrocado && <p className="mt-2 text-xs text-text-2">Trocamos o mês na descrição. Confira.</p>}
      {!linha.email && <p className="mt-2 text-xs text-text-2">Sem e-mail cadastrado: o cliente não recebe esta nota por e-mail.</p>}
      {estado.marcada && problema && <p role="alert" className="mt-2 text-xs text-nota-rejeitada">{problema}</p>}
      {estado.enviando && <p className="mt-2 text-xs text-nota-processando">Enviando para a Receita…</p>}
      {estado.erro && <p className="mt-2 text-xs text-nota-rejeitada">{estado.erro}</p>}
    </div>
  )
}
