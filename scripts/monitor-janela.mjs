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
 * @returns {{ desde: Date, ate: Date, origem: 'manual'|'ultima-execucao'|'sem-execucao-anterior'|'falha-api', aviso?: string }}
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
      aviso: `A última execução bem-sucedida foi há ${horas} h; a janela foi cortada em ${TETO_HORAS} h (o período anterior não foi varrido).`,
    }
  }
  return { desde, ate, origem: 'ultima-execucao' }
}

/**
 * Que trechos da janela ainda não entraram no total de uma issue.
 *
 * Cada issue guarda o intervalo já somado, [contadoDesde, contadoAte). Uma janela
 * [desde, ate) soma só o que fica fora dele, e o intervalo passa a cobrir os dois.
 * Assim reler uma janela (execução vermelha) não soma de novo, e uma janela
 * manual curta ou o fallback de 1 h não "pulam" o trecho entre a marca e o
 * início da janela: se a janela começa depois de contadoAte, sobraria um buraco
 * dentro do intervalo, então a issue não soma nem mexe na marca; a próxima
 * execução automática, que começa antes, conta o trecho inteiro.
 *
 * - Exceção, `contigua` (janela automática: 'ultima-execucao' ou
 *   'sem-execucao-anterior'): começar depois de contadoAte é o normal de um erro
 *   que ficou quieto e voltou. As janelas verdes anteriores leram o meio sem
 *   ele, então a janela soma inteira e a marca vai até `ate`.
 * - Sem marca (issue de antes desta versão): soma a janela inteira.
 * - Só contadoAte (sem contadoDesde): tudo antes de contadoAte já foi somado.
 *
 * @param {object} p
 * @param {Date} p.desde
 * @param {Date} p.ate
 * @param {Date|null} [p.contadoDesde]
 * @param {Date|null} [p.contadoAte]
 * @param {boolean} [p.contigua] janela automática, emendada nas execuções verdes anteriores
 * @returns {{ pular: true } | { pular: false, trechos: [Date, Date][], contadoDesde: Date|null, contadoAte: Date }}
 */
export function trechosNaoContados({ desde, ate, contadoDesde = null, contadoAte = null, contigua = false }) {
  if (!contadoAte) return { pular: false, trechos: desde < ate ? [[desde, ate]] : [], contadoDesde: desde, contadoAte: ate }
  // Janela automática: as execuções verdes são contíguas, então o trecho entre
  // contadoAte e desde já foi lido sem este erro (ele ficou quieto). Esse
  // trecho conta como somado (zero) e a janela inteira entra.
  if (contigua && desde > contadoAte) contadoAte = desde
  // Janela manual ou fallback separada do intervalo: somar deixaria um buraco no meio.
  if (desde > contadoAte || (contadoDesde && ate < contadoDesde)) return { pular: true }
  const trechos = []
  if (contadoDesde && desde < contadoDesde) trechos.push([desde, contadoDesde])
  if (contadoAte < ate) trechos.push([contadoAte, ate])
  return {
    pular: false,
    trechos,
    contadoDesde: contadoDesde && (desde < contadoDesde ? desde : contadoDesde),
    contadoAte: ate > contadoAte ? ate : contadoAte,
  }
}

/**
 * Início da última execução automática bem-sucedida do monitor, sem contar a atual.
 * @param {(path: string) => Promise<{status: number, body: any}|null>} gh
 * @returns {Promise<string|null>} ISO de run_started_at, ou null se não houver
 */
export async function ultimaExecucaoOk(gh, repo, runIdAtual, { porPagina = RUNS_POR_PAGINA, maxPaginas = RUNS_MAX_PAGINAS } = {}) {
  for (let pagina = 1; pagina <= maxPaginas; pagina++) {
    const r = await gh(`/repos/${repo}/actions/workflows/monitor-prod.yml/runs?status=success&per_page=${porPagina}&page=${pagina}`)
    if (r?.status !== 200) throw new Error(`lista de execuções respondeu ${r?.status ?? 'vazio'}`)
    const lista = r.body?.workflow_runs ?? []
    const run = lista.find((x) => String(x.id) !== String(runIdAtual ?? '') && x.display_title === TITULO_AUTOMATICO)
    if (run) return run.run_started_at ?? run.created_at ?? null
    if (lista.length < porPagina) return null // fim da lista: nunca houve execução automática verde
  }
  // Muitas execuções manuais/dry run seguidas: não dá para saber onde parou.
  throw new Error(`nenhuma execução automática verde nas últimas ${porPagina * maxPaginas} execuções bem-sucedidas`)
}
