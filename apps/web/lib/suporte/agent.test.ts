// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// #379: consulta que falha não vira "sem plano" nem "sem cadastro" para o atendente.
// Dados fictícios; a API da Anthropic é simulada.
const USER = '00000000-0000-4000-8000-00000000000a'
const EMP = '00000000-0000-4000-8000-0000000000a1'
const EMP_2 = '00000000-0000-4000-8000-0000000000b1'
const MES = '2026-12'

type Linha = Record<string, unknown>
let db: Record<string, Linha[]>
let falhas: string[]
let pedidos: { system: { text: string }[] }[]
let ferramenta: { name: string; input: Linha }

vi.mock('@anthropic-ai/sdk', () => {
  class Anthropic {
    static RateLimitError = class extends Error {}
    static AuthenticationError = class extends Error {}
    static APIError = class extends Error {}
    beta = { messages: { create: async (p: { system: { text: string }[] }) => {
      pedidos.push(p)
      return pedidos.length === 1
        ? { usage: {}, stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't-1', ...ferramenta }] }
        : { usage: {}, stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }
    } } }
  }
  return { default: Anthropic }
})

import { responderCliente } from './agent'

function admin() {
  return { from: (tabela: string) => {
    let rs = [...(db[tabela] ?? [])]
    const falhou = falhas.includes(tabela)
    const error = falhou ? { code: '57014', message: 'cancelado na linha de Exemplo LTDA' } : null
    const q = {
      select: () => q,
      eq: (c: string, v: unknown) => { rs = rs.filter(l => l[c] === v); return q },
      or: (f: string) => {
        const ou = f.split(',').map(p => p.split('.eq.'))
        rs = rs.filter(l => ou.some(([c, v]) => l[c] === v))
        return q
      },
      order: () => q,
      limit: () => q,
      returns: () => q,
      maybeSingle: async () => ({ data: falhou ? null : rs[0] ?? null, error }),
      then: (ok: (r: unknown) => unknown) => Promise.resolve({ data: falhou ? null : rs, error }).then(ok),
    }
    return q
  } } as unknown as SupabaseClient
}

/** O que a ferramenta devolveu ao atendente. */
async function consultar(empresaId: string | null, name = 'consultar_conta') {
  ferramenta = { name, input: name === 'consultar_notas' ? { status: 'TODAS', limite: 5 } : {} }
  const r = await responderCliente({ admin: admin(), userId: USER, empresaId, transcript: [], mensagem: 'Qual é o meu plano?', temAnexo: false })
  expect(r.falha).toBeUndefined()
  const [bloco] = r.novosItens[2].content as { content: string }[]
  return JSON.parse(bloco.content)
}

let log: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'chave-ficticia')
  vi.useFakeTimers({ now: new Date('2026-12-15T12:00:00Z'), toFake: ['Date'] })
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
  falhas = []
  pedidos = []
  db = {
    empresas: [{ id: EMP, user_id: USER, razao_social: 'Exemplo LTDA', tipo: 'ME', cert_secret_arn: 'x', cert_valid_until: '2027-05-01' }],
    emissoes_mensais: [{
      empresa_id: EMP, mei_id: null, competencia: MES, total_emitidas: 12,
      stripe_subscription_status: 'active', planos: { nome: 'ME Pro', emissoes_limite: 100 },
    }],
    notas_fiscais: [{ id: 'nota-1', empresa_id: EMP, status: 'AUTORIZADA' }],
  }
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  log.mockRestore()
})

const PLANO = { competencia: MES, plano: 'ME Pro', limite_notas: 100, notas_contabilizadas: 12, assinatura_status: 'active' }
const EMPRESA = { razao_social: 'Exemplo LTDA', certificado_a1_enviado: true, certificado_valido_ate: '2027-05-01' }
const SEM_PLANO = { indisponivel: true, aviso: expect.stringMatching(/^Não foi possível consultar o plano agora/) }
const SEM_CADASTRO = { indisponivel: true, aviso: expect.stringMatching(/^Não foi possível consultar o cadastro da empresa agora/) }
const SEM_EMPRESA = /Conta sem empresa cadastrada/

describe('consultar_conta (#379)', () => {
  it('tudo certo: cadastro e plano', async () => {
    const r = await consultar(EMP)
    expect(r.empresa).toMatchObject(EMPRESA)
    expect(r.mes_atual).toEqual(PLANO)
    expect(log).not.toHaveBeenCalled()
  })

  it('plano falha: diz que não deu para consultar, e o cadastro continua', async () => {
    falhas = ['emissoes_mensais']
    const r = await consultar(EMP)
    expect(r.mes_atual).toEqual(SEM_PLANO)
    expect(r.empresa).toMatchObject(EMPRESA)
  })

  it('cadastro falha: diz que não deu para consultar, e o plano continua', async () => {
    falhas = ['empresas']
    const r = await consultar(EMP)
    expect(r.empresa).toEqual(SEM_CADASTRO)
    expect(r.mes_atual).toEqual(PLANO)
  })

  it('os dois falham: nenhum vira "sem registro"', async () => {
    falhas = ['empresas', 'emissoes_mensais']
    const r = await consultar(EMP)
    expect(r).toEqual({ agora: expect.any(String), empresa: SEM_CADASTRO, mes_atual: SEM_PLANO })
  })

  it('o log traz só o código do banco', async () => {
    falhas = ['empresas', 'emissoes_mensais']
    await consultar(EMP)
    expect(log).toHaveBeenCalledTimes(2)
    for (const [, detalhe] of log.mock.calls) expect(detalhe).toEqual({ code: '57014' })
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/Exemplo|0000/)
  })

  it('sem registro no mês: continua como antes', async () => {
    db.emissoes_mensais = []
    const r = await consultar(EMP)
    expect(r.mes_atual).toEqual({ competencia: MES, plano: null, observacao: 'sem registro de uso neste mês' })
    expect(r.empresa).toMatchObject(EMPRESA)
  })

  it('a orientação do atendente diz o que fazer quando a consulta falha', async () => {
    await consultar(EMP)
    expect(pedidos[0].system[0].text).toMatch(/não foi possível consultar.*não afirme plano, limite nem situação da assinatura.*tentar de novo.*atendente/i)
  })
})

describe('chamado aberto sem empresa (#379)', () => {
  it('conta sem empresa: continua com a mesma resposta', async () => {
    db.empresas = []
    db.emissoes_mensais = []
    expect((await consultar(null)).erro).toMatch(SEM_EMPRESA)
  })

  it('lista de empresas falha: não diz que falta empresa', async () => {
    falhas = ['empresas']
    const r = await consultar(null)
    expect(r).toEqual({ agora: expect.any(String), empresa: SEM_CADASTRO, mes_atual: SEM_PLANO })
  })

  it('a lista voltou: usa a empresa da conta', async () => {
    const r = await consultar(null)
    expect(r.empresa).toMatchObject(EMPRESA)
    expect(r.mes_atual).toEqual(PLANO)
  })

  it('várias empresas sem escolha feita: não mostra dados de nenhuma', async () => {
    db.empresas.push({ id: EMP_2, user_id: USER, razao_social: 'Exemplo B LTDA' })
    const r = await consultar(null)
    expect(r.empresa.aviso).toMatch(/mais de uma empresa/)
    expect(r.mes_atual).toEqual(SEM_PLANO)
    expect(JSON.stringify(r)).not.toMatch(/Exemplo|ME Pro/)
  })

  it('MEI antigo, sem linha em empresas: lê o plano pelo MEI', async () => {
    db.empresas = []
    db.emissoes_mensais = [{ ...db.emissoes_mensais[0], empresa_id: null, mei_id: USER }]
    expect((await consultar(null)).mes_atual).toEqual(PLANO)
  })

  it('conta sem empresa e plano falha: não afirma que falta plano', async () => {
    db.empresas = []
    falhas = ['emissoes_mensais']
    expect((await consultar(null)).mes_atual).toEqual(SEM_PLANO)
  })
})

describe('consultar_notas em chamado aberto sem empresa (#379)', () => {
  it('lista de empresas falha: não diz que falta empresa', async () => {
    falhas = ['empresas']
    const { erro } = await consultar(null, 'consultar_notas')
    expect(erro).toMatch(/^Não foi possível consultar as notas agora/)
    expect(erro).not.toMatch(SEM_EMPRESA)
  })

  it('a lista voltou: traz as notas da empresa da conta', async () => {
    expect((await consultar(null, 'consultar_notas')).total_retornado).toBe(1)
  })

  it('conta sem empresa: continua com a mesma resposta', async () => {
    db.empresas = []
    expect((await consultar(null, 'consultar_notas')).erro).toMatch(SEM_EMPRESA)
  })
})
