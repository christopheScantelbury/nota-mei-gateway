import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getActiveEmpresaId } from '@/lib/empresa'

// GET /api/empresa/me
//
// Retorna informações da empresa/MEI logado para o frontend ajustar a UI:
//   · tipo: "MEI" | "ME" | "EPP"
//   · regime_tributario: "SIMPLES_MEI" | "SIMPLES_NACIONAL" | "LUCRO_PRESUMIDO" | "LUCRO_REAL"
//   · isMei: shortcut booleano
//   · isSimplesNacional: shortcut (MEI ou SN)
//
// Com várias empresas, responde pela empresa ativa (getActiveEmpresaId); sem
// empresa escolhida, 409 EMPRESA_NAO_SELECIONADA. Quem chama (Nova nota e
// TemplateModal) trata resposta não-ok como "sem dados" e segue o padrão.
//
// Usado pela tela "Nova nota" para esconder/mostrar campos de imposto:
//   · MEI/SN → não mostra alíquota ISS, retenção (recolhe ISS via DAS)
//   · LP/LR → mostra tudo (ISS retido na fonte é decisão por nota)

interface EmpresaInfo {
  /** id da empresa (no legado meis, o id do usuário, que é o mesmo UUID). */
  id: string
  tipo: 'MEI' | 'ME' | 'EPP'
  regime_tributario: 'SIMPLES_MEI' | 'SIMPLES_NACIONAL' | 'LUCRO_PRESUMIDO' | 'LUCRO_REAL'
  isMei: boolean
  isSimplesNacional: boolean
  /** ME/EPP do Simples: 1 = tudo pelo SN, 2 = ISS fora do SN, 3 = tudo fora (#279). */
  regime_apuracao_sn: 1 | 2 | 3
  cnpj: string | null
  razao_social: string | null
  plano: string  // nome do plano atual (Trial, Starter, Basic, Pro, Business)
}

async function getPlano(supabase: Awaited<ReturnType<typeof createClient>>): Promise<string> {
  const competencia = new Date().toISOString().slice(0, 7)
  const { data } = await supabase
    .from('emissoes_mensais')
    .select('planos(nome)')
    .eq('competencia', competencia)
    .maybeSingle<{ planos: { nome: string } | null }>()
  return data?.planos?.nome ?? 'Trial'
}

export async function GET(): Promise<NextResponse> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  // empresas primeiro (modelo unificado). Com várias empresas, vale a ativa
  // (preferência do EmpresaSwitcher), como nas demais rotas do painel.
  const empresaId = await getActiveEmpresaId(supabase, user.id)
  if (!empresaId) {
    // Tem empresas, mas nenhuma escolhida: não cai no legado meis, que
    // devolveria a persona e o escopo de outra empresa.
    const { count } = await supabase
      .from('empresas')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
    if (count && count > 0) {
      return NextResponse.json({ error: 'EMPRESA_NAO_SELECIONADA' }, { status: 409 })
    }
  }

  const { data: emp } = !empresaId ? { data: null } : await supabase
    .from('empresas')
    .select('id, cnpj, razao_social, tipo, regime_tributario, regime_apuracao_sn')
    .eq('id', empresaId)
    .eq('user_id', user.id)
    .maybeSingle<{
      id: string
      cnpj: string
      razao_social: string
      tipo: 'MEI' | 'ME' | 'EPP'
      regime_tributario: EmpresaInfo['regime_tributario']
      regime_apuracao_sn: number | null
    }>()

  if (emp) {
    const isMei = emp.tipo === 'MEI'
    const plano = await getPlano(supabase)
    return NextResponse.json<EmpresaInfo>({
      id: emp.id,
      tipo: emp.tipo,
      regime_tributario: emp.regime_tributario,
      isMei,
      isSimplesNacional: isMei || emp.regime_tributario === 'SIMPLES_NACIONAL',
      regime_apuracao_sn: emp.regime_apuracao_sn === 2 || emp.regime_apuracao_sn === 3 ? emp.regime_apuracao_sn : 1,
      cnpj: emp.cnpj,
      razao_social: emp.razao_social,
      plano,
    })
  }

  // Fallback meis (legacy) — sempre MEI / SIMPLES_MEI
  const { data: mei } = await supabase
    .from('meis')
    .select('cnpj, razao_social')
    .eq('id', user.id)
    .maybeSingle<{ cnpj: string; razao_social: string }>()

  if (mei) {
    const plano = await getPlano(supabase)
    return NextResponse.json<EmpresaInfo>({
      id: user.id,
      tipo: 'MEI',
      regime_tributario: 'SIMPLES_MEI',
      isMei: true,
      isSimplesNacional: true,
      regime_apuracao_sn: 1,
      cnpj: mei.cnpj,
      razao_social: mei.razao_social,
      plano,
    })
  }

  return NextResponse.json({ error: 'EMPRESA_NOT_FOUND' }, { status: 404 })
}
