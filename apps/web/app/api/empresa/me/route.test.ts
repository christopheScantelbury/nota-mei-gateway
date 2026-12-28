// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Banco falso, só com o que a rota e o getActiveEmpresaId consultam.
type Linha = Record<string, unknown>
let db: Record<string, Linha[]> = {}
let usuario: { id: string } | null = null
let planoForaDoAr = false

function consulta(tabela: string) {
  let rs = [...(db[tabela] ?? [])]
  const q = {
    select: () => q,
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    order: () => q,
    returns: () => q,
    maybeSingle: async () => (tabela === 'emissoes_mensais' && planoForaDoAr
      ? { data: null, error: { code: '57014', message: 'detalhe do banco' } }
      : rs.length > 1
      ? { data: null, error: { code: 'PGRST116', message: 'várias linhas' } }
      : { data: rs[0] ?? null, error: null }),
    then: (ok: (r: { data: Linha[]; count: number; error: null }) => unknown) =>
      Promise.resolve({ data: rs, count: rs.length, error: null }).then(ok),
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: usuario } }) },
    from: consulta,
  }),
}))

import { GET } from './route'

const USER = 'u-1'
const EMP_MEI = { id: 'e-mei', user_id: USER, cnpj: '11222333000181', razao_social: 'Prestador MEI (exemplo)', tipo: 'MEI', regime_tributario: 'SIMPLES_MEI', regime_apuracao_sn: null, created_at: '2026-01-01' }
const EMP_ME = { id: 'e-me', user_id: USER, cnpj: '11444777000161', razao_social: 'Prestador ME (exemplo)', tipo: 'ME', regime_tributario: 'SIMPLES_NACIONAL', regime_apuracao_sn: 2, created_at: '2026-02-01' }

beforeEach(() => {
  usuario = { id: USER }
  planoForaDoAr = false
  db = { empresas: [], user_preferences: [], meis: [], emissoes_mensais: [] }
})

describe('GET /api/empresa/me', () => {
  it('uma empresa: devolve essa, no mesmo formato', async () => {
    db.empresas = [EMP_MEI]
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: 'e-mei', tipo: 'MEI', regime_tributario: 'SIMPLES_MEI', isMei: true, isSimplesNacional: true,
      regime_apuracao_sn: 1, cnpj: '11222333000181', razao_social: 'Prestador MEI (exemplo)', plano: 'Trial',
    })
  })

  it('várias empresas com preferência salva: devolve a ativa', async () => {
    db.empresas = [EMP_MEI, EMP_ME]
    db.user_preferences = [{ user_id: USER, empresa_id: 'e-me' }]
    const res = await GET()
    expect(res.status).toBe(200)
    const d = await res.json()
    expect(d.id).toBe('e-me')
    expect(d.tipo).toBe('ME')
    expect(d.isMei).toBe(false)
    expect(d.regime_apuracao_sn).toBe(2)
  })

  it('várias empresas sem preferência: 409, sem cair no legado meis', async () => {
    db.empresas = [EMP_MEI, EMP_ME]
    db.meis = [{ id: USER, cnpj: '11222333000181', razao_social: 'Legado' }]
    const res = await GET()
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'EMPRESA_NAO_SELECIONADA' })
  })

  it('sem empresas: segue o legado meis com o id do usuário', async () => {
    db.meis = [{ id: USER, cnpj: '11222333000181', razao_social: 'Legado' }]
    const res = await GET()
    expect(res.status).toBe(200)
    expect((await res.json()).id).toBe(USER)
  })

  describe('plano (#311)', () => {
    const competencia = new Date().toISOString().slice(0, 7)
    const uso = (empresa_id: string, nome: string, mei_id: string | null = null): Linha =>
      ({ empresa_id, mei_id, competencia, planos: { nome, emissoes_limite: 10 } })
    const plano = async () => (await (await GET()).json()).plano

    it('duas empresas com registro no mês: é o da ativa e acompanha a troca', async () => {
      db.empresas = [EMP_MEI, EMP_ME]
      db.emissoes_mensais = [uso('e-mei', 'Trial MEI', USER), uso('e-me', 'ME Pro')]
      db.user_preferences = [{ user_id: USER, empresa_id: 'e-me' }]
      expect(await plano()).toBe('ME Pro')
      db.user_preferences = [{ user_id: USER, empresa_id: 'e-mei' }]
      expect(await plano()).toBe('Trial MEI')
    })

    it('consulta falha: devolve null, não Trial, e registra só o código', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      db.empresas = [EMP_ME]
      planoForaDoAr = true
      expect(await plano()).toBeNull()
      expect(log.mock.calls).toEqual([['[plano] falha ao consultar o plano do mês', { code: '57014' }]])
      log.mockRestore()
    })

    it('MEI antigo, sem linha em empresas: lê pela coluna mei_id', async () => {
      db.meis = [{ id: USER, cnpj: '11222333000181', razao_social: 'Legado' }]
      db.emissoes_mensais = [uso('e-x', 'ME Pro'), uso('e-y', 'MEI Plus', USER)]
      expect(await plano()).toBe('MEI Plus')
    })
  })

  it('sem login: 401', async () => {
    usuario = null
    expect((await GET()).status).toBe(401)
  })
})
