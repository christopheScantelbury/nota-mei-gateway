import type { Attribution } from './attribution'

// Limites menores que os do /cadastro/me: aqui a origem vai no app_metadata do
// usuário, que viaja dentro do JWT da sessão em toda requisição.
const LIMITES: Record<keyof Attribution, number> = {
  gclid: 255,
  utm_source: 100,
  utm_medium: 100,
  utm_campaign: 100,
  utm_term: 100,
  utm_content: 100,
  landing_page: 100,
  referrer: 100,
}

/**
 * Limpa a origem recebida no cadastro de desenvolvedor. A entrada é pública:
 * só passam os campos conhecidos, em texto e cortados. Nunca lança, porque
 * origem ruim não pode impedir o cadastro. `null` quando não sobra nada.
 */
export function limparAtribuicao(entrada: unknown): Attribution | null {
  if (!entrada || typeof entrada !== 'object') return null

  const limpa: Attribution = {}
  for (const campo of Object.keys(LIMITES) as (keyof Attribution)[]) {
    let valor = (entrada as Record<string, unknown>)[campo]
    if (typeof valor !== 'string') continue
    // A query repete gclid e utm_*, que já têm campo próprio.
    if (campo === 'landing_page' || campo === 'referrer') valor = valor.split('?')[0]
    // Corta por caractere, não por unidade UTF-16, e remove o NUL, que o Postgres recusa.
    const texto = Array.from((valor as string).replace(/\u0000/g, '').trim()).slice(0, LIMITES[campo]).join('')
    if (texto) limpa[campo] = texto
  }
  return Object.keys(limpa).length > 0 ? limpa : null
}
