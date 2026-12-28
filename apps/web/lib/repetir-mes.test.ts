import { describe, expect, it } from 'vitest'
import {
  chaveDeRepeticao, citaMes, destinosPermitidos, mesAnterior, mesCorrente, mesPorExtenso, montarLinhas,
  problemaNaLinha, trocarMes, type NotaNoDestino, type NotaOrigem,
} from './repetir-mes'

// Dados fictícios.
const origem = (id: string, doc: string, valor: number, descricao = 'Suporte mensal'): NotaOrigem => ({
  id, tomador_doc: doc, tomador_nome: `Cliente ${doc}`, valor_servico: valor,
  dados_emissao: {
    servico: { codigo_nbs: '010701', discriminacao: descricao, valor },
    tomador: { documento: doc, razao_social: `Cliente ${doc}`, email: 'a@exemplo.com' },
  },
})
const destino = (id: string, doc: string, valor: number, status: NotaNoDestino['status'] = 'AUTORIZADA'): NotaNoDestino =>
  ({ id, status, tomador_doc: doc, valor_servico: valor, erro_codigo: null })

describe('meses', () => {
  it('vira o ano', () => {
    expect(mesAnterior('2027-01')).toBe('2026-12')
    expect(mesPorExtenso('2027-01')).toBe('janeiro de 2027')
  })

  it('usa o horário de Brasília, não o do servidor', () => {
    // 01/01 às 01h em UTC ainda é 31/12 no Brasil
    expect(mesCorrente(new Date('2027-01-01T01:00:00Z'))).toBe('2026-12')
    expect(destinosPermitidos(new Date('2027-01-04T12:00:00Z'))).toEqual(['2027-01', '2026-12'])
  })
})

describe('trocarMes', () => {
  const t = (s: string) => trocarMes(s, '2026-12', '2027-01')

  it.each([
    ['Suporte de dezembro/2026', 'Suporte de janeiro/2027'],
    ['Suporte de Dezembro de 2026.', 'Suporte de Janeiro de 2027.'],
    ['SUPORTE DEZEMBRO/26', 'SUPORTE JANEIRO/27'],
    ['Contrato ref. 12/2026', 'Contrato ref. 01/2027'],
    ['Mensalidade de dezembro', 'Mensalidade de janeiro'],
    ['Pacote dezembro de 20 horas', 'Pacote janeiro de 20 horas'],
    ['Serviços de dezembro de consultoria', 'Serviços de janeiro de consultoria'],
  ])('%s', (antes, depois) => expect(t(antes)).toBe(depois))

  it.each([
    'Manutenção mensal', 'Contrato assinado em 05/12/2026', 'Contrato de dezembro de 2024',
    'Período de 01/12/2026 a 31/12/2026', 'Processo 112/2026', 'Contrato 12/20265',
  ])('não mexe em: %s', s => expect(t(s)).toBe(s))

  it('março com e sem cedilha', () => {
    expect(trocarMes('Aula de março', '2026-03', '2026-04')).toBe('Aula de abril')
    expect(trocarMes('AULA MARCO/2026', '2026-03', '2026-04')).toBe('AULA ABRIL/2026')
  })

  it('avisa quando o mês antigo continua no texto', () => {
    expect(citaMes('Período de 01/12/2026 a 31/12/2026', '2026-12')).toBe(true)
    expect(citaMes(t('Suporte de dezembro/2026'), '2026-12')).toBe(false)
    expect(citaMes('Processo 112/2026', '2026-12')).toBe(false)
  })
})

describe('montarLinhas', () => {
  const linhas = (o: NotaOrigem[], d: NotaNoDestino[] = []) => montarLinhas(o, d, '2026-12', '2027-01')

  it('cliente que já tem nota no mês novo não entra de novo', () => {
    const r = linhas([origem('a', '1', 100), origem('b', '2', 200)], [destino('x', '1', 999)])
    expect(r.map(l => l.situacao)).toEqual(['ja_emitida', 'pronta'])
    expect(r[0].existente?.id).toBe('x')
  })

  it('duas notas do mesmo cliente: a que já saiu é a de mesmo valor', () => {
    const r = linhas([origem('a', '1', 100), origem('b', '1', 300)], [destino('x', '1', 300)])
    expect(r.map(l => l.situacao)).toEqual(['pronta', 'ja_emitida'])
  })

  it('nota incerta conta como emitida; rejeitada e cancelada, não', () => {
    const r = linhas(
      [origem('a', '1', 1), origem('b', '2', 1), origem('c', '3', 1), origem('d', '4', 1)],
      [destino('w', '1', 1, 'ERRO_TEMPORARIO'), destino('x', '2', 1, 'PROCESSANDO'),
        destino('y', '3', 1, 'REJEITADA'), destino('z', '4', 1, 'CANCELADA')],
    )
    expect(r.map(l => l.situacao)).toEqual(['ja_emitida', 'ja_emitida', 'pronta', 'pronta'])
  })

  it('por horas e sem o pedido gravado vão para o formulário', () => {
    const antiga = { ...origem('b', '2', 5), dados_emissao: null }
    const r = linhas([origem('a', '1', 5, 'QUANTIDADE DE HORAS TRABALHADAS: 10 HORAS. VALOR DA HORA: R$ 0,50.'), antiga])
    expect(r.map(l => l.situacao)).toEqual(['por_horas', 'incompleta'])
    expect(r[1]).toMatchObject({ tomadorNome: 'Cliente 2', valor: '5.00' })
  })
})

describe('chaveDeRepeticao', () => {
  const k = (n: number) => `repetir:a:2027-01:${n}`

  it('é sempre a mesma enquanto a nota não foi recusada', () => {
    expect(chaveDeRepeticao('a', '2027-01', [])).toBe(k(1))
    expect(chaveDeRepeticao('a', '2027-01', [{ idempotency_key: k(1), status: 'PROCESSANDO' }])).toBe(k(1))
    expect(chaveDeRepeticao('a', '2027-01', [{ idempotency_key: k(1), status: 'ERRO_TEMPORARIO' }])).toBe(k(1))
  })

  it('muda só depois de rejeitada ou cancelada', () => {
    const recusada = { idempotency_key: k(1), status: 'REJEITADA' as const }
    expect(chaveDeRepeticao('a', '2027-01', [recusada])).toBe(k(2))
    expect(chaveDeRepeticao('a', '2027-01', [recusada, { idempotency_key: k(2), status: 'AUTORIZADA' }])).toBe(k(2))
  })
})

it('problemaNaLinha', () => {
  expect(problemaNaLinha('10.50', 'ok')).toBeNull()
  expect(problemaNaLinha('1234567.89', 'ok')).toBeNull()
  for (const v of ['', '0', '-1', 'abc', '1.005', 'Infinity']) expect(problemaNaLinha(v, 'ok')).not.toBeNull()
  expect(problemaNaLinha('1', '  ')).toMatch(/vazia/)
  expect(problemaNaLinha('1', 'x'.repeat(2001))).toMatch(/2000/)
})
