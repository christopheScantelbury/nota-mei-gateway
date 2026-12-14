// Preload dos testes de ponta a ponta do monitor (monitor-prod-issues.test.mjs):
// relógio fixo (SIM_NOW) e fetch falso para a API do GitHub e o endpoint
// /api/cron/monitor-prod. Nada sai para a rede; dados 100% fictícios.
//
// Estado em SIM_STATE (JSON): { runs, issues, eventos, chamadas }.
// - runs: execuções verdes { id, display_title, run_started_at }, mais antiga primeiro
// - eventos: { fp, t } — o endpoint falso agrupa por fp dentro de [desde, ate)
// - chamadas: janelas pedidas ao endpoint, para os testes conferirem
// Variáveis: SIM_RUNS_STATUS (status da lista de execuções), SIM_FALHA (fonte
// indisponível devolvida em `falhas`).
import { readFileSync, writeFileSync } from 'node:fs'

const ST = process.env.SIM_STATE
const s = JSON.parse(readFileSync(ST, 'utf8'))
s.chamadas ??= []
const save = () => writeFileSync(ST, JSON.stringify(s))

const Real = Date
const agora = Real.parse(process.env.SIM_NOW)
globalThis.Date = class extends Real {
  constructor(...a) { super(...(a.length ? a : [agora])) }
  static now() { return agora }
}

const json = (status, body) => new Response(JSON.stringify(body), { status })

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url)
  const metodo = init.method ?? 'GET'

  if (u.pathname.endsWith('/actions/workflows/monitor-prod.yml/runs')) {
    if (process.env.SIM_RUNS_STATUS) return json(Number(process.env.SIM_RUNS_STATUS), {})
    const porPagina = Number(u.searchParams.get('per_page') ?? 30)
    const pagina = Number(u.searchParams.get('page') ?? 1)
    const lista = s.runs.slice().reverse().slice((pagina - 1) * porPagina, pagina * porPagina)
    return json(200, { workflow_runs: lista })
  }

  if (u.pathname === '/api/cron/monitor-prod') {
    const de = Real.parse(u.searchParams.get('desde'))
    const ate = Real.parse(u.searchParams.get('ate'))
    s.chamadas.push({ desde: u.searchParams.get('desde'), ate: u.searchParams.get('ate') })
    save()
    if (!(de < ate) || ate - de > 7 * 86400_000) return json(422, {})
    const grupos = new Map()
    for (const e of s.eventos) {
      const t = Real.parse(e.t)
      if (t < de || t >= ate) continue
      const a = grupos.get(e.fp) ?? {
        fp: e.fp, fonte: 'api', severidade: 'alta', titulo: `Erro fictício ${e.fp}`, detalhe: 'detalhe fictício',
        contexto: {}, ocorrencias: 0, primeira: e.t, ultima: e.t, onde_investigar: ['logs'],
      }
      a.ocorrencias++
      a.ultima = e.t
      grupos.set(e.fp, a)
    }
    return json(200, { achados: [...grupos.values()], falhas: process.env.SIM_FALHA ? [process.env.SIM_FALHA] : [] })
  }

  if (u.pathname.includes('/labels')) return json(200, {})
  if (u.pathname.endsWith('/issues') && metodo === 'GET') {
    return json(200, u.searchParams.get('page') === '1' ? s.issues : [])
  }
  if (u.pathname.endsWith('/issues') && metodo === 'POST') {
    const i = { ...JSON.parse(init.body), number: 100 + s.issues.length, state: 'open' }
    s.issues.push(i)
    save()
    return json(201, i)
  }
  if (metodo === 'PATCH') {
    const i = s.issues.find((x) => x.number === Number(u.pathname.split('/').pop()))
    Object.assign(i, JSON.parse(init.body))
    save()
    return json(200, i)
  }
  throw new Error(`chamada não prevista no teste: ${metodo} ${u.pathname}`)
}
