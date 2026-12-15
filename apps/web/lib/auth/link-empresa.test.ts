// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Empresa = { id: string; email: string | null; user_id: string | null }
let empresas: Empresa[]

// Regra do ILIKE do Postgres, com o "*" que o PostgREST aceita no lugar do "%".
function ilike(valor: string | null, padrao: string) {
  const regra = Array.from(padrao.matchAll(/\\(.)|[\s\S]/g)).map(([trecho, escapado]) => {
    if (escapado) return escapado.replace(/\W/g, '\\$&')
    if (trecho === '%' || trecho === '*') return '.*'
    return trecho === '_' ? '.' : trecho.replace(/\W/g, '\\$&')
  })
  return valor !== null && new RegExp(`^${regra.join('')}$`, 'i').test(valor)
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => {
      let mudanca: Partial<Empresa> | null = null
      const filtros: ((e: Empresa) => boolean)[] = []
      const executar = () => {
        const data = empresas.filter(e => filtros.every(f => f(e)))
        if (mudanca) data.forEach(e => Object.assign(e, mudanca))
        return { data, error: null }
      }
      const consulta = {
        select: () => consulta,
        update: (m: Partial<Empresa>) => { mudanca = m; return consulta },
        ilike: (_: string, padrao: string) => { filtros.push(e => ilike(e.email, padrao)); return consulta },
        eq: (_: string, id: string) => { filtros.push(e => e.id === id); return consulta },
        is: () => { filtros.push(e => e.user_id === null); return consulta },
        limit: () => consulta,
        maybeSingle: async () => { const r = executar(); return { data: r.data[0] ?? null, error: null } },
        then: (ok: (r: unknown) => unknown) => Promise.resolve(executar()).then(ok),
      }
      return consulta
    },
  }),
}))

import { linkUnlinkedEmpresa } from './link-empresa'

const donoDe = (id: string) => empresas.find(e => e.id === id)!.user_id

beforeEach(() => {
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'chave-de-teste')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost')
  vi.spyOn(console, 'info').mockImplementation(() => {})
  empresas = [
    { id: 'parecida', email: 'joaoXsilva@example.com', user_id: null },
    { id: 'com-dono', email: 'joao_silva@example.com', user_id: 'outro' },
  ]
})

describe('linkUnlinkedEmpresa', () => {
  it.each(['joao_silva@example.com', 'joao%@example.com', 'joao*@example.com', '%', '*'])(
    'não vincula empresa de outro e-mail: %s', async email => {
      expect(await linkUnlinkedEmpresa('u1', email, 'teste')).toBe(false)
      expect(donoDe('parecida')).toBeNull()
    })

  it('vincula a empresa do mesmo e-mail, sem diferenciar maiúsculas', async () => {
    empresas.push({ id: 'minha', email: 'Joao_Silva@Example.com', user_id: null })
    expect(await linkUnlinkedEmpresa('u1', 'joao_silva@example.com', 'teste')).toBe(true)
    expect(donoDe('minha')).toBe('u1')
    expect(donoDe('parecida')).toBeNull()
    expect(donoDe('com-dono')).toBe('outro')
  })

  it('sem e-mail na conta não procura nada', async () => {
    expect(await linkUnlinkedEmpresa('u1', null, 'teste')).toBe(false)
  })
})
