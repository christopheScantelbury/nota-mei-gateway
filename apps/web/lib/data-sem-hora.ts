/**
 * Datas sem hora do banco ("AAAA-MM-DD"). `new Date()` as lê como meia-noite
 * UTC, que em Brasília ainda é o dia anterior: aqui não há conversão de fuso.
 */
export function formatarData(data: string): string {
  const [ano, mes, dia] = data.slice(0, 10).split('-')
  return `${dia}/${mes}/${ano}`
}

/** Dias de calendário entre hoje, em Brasília, e a data. Negativo: já passou. */
export function diasAte(data: string, agora: Date = new Date()): number {
  const hoje = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(agora)
  return (Date.parse(data.slice(0, 10)) - Date.parse(hoje)) / 86400_000
}
