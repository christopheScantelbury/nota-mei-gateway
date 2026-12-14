// Janela de coleta do monitor de produção (#316).
//
// O GitHub não garante o horário do `schedule`: em fila cheia ele atrasa ou
// descarta execuções (já vimos intervalos de 9 a 15 h). Com uma janela fixa de
// 1 h, tudo o que acontecia nas horas puladas nunca virava issue. Agora a janela
// começa onde a última execução automática bem-sucedida terminou:
//
//   [hora cheia da última execução, hora cheia atual)
//
// - Teto de TETO_HORAS: depois de muito tempo parado, varre só as últimas 48 h
//   e avisa no log.
// - Sem execução anterior (ou sem como ler): 1 h, como antes.
// - HORAS explícito (workflow_dispatch) manda na janela, como antes, de
//   HORAS_MIN a HORAS_MAX (inteiro). Vazio ou só espaços = automático.
//
// Módulo sem efeitos colaterais, para ser testado isolado
// (scripts/monitor-janela.test.mjs).

export const HORA_MS = 3600_000
export const TETO_HORAS = 48
// HORAS manual: inteiro de 1 h a 7 dias (o endpoint recusa janelas maiores que 7 dias).
export const HORAS_MIN = 1
export const HORAS_MAX = 168
// Busca da última execução automática: páginas de 100, no máximo 5. Passou
// disso sem achar = falha (exit 1), não "sem histórico".
export const RUNS_POR_PAGINA = 100
export const RUNS_MAX_PAGINAS = 5

// Título (run-name) das execuções que avançam a janela. As execuções de dry run
// e as de janela manual recebem outro título no workflow e ficam de fora: um dry
// run não abre issue, e uma janela manual curta deixaria um buraco para trás.
export const TITULO_AUTOMATICO = 'Monitor de produção'

export function horaCheia(data) {
  const d = new Date(data)
  d.setUTCMinutes(0, 0, 0)
  return d
}

/**
 * @param {object} p
 * @param {Date} p.agora
 * @param {string|number|null|undefined} [p.horasManual] HORAS do workflow_dispatch; vazio = automático
 * @param {string|Date|null|undefined} [p.ultimaExecucao] início da última execução automática bem-sucedida
 * @param {boolean} [p.falhaApi] a lista de execuções não pôde ser lida (fallback de 1 h)
 * @returns {{ desde: Date, ate: Date, origem: 'manual'|'ultima-execucao'|'sem-execucao-anterior'|'falha-api', cortada?: true, aviso?: string }}
 */
export function calcularJanela({ agora, horasManual, ultimaExecucao, falhaApi = false }) {
  const ate = horaCheia(agora)

  const texto = horasManual == null ? '' : String(horasManual).trim()
  if (texto !== '') {
    // Só dígitos: Number() aceitaria 0x10 (16) e 1e12 (RangeError adiante). O log
    // é público, então a mensagem não repete o valor digitado.
    const horas = /^\d{1,3}$/.test(texto) ? Number(texto) : NaN
    if (!(horas >= HORAS_MIN && horas <= HORAS_MAX)) {
      throw new Error(`HORAS inválido (esperado inteiro ${HORAS_MIN}–${HORAS_MAX})`)
    }
    return { desde: new Date(ate.getTime() - horas * HORA_MS), ate, origem: 'manual' }
  }

  if (falhaApi) return { desde: new Date(ate.getTime() - HORA_MS), ate, origem: 'falha-api' }
  if (!ultimaExecucao) {
    return { desde: new Date(ate.getTime() - HORA_MS), ate, origem: 'sem-execucao-anterior' }
  }

  // A execução anterior usou como `ate` a hora cheia do momento em que rodou;
  // a hora cheia do início dela é igual ou anterior a isso, então não sobra buraco.
  let desde = horaCheia(ultimaExecucao)
  if (Number.isNaN(desde.getTime())) {
    return { desde: new Date(ate.getTime() - HORA_MS), ate, origem: 'sem-execucao-anterior' }
  }
  if (desde > ate) desde = ate // relógio adiantado: trata como janela vazia

  const horas = (ate.getTime() - desde.getTime()) / HORA_MS
  if (horas > TETO_HORAS) {
    return {
      desde: new Date(ate.getTime() - TETO_HORAS * HORA_MS),
      ate,
      origem: 'ultima-execucao',
      cortada: true,
      aviso: `A última execução bem-sucedida foi há ${horas} h; a janela foi cortada em ${TETO_HORAS} h (o período anterior não foi varrido).`,
    }
  }
  return { desde, ate, origem: 'ultima-execucao' }
}

/**
 * Cobertura de uma issue: lista de trechos [a, b) cujas ocorrências já estão no
 * total, gravada no bloco de stats como `<!-- contado=[a,b);[c,d) -->`.
 *
 * Uma janela [desde, ate) soma só o que fica fora da cobertura e entra nela
 * como trecho (unido aos adjacentes ou sobrepostos). Assim:
 * - reler uma janela (execução vermelha, manual sobre período já contado) não
 *   soma de novo;
 * - uma janela manual curta, o fallback de 1 h ('falha-api'), a primeira
 *   automática sem histórico ('sem-execucao-anterior') e a janela cortada em
 *   48 h viram trechos separados: o buraco antes delas continua "não contado",
 *   e uma releitura que o cubra soma o que houver nele.
 *
 * Ligar (`liga`): o buraco entre o fim do último trecho (F) e `desde` (D) entra
 * na cobertura sem somar nada só quando a lista de execuções PROVA que ele foi
 * lido sem este erro (ele ficou quieto): ver coberturaContinua. Só a janela
 * automática 'ultima-execucao' não cortada pode ligar; as outras nunca ligam.
 *
 * Tamanho da lista: nenhuma janela futura começa antes de `ate − HORAS_MAX`
 * (a manual vai até HORAS_MAX h para trás; a automática, até TETO_HORAS). Por
 * isso os trechos que terminam antes disso são descartados: não mudam nenhuma
 * soma futura. Como todas as bordas são horas cheias, cada trecho e cada buraco
 * têm pelo menos 1 h, e em HORAS_MAX h cabem no máximo HORAS_MAX / 2 trechos
 * separados. MAX_TRECHOS é esse máximo, então o limite nunca é atingido (no pior
 * caso, ~4,5 KB no corpo da issue). Se fosse, os dois mais antigos seriam unidos,
 * o que só poderia contar a menos.
 *
 * Compatibilidade: a marca antiga `contado-desde`/`contado-ate` vira um trecho
 * só (sem contado-desde, tudo antes de contado-ate conta como coberto). Issue
 * sem marca (criada pela versão anterior): tudo antes do `desde` da primeira
 * janela que a tocar conta como já contado. A versão anterior somava cada janela
 * que lia, e o que ela não leu já se perdeu; assim o total pode ficar a menos
 * nessa issue, nunca a mais.
 */
export const MAX_TRECHOS = HORAS_MAX / 2
const ISO = '[\\dT:.Z-]+'
const COBERTURA_RE = new RegExp(`<!-- contado=((?:\\[${ISO},${ISO}\\);?)+) -->`)
const TRECHO_RE = new RegExp(`\\[(${ISO}),(${ISO})\\)`, 'g')
const LEGADO_DESDE_RE = /<!-- contado-desde=([\dT:.Z-]+) -->/
const LEGADO_ATE_RE = /<!-- contado-ate=([\dT:.Z-]+) -->/

/** Ordena e une trechos adjacentes ou sobrepostos (devolve cópias). */
export function unirTrechos(trechos) {
  const ordenados = trechos.filter(([a, b]) => a < b).sort((x, y) => x[0] - y[0])
  const saida = []
  for (const [a, b] of ordenados) {
    const ultimo = saida.at(-1)
    if (ultimo && a <= ultimo[1]) {
      if (b > ultimo[1]) ultimo[1] = b
    } else {
      saida.push([a, b])
    }
  }
  return saida
}

/** @returns {[Date, Date][]|null} null = issue sem marca nenhuma */
export function lerCobertura(corpo = '') {
  const m = COBERTURA_RE.exec(corpo)
  if (m) return unirTrechos([...m[1].matchAll(TRECHO_RE)].map(([, a, b]) => [new Date(a), new Date(b)]))
  const ate = LEGADO_ATE_RE.exec(corpo)?.[1]
  if (!ate) return null
  const desde = LEGADO_DESDE_RE.exec(corpo)?.[1]
  return [[desde ? new Date(desde) : new Date(0), new Date(ate)]]
}

export function marcadorCobertura(trechos) {
  return `<!-- contado=${trechos.map(([a, b]) => `[${a.toISOString()},${b.toISOString()})`).join(';')} -->`
}

/**
 * @param {object} p
 * @param {Date} p.desde
 * @param {Date} p.ate
 * @param {[Date, Date][]|null} [p.cobertos] cobertura atual (lerCobertura)
 * @param {boolean} [p.liga] buraco até `desde` provado lido (coberturaContinua)
 * @returns {{ aSomar: [Date, Date][], cobertos: [Date, Date][] }}
 */
export function planejarContagem({ desde, ate, cobertos = null, liga = false }) {
  // Sem marca: tudo antes de `desde` já está no total (ver Compatibilidade).
  const base = cobertos?.length ? unirTrechos(cobertos.map(([a, b]) => [a, b])) : [[new Date(0), desde]]
  if (liga && desde > base.at(-1)[1]) base.at(-1)[1] = desde

  // Janela menos a cobertura.
  const aSomar = []
  let cursor = desde
  for (const [a, b] of base) {
    if (cursor >= ate || a >= ate) break
    if (b <= cursor) continue
    if (a > cursor) aSomar.push([cursor, a])
    cursor = b
  }
  if (cursor < ate) aSomar.push([cursor, ate])

  // Trechos fora do alcance de qualquer janela futura saem da lista.
  const alcance = ate.getTime() - HORAS_MAX * HORA_MS
  let novos = unirTrechos([...base, [desde, ate]]).filter(([, b]) => b.getTime() > alcance)
  while (novos.length > MAX_TRECHOS) novos = [[novos[0][0], novos[1][1]], ...novos.slice(2)]
  return { aSomar, cobertos: novos }
}

/**
 * O buraco [F, D) foi lido por execuções automáticas verdes?
 *
 * Cada automática verde em hi leu [h(i-1), hi), em que h(i-1) é a hora cheia da
 * automática verde anterior, desde que hi − h(i-1) ≤ TETO_HORAS (acima disso a
 * janela foi cortada e o começo não foi lido). Então [F, D) está provado lido
 * quando há horas h0 ≤ F < h1 < … < hn = D, todas de automáticas verdes
 * consecutivas, com cada salto ≤ TETO_HORAS. Sem isso (falta uma execução em
 * h0 ≤ F, há um salto maior ou a lista não chega até F), não liga.
 *
 * @param {Date[]} horas horas cheias das automáticas verdes (qualquer ordem)
 * @param {Date} F fim do último trecho da cobertura
 * @param {Date} D `desde` da janela atual
 */
export function coberturaContinua(horas, F, D) {
  if (!(F < D)) return true // nada entre os dois
  const ts = [...new Set(horas.map((x) => x.getTime()).filter(Number.isFinite))].sort((a, b) => b - a)
  let i = ts.indexOf(D.getTime())
  if (i < 0) return false
  for (; i + 1 < ts.length; i++) {
    if (ts[i] - ts[i + 1] > TETO_HORAS * HORA_MS) return false
    if (ts[i + 1] <= F.getTime()) return true
  }
  return false
}

/**
 * Lista paginada das execuções automáticas verdes do monitor, sem a atual, lida
 * sob demanda (mais recentes primeiro) e compartilhada entre as issues.
 * @param {(path: string) => Promise<{status: number, body: any}|null>} gh
 */
export function execucoesAutomaticas(gh, repo, runIdAtual, { porPagina = RUNS_POR_PAGINA, maxPaginas = RUNS_MAX_PAGINAS } = {}) {
  const inicios = [] // run_started_at, na ordem da API
  let pagina = 0
  let fim = false
  async function proxima() {
    const r = await gh(`/repos/${repo}/actions/workflows/monitor-prod.yml/runs?status=success&per_page=${porPagina}&page=${pagina + 1}`)
    if (r?.status !== 200) throw new Error(`lista de execuções respondeu ${r?.status ?? 'vazio'}`)
    pagina++
    const lista = r.body?.workflow_runs ?? []
    for (const x of lista) {
      if (String(x.id) !== String(runIdAtual ?? '') && x.display_title === TITULO_AUTOMATICO) inicios.push(x.run_started_at ?? x.created_at ?? null)
    }
    if (lista.length < porPagina) fim = true
  }
  const horas = () => inicios.filter(Boolean).map(horaCheia)
  return {
    /** @returns {Promise<string|null>} início da última automática verde, ou null se nunca houve */
    async ultima() {
      while (!inicios.length) {
        if (fim) return null
        // Muitas execuções manuais/dry run seguidas: não dá para saber onde parou.
        if (pagina >= maxPaginas) throw new Error(`nenhuma execução automática verde nas últimas ${porPagina * maxPaginas} execuções bem-sucedidas`)
        await proxima()
      }
      return inicios[0]
    },
    /** coberturaContinua com a lista; pagina até F se preciso. Erro ou limite de páginas = não liga. */
    async continua(F, D) {
      try {
        while (!fim && pagina < maxPaginas && !horas().some((x) => x <= F)) await proxima()
      } catch {
        return false
      }
      return coberturaContinua(horas(), F, D)
    },
  }
}

/**
 * Início da última execução automática bem-sucedida do monitor, sem contar a atual.
 * @returns {Promise<string|null>} ISO de run_started_at, ou null se não houver
 */
export async function ultimaExecucaoOk(gh, repo, runIdAtual, opcoes) {
  return execucoesAutomaticas(gh, repo, runIdAtual, opcoes).ultima()
}
