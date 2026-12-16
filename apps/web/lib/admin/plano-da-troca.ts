/**
 * O plano (`planos.tipo_empresa`) serve a este tipo de empresa? ALL serve a todos,
 * NULL é plano de MEI antigo e a EPP usa os planos de ME. É a regra do checkout.
 */
export function planoAtende(tipoDoPlano: string | null, tipoDaEmpresa: string): boolean {
  const tipo = tipoDoPlano ?? 'MEI'
  return tipo === 'ALL' || tipo === tipoDaEmpresa || (tipo === 'ME' && tipoDaEmpresa === 'EPP')
}

/** Os planos grátis têm "Trial" no nome ("Trial MEI", "Trial ME"…). */
export const planoGratis = (nome: string): boolean => /\btrial\b/i.test(nome)
