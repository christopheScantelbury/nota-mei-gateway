export const metadata = { title: 'Virada do mês' }

import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { empresaDaTela } from '@/lib/empresa-da-tela'
import FraseDaEmpresa from '@/components/dashboard/FraseDaEmpresa'
import RepetirMes from '@/components/nota/RepetirMes'
import {
  destinosPermitidos, MAX_NOTAS_REPETIR, mesPorExtenso, montarLinhas, type NotaNoDestino, type NotaOrigem,
} from '@/lib/repetir-mes'

export default async function VirarMesPage(props: { searchParams: Promise<{ para?: string }> }) {
  const { para: pedido } = await props.searchParams
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const tela = await empresaDaTela(supabase, user.id)
  const destinos = destinosPermitidos()
  const para = pedido && destinos.includes(pedido) ? pedido : destinos[0]

  // Só da empresa da tela. O MEI antigo, sem linha em empresas, fica com a regra
  // de acesso do banco, como na lista de notas.
  const notas = (colunas: string) => {
    const q = supabase.from('notas_fiscais').select(colunas)
    return tela.id ? q.eq('empresa_id', tela.id) : q
  }

  const { data: ultima, error: erroUltima } = await notas('competencia')
    .eq('status', 'AUTORIZADA')
    .lt('competencia', para)
    .order('competencia', { ascending: false })
    .limit(1)
    .maybeSingle<{ competencia: string }>()
  const de = ultima?.competencia ?? null

  const [origens, noDestino] = de
    ? await Promise.all([
      notas('id, tomador_doc, tomador_nome, valor_servico, dados_emissao')
        .eq('status', 'AUTORIZADA').eq('competencia', de)
        .order('tomador_nome', { ascending: true }).limit(MAX_NOTAS_REPETIR + 1)
        .returns<NotaOrigem[]>(),
      notas('id, status, tomador_doc, valor_servico, erro_codigo')
        .eq('competencia', para)
        .returns<NotaNoDestino[]>(),
    ])
    : [null, null]

  // Sem saber o que já saiu no mês novo, a tela poderia oferecer nota em dobro.
  if (erroUltima || origens?.error || noDestino?.error) {
    throw new Error('Não foi possível ler as notas agora. Tente de novo em instantes.')
  }

  const lista = origens?.data ?? []
  const linhas = de ? montarLinhas(lista.slice(0, MAX_NOTAS_REPETIR), noDestino?.data ?? [], de, para) : []

  return (
    <div className="p-4 sm:p-8 max-w-5xl">
      <Link href="/notas" className="text-sm text-text-2 hover:text-brand-cyan">← Notas fiscais</Link>
      <h1 className="font-display text-3xl font-extrabold mt-2">Virada do mês</h1>
      <p className="text-text-2 mt-1 text-sm">
        {de
          ? <>As notas de {mesPorExtenso(de)}, prontas para {mesPorExtenso(para)}. Confira, mude o que mudou e emita.</>
          : 'Aqui você refaz as notas de um mês para o seguinte, de uma vez.'}
      </p>
      <FraseDaEmpresa empresa={tela} className="mt-1">Notas de</FraseDaEmpresa>

      <nav aria-label="Mês das notas novas" className="flex flex-wrap gap-2 mt-4">
        {destinos.map(d => (
          <Link
            key={d}
            href={`/notas/repetir?para=${d}`}
            aria-current={d === para ? 'page' : undefined}
            className={`text-sm px-3 py-2 rounded-lg border ${d === para
              ? 'border-brand-cyan text-brand-cyan font-semibold'
              : 'border-navy-600 text-text-2 hover:text-text-1'}`}
          >
            Emitir em {mesPorExtenso(d)}
          </Link>
        ))}
      </nav>

      {lista.length > MAX_NOTAS_REPETIR && (
        <p role="alert" className="mt-4 text-sm text-nota-rejeitada">
          O mês copiado tem mais de {MAX_NOTAS_REPETIR} notas. Só as primeiras {MAX_NOTAS_REPETIR} aparecem aqui.
        </p>
      )}

      {linhas.length === 0 ? (
        <div className="mt-6 rounded-xl border border-navy-600 bg-navy-700/50 p-6 text-sm">
          <p className="font-medium">Ainda não há nota autorizada antes de {mesPorExtenso(para)}.</p>
          <p className="text-text-2 mt-1">Emita as notas deste mês. No mês que vem, elas aparecem aqui prontas.</p>
          <Link href="/notas/nova" className="inline-block mt-4 text-brand-cyan hover:underline">Emitir nova nota →</Link>
        </div>
      ) : (
        <RepetirMes key={`${tela.id}:${para}`} linhas={linhas} para={para} empresaId={tela.id} />
      )}
    </div>
  )
}
