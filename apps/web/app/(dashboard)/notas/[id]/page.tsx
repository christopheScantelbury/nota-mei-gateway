import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import StatusBadge from '@/components/ui/StatusBadge'
import { cancelamentoNoPainel } from '@/lib/notas/cancelamento'
import { situacaoErroTemporario, TEXTO_ERRO_TEMPORARIO } from '@/lib/notas/erro-temporario'
import NotaStatusPoller from '@/components/dashboard/NotaStatusPoller'
import NotaTimeline from '@/components/dashboard/NotaTimeline'
import CancelarNotaButton from '@/components/dashboard/CancelarNotaButton'
import WebhookDeliveryLog from '@/components/dashboard/WebhookDeliveryLog'
import EnviarNotaEmail from '@/components/dashboard/EnviarNotaEmail'
import ISSBadge from '@/components/nota/ISSBadge'
import ISSRecolhimentoCard from '@/components/nota/ISSRecolhimentoCard'
import { AcoesDaNota }  from './components/AcoesDaNota'
import { SubstituicaoIndisponivel } from './components/SubstituicaoIndisponivel'
import { ErroRejeicao } from '@/app/(dashboard)/notas/nova/components/ErroRejeicao'
import type { Nota } from '@/lib/types'
import { formatBRL, formatDoc, formatCompetencia } from '@/lib/format'

function formatDateFull(iso: string | null) {
  if (!iso) return '—'
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'long',
    timeStyle: 'medium',
    timeZone: 'America/Sao_Paulo',
  }).format(new Date(iso))
}

export default async function NotaDetailPage(
  props: {
    params: Promise<{ id: string }>
    searchParams: Promise<{ acao?: string }>
  }
) {
  const searchParams = await props.searchParams
  const params = await props.params
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  // A RLS só devolve notas das empresas do usuário.
  const { data: nota } = await supabase
    .from('notas_fiscais')
    .select('*')
    .eq('id', params.id)
    .single<Nota>()

  if (!nota) notFound()

  // MEI ou ME/EPP: vale a empresa que emitiu a nota. Procurar por id = usuário não
  // acha a ME cadastrada como ME, que tem id próprio, e a tratava como MEI (#339).
  const { data: empresa } = await supabase
    .from('empresas')
    .select('tipo')
    .eq('id', nota.empresa_id ?? user.id)
    .maybeSingle<{ tipo: string }>()

  const empresaTipo = empresa?.tipo ?? 'MEI'
  // E-mail do tomador para o botão "Enviar por e-mail" (pedido original ou envio automático).
  const extras = nota as unknown as {
    auto_email_destino?: string | null
    dados_emissao?: { tomador?: { email?: string } } | null
  }
  const emailTomador = extras.auto_email_destino ?? extras.dados_emissao?.tomador?.email ?? ''

  const notaAcoes = {
    id: nota.id,
    numero_rps: nota.numero_rps,
    status: nota.status,
    emitida_em: nota.emitida_em,
    tomador_tipo: (nota as any).tomador_tipo,
  }

  // For ME/EPP, cancellation is handled by AcoesDaNota modal
  const canCancel = nota.status === 'AUTORIZADA' && empresaTipo === 'MEI'
  const hasXML    = nota.status === 'AUTORIZADA' || nota.status === 'CANCELADA'
  const hasPDF    = nota.status === 'AUTORIZADA'

  return (
    <div className="p-4 sm:p-8 max-w-3xl">
      {/* Back */}
      <Link
        href="/notas"
        className="text-sm text-text-2 hover:text-brand-cyan transition mb-6 inline-block"
      >
        ← Voltar para lista
      </Link>

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="font-display text-3xl font-extrabold">
            Nota #{nota.numero_rps}
          </h1>
          {nota.numero_nfse && (
            <p className="text-text-2 mt-1 text-sm">
              NFS-e nº{' '}
              <span className="font-mono text-text-1 break-all">{nota.numero_nfse}</span>
            </p>
          )}
        </div>
        <div className="flex flex-row flex-wrap sm:flex-col sm:items-end gap-2">
          <StatusBadge status={nota.status} erroCodigo={nota.erro_codigo} />
          <NotaStatusPoller notaId={nota.id} status={nota.status} />
          {/* ME-42: ISS recolhimento badge */}
          <ISSBadge regime={nota.regime_tributario} issRetido={nota.iss_retido} />
        </div>
      </div>

      {/* Links antigos de "Substituir" (#339) */}
      {searchParams.acao === 'substituir' && (
        <SubstituicaoIndisponivel
          notaId={nota.id}
          status={nota.status}
          cancelamento={cancelamentoNoPainel(notaAcoes, empresaTipo)}
        />
      )}

      {/* Rejeição SEFIN — componente rico com ação de correção */}
      {nota.status === 'REJEITADA' && (
        <div className="mb-6">
          <ErroRejeicao
            notaId={nota.id}
            rejeicoes={nota.erro_codigo ? [{
              codigo: nota.erro_codigo,
              codigoReceita: nota.erro_codigo,
              mensagem: nota.erro_descricao ?? 'Nota rejeitada pela Receita Federal.',
              acao: 'Verifique os dados, corrija e emita uma nova nota.',
            }] : []}
            emitirNovaHref={`/notas/nova?de=${nota.id}`}
          />
        </div>
      )}

      {/* Erro temporário (#277) — orientação depende do erro_codigo do DPSReconciler */}
      {nota.status === 'ERRO_TEMPORARIO' && (() => {
        const sit = situacaoErroTemporario(nota.erro_codigo)
        const t = TEXTO_ERRO_TEMPORARIO[sit]
        const cor = sit === 'nao_recebida' ? 'nota-rejeitada' : 'nota-processando'
        return (
          <div className={`mb-6 rounded-lg border p-4 ${cor === 'nota-rejeitada' ? 'border-nota-rejeitada/30 bg-nota-rejeitada/5' : 'border-nota-processando/30 bg-nota-processando/5'}`}>
            <p className={`text-sm font-semibold mb-1 ${cor === 'nota-rejeitada' ? 'text-red-800 dark:text-red-300' : 'text-amber-800 dark:text-amber-300'}`}>
              {t.titulo}
            </p>
            <p className="text-sm text-text-1">{t.texto}</p>
            {sit === 'conferir_portal' && (
              <a
                href="https://www.nfse.gov.br/EmissorNacional"
                target="_blank"
                rel="noopener noreferrer"
                className="mt-3 inline-block text-sm font-semibold px-4 py-2 rounded-lg border border-navy-600 text-text-1 hover:border-brand-cyan transition"
              >
                Abrir o portal nacional<span className="sr-only"> em nova aba</span>
              </a>
            )}
            {sit === 'nao_recebida' && (
              <a
                href={`/notas/nova?de=${nota.id}`}
                className="mt-3 inline-block text-sm font-semibold px-4 py-2 rounded-lg bg-brand-cyan text-navy-900 hover:opacity-90 transition"
              >
                Emitir novamente
              </a>
            )}
          </div>
        )
      })()}

      {/* ME-42: ISS recolhimento card — aparece para notas autorizadas */}
      {nota.status === 'AUTORIZADA' && (
        <div className="mb-6">
          <ISSRecolhimentoCard
            regime={nota.regime_tributario}
            issRetido={nota.iss_retido}
            competencia={nota.competencia}
          />
        </div>
      )}

      {/* Event timeline */}
      <NotaTimeline nota={nota} />

      {/* Details grid */}
      <div className="rounded-xl border border-navy-600 overflow-hidden mb-6">
        <div className="bg-navy-700 px-5 py-3 border-b border-navy-600">
          <h2 className="text-sm font-semibold text-text-2 uppercase tracking-wider">
            Detalhes da nota
          </h2>
        </div>
        <dl className="divide-y divide-navy-600">
          {[
            { label: 'ID',               value: <span className="font-mono text-xs">{nota.id}</span> },
            { label: 'Tomador',          value: nota.tomador_nome ?? '—' },
            { label: 'CPF/CNPJ tomador', value: formatDoc(nota.tomador_doc) },
            { label: 'Valor do serviço', value: formatBRL(nota.valor_servico) },
            { label: 'Competência',      value: formatCompetencia(nota.competencia) },
            {
              label: 'Protocolo Receita',
              value: nota.protocolo_receita ?? (
                nota.status === 'PROCESSANDO'
                  ? <span className="text-text-2">Aguardando...</span>
                  : '—'
              ),
            },
            { label: 'Código verificação', value: nota.codigo_verificacao ?? '—' },
            { label: 'Criada em',          value: formatDateFull(nota.created_at) },
            { label: 'Emitida em',         value: formatDateFull(nota.emitida_em) },
            { label: 'Cancelada em',       value: formatDateFull(nota.cancelada_em) },
          ]
            .filter(({ value }) => value !== '—')
            .map(({ label, value }) => (
              <div key={label} className="flex flex-col sm:flex-row px-5 py-3 gap-1 sm:gap-4">
                <dt className="sm:w-44 shrink-0 text-sm text-text-2">{label}</dt>
                <dd className="text-sm break-words min-w-0">{value}</dd>
              </div>
            ))}
        </dl>
      </div>

      {/* Webhook delivery log */}
      {nota.webhook_url && (
        <WebhookDeliveryLog
          notaId={nota.id}
          webhookUrl={nota.webhook_url}
          entregue={nota.webhook_entregue}
          tentativas={nota.webhook_tentativas}
        />
      )}

      {/* Ações de ME/EPP: cancelar, com prazo, e como corrigir a nota */}
      <AcoesDaNota
        nota={notaAcoes}
        empresaTipo={empresaTipo}
        abrirCancelamento={searchParams.acao === 'cancelar'}
      />

      {/* Actions */}
      <div className="flex flex-wrap gap-3">
        {hasXML && (
          <a
            href={`/api/notas/${nota.id}/xml`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm px-4 py-2 rounded-lg border border-navy-600 text-text-1 hover:border-brand-cyan hover:text-brand-cyan transition"
          >
            ⬇ XML da NFS-e (oficial)
          </a>
        )}
        {hasPDF && (
          <a
            href={`/api/notas/${nota.id}/pdf`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm px-4 py-2 rounded-lg border border-navy-600 text-text-1 hover:border-brand-cyan hover:text-brand-cyan transition"
          >
            ⬇ DANFSe (PDF)
          </a>
        )}
        {hasPDF && (
          <EnviarNotaEmail
            notaId={nota.id}
            defaultEmail={emailTomador}
          />
        )}
        {(nota.status === 'AUTORIZADA' || nota.status === 'CANCELADA') && (
          <Link
            href={`/notas/nova?de=${nota.id}`}
            className="text-sm px-4 py-2 rounded-lg border border-navy-600 text-text-1 hover:border-brand-cyan hover:text-brand-cyan transition"
          >
            📋 Emitir outra igual
          </Link>
        )}
        {canCancel && (
          <CancelarNotaButton
            notaId={nota.id}
            numeroRps={nota.numero_rps}
          />
        )}
      </div>
    </div>
  )
}
