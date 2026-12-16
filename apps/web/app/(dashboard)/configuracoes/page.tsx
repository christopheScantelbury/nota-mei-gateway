export const metadata = { title: 'Configurações' }

import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import ConfiguracoesTabs from '@/components/dashboard/ConfiguracoesTabs'
import { empresaDaTela } from '@/lib/empresa-da-tela'
import { planoDaEmpresa } from '@/lib/plano-da-empresa'

export default async function ConfiguracoesPage() {
  const supabase = await createClient()
  // Use getUser() (validates JWT server-side) instead of getSession() (trusts client cookie)
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  type ProfileData = {
    id: string
    cnpj: string
    razao_social: string
    email: string
    municipio_ibge: string
    cert_valid_until: string | null
    tipo?: string | null
    inscricao_municipal?: string | null
    regime_tributario?: string | null
    regime_apuracao_sn?: number | null
  }

  // Com várias empresas, a tela é da empresa ativa: os dados e o certificado
  // salvos aqui vão para a empresa mostrada (#341).
  const empresa = await empresaDaTela(supabase, user.id)

  // Try empresas first (ME/EPP), fall back to meis (MEI legacy)
  const empresaResult = await supabase
    .from('empresas')
    .select('id, cnpj, razao_social, email, municipio_ibge, cert_valid_until, tipo, inscricao_municipal, regime_tributario, regime_apuracao_sn')
    .eq('user_id', user.id)
    .eq('id', empresa.id ?? user.id)
    .maybeSingle<ProfileData>()

  let profileData: ProfileData | null = empresaResult.data ?? null

  if (!profileData) {
    const meiResult = await supabase
      .from('meis')
      .select('id, cnpj, razao_social, email, municipio_ibge, cert_valid_until')
      .eq('id', user.id)
      .single<ProfileData>()
    profileData = meiResult.data ?? null
  }

  if (!profileData) redirect('/login')

  // Users in `meis` table (legacy) or tipo='MEI' are end-users without API access
  const empresaTipo: 'MEI' | 'ME' | 'EPP' =
    (empresaResult.data?.tipo as 'MEI' | 'ME' | 'EPP') ?? 'MEI'
  const isMei = empresaTipo === 'MEI'

  // A RLS limita às chaves da conta; o filtro, às da empresa ativa (#372). As da
  // conta de desenvolvedor, sem empresa, continuam valendo e aparecem em todas.
  let chaves = supabase
    .from('api_keys')
    .select('id, empresa_id, key_prefix, label, created_at')
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
  if (empresa.id) chaves = chaves.or(`empresa_id.eq.${empresa.id},empresa_id.is.null`)
  const keysResult = await chaves
    .returns<{ id: string; empresa_id: string | null; key_prefix: string; label: string | null; created_at: string }[]>()

  // Plan tier pra gating das abas API.
  const plano = await planoDaEmpresa(supabase, { id: empresa.id, userId: user.id })

  return (
    <div className="p-4 sm:p-8 max-w-3xl">
      <div className="mb-8">
        <h1 className="font-display text-3xl font-extrabold">Minha empresa</h1>
        <p className="text-text-2 mt-1 text-sm">
          {isMei
            ? 'Gerencie os dados do seu MEI e o certificado digital.'
            : 'Gerencie os dados da empresa, certificado digital e integrações.'}
        </p>
      </div>

      <ConfiguracoesTabs
        mei={profileData}
        empresa={empresa}
        apiKeys={keysResult.data ?? []}
        empresaTipo={empresaTipo}
        planTier={plano ? plano.tier : null}
      />
    </div>
  )
}
