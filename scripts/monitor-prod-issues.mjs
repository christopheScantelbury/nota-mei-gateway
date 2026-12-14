#!/usr/bin/env node
// Monitor de produção → issues no GitHub.
//
// Roda no GitHub Action `.github/workflows/monitor-prod.yml` (agendado de hora em hora).
// 1. Chama GET /api/cron/monitor-prod com a janela [desde, ate) — dados já sanitizados.
//    A janela começa na hora cheia da última execução automática bem-sucedida,
//    com teto de 48 h (ver scripts/monitor-janela.mjs, #316).
//    Antes disso testa, de fora, cada IP dos domínios públicos (ver "Domínios públicos").
// 2. Para cada achado (identificado por fingerprint `fp`):
//    - issue aberta com o mesmo fp  → atualiza o bloco de estatísticas (edição silenciosa)
//    - issue fechada e o erro voltou → abre "[regressão]" referenciando a anterior
//    - nenhuma                        → abre issue nova (bug + prod-monitor + prioridade)
//
// O repo é PÚBLICO e o log do Action também: este script não imprime nada além
// de títulos e contagens. Env: MONITOR_URL, MONITOR_SECRET, GITHUB_TOKEN,
// GITHUB_REPOSITORY, GITHUB_RUN_ID, HORAS (janela manual; vazio = desde a última
// execução), DRY_RUN=1 (só lista), MONITOR_DOMINIOS (lista separada por vírgula;
// default: domínio raiz + www).

import { resolve4 } from 'node:dns/promises'
import https from 'node:https'
import { calcularJanela, ultimaExecucaoOk } from './monitor-janela.mjs'

const {
  MONITOR_URL = 'https://www.emitirnotafacil.com.br',
  MONITOR_DOMINIOS = 'emitirnotafacil.com.br,www.emitirnotafacil.com.br',
  MONITOR_SECRET,
  GITHUB_TOKEN,
  GITHUB_REPOSITORY = 'christopheScantelbury/nota-mei-gateway',
  GITHUB_RUN_ID,
  HORAS,
  DRY_RUN,
} = process.env

const MAX_NOVAS_POR_EXECUCAO = 5
const LABEL = 'prod-monitor'
const LABELS_FONTE = {
  api: ['go', 'railway'], 'api-staging': ['go', 'railway'], worker: ['go', 'railway'],
  web: ['next-js'], receita: ['épico: nfse'], nfse: ['épico: nfse'], suporte: ['next-js'], stripe: ['stripe', 'billing'],
}
const LABEL_PRIORIDADE = { alta: '🟡 alta', normal: '🟢 normal' }

if (!MONITOR_SECRET) fail('MONITOR_SECRET ausente')
if (!GITHUB_TOKEN && !DRY_RUN) fail('GITHUB_TOKEN ausente')

function fail(msg) { console.error(`::error::${msg}`); process.exit(1) }

async function gh(path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      ...(GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {}),
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  })
  if (!res.ok && res.status !== 404 && res.status !== 422) throw new Error(`GitHub ${init.method ?? 'GET'} ${path}: ${res.status}`)
  return res.status === 204 ? null : { status: res.status, body: await res.json().catch(() => null) }
}

// Janela alinhada à hora cheia, emendada na última execução automática — o
// GitHub atrasa e pula execuções agendadas, então "a última hora" não basta.
let ultimaExecucao = null
if (!HORAS?.trim()) {
  try {
    ultimaExecucao = await ultimaExecucaoOk(gh, GITHUB_REPOSITORY, GITHUB_RUN_ID)
  } catch (e) {
    console.log(`::warning title=Janela do monitor::Não deu para ler a última execução (${e.message}); usando 1 h.`)
  }
}
let janela
try {
  janela = calcularJanela({ agora: new Date(), horasManual: HORAS, ultimaExecucao })
} catch (e) {
  fail(e.message)
}
const { desde, ate } = janela
if (janela.aviso) console.log(`::warning title=Janela do monitor::${janela.aviso}`)

const fmt = (iso) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
const marcadorFp = (fp) => `<!-- prod-monitor:fp=${fp} -->`
const STATS_RE = /<!-- stats -->[\s\S]*<!-- \/stats -->/
const TOTAL_RE = /<!-- total=(\d+) -->/

function blocoStats(a, total) {
  return [
    '<!-- stats -->',
    `<!-- total=${total} -->`,
    `- **Ocorrências:** ${total}${a.total_absoluto != null ? ' (contagem da fonte)' : ''}`,
    `- **Primeira vista:** ${fmt(a.primeira)}`,
    `- **Última vista:** ${fmt(a.ultima)}`,
    ...(a.empresas_afetadas != null ? [`- **Empresas afetadas (última janela):** ${a.empresas_afetadas}`] : []),
    `- _Atualizado pelo monitor em ${fmt(new Date().toISOString())}_`,
    '<!-- /stats -->',
  ].join('\n')
}

function corpo(a, regressaoDe) {
  const ctx = Object.entries(a.contexto ?? {})
  return [
    ...(regressaoDe ? [`> ⚠️ **Regressão:** este erro voltou depois que #${regressaoDe} foi fechada.\n`] : []),
    '## O que aconteceu',
    '```',
    a.detalhe,
    '```',
    ...(ctx.length ? ['', '| Campo | Valor |', '|---|---|', ...ctx.map(([k, v]) => `| ${k} | \`${String(v).replace(/\|/g, '\\|')}\` |`)] : []),
    '',
    '## Ocorrências',
    blocoStats(a, a.total_absoluto ?? a.ocorrencias ?? 1),
    '',
    '## Por onde começar',
    ...a.onde_investigar.map((s) => `- ${s}`),
    '',
    '## Ao corrigir',
    '- Fechar com `Fixes #<este número>` no commit.',
    '- Atualizar a base do atendente em /admin/suporte/conhecimento se o cliente percebeu o problema.',
    '',
    '---',
    '_Aberto automaticamente pelo monitor de produção (`.github/workflows/monitor-prod.yml`). Dados sanitizados — detalhes do cliente só no /admin._',
    marcadorFp(a.fp),
  ].join('\n')
}

async function issuesExistentes() {
  const porFp = new Map()
  for (let page = 1; page <= 5; page++) {
    const r = await gh(`/repos/${GITHUB_REPOSITORY}/issues?labels=${encodeURIComponent(LABEL)}&state=all&per_page=100&page=${page}`)
    const lista = r?.body ?? []
    for (const i of lista) {
      const m = /<!-- prod-monitor:fp=([\w-]+) -->/.exec(i.body ?? '')
      if (!m) continue
      const atual = porFp.get(m[1])
      // Prefere a aberta; entre fechadas, a mais recente.
      if (!atual || (atual.state === 'closed' && (i.state === 'open' || i.number > atual.number))) porFp.set(m[1], i)
    }
    if (lista.length < 100) break
  }
  return porFp
}

async function garantirLabel() {
  const r = await gh(`/repos/${GITHUB_REPOSITORY}/labels/${encodeURIComponent(LABEL)}`)
  if (r?.status === 404) {
    await gh(`/repos/${GITHUB_REPOSITORY}/labels`, {
      method: 'POST',
      body: JSON.stringify({ name: LABEL, color: 'B60205', description: 'Erro de produção detectado pelo monitor automático' }),
    })
  }
}

// ─── Domínios públicos ───────────────────────────────────────────────────────
// /api/cron/monitor-prod roda DENTRO do site, então não enxerga "o domínio não
// chega no site". Aqui o runner testa de fora cada IP publicado no DNS, um por
// um: com dois registros A, um IP morto fica escondido atrás do outro, e com um
// só o domínio some (foi o que derrubou o endereço sem www em 2026-11-14, #286).
// Qualquer resposta HTTP conta como ok — o que se mede é conexão + TLS válido.

function testarIp(host, ip, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const req = https.request(
      { host: ip, servername: host, method: 'HEAD', path: '/', headers: { Host: host }, timeout: timeoutMs },
      (res) => { res.resume(); resolve(null) },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve(e.code ?? e.message))
    req.end()
  })
}

async function verificarDominios() {
  const agora = new Date().toISOString()
  const achados = []
  for (const host of MONITOR_DOMINIOS.split(',').map((s) => s.trim()).filter(Boolean)) {
    let ips = []
    const erros = []
    try { ips = await resolve4(host) } catch (e) { erros.push(`DNS: ${e.code ?? e.message}`) }
    for (const ip of ips) {
      // Segunda tentativa antes de acusar: evita issue por oscilação de rede do runner.
      const erro = (await testarIp(host, ip)) && (await testarIp(host, ip))
      if (erro) erros.push(`${ip}: ${erro}`)
    }
    if (!erros.length) continue
    const parcial = ips.length > erros.length
    achados.push({
      fp: `dominio-${host.replace(/\W/g, '-')}`,
      fonte: 'web',
      severidade: 'alta',
      titulo: parcial ? `Domínio ${host}: ${erros.length} de ${ips.length} IPs não respondem` : `Domínio ${host} não responde`,
      detalhe: erros.join('\n'),
      contexto: { dominio: host, ips_no_dns: ips.join(', ') || '—' },
      ocorrencias: 1,
      primeira: agora,
      ultima: agora,
      onde_investigar: [
        `Confirmar de outra rede: \`curl -I --resolve ${host}:443:<ip> https://${host}/\`.`,
        'IPs que o Vercel recomenda hoje: `GET /v6/domains/<domínio>/config` (campo `recommendedIPv4`) ou Project → Domains.',
        'A zona DNS fica no Registro.br (sem API): painel → administrar o domínio → Configurar zona DNS.',
      ],
    })
  }
  return achados
}

// ─── Execução ────────────────────────────────────────────────────────────────

const achados = await verificarDominios()
let falhas = []
let erroColeta = null

// Se o site estiver fora, a coleta falha — mas o achado de domínio acima ainda
// precisa virar issue; o job só é marcado como falho depois disso.
// Janela vazia (outra execução já rodou nesta hora): só os domínios são testados;
// o endpoint recusa desde >= ate.
if (desde < ate) {
  try {
    const url = `${MONITOR_URL}/api/cron/monitor-prod?desde=${desde.toISOString()}&ate=${ate.toISOString()}`
    const res = await fetch(url, { headers: { Authorization: `Bearer ${MONITOR_SECRET}` } })
    if (!res.ok) throw new Error(`monitor-prod respondeu ${res.status}`)
    const dados = await res.json()
    achados.push(...(dados.achados ?? []))
    falhas = dados.falhas ?? []
  } catch (e) {
    erroColeta = e.message
  }
}

function encerrar() {
  if (erroColeta) fail(erroColeta)
  process.exit(0)
}

const horasJanela = (ate.getTime() - desde.getTime()) / 3600_000
console.log(`Janela ${desde.toISOString()} → ${ate.toISOString()} (${horasJanela} h, ${janela.origem}): ${achados.length} achado(s)`)
for (const f of falhas) console.log(`::warning title=Fonte indisponível::${f}`)

if (DRY_RUN) {
  for (const a of achados) console.log(`- [${a.severidade}] ${a.titulo} (${a.ocorrencias ?? a.total_absoluto ?? '?'})`)
  encerrar()
}
if (!achados.length) encerrar()

await garantirLabel()
const existentes = await issuesExistentes()
let novas = 0
const adiados = []

for (const a of achados) {
  const issue = existentes.get(a.fp)

  if (issue?.state === 'open') {
    const anterior = Number(TOTAL_RE.exec(issue.body ?? '')?.[1] ?? 0)
    const total = a.total_absoluto ?? anterior + (a.ocorrencias ?? 1)
    const body = STATS_RE.test(issue.body ?? '')
      ? issue.body.replace(STATS_RE, blocoStats(a, total))
      : `${issue.body}\n\n${blocoStats(a, total)}`
    await gh(`/repos/${GITHUB_REPOSITORY}/issues/${issue.number}`, { method: 'PATCH', body: JSON.stringify({ body }) })
    console.log(`atualizada #${issue.number}: ${a.titulo} (total ${total})`)
    continue
  }

  const regressao = issue?.state === 'closed' && new Date(a.ultima) > new Date(issue.closed_at)
  if (issue && !regressao) continue // erro antigo de antes do fechamento

  if (novas >= MAX_NOVAS_POR_EXECUCAO) { adiados.push(a.titulo); continue }
  const r = await gh(`/repos/${GITHUB_REPOSITORY}/issues`, {
    method: 'POST',
    body: JSON.stringify({
      title: `${regressao ? '[regressão] ' : ''}${a.titulo}`,
      body: corpo(a, regressao ? issue.number : null),
      labels: ['bug', LABEL, LABEL_PRIORIDADE[a.severidade], ...(LABELS_FONTE[a.fonte] ?? [])],
    }),
  })
  novas++
  console.log(`nova #${r?.body?.number}: ${a.titulo}`)
}

if (adiados.length) {
  console.log(`::warning title=Limite de issues::${adiados.length} achado(s) ficaram para a próxima execução`)
}
encerrar()
