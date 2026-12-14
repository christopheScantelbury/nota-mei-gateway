// Testes da janela do monitor de produção (#316). Rodar: node --test scripts/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  calcularJanela, coberturaContinua, execucoesAutomaticas, lerCobertura, marcadorCobertura, planejarContagem, ultimaExecucaoOk, unirTrechos, HORAS_MAX, MAX_TRECHOS, TETO_HORAS, TITULO_AUTOMATICO,
} from './monitor-janela.mjs'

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

// ─── Cobertura contínua provada pela lista de execuções (Revisor, 8793d3a) ───

const hh = (n) => new Date(Date.UTC(2026, 11, 13) + n * 3600_000)
const continua = (horas, F, D) => coberturaContinua(horas.map(hh), hh(F), hh(D))

test('coberturaContinua: automáticas verdes de h0 ≤ F até D, saltos ≤ 48 h → liga', () => {
  assert.equal(continua([10, 11, 12, 13], 10, 13), true)
  assert.equal(continua([16, 33], 16, 33), true) // um salto de 17 h
  assert.equal(continua([8, 12], 10, 12), true) // h0 antes de F
  assert.equal(continua([13, 11, 12, 10, 12], 10, 13), true) // fora de ordem e repetida
  assert.equal(continua([0, 48], 0, 48), true) // exatamente 48 h ainda não corta
  assert.equal(continua([], 13, 13), true) // nada entre F e D
})

test('coberturaContinua: sem execução em h0 ≤ F, salto > 48 h ou D fora da lista → não liga', () => {
  assert.equal(continua([13], 10, 13), false) // caso do Revisor: só a primeira automática (sem histórico)
  assert.equal(continua([11, 12, 13], 10, 13), false) // falta a execução que leu até F
  assert.equal(continua([0, 49, 50], 0, 50), false) // salto de 49 h: janela cortada
  assert.equal(continua([10, 11, 12], 10, 13), false) // D não é uma automática verde
})

test('execucoesAutomaticas: pagina sob demanda até F e reaproveita as páginas lidas', async () => {
  const automaticas = Array.from({ length: 250 }, (_, i) => run(9000 - i, TITULO_AUTOMATICO, hh(300 - i).toISOString()))
  const { gh, paginas } = ghPaginado(automaticas)
  const ex = execucoesAutomaticas(gh, 'dono/repo', 1)
  assert.equal(await ex.ultima(), hh(300).toISOString())
  assert.deepEqual(paginas, [1])
  assert.equal(await ex.continua(hh(290), hh(300)), true)
  assert.deepEqual(paginas, [1]) // já estava na primeira página
  assert.equal(await ex.continua(hh(120), hh(300)), true)
  assert.deepEqual(paginas, [1, 2])
})

test('execucoesAutomaticas: paginação que não alcança F ou API fora → não liga', async () => {
  const automaticas = Array.from({ length: 600 }, (_, i) => run(9000 - i, TITULO_AUTOMATICO, hh(600 - i).toISOString()))
  const { gh, paginas } = ghPaginado(automaticas)
  const ex = execucoesAutomaticas(gh, 'dono/repo', 1)
  assert.equal(await ex.ultima(), hh(600).toISOString())
  assert.equal(await ex.continua(hh(50), hh(600)), false) // F está na página 6
  assert.deepEqual(paginas, [1, 2, 3, 4, 5])

  let chamadas = 0
  const ghFalha = async () => (++chamadas === 1 ? { status: 200, body: { workflow_runs: automaticas.slice(0, 100) } } : { status: 502, body: null })
  const ex2 = execucoesAutomaticas(ghFalha, 'dono/repo', 1)
  await ex2.ultima()
  assert.equal(await ex2.continua(hh(50), hh(600)), false)
})

// ─── Falha da API e intervalo já contado ────────────────────────────────────

test('API de execuções fora: 1 h com rótulo próprio (falha-api)', () => {
  const j = calcularJanela({ agora: AGORA, ultimaExecucao: null, falhaApi: true })
  assert.equal(iso(j.desde), '2026-12-14T13:00:00.000Z')
  assert.equal(j.origem, 'falha-api')
  assert.equal(calcularJanela({ agora: AGORA, horasManual: '3', falhaApi: true }).origem, 'manual')
})

const h = (n) => new Date(Date.UTC(2026, 11, 13) + n * 3600_000)
const hs = (lista) => lista.map(([a, b]) => [(a - h(0)) / 3600_000, (b - h(0)) / 3600_000])
const plano = (desde, ate, cobertos, liga = false) => {
  const p = planejarContagem({ desde: h(desde), ate: h(ate), cobertos: cobertos && cobertos.map(([a, b]) => [h(a), h(b)]), liga })
  return { aSomar: hs(p.aSomar), cobertos: hs(p.cobertos) }
}

test('janela cortada em 48 h vem marcada como cortada; a normal não', () => {
  assert.equal(calcularJanela({ agora: AGORA, ultimaExecucao: '2026-12-11T14:20:00Z' }).cortada, true)
  assert.equal(calcularJanela({ agora: AGORA, ultimaExecucao: '2026-12-14T04:47:05Z' }).cortada, undefined)
})

test('cobertura: sem marca soma a janela inteira; tudo antes dela conta como já contado', () => {
  const p = planejarContagem({ desde: h(10), ate: h(14), cobertos: null })
  assert.deepEqual(hs(p.aSomar), [[10, 14]])
  assert.deepEqual(p.cobertos, [[new Date(0), h(14)]])
  // Uma releitura de 168 h depois disso não soma de novo o que a versão anterior já contou.
  assert.deepEqual(plano(-150, 18, [[-1e6, 14]]).aSomar, [[14, 18]])
})

test('cobertura: releitura soma só o que está fora; mesma janela não soma nada', () => {
  assert.deepEqual(plano(10, 20, [[10, 18]]), { aSomar: [[18, 20]], cobertos: [[10, 20]] })
  assert.deepEqual(plano(10, 14, [[10, 14]], true), { aSomar: [], cobertos: [[10, 14]] })
})

test('cobertura: automática não cortada liga o fim do último trecho a desde (erro quieto que voltou)', () => {
  assert.deepEqual(plano(14, 15, [[9, 10]], true), { aSomar: [[14, 15]], cobertos: [[9, 15]] })
  // Liga só o último trecho; buracos anteriores continuam abertos.
  assert.deepEqual(plano(14, 15, [[2, 3], [9, 10]], true), { aSomar: [[14, 15]], cobertos: [[2, 3], [9, 15]] })
})

test('cobertura: manual, falha-api, sem histórico e cortada não ligam: trecho separado', () => {
  assert.deepEqual(plano(20, 21, [[9, 10]]), { aSomar: [[20, 21]], cobertos: [[9, 10], [20, 21]] })
})

test('cobertura: releitura que cobre o buraco soma só o buraco', () => {
  assert.deepEqual(plano(-11, 13, [[9, 10], [12, 13]]), { aSomar: [[-11, 9], [10, 12]], cobertos: [[-11, 13]] })
  assert.deepEqual(plano(10, 22, [[9, 10], [20, 21]], true), { aSomar: [[10, 20], [21, 22]], cobertos: [[9, 22]] })
})

test('cobertura: une trechos adjacentes e sobrepostos', () => {
  assert.deepEqual(hs(unirTrechos([[h(5), h(6)], [h(1), h(3)], [h(3), h(4)], [h(2), h(3.5)]])), [[1, 4], [5, 6]])
})

test('cobertura: trechos que terminam antes de ate − 168 h saem (nenhuma janela futura os alcança)', () => {
  assert.equal(MAX_TRECHOS, HORAS_MAX / 2)
  assert.deepEqual(plano(200, 201, [[0, 1], [32, 33], [33.5, 34], [40, 41]]), { aSomar: [[200, 201]], cobertos: [[33.5, 34], [40, 41], [200, 201]] })
})

test(`cobertura: o pior caso em 168 h (1 h sim, 1 h não) cabe em ${MAX_TRECHOS} trechos, sem fundir`, () => {
  const alternados = Array.from({ length: 83 }, (_, k) => [2 * k, 2 * k + 1]) // [0,1) … [164,165)
  const p = plano(167, 168, alternados)
  assert.deepEqual(p.aSomar, [[167, 168]])
  assert.equal(p.cobertos.length, MAX_TRECHOS)
  assert.deepEqual(p.cobertos.slice(0, 2), [[0, 1], [2, 3]])
})

test('cobertura: se o limite fosse passado (bordas fora da hora cheia), une os dois mais antigos', () => {
  const meias = Array.from({ length: MAX_TRECHOS + 1 }, (_, k) => [k, k + 0.5])
  const p = plano(100, 101, meias)
  assert.equal(p.cobertos.length, MAX_TRECHOS)
  assert.deepEqual(p.cobertos[0], [0, 2.5])
})

test('cobertura: grava e lê de volta o marcador; marcas antigas continuam valendo', () => {
  const lista = [[h(9), h(10)], [h(12), h(13)]]
  const m = marcadorCobertura(lista)
  assert.equal(m, '<!-- contado=[2026-12-13T09:00:00.000Z,2026-12-13T10:00:00.000Z);[2026-12-13T12:00:00.000Z,2026-12-13T13:00:00.000Z) -->')
  assert.deepEqual(lerCobertura(`x\n${m}\ny`), lista)
  assert.equal(lerCobertura('<!-- total=7 -->'), null)
  assert.deepEqual(lerCobertura('<!-- contado-desde=2026-12-13T09:00:00.000Z -->\n<!-- contado-ate=2026-12-13T10:00:00.000Z -->'), [[h(9), h(10)]])
  // Só contado-ate: tudo antes dele conta como coberto.
  assert.deepEqual(lerCobertura('<!-- contado-ate=2026-12-13T18:00:00.000Z -->'), [[new Date(0), h(18)]])
  assert.deepEqual(plano(10, 20, [[-1e6, 18]]).aSomar, [[18, 20]])
})
