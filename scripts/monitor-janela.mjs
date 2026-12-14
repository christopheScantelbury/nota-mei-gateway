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
//   HORAS_MIN a HORAS_MAX. Vazio ou só espaços = automático.
//
// Módulo sem efeitos colaterais, para ser testado isolado
// (scripts/monitor-janela.test.mjs).

export const HORA_MS = 3600_000
export const TETO_HORAS = 48
// HORAS manual: de 1 h a 7 dias (o endpoint recusa janelas maiores que 7 dias).
export const HORAS_MIN = 1
export const HORAS_MAX = 168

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
 * @returns {{ desde: Date, ate: Date, origem: 'manual'|'ultima-execucao'|'sem-execucao-anterior', aviso?: string }}
 */
export function calcularJanela({ agora, horasManual, ultimaExecucao }) {
  const ate = horaCheia(agora)

  const texto = horasManual == null ? '' : String(horasManual).trim()
  if (texto !== '') {
    // Só número decimal simples: Number() aceitaria 0x10 (16) e 1e12 (RangeError adiante).
    if (!/^\d+([.,]\d+)?$/.test(texto)) {
      throw new Error(`HORAS inválido ("${texto.slice(0, 20)}"): use um número de ${HORAS_MIN} a ${HORAS_MAX}, como 24 ou 1,5.`)
    }
    const horas = Number(texto.replace(',', '.'))
    if (horas < HORAS_MIN || horas > HORAS_MAX) {
      throw new Error(`HORAS fora do intervalo (${texto}): use de ${HORAS_MIN} a ${HORAS_MAX} (o monitor aceita no máximo 7 dias).`)
    }
    return { desde: new Date(ate.getTime() - horas * HORA_MS), ate, origem: 'manual' }
  }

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
 * Início da última execução automática bem-sucedida do monitor, sem contar a atual.
 * @param {(path: string) => Promise<{status: number, body: any}|null>} gh
 * @returns {Promise<string|null>} ISO de run_started_at, ou null se não houver
 */
export async function ultimaExecucaoOk(gh, repo, runIdAtual) {
  const r = await gh(`/repos/${repo}/actions/workflows/monitor-prod.yml/runs?status=success&per_page=50`)
  if (r?.status !== 200) throw new Error(`lista de execuções respondeu ${r?.status ?? 'vazio'}`)
  const run = (r.body?.workflow_runs ?? []).find(
    (x) => String(x.id) !== String(runIdAtual ?? '') && x.display_title === TITULO_AUTOMATICO,
  )
  return run ? (run.run_started_at ?? run.created_at ?? null) : null
}
