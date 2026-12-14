// Testes de ponta a ponta do monitor (#316): roda o script de verdade, com o
// relógio e as APIs falsos de monitor-prod-mock.mjs. Rodar: node --test scripts/
//
// Regra: quando a janela não é processada por inteiro, a execução sai com
// exit 1 (vermelha), não avança a janela, e a próxima relê o mesmo período
// sem inflar o total das issues já atualizadas.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./monitor-prod-issues.mjs', import.meta.url))
const MOCK = pathToFileURL(fileURLToPath(new URL('./monitor-prod-mock.mjs', import.meta.url))).href

const hora = (dia, h) => new Date(Date.UTC(2026, 11, dia) + h * 3600_000).toISOString()
const eventos = (fp, ...horas) => horas.map((h) => ({ fp, t: hora(13, h) }))
const total = (issue) => Number(/<!-- total=(\d+) -->/.exec(issue.body)?.[1])
const fpDe = (issue) => /prod-monitor:fp=([\w-]+)/.exec(issue.body)?.[1]
// Cobertura gravada na issue (<!-- contado=[a,b);[c,d) -->) e o valor esperado.
const contado = (issue) => /<!-- contado=(\S+) -->/.exec(issue.body)?.[1]
const cob = (...trechos) => trechos.map(([a, b]) => `[${a},${b})`).join(';')
const fmtSP = (iso) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
const ultimaVista = (issue) => /\*\*Última vista:\*\* (.+)/.exec(issue.body)?.[1]

function cenario({ eventos: ev = [], issues = [] } = {}) {
  const arquivo = join(mkdtempSync(join(tmpdir(), 'monitor-')), 'estado.json')
  writeFileSync(arquivo, JSON.stringify({ runs: [], issues, eventos: ev, chamadas: [] }))
  let id = 0
  const estado = () => JSON.parse(readFileSync(arquivo, 'utf8'))
  // Uma execução do workflow. Se sair verde e for automática, entra na lista
  // de execuções bem-sucedidas, como no GitHub.
  function executar(quando, { horas = '', env = {} } = {}) {
    const runId = ++id
    const r = spawnSync(process.execPath, ['--import', MOCK, SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        SIM_STATE: arquivo, SIM_NOW: quando, SIM_RUNS_STATUS: '', SIM_FALHA: '',
        MONITOR_URL: 'http://monitor.invalid', MONITOR_SECRET: 'ficticio', GITHUB_TOKEN: 'ficticio',
        GITHUB_REPOSITORY: 'dono/repo', GITHUB_RUN_ID: String(runId), MONITOR_DOMINIOS: '',
        HORAS: horas, DRY_RUN: '',
        ...env,
      },
    })
    const s = estado()
    if (r.status === 0 && !horas.trim()) {
      s.runs.push({ id: runId, display_title: 'Monitor de produção', run_started_at: quando })
      writeFileSync(arquivo, JSON.stringify(s))
    }
    return { status: r.status, saida: r.stdout + r.stderr, estado: s }
  }
  // Execuções verdes de fora do script (ex.: dispatches manuais).
  function adicionarRuns(runs) {
    const s = estado()
    s.runs.push(...runs)
    writeFileSync(arquivo, JSON.stringify(s))
  }
  return { executar, estado, adicionarRuns }
}

// ─── Bloqueantes do QA ───────────────────────────────────────────────────────

test('limite de 5 issues novas: cria 5, sai com erro e a próxima cria o resto', () => {
  const ev = Array.from({ length: 8 }, (_, i) => eventos(`e${i + 1}`, 1 + i)).flat()
  const { executar } = cenario({ eventos: ev })
  assert.equal(executar(hora(12, 10.4)).status, 0) // base: janela de 1 h, sem achados

  const r1 = executar(hora(13, 10.4))
  assert.equal(r1.status, 1)
  assert.equal(r1.estado.issues.length, 5)
  assert.match(r1.saida, /::error::3 achado\(s\) não viraram issue \(limite de 5 novas por execução\); a execução termina com erro para que a próxima releia a janela\./)
  assert.doesNotMatch(r1.saida, /ficaram para a próxima execução/)

  const r2 = executar(hora(13, 11.4))
  assert.equal(r2.status, 0)
  assert.equal(r2.estado.issues.length, 8)
  assert.equal(r2.estado.chamadas.at(-2).desde, hora(12, 10)) // releu desde a última verde
  for (const i of r2.estado.issues) assert.equal(total(i), 1, `total inflado em ${fpDe(i)}`)
})

test('fonte indisponível (200 + falhas): cria o que deu, sai com erro e a próxima relê', () => {
  const { executar } = cenario({ eventos: [...eventos('R', 15, 16), ...eventos('S', 20.5)] })
  assert.equal(executar(hora(13, 10.4)).status, 0)

  const r1 = executar(hora(13, 18.4), { env: { SIM_FALHA: 'railway: timeout' } })
  assert.equal(r1.status, 1)
  assert.match(r1.saida, /::warning title=Fonte indisponível::railway: timeout/)
  assert.match(r1.saida, /::error::1 fonte\(s\) indisponível\(is\) nesta janela; a execução termina com erro/)
  assert.equal(r1.estado.issues.length, 1) // R já virou issue mesmo com a fonte fora
  assert.equal(total(r1.estado.issues[0]), 2)

  const r2 = executar(hora(13, 21.4))
  assert.equal(r2.status, 0)
  assert.deepEqual(r2.estado.chamadas.find((c) => c.ate === hora(13, 21)), { desde: hora(13, 10), ate: hora(13, 21) })
  assert.equal(r2.estado.issues.length, 2)
  assert.equal(total(r2.estado.issues.find((i) => fpDe(i) === 'R')), 2, 'R foi somado de novo na releitura')
  assert.equal(total(r2.estado.issues.find((i) => fpDe(i) === 'S')), 1)
})

test('API do GitHub falha ao listar execuções: varre 1 h, cria o que deu e sai com erro', () => {
  const { executar } = cenario({ eventos: [...eventos('G', 15), ...eventos('H', 19.5)] })
  assert.equal(executar(hora(13, 10.4)).status, 0)

  const r1 = executar(hora(13, 20.4), { env: { SIM_RUNS_STATUS: '502' } })
  assert.equal(r1.status, 1)
  assert.match(r1.saida, /::error::Não deu para ler a última execução \(GitHub GET .*: 502\): só a última hora foi varrida; a execução termina com erro/)
  assert.match(r1.saida, /\(1 h, falha-api\)/)
  assert.doesNotMatch(r1.saida, /sem-execucao-anterior/)
  assert.deepEqual(r1.estado.chamadas.at(-1), { desde: hora(13, 19), ate: hora(13, 20) })
  assert.deepEqual(r1.estado.issues.map(fpDe), ['H'])

  const r2 = executar(hora(13, 21.4))
  assert.equal(r2.status, 0)
  assert.deepEqual(r2.estado.issues.map(fpDe).sort(), ['G', 'H'])
  assert.equal(total(r2.estado.issues.find((i) => fpDe(i) === 'H')), 1, 'H foi somado de novo na releitura')
})

// ─── Contagem sem inflar e ressalvas ─────────────────────────────────────────

test('releitura soma só o trecho novo: issue aberta antes da falha ganha só as ocorrências depois dela', () => {
  const { executar } = cenario({ eventos: [...eventos('X', 11, 12, 17.5, 19.2)] })
  assert.equal(executar(hora(13, 10.4)).status, 0)
  assert.equal(executar(hora(13, 18.4), { env: { SIM_FALHA: 'railway: timeout' } }).status, 1) // X: 3 até 18 h
  const r = executar(hora(13, 20.4))
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 4)
  assert.equal(contado(r.estado.issues[0]), cob([hora(13, 10), hora(13, 20)]))
})

test('janela manual depois da automática não soma de novo o que já foi contado', () => {
  const { executar } = cenario({ eventos: eventos('D', 8) })
  assert.equal(executar(hora(13, 7.4)).status, 0)
  assert.equal(executar(hora(13, 9.4)).status, 0)
  assert.equal(executar(hora(13, 9.6), { horas: '24' }).status, 0)
  const r = executar(hora(13, 10.4))
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 1)
})

test('sem execução anterior: 1 h com ::warning', () => {
  const r = cenario().executar(hora(13, 10.4))
  assert.equal(r.status, 0)
  assert.match(r.saida, /::warning title=Janela do monitor::Nenhuma execução automática bem-sucedida anterior encontrada; usando 1 h\./)
  assert.match(r.saida, /\(1 h, sem-execucao-anterior\)/)
})

test('horas manual: inteiro de 1 a 168, mensagem fixa sem ecoar o valor; só espaços é automático', () => {
  const { executar } = cenario()
  for (const horas of ['169', '0', '1e12', '0x10', '24h', '1,5', 'x::warning::y']) {
    const r = executar(hora(13, 10.4), { horas })
    assert.equal(r.status, 1, horas)
    assert.match(r.saida, /::error::HORAS inválido \(esperado inteiro 1–168\)/)
    assert.ok(!r.saida.includes(horas), `o log repetiu "${horas}"`)
  }
  assert.match(executar(hora(13, 10.4), { horas: '168' }).saida, /\(168 h, manual\)/)
  assert.match(executar(hora(13, 10.4), { horas: '   ' }).saida, /\(1 h, sem-execucao-anterior\)/)
})

test('idempotência: reler a mesma janela (mesma hora) não infla o total', () => {
  const { executar } = cenario({ eventos: [...eventos('I', 11, 12, 13)] })
  assert.equal(executar(hora(13, 10.4)).status, 0)
  // Duas releituras vermelhas e uma verde, todas com a janela [10 h, 14 h).
  assert.equal(executar(hora(13, 14.3), { env: { SIM_FALHA: 'railway: timeout' } }).status, 1)
  assert.equal(executar(hora(13, 14.5), { env: { SIM_FALHA: 'railway: timeout' } }).status, 1)
  const r = executar(hora(13, 14.7))
  assert.equal(r.status, 0)
  assert.equal(r.estado.chamadas.filter((c) => c.desde === hora(13, 10) && c.ate === hora(13, 14)).length, 3)
  assert.equal(total(r.estado.issues[0]), 3)
})

const manuais = (n, quando) =>
  Array.from({ length: n }, (_, i) => ({ id: 1000 + i, display_title: 'Monitor de produção (janela manual)', run_started_at: quando }))

test('mais de 100 execuções manuais depois da automática: pagina e acha a janela certa', () => {
  const { executar, adicionarRuns } = cenario({ eventos: eventos('P', 12) })
  assert.equal(executar(hora(13, 10.4)).status, 0)
  adicionarRuns(manuais(150, hora(13, 11)))
  const r = executar(hora(13, 15.4))
  assert.equal(r.status, 0)
  assert.match(r.saida, /Janela 2026-12-13T10:00:00\.000Z → 2026-12-13T15:00:00\.000Z \(5 h, ultima-execucao\)/)
  assert.equal(r.estado.issues.length, 1)
})

test('limite de páginas esgotado sem automática: trata como falha da API (exit 1)', () => {
  const { executar, adicionarRuns } = cenario()
  assert.equal(executar(hora(13, 10.4)).status, 0)
  adicionarRuns(manuais(500, hora(13, 11)))
  const r = executar(hora(13, 15.4))
  assert.equal(r.status, 1)
  assert.match(r.saida, /::error::Não deu para ler a última execução \(nenhuma execução automática verde nas últimas 500 execuções bem-sucedidas\): só a última hora foi varrida/)
})

// ─── Janela que começa depois da cobertura (Revisor) ─────────────────────────
// Issue coberta em [9 h, 10 h) e 11 ocorrências entre 10 h e 21 h. Uma janela de
// 1 h às 21 h (manual ou fallback) soma só o trecho dela, guardado separado: a
// automática seguinte, que começa às 10 h, soma o buraco [10 h, 20 h) (total 12).

const ONZE = [10.5, 11.5, 12.5, 13.5, 14.5, 15.5, 16.5, 17.5, 18.5, 19.5, 20.5]

function issueCobertaAs10() {
  const c = cenario({ eventos: eventos('Z', 9.5, ...ONZE) })
  assert.equal(c.executar(hora(13, 9.4)).status, 0)
  const r = c.executar(hora(13, 10.4)) // janela [9 h, 10 h): abre Z com total 1
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 1)
  assert.equal(contado(r.estado.issues[0]), cob([hora(13, 9), hora(13, 10)]))
  return c
}

test('janela manual curta depois da cobertura: soma só o trecho dela, separado; a automática completa (12)', () => {
  const { executar } = issueCobertaAs10()
  const m = executar(hora(13, 21.4), { horas: '1' })
  assert.equal(m.status, 0)
  assert.match(m.saida, /\(1 h, manual\)/)
  assert.equal(total(m.estado.issues[0]), 2)
  assert.equal(contado(m.estado.issues[0]), cob([hora(13, 9), hora(13, 10)], [hora(13, 20), hora(13, 21)]))
  assert.equal(ultimaVista(m.estado.issues[0]), fmtSP(hora(13, 20.5)))

  const r = executar(hora(13, 22.4))
  assert.equal(r.status, 0)
  assert.match(r.saida, /\(12 h, ultima-execucao\)/)
  assert.equal(total(r.estado.issues[0]), 12)
  assert.equal(contado(r.estado.issues[0]), cob([hora(13, 9), hora(13, 22)]))
})

test('fallback de 1 h (API de execuções 502) depois da cobertura: trecho separado; a automática completa (12)', () => {
  const { executar } = issueCobertaAs10()
  const f = executar(hora(13, 21.4), { env: { SIM_RUNS_STATUS: '502' } })
  assert.equal(f.status, 1)
  assert.match(f.saida, /\(1 h, falha-api\)/)
  assert.equal(contado(f.estado.issues[0]), cob([hora(13, 9), hora(13, 10)], [hora(13, 20), hora(13, 21)]))

  const r = executar(hora(13, 22.4))
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 12)
})

test('issue aberta por janela manual curta: a automática soma também o trecho antes dela', () => {
  const { executar } = cenario({ eventos: eventos('W', 12.5, 20.5) })
  assert.equal(executar(hora(13, 10.4)).status, 0)
  const m = executar(hora(13, 21.4), { horas: '1' }) // [20 h, 21 h): abre W com total 1
  assert.equal(total(m.estado.issues[0]), 1)
  assert.equal(contado(m.estado.issues[0]), cob([hora(13, 20), hora(13, 21)]))

  const r = executar(hora(13, 22.4)) // [10 h, 22 h): soma [10 h, 20 h) e [21 h, 22 h)
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 2)
  assert.equal(contado(r.estado.issues[0]), cob([hora(13, 10), hora(13, 22)]))
})

test('releitura totalmente coberta não soma, mas regrava o bloco com a Última vista mais recente', () => {
  const { executar } = issueCobertaAs10()
  assert.equal(total(executar(hora(13, 22.4)).estado.issues[0]), 12)
  const r = executar(hora(13, 22.6), { horas: '24' })
  assert.equal(r.status, 0)
  const issue = r.estado.issues[0]
  assert.equal(total(issue), 12)
  assert.equal(ultimaVista(issue), fmtSP(hora(13, 20.5)))
  assert.ok(issue.body.includes(`Atualizado pelo monitor em ${fmtSP(hora(13, 22.6))}`)) // regravado nesta execução
})

// ─── Erro que fica quieto e volta (QA, regressão do 959510e) ─────────────────
// A automática não cortada é emendada na execução verde anterior: o buraco entre
// o fim da cobertura e a janela já foi lido sem o erro, então a volta soma.

test('rotina normal: erro abre às 9h30, fica quieto e volta 3 vezes → total 4 e Última vista atualizada', () => {
  const { executar } = cenario({ eventos: [...eventos('Q', 9.5, 14.5, 15.5), { fp: 'Q', t: hora(14, 9.5) }] })
  for (let h = 10; h <= 16; h++) assert.equal(executar(hora(13, h + 0.4)).status, 0, `${h} h`)
  assert.equal(executar(hora(14, 9.4)).status, 0)
  const r = executar(hora(14, 10.4))
  assert.equal(r.status, 0)
  const issue = r.estado.issues[0]
  assert.equal(total(issue), 4)
  assert.equal(ultimaVista(issue), fmtSP(hora(14, 9.5)))
  assert.equal(contado(issue), cob([hora(13, 9), hora(14, 10)]))
})

test('issue antiga sem marca (criada pela versão em produção) continua somando nas execuções seguintes', () => {
  const antiga = { number: 1, state: 'open', body: '<!-- prod-monitor:fp=V -->\n<!-- stats -->\n<!-- total=7 -->\n<!-- /stats -->' }
  const { executar } = cenario({ eventos: eventos('V', 14.5, 18.5, 20.5), issues: [antiga] })
  for (let h = 14; h <= 21; h++) assert.equal(executar(hora(13, h + 0.4)).status, 0, `${h} h`)
  const issue = executar(hora(13, 22.4)).estado.issues[0]
  assert.equal(total(issue), 10)
  assert.equal(ultimaVista(issue), fmtSP(hora(13, 20.5)))
  // Sem marca: tudo antes da primeira janela conta como já contado pela versão anterior.
  assert.equal(contado(issue), cob([new Date(0).toISOString(), hora(13, 21)])) // a última volta caiu na janela [20 h, 21 h)
})

test('marca antiga contado-desde/contado-ate continua valendo', () => {
  const antiga = {
    number: 1, state: 'open',
    body: `<!-- prod-monitor:fp=L -->\n<!-- stats -->\n<!-- total=5 -->\n<!-- contado-desde=${hora(13, 9)} -->\n<!-- contado-ate=${hora(13, 12)} -->\n<!-- /stats -->`,
  }
  const { executar } = cenario({ eventos: eventos('L', 10.5, 12.5), issues: [antiga] })
  assert.equal(executar(hora(13, 9.4)).status, 0)
  const r = executar(hora(13, 13.4)) // [9 h, 13 h): [9 h, 12 h) já contado, soma só 12h30
  assert.equal(total(r.estado.issues[0]), 6)
  assert.equal(contado(r.estado.issues[0]), cob([hora(13, 9), hora(13, 13)]))
})

// ─── Janelas que não ligam a cobertura (Revisor, be5c948) ───────────────────

test('primeira automática sem histórico não liga: a releitura manual de 24 h soma o buraco', () => {
  const { executar } = cenario({ eventos: eventos('M', 9.5, 11.5, 12.5) })
  const m = executar(hora(13, 10.4), { horas: '1' }) // manual [9 h, 10 h): abre M
  assert.equal(total(m.estado.issues[0]), 1)
  const a = executar(hora(13, 13.4)) // primeira automática, sem histórico: [12 h, 13 h)
  assert.match(a.saida, /\(1 h, sem-execucao-anterior\)/)
  assert.equal(total(a.estado.issues[0]), 2)
  assert.equal(contado(a.estado.issues[0]), cob([hora(13, 9), hora(13, 10)], [hora(13, 12), hora(13, 13)]))

  const r = executar(hora(13, 13.6), { horas: '24' }) // [12/12 13 h, 13 h): soma o buraco [10 h, 12 h)
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 3)
  assert.equal(contado(r.estado.issues[0]), cob([hora(12, 13), hora(13, 13)]))
})

test('janela cortada em 48 h não liga: a releitura manual que cobre o buraco soma o que há nele', () => {
  const C = (d, h) => ({ fp: 'C', t: hora(d, h) })
  const { executar } = cenario({ eventos: [C(10, 21.5), C(11, 5.5), C(12, 5.5)] })
  assert.equal(executar(hora(10, 22.4)).status, 0) // [10/12 21 h, 22 h): abre C
  const a = executar(hora(13, 10.4)) // última verde há 60 h → corta em [11/12 10 h, 13/12 10 h)
  assert.equal(a.status, 0)
  assert.match(a.saida, /a janela foi cortada em 48 h/)
  assert.equal(total(a.estado.issues[0]), 2)
  assert.equal(contado(a.estado.issues[0]), cob([hora(10, 21), hora(10, 22)], [hora(11, 10), hora(13, 10)]))

  // O buraco [10/12 22 h, 11/12 10 h) fica a mais de 48 h: 24 h não o alcançam, então 72 h.
  const r = executar(hora(13, 10.6), { horas: '72' })
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 3)
  assert.equal(contado(r.estado.issues[0]), cob([hora(10, 10), hora(13, 10)]))
})

// ─── Ligar só com cobertura contínua provada pelas execuções (Revisor, 8793d3a) ─
// A automática só liga o fim da cobertura (F) ao `desde` quando há automáticas
// verdes de h0 ≤ F até `desde`, com saltos de no máximo 48 h.

test('primeira automática sem histórico com a issue quieta: a seguinte não liga; a releitura de 24 h soma [10 h, 12 h)', () => {
  const { executar } = cenario({ eventos: eventos('K', 9.5, 11.5, 13.5) })
  const m = executar(hora(13, 10.4), { horas: '1' }) // manual [9 h, 10 h): abre K
  assert.equal(total(m.estado.issues[0]), 1)
  const a1 = executar(hora(13, 13.4)) // primeira automática, sem histórico: [12 h, 13 h), K quieto
  assert.equal(a1.status, 0)
  assert.match(a1.saida, /\(1 h, sem-execucao-anterior\)/)
  assert.equal(contado(a1.estado.issues[0]), cob([hora(13, 9), hora(13, 10)])) // não tocou na issue
  const a2 = executar(hora(13, 14.4)) // [13 h, 14 h): K volta
  assert.equal(a2.status, 0)
  assert.match(a2.saida, /\(1 h, ultima-execucao\)/)
  assert.equal(total(a2.estado.issues[0]), 2)
  assert.equal(contado(a2.estado.issues[0]), cob([hora(13, 9), hora(13, 10)], [hora(13, 13), hora(13, 14)]))

  const r = executar(hora(13, 14.6), { horas: '24' }) // [12/12 14 h, 13/12 14 h): soma o 11h30
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 3)
  assert.equal(contado(r.estado.issues[0]), cob([hora(12, 14), hora(13, 14)]))
})

test('janela cortada em 48 h seguida de automática normal: a normal não liga o buraco', () => {
  const C = (d, h) => ({ fp: 'C', t: hora(d, h) })
  const { executar } = cenario({ eventos: [C(10, 21.5), C(11, 5.5), C(13, 10.5)] })
  assert.equal(executar(hora(10, 22.4)).status, 0) // [10/12 21 h, 22 h): abre C
  const corte = executar(hora(13, 10.4)) // corta em [11/12 10 h, 13/12 10 h): C quieto
  assert.match(corte.saida, /a janela foi cortada em 48 h/)
  assert.equal(contado(corte.estado.issues[0]), cob([hora(10, 21), hora(10, 22)]))
  const a = executar(hora(13, 11.4)) // [13/12 10 h, 11 h): C volta; o salto de 60 h quebra a cadeia
  assert.equal(a.status, 0)
  assert.equal(total(a.estado.issues[0]), 2)
  assert.equal(contado(a.estado.issues[0]), cob([hora(10, 21), hora(10, 22)], [hora(13, 10), hora(13, 11)]))

  const r = executar(hora(13, 11.6), { horas: '72' }) // soma o 11/12 5h30, que estava no buraco
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 3)
  assert.equal(contado(r.estado.issues[0]), cob([hora(10, 11), hora(13, 11)]))
})

// Issue coberta em [1/12 0 h, 1 h); automáticas verdes de 1/12 0h24 em diante,
// sem salto acima de 48 h; o erro volta em [D, D + 1 h).
function cadeiaLonga(n, passo) {
  const issue = {
    number: 1, state: 'open',
    body: `<!-- prod-monitor:fp=T -->\n<!-- stats -->\n<!-- total=3 -->\n<!-- contado=[${hora(1, 0)},${hora(1, 1)}) -->\n<!-- /stats -->`,
  }
  const ultimo = 1.4 + (n - 1) * passo
  const D = Math.floor(ultimo)
  const c = cenario({ eventos: [{ fp: 'T', t: hora(1, D + 0.5) }], issues: [issue] })
  c.adicionarRuns([0.4, ...Array.from({ length: n }, (_, i) => 1.4 + i * passo)]
    .map((h, i) => ({ id: 10000 + i, display_title: 'Monitor de produção', run_started_at: hora(1, h) })))
  const r = c.executar(hora(1, D + 1.4))
  assert.equal(r.status, 0)
  assert.equal(total(r.estado.issues[0]), 4)
  return { r, D }
}

test('paginação das execuções que não alcança F: não liga', () => {
  const { r, D } = cadeiaLonga(600, 0.25) // 601 automáticas em ~150 h; 5 páginas de 100 não chegam a 1/12
  assert.equal(contado(r.estado.issues[0]), cob([hora(1, 0), hora(1, 1)], [hora(1, D), hora(1, D + 1)]))
  // Controle: a mesma cadeia em 100 execuções cabe nas páginas e liga.
  const c = cadeiaLonga(100, 3)
  assert.equal(contado(c.r.estado.issues[0]), cob([hora(1, 0), hora(1, c.D + 1)]))
})

// ─── Reprovação do QA no 8793d3a ─────────────────────────────────────────────
const issueVelha = (total, marcas = '') => ({
  number: 1, state: 'open',
  body: `<!-- prod-monitor:fp=a -->\n<!-- stats -->\n<!-- total=${total} -->\n${marcas}- **Ocorrências:** ${total}\n<!-- /stats -->`,
})
const ea = (d, h) => ({ fp: 'a', t: hora(d, h) })
const totalA = (s) => total(s.issues.find((i) => fpDe(i) === 'a'))
const M502 = { env: { SIM_RUNS_STATUS: '502' } }
const porHora = (de, ate) => Array.from({ length: ate - de }, (_, i) => ea(13, de + i + 0.2))

test('QA A: marca antiga, sem histórico com a issue quieta, automática com o erro e manual de 168 h → 3', () => {
  const marcas = `<!-- contado-desde=${hora(8, 9)} -->\n<!-- contado-ate=${hora(8, 10)} -->\n`
  const { executar } = cenario({ eventos: [ea(8, 9.5), ea(11, 12), ea(13, 10.5)], issues: [issueVelha(1, marcas)] })
  executar(hora(13, 10.4))
  assert.equal(totalA(executar(hora(13, 11.4)).estado), 2)
  const r = executar(hora(13, 12.4), { horas: '168' })
  assert.equal(r.status, 0)
  assert.equal(totalA(r.estado), 3)
})

test('QA C3c: parado 72 h, janela cortada sem o erro, erro volta numa automática, manual de 168 h → 3', () => {
  const { executar } = cenario({ eventos: [ea(10, 9.5), ea(10, 14), ea(13, 10.5)] })
  executar(hora(10, 10.4)); executar(hora(13, 10.4))
  assert.equal(totalA(executar(hora(13, 11.4)).estado), 2)
  const r = executar(hora(13, 12.4), { horas: '168' })
  assert.equal(r.status, 0)
  assert.equal(totalA(r.estado), 3)
})

for (const n of [4, 5, 6, 8]) {
  test(`QA B: API de execuções em 502 em ${n} execuções espaçadas de 3 h, depois volta → total igual ao real`, () => {
    const horas = Array.from({ length: n }, (_, i) => 13 + 3 * i)
    const fim = horas.at(-1) + 2
    const { executar } = cenario({ eventos: porHora(9, fim) })
    executar(hora(13, 10.4))
    for (const h of horas) assert.equal(executar(hora(13, h + 0.4), M502).status, 1)
    const r = executar(hora(13, fim + 0.4))
    assert.equal(r.status, 0)
    assert.equal(totalA(r.estado), fim - 9)
  })
}

test('QA E: 6 manuais de 1 h separadas, a automática e uma manual de 168 h → 21/21', () => {
  const { executar } = cenario({ eventos: porHora(9, 30) })
  executar(hora(13, 10.4))
  for (const h of [13, 16, 19, 22, 25, 28]) assert.equal(executar(hora(13, h + 0.4), { horas: '1' }).status, 0)
  assert.equal(totalA(executar(hora(13, 30.4)).estado), 21)
  const r = executar(hora(13, 31.4), { horas: '168' })
  assert.equal(r.status, 0)
  assert.equal(totalA(r.estado), 21)
})

test('QA D3: issue sem marca e depois manual de 168 h não conta a mais', () => {
  // total=1 é o evento de 8/12, contado pela versão anterior; 4 eventos reais.
  const { executar } = cenario({ eventos: [ea(8, 9.5), ea(9, 12), ea(11, 12), ea(13, 9.5)], issues: [issueVelha(1)] })
  assert.equal(totalA(executar(hora(13, 10.4)).estado), 2)
  executar(hora(13, 11.4))
  const r = executar(hora(13, 12.4), { horas: '168' })
  assert.equal(r.status, 0)
  assert.equal(totalA(r.estado), 2) // o que a versão anterior não leu (9/12 e 11/12) já estava perdido
  assert.ok(totalA(r.estado) <= 4)
})
