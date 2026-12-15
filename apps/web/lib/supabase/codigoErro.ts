/**
 * Código de um erro do banco para o log: SQLSTATE ("23505") ou código do
 * PostgREST ("PGRST116"). A mensagem fica de fora, porque pode citar a linha.
 */
export function codigoErro(erro: { code?: unknown }): string {
  return typeof erro.code === 'string' && /^(PGRST\d{3}|[0-9A-Z]{5})$/.test(erro.code) ? erro.code : 'SEM_CODIGO'
}
