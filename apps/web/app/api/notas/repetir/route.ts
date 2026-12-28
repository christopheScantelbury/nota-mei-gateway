import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { postarPelaEmpresa } from '@/lib/empresa-da-acao'
import type { NotaStatus } from '@/lib/types'
import {
  chaveDeRepeticao, competenciaValida, dadosCompletos, destinosPermitidos, problemaNaLinha, type DadosEmissao,
} from '@/lib/repetir-mes'

// POST /api/notas/repetir — emite, para outro mês, uma nota igual a outra já
// autorizada. A tela manda só o que a pessoa pode mudar (valor e descrição); o
// resto sai do pedido original gravado na nota, lido aqui com a sessão dela.
//
// A chave de repetição é montada no servidor a partir da nota copiada e do mês:
// repetir o pedido devolve a nota que já existe, sem emitir outra.

const recusa = (status: number, error: string, message: string) =>
  NextResponse.json({ error, message }, { status })

export async function POST(request: NextRequest): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return recusa(401, 'UNAUTHORIZED', 'Sua sessão terminou. Entre de novo. Nada foi enviado.')

  const body = await request.json().catch(() => null) as Record<string, unknown> | null
  const origemId = body?.origem_id
  const competencia = body?.competencia
  const valor = typeof body?.valor === 'string' ? body.valor : ''
  const descricao = typeof body?.descricao === 'string' ? body.descricao : ''

  if (typeof origemId !== 'string' || !origemId) {
    return recusa(422, 'VALIDATION_ERROR', 'Nota de origem não informada. Nada foi enviado.')
  }
  if (!competenciaValida(competencia) || !destinosPermitidos().includes(competencia)) {
    return recusa(422, 'VALIDATION_ERROR', 'Só dá para emitir no mês atual ou no anterior. Recarregue a página. Nada foi enviado.')
  }
  const problema = problemaNaLinha(valor, descricao)
  if (problema) return recusa(422, 'VALIDATION_ERROR', `${problema} Nada foi enviado.`)

  const { data: origem, error: erroOrigem } = await supabase
    .from('notas_fiscais')
    .select('id, empresa_id, status, competencia, dados_emissao')
    .eq('id', origemId)
    .maybeSingle<{ id: string; empresa_id: string | null; status: NotaStatus; competencia: string | null; dados_emissao: DadosEmissao | null }>()
  if (erroOrigem) return recusa(503, 'INTERNAL_ERROR', 'Não foi possível ler a nota do mês anterior. Nada foi enviado. Tente de novo.')
  if (!origem) return recusa(404, 'NOT_FOUND', 'A nota do mês anterior não foi encontrada. Nada foi enviado.')
  if (origem.status !== 'AUTORIZADA' || !origem.competencia || origem.competencia >= competencia) {
    return recusa(409, 'ORIGEM_INVALIDA', 'A nota do mês anterior mudou. Recarregue a página. Nada foi enviado.')
  }
  if (body?.empresa_id && origem.empresa_id && body.empresa_id !== origem.empresa_id) {
    return recusa(409, 'EMPRESA_NAO_AUTORIZADA', 'Esta nota é de outra empresa da sua conta. Recarregue a página. Nada foi enviado.')
  }
  const dados = origem.dados_emissao
  if (!dadosCompletos(dados)) {
    return recusa(409, 'ORIGEM_INCOMPLETA', 'Esta nota não guarda todos os dados. Use "Emitir outra igual". Nada foi enviado.')
  }

  const { data: tentativas, error: erroTentativas } = await supabase
    .from('notas_fiscais')
    .select('idempotency_key, status')
    .like('idempotency_key', `repetir:${origem.id}:${competencia}:%`)
    .returns<{ idempotency_key: string | null; status: NotaStatus }[]>()
  if (erroTentativas) return recusa(503, 'INTERNAL_ERROR', 'Não foi possível conferir se a nota já saiu. Nada foi enviado. Tente de novo.')

  const email = dados.tomador.email?.trim()
  return postarPelaEmpresa({
    supabase,
    session,
    informada: body?.empresa_id,
    rota: '/v1/nfse',
    acao: 'nfse',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      servico: { ...dados.servico, discriminacao: descricao.trim(), valor: Number(valor) },
      tomador: dados.tomador,
      competencia,
      ...(typeof dados.iss_retido === 'boolean' ? { iss_retido: dados.iss_retido } : {}),
      enviar_email_tomador: body?.enviar_email === true && Boolean(email),
      idempotency_key: chaveDeRepeticao(origem.id, competencia, tentativas ?? []),
    }),
  })
}
