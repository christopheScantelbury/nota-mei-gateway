import { describe, it, expect, beforeEach } from 'vitest'
import {
  LIMITE_DESCRICAO_DPS,
  interpretarHoras,
  removerTrechoHoras,
  AVISO_HORAS_NEGATIVAS,
  AVISO_HORAS_CASAS,
  AVISO_HORAS_FORMATO,
  AVISO_HORAS_CARACTERES,
  ERRO_HORAS_INCOMPLETAS,
  parseHorasCentesimos,
  parseValorCentavos,
  calcularCentavos,
  validarHoras,
  formatarCentavos,
  formatarHoras,
  centavosParaValorUS,
  montarTrechoHoras,
  aplicarTrechoHoras,
  atualizarDescricaoHoras,
  chaveTomador,
  lerValorHoraTomador,
  salvarValorHoraTomador,
  limparValoresHora,
  CHAVE_STORAGE_VALOR_HORA,
  MAX_TOMADORES_VALOR_HORA,
  VALIDADE_VALOR_HORA_MS,
} from './horas'
import { createHash } from 'node:crypto'

describe('parseHorasCentesimos — vírgula decimal e até 2 casas', () => {
  it('aceita vírgula e ponto como separador', () => {
    expect(parseHorasCentesimos('37,5')).toBe(3750)
    expect(parseHorasCentesimos('37.5')).toBe(3750)
    expect(parseHorasCentesimos('7,25')).toBe(725)
    expect(parseHorasCentesimos('40')).toBe(4000)
    expect(parseHorasCentesimos(' 0,01 ')).toBe(1)
  })

  it('recusa mais de 2 casas, vazio e texto', () => {
    expect(parseHorasCentesimos('1,255')).toBeNull()
    expect(parseHorasCentesimos('')).toBeNull()
    expect(parseHorasCentesimos('abc')).toBeNull()
    expect(parseHorasCentesimos('-3')).toBeNull()
  })
})

describe('interpretarHoras — o texto inteiro decide (digitar = colar)', () => {
  it('ponto decimal do celular e vírgula', () => {
    expect(interpretarHoras('37.5')).toEqual({ centesimos: 3750 })
    expect(interpretarHoras('1,5')).toEqual({ centesimos: 150 })
    expect(interpretarHoras('1.00')).toEqual({ centesimos: 100 })
  })

  it('ponto de milhar: "1.000" é mil horas', () => {
    expect(interpretarHoras('1.000')).toEqual({ centesimos: 100000 })
    expect(interpretarHoras('1.000,5')).toEqual({ centesimos: 100050 })
    expect(interpretarHoras('12.345')).toEqual({ centesimos: 1234500 })
  })

  it('estados de digitação ficam incompletos, sem aviso e sem valor', () => {
    for (const t of ['1.', '1,', '-', '1.000,', '1.000.']) {
      expect(interpretarHoras(t)).toEqual({ centesimos: null, incompleto: true })
    }
  })

  it('negativo, mais de 2 casas, várias vírgulas e letras: aviso e nenhum valor', () => {
    expect(interpretarHoras('-5')).toEqual({ centesimos: null, aviso: AVISO_HORAS_NEGATIVAS })
    expect(interpretarHoras('-100')).toEqual({ centesimos: null, aviso: AVISO_HORAS_NEGATIVAS })
    expect(interpretarHoras('1,555')).toEqual({ centesimos: null, aviso: AVISO_HORAS_CASAS })
    expect(interpretarHoras('1,2,3')).toEqual({ centesimos: null, aviso: AVISO_HORAS_FORMATO })
    expect(interpretarHoras('1,2,')).toEqual({ centesimos: null, aviso: AVISO_HORAS_FORMATO })
    expect(interpretarHoras('10h')).toEqual({ centesimos: null, aviso: AVISO_HORAS_CARACTERES })
  })

  it('validarHoras acusa o incompleto só como incompleto', () => {
    const r = validarHoras('1.', '120.00')
    expect(r.totalCentavos).toBeNull()
    expect(r.horasIncompletas).toBe(true)
    expect(r.erros.horas).toBe(ERRO_HORAS_INCOMPLETAS)
  })
})

describe('removerTrechoHoras', () => {
  const T = 'QUANTIDADE DE HORAS TRABALHADAS: 10 HORAS. VALOR DA HORA: R$ 130,00. COMPETÊNCIA: 12/2026.'
  it('tira o trecho intacto e a quebra de linha; trecho editado fica', () => {
    expect(removerTrechoHoras(`${T}\nSuporte`, T)).toBe('Suporte')
    expect(removerTrechoHoras(T, T)).toBe('')
    const editada = `${T.replace('10 HORAS', '10 HORAS (ajuste)')}\nSuporte`
    expect(removerTrechoHoras(editada, T)).toBe(editada)
    expect(removerTrechoHoras('Suporte', null)).toBe('Suporte')
  })
})

describe('parseValorCentavos', () => {
  it('lê o formato do MoneyInput e o formato BR', () => {
    expect(parseValorCentavos('120.00')).toBe(12000)
    expect(parseValorCentavos('120,5')).toBe(12050)
    expect(parseValorCentavos('1.234,56')).toBe(123456)
    expect(parseValorCentavos('')).toBeNull()
  })
})

describe('calcularCentavos — horas × valor arredondado a 2 casas', () => {
  it('caso da issue: 37,5 h × R$ 120,00 = R$ 4.500,00', () => {
    expect(calcularCentavos(3750, 12000)).toBe(450000)
  })

  it('arredonda meio centavo para cima', () => {
    // 0,25 h × R$ 0,10 = R$ 0,025 → R$ 0,03
    expect(calcularCentavos(25, 10)).toBe(3)
    // 0,01 h × R$ 0,49 = R$ 0,0049 → R$ 0,00
    expect(calcularCentavos(1, 49)).toBe(0)
    // 33,33 h × R$ 97,77 = R$ 3.258,6741 → R$ 3.258,67
    expect(calcularCentavos(3333, 9777)).toBe(325867)
  })

  it('não sofre com ponto flutuante', () => {
    // 0,1 × 0,3 em float dá 0,030000000000000002
    expect(calcularCentavos(10, 30)).toBe(3)
    // 1,15 × 100 em float dá 114,99999999999999
    expect(calcularCentavos(115, 10000)).toBe(11500)
  })
})

describe('validarHoras', () => {
  it('calcula quando horas e valor são válidos', () => {
    const r = validarHoras('37,5', '120.00')
    expect(r.erros).toEqual({})
    expect(r.totalCentavos).toBe(450000)
  })

  it('não calcula com horas ≤ 0, valor ≤ 0 ou vazio, e aponta o campo', () => {
    expect(validarHoras('0', '120.00').erros.horas).toBeTruthy()
    expect(validarHoras('0', '120.00').totalCentavos).toBeNull()
    expect(validarHoras('10', '0.00').erros.valorHora).toBeTruthy()
    expect(validarHoras('', '').erros).toEqual({
      horas: 'Informe as horas trabalhadas',
      valorHora: 'Informe o valor da hora',
    })
    expect(validarHoras('1,555', '10').erros.horas).toMatch(/2 casas/)
  })

  it('total que arredonda para R$ 0,00 é erro (0,25 h × R$ 0,01)', () => {
    const r = validarHoras('0,25', '0.01')
    expect(r.totalCentavos).toBeNull()
    expect(r.erros.valorHora).toMatch(/R\$ 0,00/)
  })
})

describe('formatação', () => {
  it('formata valores e horas no padrão brasileiro', () => {
    expect(formatarCentavos(12000)).toBe('120,00')
    expect(formatarCentavos(123456789)).toBe('1.234.567,89')
    expect(formatarCentavos(5)).toBe('0,05')
    expect(formatarHoras(3750)).toBe('37,5')
    expect(formatarHoras(4000)).toBe('40')
    expect(formatarHoras(725)).toBe('7,25')
    expect(centavosParaValorUS(450000)).toBe('4500.00')
    expect(centavosParaValorUS(3)).toBe('0.03')
  })
})

describe('trecho padrão da descrição', () => {
  const trecho = montarTrechoHoras(3750, 12000, '2026-12')

  it('segue o texto da issue', () => {
    expect(trecho).toBe(
      'QUANTIDADE DE HORAS TRABALHADAS: 37,5 HORAS. VALOR DA HORA: R$ 120,00. COMPETÊNCIA: 12/2026.',
    )
  })

  it('descrição vazia recebe só o trecho', () => {
    expect(aplicarTrechoHoras('', trecho)).toBe(trecho)
  })

  it('acrescenta no início sem apagar o texto do usuário', () => {
    expect(aplicarTrechoHoras('Suporte mensal ao sistema', trecho)).toBe(`${trecho}\nSuporte mensal ao sistema`)
  })

  it('troca o trecho antigo quando horas, valor ou competência mudam', () => {
    const antes = aplicarTrechoHoras('Suporte mensal', trecho)
    const novo = montarTrechoHoras(4000, 120000, '2027-01')
    expect(novo).toContain('VALOR DA HORA: R$ 1.200,00. COMPETÊNCIA: 01/2027.')
    const depois = aplicarTrechoHoras(antes, novo)
    expect(depois).toBe(`${novo}\nSuporte mensal`)
    // de novo, a partir de um valor com milhar
    expect(aplicarTrechoHoras(depois, trecho)).toBe(`${trecho}\nSuporte mensal`)
  })

  it('o limite da DPS é o do xDescServ (2000)', () => {
    expect(LIMITE_DESCRICAO_DPS).toBe(2000)
  })
})

describe('trecho editado pelo usuário', () => {
  const t1 = montarTrechoHoras(3750, 12000, '2026-12')
  const t2 = montarTrechoHoras(4000, 12000, '2026-12')

  it('primeiro cálculo aplica o trecho no início', () => {
    expect(atualizarDescricaoHoras('Suporte', null, t1)).toEqual({ descricao: `${t1}\nSuporte`, editado: false })
  })

  it('troca o último trecho quando ele continua no texto', () => {
    expect(atualizarDescricaoHoras(`${t1}\nSuporte`, t1, t2)).toEqual({ descricao: `${t2}\nSuporte`, editado: false })
  })

  it('trecho editado: não acrescenta outro e não mexe no texto', () => {
    const editada = `${t1.replace('37,5', '38')}\nSuporte`
    expect(atualizarDescricaoHoras(editada, t1, t2)).toEqual({ descricao: editada, editado: true })
    const apagada = 'Só o texto livre'
    expect(atualizarDescricaoHoras(apagada, t1, t2)).toEqual({ descricao: apagada, editado: true })
  })

  it('reaplicar troca a primeira linha editada e mantém o texto livre', () => {
    const editada = `QUANTIDADE DE HORAS TRABALHADAS: 38 HORAS (ajustado). VALOR: 120\nSuporte\nObs.: final`
    expect(aplicarTrechoHoras(editada, t2)).toBe(`${t2}\nSuporte\nObs.: final`)
  })

  it('reaplicar com o trecho apagado acrescenta no início, sem apagar a primeira linha do usuário', () => {
    expect(aplicarTrechoHoras('Suporte\nObs.', t2)).toBe(`${t2}\nSuporte\nObs.`)
  })
})

describe('último valor da hora por tomador', () => {
  const EMP = '00000000-0000-4000-8000-000000000001'
  const OUTRA = '00000000-0000-4000-8000-000000000002'
  const DOC = '11.222.333/0001-81'
  const AGORA = Date.UTC(2026, 11, 13)

  beforeEach(() => window.localStorage.clear())

  it('a chave é o SHA-256 de empresaId:documento (só dígitos)', async () => {
    const esperado = createHash('sha256').update(`${EMP}:11222333000181`).digest('hex')
    expect(await chaveTomador(EMP, DOC)).toBe(esperado)
    expect(await chaveTomador('', DOC)).toBeNull()
    expect(await chaveTomador(EMP, '')).toBeNull()
  })

  it('pseudonimiza o documento (não aparece no storage) e separa por conta', async () => {
    await salvarValorHoraTomador(EMP, DOC, '120.00', window.localStorage, AGORA)
    const raw = window.localStorage.getItem(CHAVE_STORAGE_VALOR_HORA) ?? ''
    expect(raw).not.toContain('11222333000181')
    expect(raw).not.toContain('11.222.333')
    expect(await lerValorHoraTomador(EMP, '11222333000181', window.localStorage, AGORA)).toBe('120.00')
    expect(await lerValorHoraTomador(OUTRA, DOC, window.localStorage, AGORA)).toBeNull()
  })

  it('descarta entradas com mais de 180 dias', async () => {
    await salvarValorHoraTomador(EMP, DOC, '120.00', window.localStorage, AGORA)
    expect(await lerValorHoraTomador(EMP, DOC, window.localStorage, AGORA + VALIDADE_VALOR_HORA_MS)).toBe('120.00')
    expect(await lerValorHoraTomador(EMP, DOC, window.localStorage, AGORA + VALIDADE_VALOR_HORA_MS + 1)).toBeNull()
    // e some do storage na próxima gravação
    await salvarValorHoraTomador(EMP, '000.000.001-91', '90.00', window.localStorage, AGORA + VALIDADE_VALOR_HORA_MS + 1)
    const mapa = JSON.parse(window.localStorage.getItem(CHAVE_STORAGE_VALOR_HORA) ?? '{}')
    expect(Object.keys(mapa)).toHaveLength(1)
  })

  it('guarda no máximo 50 tomadores, descartando os mais antigos', async () => {
    for (let i = 0; i < MAX_TOMADORES_VALOR_HORA + 5; i++) {
      await salvarValorHoraTomador(EMP, String(10000000000 + i), `${i}.00`, window.localStorage, AGORA + i)
    }
    const mapa = JSON.parse(window.localStorage.getItem(CHAVE_STORAGE_VALOR_HORA) ?? '{}')
    expect(Object.keys(mapa)).toHaveLength(MAX_TOMADORES_VALOR_HORA)
    expect(await lerValorHoraTomador(EMP, '10000000000', window.localStorage, AGORA + 100)).toBeNull()
    expect(await lerValorHoraTomador(EMP, '10000000004', window.localStorage, AGORA + 100)).toBeNull()
    expect(await lerValorHoraTomador(EMP, '10000000005', window.localStorage, AGORA + 100)).toBe('5.00')
  })

  it('não quebra com storage corrompido e o logout apaga tudo', async () => {
    window.localStorage.setItem(CHAVE_STORAGE_VALOR_HORA, '{quebrado')
    expect(await lerValorHoraTomador(EMP, DOC)).toBeNull()
    await salvarValorHoraTomador(EMP, DOC, '99.90')
    expect(await lerValorHoraTomador(EMP, DOC)).toBe('99.90')
    limparValoresHora()
    expect(window.localStorage.getItem(CHAVE_STORAGE_VALOR_HORA)).toBeNull()
  })
})
