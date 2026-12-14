// Testes da janela do monitor de produção (#316). Rodar: node --test scripts/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { calcularJanela, ultimaExecucaoOk, TETO_HORAS, TITULO_AUTOMATICO } from './monitor-janela.mjs'

// Execução agendada para :23, atrasada para 14:41 UTC.
const AGORA = new Date('2026-12-14T14:41:12Z')
const HORA_ATUAL = '2026-12-14T14:00:00.000Z'
const iso = (d) => d.toISOString()

test('sem execução anterior: 1 h, como antes', () => {
  const j = calcularJanela({ agora: AGORA, ultimaExecucao: null })
  assert.equal(iso(j.desde), '2026-12-14T13:00:00.000Z')
  assert.equal(iso(j.ate), HORA_ATUAL)
  assert.equal(j.origem, 'sem-execucao-anterior')
  assert.equal(j.aviso, undefined)
})

test('execução anterior 1 h atrás: janela de 1 h, emendada na anterior', () => {
  const j = calcularJanela({ agora: AGORA, ultimaExecucao: '2026-12-14T13:23:40Z' })
  assert.equal(iso(j.desde), '2026-12-14T13:00:00.000Z')
  assert.equal(iso(j.ate), HORA_ATUAL)
  assert.equal(j.origem, 'ultima-execucao')
  assert.equal(j.aviso, undefined)
})

test('execução anterior 10 h atrás: cobre as 10 h puladas', () => {
  const j = calcularJanela({ agora: AGORA, ultimaExecucao: '2026-12-14T04:47:05Z' })
  assert.equal(iso(j.desde), '2026-12-14T04:00:00.000Z')
  assert.equal(iso(j.ate), HORA_ATUAL)
  assert.equal((j.ate - j.desde) / 3600_000, 10)
  assert.equal(j.aviso, undefined)
})

test('execução anterior 72 h atrás: corta em 48 h e avisa', () => {
  const j = calcularJanela({ agora: AGORA, ultimaExecucao: '2026-12-11T14:20:00Z' })
  assert.equal(TETO_HORAS, 48)
  assert.equal(iso(j.desde), '2026-12-12T14:00:00.000Z')
  assert.equal(iso(j.ate), HORA_ATUAL)
  assert.match(j.aviso, /há 72 h/)
  assert.match(j.aviso, /cortada em 48 h/)
})

test('exatamente 48 h: não corta nem avisa', () => {
  const j = calcularJanela({ agora: AGORA, ultimaExecucao: '2026-12-12T14:05:00Z' })
  assert.equal(iso(j.desde), '2026-12-12T14:00:00.000Z')
  assert.equal(j.aviso, undefined)
})

test('horas manual manda na janela, mesmo com execução anterior', () => {
  const j = calcularJanela({ agora: AGORA, horasManual: '24', ultimaExecucao: '2026-12-14T13:23:40Z' })
  assert.equal(iso(j.desde), '2026-12-13T14:00:00.000Z')
  assert.equal(iso(j.ate), HORA_ATUAL)
  assert.equal(j.origem, 'manual')
})

test('horas manual acima de 48 h não é cortada (como hoje)', () => {
  const j = calcularJanela({ agora: AGORA, horasManual: 72 })
  assert.equal(iso(j.desde), '2026-12-11T14:00:00.000Z')
  assert.equal(j.aviso, undefined)
})

test('horas manual vazia ou só espaços: automático', () => {
  for (const horasManual of ['', '  ', undefined, null]) {
    const j = calcularJanela({ agora: AGORA, horasManual, ultimaExecucao: '2026-12-14T11:10:00Z' })
    assert.equal(j.origem, 'ultima-execucao')
    assert.equal(iso(j.desde), '2026-12-14T11:00:00.000Z')
  }
})

test('horas manual inválida: mensagem fixa, sem repetir o valor (log público)', () => {
  const invalidos = ['abc', '-3', '1e12', '0x10', '24h', '1,5', '1.5', '0', '169', '1000000000000', 'Infinity', '::error::x']
  for (const horasManual of invalidos) {
    assert.throws(
      () => calcularJanela({ agora: AGORA, horasManual }),
      (e) => e.message === 'HORAS inválido (esperado inteiro 1–168)',
      horasManual,
    )
  }
})

test('horas manual nos limites e com espaços', () => {
  assert.equal(iso(calcularJanela({ agora: AGORA, horasManual: '1' }).desde), '2026-12-14T13:00:00.000Z')
  assert.equal(iso(calcularJanela({ agora: AGORA, horasManual: '168' }).desde), '2026-12-07T14:00:00.000Z')
  assert.equal(iso(calcularJanela({ agora: AGORA, horasManual: ' 6 ' }).desde), '2026-12-14T08:00:00.000Z')
})

test('outra execução na mesma hora: janela vazia (desde = ate)', () => {
  const j = calcularJanela({ agora: AGORA, ultimaExecucao: '2026-12-14T14:05:00Z' })
  assert.equal(iso(j.desde), HORA_ATUAL)
  assert.equal(iso(j.ate), HORA_ATUAL)
})

test('última execução no futuro (relógio adiantado): janela vazia', () => {
  const j = calcularJanela({ agora: AGORA, ultimaExecucao: '2026-12-14T16:00:00Z' })
  assert.equal(iso(j.desde), HORA_ATUAL)
  assert.equal(iso(j.ate), HORA_ATUAL)
})

// ─── ultimaExecucaoOk ────────────────────────────────────────────────────────

const run = (id, display_title, run_started_at) => ({ id, display_title, run_started_at })

test('ultimaExecucaoOk: pula a execução atual, dry runs e janelas manuais', async () => {
  let pedido
  const gh = async (path) => {
    pedido = path
    return {
      status: 200,
      body: {
        workflow_runs: [
          run(900, TITULO_AUTOMATICO, '2026-12-14T14:40:00Z'), // a atual
          run(899, 'Monitor de produção (dry run)', '2026-12-14T12:00:00Z'),
          run(898, 'Monitor de produção (janela manual)', '2026-12-14T11:00:00Z'),
          run(897, TITULO_AUTOMATICO, '2026-12-14T04:47:05Z'),
          run(896, TITULO_AUTOMATICO, '2026-12-13T17:27:00Z'),
        ],
      },
    }
  }
  assert.equal(await ultimaExecucaoOk(gh, 'dono/repo', 900), '2026-12-14T04:47:05Z')
  assert.match(pedido, /^\/repos\/dono\/repo\/actions\/workflows\/monitor-prod\.yml\/runs\?status=success/)
})

test('ultimaExecucaoOk: nenhuma execução automática anterior → null', async () => {
  const gh = async () => ({ status: 200, body: { workflow_runs: [run(900, TITULO_AUTOMATICO, '2026-12-14T14:40:00Z')] } })
  assert.equal(await ultimaExecucaoOk(gh, 'dono/repo', 900), null)
})

test('ultimaExecucaoOk: API fora do 200 → erro (o script cai para 1 h com aviso)', async () => {
  const gh = async () => ({ status: 404, body: null })
  await assert.rejects(ultimaExecucaoOk(gh, 'dono/repo', 900), /respondeu 404/)
})

// Lista falsa paginada como a API do GitHub (mais recente primeiro).
function ghPaginado(runs) {
  const paginas = []
  const gh = async (path) => {
    const u = new URL(path, 'https://api.invalid')
    const porPagina = Number(u.searchParams.get('per_page'))
    const pagina = Number(u.searchParams.get('page'))
    paginas.push(pagina)
    return { status: 200, body: { workflow_runs: runs.slice((pagina - 1) * porPagina, pagina * porPagina) } }
  }
  return { gh, paginas }
}
const manuais = (n) => Array.from({ length: n }, (_, i) => run(5000 - i, 'Monitor de produção (janela manual)', '2026-12-14T12:00:00Z'))

test('ultimaExecucaoOk: pagina até achar a automática (mais de 100 manuais depois dela)', async () => {
  const { gh, paginas } = ghPaginado([...manuais(150), run(10, TITULO_AUTOMATICO, '2026-12-13T09:23:00Z')])
  assert.equal(await ultimaExecucaoOk(gh, 'dono/repo', 1), '2026-12-13T09:23:00Z')
  assert.deepEqual(paginas, [1, 2])
})

test('ultimaExecucaoOk: lista acaba sem automática → null (sem histórico)', async () => {
  const { gh, paginas } = ghPaginado(manuais(130))
  assert.equal(await ultimaExecucaoOk(gh, 'dono/repo', 1), null)
  assert.deepEqual(paginas, [1, 2])
})

test('ultimaExecucaoOk: limite de páginas esgotado → erro (o script sai com exit 1)', async () => {
  const { gh, paginas } = ghPaginado([...manuais(500), run(10, TITULO_AUTOMATICO, '2026-12-01T09:23:00Z')])
  await assert.rejects(ultimaExecucaoOk(gh, 'dono/repo', 1), /nenhuma execução automática verde nas últimas 500/)
  assert.deepEqual(paginas, [1, 2, 3, 4, 5])
})
