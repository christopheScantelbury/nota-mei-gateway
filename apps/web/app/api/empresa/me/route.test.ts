// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Banco falso, só com o que a rota e o getActiveEmpresaId consultam.
type Linha = Record<string, unknown>
let db: Record<string, Linha[]> = {}
let usuario: { id: string } | null = null

function consulta(linhas: Linha[]) {
  let rs = [...linhas]
  const q = {
    select: () => q,
    eq: (col: string, val: unknown) => { rs = rs.filter(l => l[col] === val); return q },
    order: () => q,
    returns: () => q,
    maybeSingle: async () => (rs.length > 1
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
    from: (tabela: string) => consulta(db[tabela] ?? []),
  }),
}))

import { GET } from './route'

const USER = 'u-1'
const EMP_MEI = { id: 'e-mei', user_id: USER, cnpj: '11222333000181', razao_social: 'Prestador MEI (exemplo)', tipo: 'MEI', regime_tributario: 'SIMPLES_MEI', regime_apuracao_sn: null, created_at: '2026-01-01' }
const EMP_ME = { id: 'e-me', user_id: USER, cnpj: '11444777000161', razao_social: 'Prestador ME (exemplo)', tipo: 'ME', regime_tributario: 'SIMPLES_NACIONAL', regime_apuracao_sn: 2, created_at: '2026-02-01' }

beforeEach(() => {
  usuario = { id: USER }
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

  it('sem login: 401', async () => {
    usuario = null
    expect((await GET()).status).toBe(401)
  })
})
