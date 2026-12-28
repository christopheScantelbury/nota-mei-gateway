import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { empresaDaLista, empresaDoCadastro, responderRecusa } from '@/lib/empresa-da-acao'
import { generateAPIKey, generateLinkToken } from '@/lib/api-key-utils'

interface CreateLinkInput {
  template_id?:    string
  recorrencia_id?: string
  nome:            string
}

/** Lista os campos críticos que faltam pra emitir automaticamente.
 *  Vazio = pronto pra gerar link. Não-vazio = falta preencher. */
function camposFaltando(
  servico: Record<string, unknown> | null,
  tomador: Record<string, unknown> | null,
): string[] {
  const faltam: string[] = []
  if (!servico || !servico.codigo_nbs)    faltam.push('código do serviço')
  if (!servico || !servico.valor)         faltam.push('valor')
  if (!tomador || !tomador.documento)     faltam.push('CPF/CNPJ do tomador')
  if (!tomador || !tomador.razao_social)  faltam.push('nome do tomador')
  return faltam
}

// GET /api/emissao-links?empresa_id= — links da empresa da tela; sem ela, da ativa (#372)
export async function GET(request: NextRequest) {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  const escolha = await empresaDaLista(supabase, session.user.id, new URL(request.url).searchParams.get('empresa_id'))
  if ('recusa' in escolha) return responderRecusa(escolha.recusa)

  let query = supabase
    .from('emissao_links')
    .select('id, token, nome, template_id, recorrencia_id, usos, ultima_emissao_em, ultima_nota_id, ativo, revogado_em, created_at')
    .order('created_at', { ascending: false })
  if (escolha.empresaId) query = query.eq('empresa_id', escolha.empresaId)
  const { data, error } = await query

  if (error) {
    console.error('[emissao-links GET]', error)
    return NextResponse.json({ error: 'INTERNAL_ERROR', message: error.message }, { status: 500 })
  }
  return NextResponse.json({ links: data ?? [] })
}

// POST /api/emissao-links — cria novo link
export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  let body: Partial<CreateLinkInput> & { empresa_id?: unknown }
  try { body = (await request.json()) ?? {} } catch { body = {} }

  // A empresa que a tela mostrou: a ativa pode ter mudado em outra aba.
  const escolha = await empresaDoCadastro(supabase, session.user.id, body.empresa_id)
  if ('recusa' in escolha) return responderRecusa(escolha.recusa)
  const { empresaId } = escolha

  if (!body.nome?.trim()) {
    return NextResponse.json({ error: 'VALIDATION_ERROR', message: 'Nome do link é obrigatório' }, { status: 422 })
  }
  const hasTemplate    = !!body.template_id
  const hasRecorrencia = !!body.recorrencia_id
  if (hasTemplate === hasRecorrencia) {
    return NextResponse.json({ error: 'VALIDATION_ERROR', message: 'Informe template_id OU recorrencia_id (exatamente um)' }, { status: 422 })
  }

  // Verifica que a origem pertence à empresa E tem dados completos pra emissão.
  // Link de emissão precisa de TUDO já preenchido — serviço + tomador.
  // Caso contrário a página pública não tem como emitir.
  if (hasTemplate) {
    const { data: tpl } = await supabase
      .from('nota_templates')
      .select('id, nome, servico, tomador')
      .eq('id', body.template_id!)
      .maybeSingle<{ id: string; nome: string; servico: Record<string, unknown> | null; tomador: Record<string, unknown> | null }>()
    if (!tpl) return NextResponse.json({ error: 'NOT_FOUND', message: 'Template não encontrado' }, { status: 404 })

    const faltando = camposFaltando(tpl.servico, tpl.tomador)
    if (faltando.length > 0) {
      return NextResponse.json({
        error:   'TEMPLATE_INCOMPLETO',
        message: `O template "${tpl.nome}" ainda não tem ${faltando.join(', ')}. Edite-o em /templates e preencha esses campos antes de gerar o link.`,
      }, { status: 422 })
    }
  } else {
    const { data: rec } = await supabase
      .from('nota_recorrencias')
      .select('id, nome, servico, tomador, empresa_id')
      .eq('id', body.recorrencia_id!)
      .maybeSingle<{ id: string; nome: string; empresa_id: string | null; servico: Record<string, unknown> | null; tomador: Record<string, unknown> | null }>()
    if (!rec) return NextResponse.json({ error: 'NOT_FOUND', message: 'Automação não encontrada' }, { status: 404 })
    // Sem empresa é automação antiga, da conta toda.
    if (rec.empresa_id && rec.empresa_id !== empresaId) {
      return NextResponse.json({
        error:   'AUTOMACAO_DE_OUTRA_EMPRESA',
        message: `A automação "${rec.nome}" é de outra empresa da sua conta. Recarregue a página e escolha uma automação da empresa mostrada na tela.`,
      }, { status: 422 })
    }

    const faltando = camposFaltando(rec.servico, rec.tomador)
    if (faltando.length > 0) {
      return NextResponse.json({
        error:   'AUTOMACAO_INCOMPLETA',
        message: `A automação "${rec.nome}" ainda não tem ${faltando.join(', ')}. Edite-a em /recorrencias e preencha esses campos antes de gerar o link.`,
      }, { status: 422 })
    }
  }

  // Gera API key interna + token do link
  const { plain, hash, prefix } = await generateAPIKey('live')
  const token = generateLinkToken()

  // Insere api_key com label identificando origem
  const { data: keyRow, error: keyErr } = await supabase
    .from('api_keys')
    .insert({
      empresa_id: empresaId,
      key_hash:   hash,
      key_prefix: prefix,
      label:      `Link rápido: ${body.nome.trim().slice(0, 80)}`,
    })
    .select('id')
    .single<{ id: string }>()

  if (keyErr || !keyRow) {
    console.error('[emissao-links POST] api_key err', keyErr)
    return NextResponse.json({ error: 'INTERNAL_ERROR', message: 'Falha ao criar API key interna' }, { status: 500 })
  }

  // Insere o link
  const { data: linkRow, error: linkErr } = await supabase
    .from('emissao_links')
    .insert({
      empresa_id:          empresaId,
      template_id:         body.template_id ?? null,
      recorrencia_id:      body.recorrencia_id ?? null,
      token,
      nome:                body.nome.trim(),
      internal_api_key:    plain,
      internal_api_key_id: keyRow.id,
    })
    .select('id, token, nome, template_id, recorrencia_id, usos, ativo, created_at')
    .single()

  if (linkErr || !linkRow) {
    // Rollback da api_key (best effort)
    await supabase.from('api_keys').delete().eq('id', keyRow.id)
    console.error('[emissao-links POST] link err', linkErr)
    return NextResponse.json({ error: 'INTERNAL_ERROR', message: linkErr?.message ?? 'Falha ao criar link' }, { status: 500 })
  }

  return NextResponse.json(linkRow, { status: 201 })
}
