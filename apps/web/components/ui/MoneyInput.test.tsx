import { describe, it, expect, vi } from 'vitest'
import { useState } from 'react'
import { render, screen, act, cleanup, fireEvent, createEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import MoneyInput from './MoneyInput'

// Pai controlado, como nas telas: guarda o que o campo emite e devolve em `value`.
let valorDoPai = ''
let mudarPeloPai: (v: string) => void = () => {}
const emitidos = vi.fn()

function Tela({ inicial = '' }: { inicial?: string }) {
  const [valor, setValor] = useState(inicial)
  valorDoPai = valor
  mudarPeloPai = setValor
  return (
    <>
      <MoneyInput value={valor} onChange={v => { emitidos(v); setValor(v) }} aria-label="Valor" />
      <button type="button">fora</button>
    </>
  )
}

function montar(inicial = '') {
  emitidos.mockClear()
  render(<Tela inicial={inicial} />)
  return { user: userEvent.setup(), campo: screen.getByLabelText('Valor') as HTMLInputElement }
}

/** O número que a tela mostra, lido como uma pessoa leria (pt-BR). */
const numeroNaTela = (campo: HTMLInputElement) =>
  parseFloat(campo.value.replace(/\./g, '').replace(',', '.'))

const sair = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole('button', { name: 'fora' }))

describe('MoneyInput — colar (#313)', () => {
  it.each([
    // critérios da issue
    ['1.234,56', '1.234,56'],
    ['1234,56', '1.234,56'],
    ['1234.56', '1.234,56'],
    ['R$ 1.234,56', '1.234,56'],
    // variações do mesmo texto vindas de planilha, e-mail e site
    ['R$\u00a01.234,56', '1.234,56'],
    ['  R$1.234,56\r\n', '1.234,56'],
    ['\u200e1.234,56', '1.234,56'],
    ['1,234.56', '1.234,56'],
    // ponto com 3 dígitos é milhar; com 1 ou 2 é decimal
    ['1.234', '1.234,00'],
    ['1.234.567', '1.234.567,00'],
    ['1234.5', '1.234,50'],
    ['1234,5', '1.234,50'],
    ['1.5', '1,50'],
    ['0.50', '0,50'],
    ['1234', '1.234,00'],
    ['9.999.999.999,99', '9.999.999.999,99'],
  ])('%j em campo vazio vira %s', async (texto, esperado) => {
    const { user, campo } = montar()
    await user.click(campo)
    await user.paste(texto)
    // o pai já tem o número certo antes de sair do campo (ex.: Enter envia)
    expect(parseFloat(valorDoPai)).toBe(numeroNaTela(campo))
    await sair(user)
    expect(campo.value).toBe(esperado)
    expect(parseFloat(valorDoPai)).toBe(numeroNaTela(campo))
  })

  it.each([
    ['texto sem número', 'abc'],
    ['só o símbolo', 'R$'],
    ['vazio', '   '],
    ['negativo', '-1.234,56'],
    ['negativo com R$', 'R$ -1.234,56'],
    ['sinal antes do R$', '-R$ 1.234,56'],
    ['negativo com sinal Unicode', '\u22121.234,56'],
    ['negativo contábil', '(1.234,56)'],
    ['acima do limite', '10.000.000.000,00'],
    ['acima do limite sem separador', '123456789012'],
    ['mais de 2 casas', '1234,567'],
    ['ambíguo com vírgula', '1,234'],
    ['milhar que começa com zero', '0.500'],
    ['grupos de milhar errados', '1.23.456'],
    ['dois números', '100,00 200,00'],
    ['data', '13/12/2026'],
    ['número no meio de texto', 'total 1.234,56 em 2x'],
    ['notação científica', '1e5'],
  ])('%s (%j) mantém o valor anterior', async (_caso, texto) => {
    const { user, campo } = montar('500.00')
    await user.tripleClick(campo)
    await user.paste(texto)
    expect(campo.value).toBe('500,00')
    expect(valorDoPai).toBe('500.00')
    await sair(user)
    expect(campo.value).toBe('500,00')
    expect(valorDoPai).toBe('500.00')
  })

  it('campo vazio continua vazio quando o texto colado não é um valor', async () => {
    const { user, campo } = montar()
    await user.click(campo)
    await user.paste('-50,00')
    await sair(user)
    expect(campo.value).toBe('')
    expect(valorDoPai).toBe('')
  })

  it.each([
    ['tudo selecionado', 0, 6],
    ['cursor no fim', 6, 6],
    ['cursor no começo', 0, 0],
    ['parte selecionada', 0, 3],
  ])('valor completo em campo já preenchido substitui o anterior (%s)', async (_caso, de, ate) => {
    const { user, campo } = montar('500.00')
    await user.click(campo)
    campo.setSelectionRange(de, ate)
    await user.paste('R$ 1.234,56')
    await sair(user)
    expect(campo.value).toBe('1.234,56')
    expect(valorDoPai).toBe('1234.56')
  })

  // "R$" diz que o texto é um valor inteiro, mesmo sem milhar nem centavos
  describe.each([
    ['com espaço', 'R$ 1234'],
    ['sem espaço', 'R$1234'],
    ['minúsculo', 'r$ 1234'],
    ['espaço não separável', 'R$\u00a01234'],
  ])('"R$" e só dígitos (%s) substitui o campo todo', (_forma, texto) => {
    it.each([
      ['parte selecionada', '500.00', 0, 1],
      ['tudo selecionado', '500.00', 0, 6],
      ['cursor no meio', '500.00', 1, 1],
      ['campo vazio', '', 0, 0],
    ])('%s', async (_caso, inicial, de, ate) => {
      const { user, campo } = montar(inicial)
      await user.click(campo)
      campo.setSelectionRange(de, ate)
      await user.paste(texto)
      expect(campo.value).toBe('1234,00')
      expect(valorDoPai).toBe('1234.00')
      await sair(user)
      expect(campo.value).toBe('1.234,00')
      expect(valorDoPai).toBe('1234.00')
    })
  })

  it('"R$" com valor acima do limite mantém o anterior, também com parte selecionada', async () => {
    const { user, campo } = montar('500.00')
    await user.click(campo)
    campo.setSelectionRange(0, 1)
    await user.paste('R$ 12345678901')
    await sair(user)
    expect(campo.value).toBe('500,00')
    expect(valorDoPai).toBe('500.00')
  })

  it('só dígitos entram no lugar da parte selecionada, e o cursor fica depois deles', async () => {
    const { user, campo } = montar('1234.56')
    await user.click(campo)
    expect(campo.value).toBe('1234,56')
    campo.setSelectionRange(1, 3) // "23"
    await user.paste('99')
    expect(campo.value).toBe('1994,56')
    expect(campo.selectionStart).toBe(3)
    expect(campo.selectionEnd).toBe(3)
    await sair(user)
    expect(campo.value).toBe('1.994,56')
    expect(valorDoPai).toBe('1994.56')
  })

  it('centavos colados (",75") entram no lugar dos centavos selecionados', async () => {
    const { user, campo } = montar('1234.56')
    await user.click(campo)
    campo.setSelectionRange(4, 7)
    await user.paste(',75')
    await sair(user)
    expect(campo.value).toBe('1.234,75')
    expect(valorDoPai).toBe('1234.75')
  })

  it.each([
    ['dígitos depois dos centavos', 6, '99'],
    ['a soma passa do limite', 0, '99999999'],
  ])('trecho que não cabe no valor atual mantém o anterior (%s)', async (_caso, cursor, texto) => {
    const { user, campo } = montar('500.00')
    await user.click(campo)
    campo.setSelectionRange(cursor, cursor)
    await user.paste(texto)
    await sair(user)
    expect(campo.value).toBe('500,00')
    expect(valorDoPai).toBe('500.00')
  })

  it('colar pelo teclado do celular (chega como digitação de vários caracteres)', async () => {
    const { user, campo } = montar()
    await user.click(campo)
    const inserir = (texto: string) => {
      const depois = campo.value + texto
      fireEvent(campo, (() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(campo, depois)
        campo.setSelectionRange(depois.length, depois.length)
        return createEvent.input(campo, { data: texto, inputType: 'insertText' })
      })())
    }
    inserir('R$ 1.234,56')
    expect(campo.value).toBe('1234,56')
    expect(valorDoPai).toBe('1234.56')
    inserir('-9,99')
    expect(campo.value).toBe('1234,56')
    expect(valorDoPai).toBe('1234.56')
  })

  it('arrastar e soltar segue a mesma leitura', () => {
    const { campo } = montar('500.00')
    const soltar = (texto: string) => fireEvent.drop(campo, { dataTransfer: { getData: () => texto } })
    soltar('1.234,56')
    expect(campo.value).toBe('1.234,56')
    expect(valorDoPai).toBe('1234.56')
    soltar('-9,99')
    expect(campo.value).toBe('1.234,56')
    expect(valorDoPai).toBe('1234.56')
  })
})

describe('MoneyInput — digitar continua como antes', () => {
  it.each([
    // teclas, durante a digitação, depois de sair do campo
    ['1234,56', '1234,56', '1.234,56'],
    ['1234.56', '1234.56', '1.234,56'], // ponto é atalho para vírgula
    ['1234', '1234', '1.234,00'],
    ['1.5', '1.5', '1,50'],
    ['12,345', '12,34', '12,34'],
    ['a1b2-3', '123', '123,00'],
    ['1,2,3', '1,23', '1,23'],
    [',5', ',5', '0,50'],
  ])('%s', async (teclas, durante, depois) => {
    const { user, campo } = montar()
    await user.type(campo, teclas)
    expect(campo.value).toBe(durante)
    expect(valorDoPai).toBe(durante.replace(',', '.'))
    expect(resumo()).toBe(`Valor: R$ ${depois}`)
    await sair(user)
    expect(campo.value).toBe(depois)
    expect(parseFloat(valorDoPai)).toBe(numeroNaTela(campo))
  })

  it('corrigir e apagar um valor preenchido', async () => {
    const { user, campo } = montar('1234.56')
    await user.click(campo)
    await user.keyboard('{End}{Backspace}{Backspace}78')
    expect(campo.value).toBe('1234,78')
    await user.clear(campo)
    expect(campo.value).toBe('')
    expect(valorDoPai).toBe('')
    await sair(user)
    expect(campo.value).toBe('')
  })
})

describe('MoneyInput — valor que vem de fora (template, nota copiada, automação)', () => {
  it.each([
    ['999.9', '999,90'],
    ['150', '150,00'],
    ['1234.5', '1.234,50'],
    ['1234.56', '1.234,56'],
    ['1.234,5', '1.234,50'],
    ['', ''],
  ])('%j aparece como %j, ao abrir e ao trocar depois', (valor, esperado) => {
    const { campo } = montar(valor)
    expect(campo.value).toBe(esperado)
    expect(emitidos).not.toHaveBeenCalled() // mostrar não é editar
    act(() => mudarPeloPai('7'))
    act(() => mudarPeloPai(valor))
    expect(campo.value).toBe(esperado)
  })

  it('valor com mais de 2 casas aparece como está, sem esconder o que seria enviado', () => {
    const { campo } = montar('10.555')
    expect(campo.value).toBe('10,555')
  })

  it('valor que chega com o campo em foco aparece na tela', async () => {
    const { user, campo } = montar()
    await user.click(campo)
    act(() => mudarPeloPai('150.00'))
    expect(campo.value).toBe('150,00')
    await sair(user)
    expect(campo.value).toBe('150,00')
    expect(valorDoPai).toBe('150.00')
  })
})

/** Linha "Valor: R$ ..." abaixo do campo, com espaço comum no lugar do não separável. */
const resumo = () => screen.queryByText(/^Valor: /)?.textContent?.replace(/\u00a0/g, ' ') ?? null
const aviso = () => screen.queryByRole('alert')?.textContent ?? null

describe('MoneyInput — ponto de milhar digitado (#333)', () => {
  it.each([
    // teclas, durante a digitação, depois de sair do campo
    ['1.234,56', '1234.56', '1.234,56'], // a vírgula tira a dúvida sobre o ponto
    ['12.345,6', '12345.6', '12.345,60'],
    ['1.234.567,89', '1234567.89', '1.234.567,89'],
    // com 1 ou 2 dígitos depois, o ponto é a vírgula dos centavos, como antes
    ['1234.56', '1234.56', '1.234,56'],
    ['12.5', '12.5', '12,50'],
    ['1.23', '1.23', '1,23'],
    ['0.50', '0.50', '0,50'],
  ])('%s: tela e envio iguais, sem aviso', async (teclas, envio, depois) => {
    const { user, campo } = montar()
    await user.type(campo, teclas)
    expect(campo.value).toBe(teclas) // com o campo em foco, o texto é o que a pessoa digitou
    expect(valorDoPai).toBe(envio) // Enter envia sem sair do campo
    expect(resumo()).toBe(`Valor: R$ ${depois}`)
    expect(aviso()).toBeNull()
    await sair(user)
    expect(campo.value).toBe(depois)
    expect(parseFloat(valorDoPai)).toBe(numeroNaTela(campo))
  })

  it.each([
    // teclas, valor que fica
    ['12,345', '12,34'],
    ['1,234', '1,23'], // vírgula digitada é sempre centavos
    ['1234.567', '1.234,56'], // não é milhar bem formado: sem adivinhar
    ['0.500', '0,50'],
    ['12.34.567', '12,34'],
    ['1,234.56', '1,23'],
  ])('%s: dígito que não entra gera aviso, que continua depois de sair do campo', async (teclas, fica) => {
    const { user, campo } = montar()
    await user.type(campo, teclas)
    expect(aviso()).toMatch(/2 casas depois da vírgula/)
    expect(resumo()).toBe(`Valor: R$ ${fica}`)
    await sair(user)
    expect(aviso()).toMatch(/2 casas depois da vírgula/)
    expect(campo.value).toBe(fica)
    expect(parseFloat(valorDoPai)).toBe(numeroNaTela(campo))
  })

  it('o aviso some quando o valor é corrigido', async () => {
    const { user, campo } = montar()
    await user.type(campo, '12,345')
    expect(aviso()).not.toBeNull()
    await user.keyboard('{Backspace}')
    expect(aviso()).toBeNull()
    expect(resumo()).toBe('Valor: R$ 12,30')
  })

  it.each([
    // teclas, envio, o que o aviso diz
    ['1.234', '1234', 'R$ 1.234,00'],
    ['1.234567', '1234567', 'R$ 1.234.567,00'],
    ['1.234.567', '1234567', 'R$ 1.234.567,00'],
    ['1.234.56', '1234.56', 'R$ 1.234,56'], // depois do milhar, o ponto ainda vale como vírgula
  ])('%s: ponto lido como milhar avisa, e o aviso fica depois de sair do campo', async (teclas, envio, valor) => {
    const { user, campo } = montar()
    await user.type(campo, teclas)
    expect(campo.value).toBe(teclas)
    expect(valorDoPai).toBe(envio)
    expect(avisoMilhar()).toBe(valor)
    expect(campo.getAttribute('aria-describedby')).toContain(screen.getByRole('alert').id)
    await sair(user)
    expect(avisoMilhar()).toBe(valor)
    expect(parseFloat(valorDoPai)).toBe(numeroNaTela(campo))
  })

  it('a vírgula dos centavos tira o aviso do milhar', async () => {
    const { user, campo } = montar()
    await user.type(campo, '1.234')
    expect(avisoMilhar()).toBe('R$ 1.234,00')
    await user.type(campo, ',56')
    expect(aviso()).toBeNull()
    expect(valorDoPai).toBe('1234.56')
  })

  it.each([
    ['valor com centavos', '1234.56', 1, '1.234,56'],
    ['ponto da direita antes do da esquerda', '1234567.00', 4, '1234.567,00'],
  ])('pôr o ponto do milhar num valor pronto não muda o valor (%s)', async (_caso, inicial, cursor, tela) => {
    const { user, campo } = montar(inicial)
    await user.click(campo)
    campo.setSelectionRange(cursor, cursor)
    await user.keyboard('.')
    expect(campo.value).toBe(tela)
    expect(parseFloat(valorDoPai)).toBe(parseFloat(inicial))
    expect(campo.selectionStart).toBe(cursor + 1) // o cursor não pula para o fim
  })

  it.each([
    ['1234', 1],
    ['1234567', 4], // da direita para a esquerda: nenhum dígito se perde
    ['12.505', 1],
    ['12.505', 4],
  ])('%s: pôr um ponto na posição %i de um valor sem centavos não muda o valor', async (teclas, cursor) => {
    const { user, campo } = montar()
    await user.type(campo, teclas)
    campo.setSelectionRange(cursor, cursor)
    await user.keyboard('.')
    expect(valorDoPai).toBe(teclas.replace('.', ''))
    expect(numeroNaTela(campo)).toBe(parseFloat(valorDoPai))
  })
})

/** O valor dito pelo aviso de milhar, ou null quando ele não está na tela. */
const avisoMilhar = () =>
  /^Ponto lido como milhar: (R\$ [\d.,]+)\. Confira o valor\.$/.exec(aviso()?.replace(/\u00a0/g, ' ') ?? '')?.[1] ?? null

describe('MoneyInput — um dígito a mais depois dos centavos com ponto (#333)', () => {
  // teclas, envio, com o dígito a mais, valor por extenso
  const CASOS: [string, string, string, string][] = [
    ['12.50', '12,50', '12505', 'R$ 12.505,00'],
    ['1.50', '1,50', '1505', 'R$ 1.505,00'],
    ['999.90', '999,90', '999905', 'R$ 999.905,00'],
    ['150.00', '150,00', '150005', 'R$ 150.005,00'],
  ]

  /** Campo dentro de um formulário: Enter envia sem sair do campo. */
  function montarFormulario() {
    const enviados: string[] = []
    function Formulario() {
      const [valor, setValor] = useState('')
      return (
        <form onSubmit={e => { e.preventDefault(); enviados.push(valor) }}>
          <MoneyInput value={valor} onChange={setValor} aria-label="Valor" />
          <button type="submit">enviar</button>
        </form>
      )
    }
    render(<Formulario />)
    return { user: userEvent.setup(), campo: screen.getByLabelText('Valor') as HTMLInputElement, enviados }
  }

  it.each(CASOS)('%s + 5: milhar com aviso, na tela e no Enter', async (teclas, centavos, milhar, extenso) => {
    const { user, campo, enviados } = montarFormulario()
    await user.type(campo, teclas + '{Enter}')
    expect(aviso()).toBeNull()
    expect(resumo()).toBe(`Valor: R$ ${centavos}`)
    await user.type(campo, '5{Enter}')
    expect(campo.value).toBe(teclas + '5')
    expect(resumo()).toBe(`Valor: ${extenso}`)
    expect(avisoMilhar()).toBe(extenso)
    expect(enviados).toEqual([teclas, milhar])
  })

  it.each([
    ['Backspace', '{Backspace}'],
    ['Ctrl+Z', '{Control>}z{/Control}'],
  ])('%s tira o dígito a mais, volta aos centavos e o aviso some', async (_tecla, corrigir) => {
    for (const [teclas, centavos] of CASOS) {
      const { user, campo, enviados } = montarFormulario()
      await user.type(campo, teclas + '5' + corrigir + '{Enter}')
      expect(campo.value).toBe(teclas)
      expect(resumo()).toBe(`Valor: R$ ${centavos}`)
      expect(aviso()).toBeNull()
      expect(enviados).toEqual([teclas])
      cleanup()
    }
  })

  it('apagar refaz o caminho da digitação, tecla a tecla', async () => {
    const { user, campo } = montar()
    const ida: string[] = []
    for (const tecla of '1.234.567,89') {
      ida.push(`${campo.value}|${valorDoPai}`)
      await user.type(campo, tecla)
    }
    for (const esperado of ida.reverse()) {
      await user.keyboard('{Backspace}')
      expect(`${campo.value}|${valorDoPai}`).toBe(esperado)
    }
  })

  it('"1.234" + Backspace é 1,23', async () => {
    const { user, campo } = montar()
    await user.type(campo, '1.234{Backspace}')
    expect(campo.value).toBe('1.23')
    expect(valorDoPai).toBe('1.23')
    expect(aviso()).toBeNull()
  })

  it('refazer traz de volta o milhar com o aviso', async () => {
    const { user, campo } = montar()
    await user.type(campo, '12.505{Control>}z{/Control}')
    expect(aviso()).toBeNull()
    await user.keyboard('{Control>}y{/Control}')
    expect(campo.value).toBe('12.505')
    expect(valorDoPai).toBe('12505')
    expect(avisoMilhar()).toBe('R$ 12.505,00')
  })

  it('o dígito a mais colado avisa como o digitado', async () => {
    const { user, campo } = montar()
    await user.type(campo, '12.50')
    await user.paste('5')
    expect(valorDoPai).toBe('12505')
    expect(avisoMilhar()).toBe('R$ 12.505,00')
  })
})

describe('MoneyInput — mudar um caractere no meio (#333)', () => {
  it('"12.50" com 7 depois do ponto vira 12.750 com aviso', async () => {
    const { user, campo } = montar()
    await user.type(campo, '12.50')
    campo.setSelectionRange(3, 3)
    await user.keyboard('7')
    expect(campo.value).toBe('12.750')
    expect(valorDoPai).toBe('12750')
    expect(avisoMilhar()).toBe('R$ 12.750,00')
    expect(campo.selectionStart).toBe(4)
    await user.keyboard('{Backspace}')
    expect(valorDoPai).toBe('12.50')
    expect(aviso()).toBeNull()
  })

  it.each([
    // teclas, cursor, tecla, envio, aviso
    ['1234,56', 5, '{Backspace}', '123456', 'Vírgula removida: R$ 123.456,00. Confira o valor.'],
    ['12.50', 2, '{Delete}', '1250', 'Vírgula removida: R$ 1.250,00. Confira o valor.'],
    ['1.234,56', 6, '{Backspace}', '123456', 'Ponto lido como milhar: R$ 123.456,00. Confira o valor.'],
  ])('%s: tirar o separador na posição %i junta os centavos e avisa', async (teclas, cursor, tecla, envio, texto) => {
    const { user, campo } = montar()
    await user.type(campo, teclas)
    const antes = valorDoPai
    campo.setSelectionRange(cursor, cursor)
    await user.keyboard(tecla)
    expect(valorDoPai).toBe(envio)
    expect(aviso()?.replace(/\u00a0/g, ' ')).toBe(texto)
    await user.keyboard('{Control>}z{/Control}')
    expect(valorDoPai).toBe(antes)
    expect(aviso()).toBeNull()
    await user.keyboard('{Control>}y{/Control}')
    expect(valorDoPai).toBe(envio)
    expect(aviso()?.replace(/\u00a0/g, ' ')).toBe(texto)
  })

  it('o aviso da vírgula removida fica enquanto se digita e some quando a vírgula volta', async () => {
    const { user, campo } = montar('1234.56')
    await user.click(campo)
    campo.setSelectionRange(5, 5)
    await user.keyboard('{Backspace}7')
    expect(valorDoPai).toBe('1234756')
    expect(aviso()).toMatch(/^Vírgula removida: R\$\s1\.234\.756,00/)
    await user.keyboard(',')
    expect(aviso()).toBeNull()
    expect(valorDoPai).toBe('12347.56')
  })

  it('apagar os centavos e depois a vírgula não avisa: o valor não aumenta', async () => {
    const { user, campo } = montar('1234.56')
    await user.click(campo)
    await user.keyboard('{End}{Backspace}{Backspace}{Backspace}')
    expect(valorDoPai).toBe('1234')
    expect(aviso()).toBeNull()
  })

  it.each([
    ['trocar o primeiro dígito', '1.234', 1, '{Backspace}2', '2234'],
    ['trocar o primeiro dígito de um milhão', '1.234.567', 1, '{Backspace}2', '2234567'],
    ['apagar um dígito do meio', '1.234.567', 4, '{Backspace}', '124567'],
    ['pôr um dígito antes do ponto', '999.234', 2, '1', '9919234'],
  ])('%s num milhar não perde os outros dígitos', async (_caso, teclas, cursor, mudanca, envio) => {
    const { user, campo } = montar()
    await user.type(campo, teclas)
    campo.setSelectionRange(cursor, cursor)
    await user.keyboard(mudanca)
    expect(valorDoPai).toBe(envio)
    expect(numeroNaTela(campo)).toBe(parseFloat(envio))
  })
})

describe('MoneyInput — nada sobra depois de apagar tudo (#333)', () => {
  it.each([
    ['selecionando tudo', '{Control>}a{/Control}{Backspace}'],
    ['tecla a tecla', '{Backspace}'.repeat(5)],
  ])('"1.234", apagar %s e digitar "1234.567" é igual ao campo novo', async (_caso, apagar) => {
    const { user, campo } = montar()
    await user.type(campo, '1.234' + apagar)
    expect(campo.value).toBe('')
    expect(valorDoPai).toBe('')
    expect(aviso()).toBeNull()
    await user.type(campo, '1234.567')
    expect(campo.value).toBe('1234.56')
    expect(valorDoPai).toBe('1234.56')
    expect(aviso()).toMatch(/2 casas depois da vírgula/)
  })
})

describe('MoneyInput — o valor final fica claro antes do envio (#333)', () => {
  it('o resumo só aparece depois de mexer no campo, e o campo aponta para ele', async () => {
    const { user, campo } = montar('500.00')
    await user.click(campo)
    expect(resumo()).toBeNull()
    await user.clear(campo)
    expect(resumo()).toBeNull() // campo vazio não tem valor
    await user.type(campo, '1.234')
    expect(resumo()).toBe('Valor: R$ 1.234,00')
    const ids = campo.getAttribute('aria-describedby')!.split(' ')
    expect(ids.map(id => document.getElementById(id)?.textContent).join(' ')).toMatch(/1\.234,00/)
    act(() => mudarPeloPai('7'))
    expect(resumo()).toBeNull() // valor que veio de fora já aparece formatado
  })
})

describe('MoneyInput — texto colado e recusado avisa (#333)', () => {
  it.each(['abc', '-1.234,56', '1,234', '10.000.000.000,00', '   '])('%j', async texto => {
    const { user, campo } = montar('500.00')
    await user.tripleClick(campo)
    await user.paste(texto)
    expect(aviso()).toMatch(/^Texto não colado/)
    expect(campo.getAttribute('aria-describedby')).toContain(screen.getByRole('alert').id)
    expect(campo.value).toBe('500,00')
    expect(valorDoPai).toBe('500.00')
    await sair(user)
    expect(aviso()).toMatch(/^Texto não colado/) // quem sai rápido ainda vê
  })

  it('cada recusa é anunciada de novo, e um valor aceito limpa o aviso', async () => {
    const { user, campo } = montar()
    await user.click(campo)
    await user.paste('abc')
    const primeiro = screen.getByRole('alert')
    await user.paste('abc')
    expect(screen.getByRole('alert')).not.toBe(primeiro) // elemento novo: o leitor de tela lê outra vez
    await user.paste('1.234,56')
    expect(aviso()).toBeNull()
  })

  it('a recusa não tira da tela o aviso do milhar que continua valendo', async () => {
    const { user, campo } = montar()
    await user.type(campo, '12.505')
    await user.paste('abc')
    expect(valorDoPai).toBe('12505')
    expect(aviso()).toMatch(/^Texto não colado.* Ponto lido como milhar: R\$\s12\.505,00\. Confira o valor\.$/)
  })

  it('arrastar e soltar texto recusado também avisa', () => {
    const { campo } = montar('500.00')
    fireEvent.drop(campo, { dataTransfer: { getData: () => '-9,99' } })
    expect(aviso()).toMatch(/^Texto não colado/)
  })
})

describe('MoneyInput — desfazer (#333)', () => {
  const desfazer = '{Control>}z{/Control}'

  it('Ctrl+Z depois de colar devolve o valor anterior, na tela e no envio', async () => {
    const { user, campo } = montar()
    await user.type(campo, '50')
    campo.select()
    await user.paste('1234,56')
    expect(campo.value).toBe('1234,56')
    await user.keyboard(desfazer)
    expect(campo.value).toBe('50')
    expect(valorDoPai).toBe('50')
    expect(resumo()).toBe('Valor: R$ 50,00')
    await sair(user)
    expect(campo.value).toBe('50,00')
    expect(valorDoPai).toBe('50.00')
  })

  it.each([
    ['Ctrl+Shift+Z', '{Control>}{Shift>}Z{/Shift}{/Control}'],
    ['Ctrl+Y', '{Control>}y{/Control}'],
    ['Cmd+Shift+Z', '{Meta>}{Shift>}Z{/Shift}{/Meta}'],
  ])('%s refaz', async (_tecla, refazer) => {
    const { user, campo } = montar('999.9')
    await user.tripleClick(campo)
    await user.paste('1.234,56')
    await user.keyboard('{Meta>}z{/Meta}')
    expect(campo.value).toBe('999,90')
    await user.keyboard(refazer)
    expect(campo.value).toBe('1234,56')
    expect(valorDoPai).toBe('1234.56')
  })

  it('vale também depois de sair do campo e voltar', async () => {
    const { user, campo } = montar('500.00')
    await user.tripleClick(campo)
    await user.paste('1.234,56')
    await sair(user)
    await user.click(campo)
    await user.keyboard(desfazer)
    expect(campo.value).toBe('500,00')
    expect(valorDoPai).toBe('500.00')
  })

  it('desfaz o que foi digitado, tecla a tecla, inclusive o milhar', async () => {
    const { user, campo } = montar()
    await user.type(campo, '1.234')
    await user.keyboard(desfazer)
    expect(campo.value).toBe('1.23')
    expect(valorDoPai).toBe('1.23')
    await user.keyboard('4')
    expect(campo.value).toBe('1.234')
    expect(valorDoPai).toBe('1234')
    await user.keyboard(desfazer.repeat(9)) // passa do começo sem quebrar
    expect(campo.value).toBe('')
    expect(valorDoPai).toBe('')
  })

  it('"Desfazer" do menu do navegador (input historyUndo) segue o mesmo caminho', async () => {
    const { user, campo } = montar()
    await user.type(campo, '50')
    campo.select()
    await user.paste('1234,56')
    // o navegador não viu a colagem: a pilha dele devolveria um texto antigo
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(campo, '5')
    fireEvent(campo, createEvent.input(campo, { inputType: 'historyUndo' }))
    expect(campo.value).toBe('50')
    expect(valorDoPai).toBe('50')
  })

  it('valor que veio de fora não é desfeito: Ctrl+Z não traz de volta o da nota anterior', async () => {
    const { user, campo } = montar()
    await user.type(campo, '50')
    act(() => mudarPeloPai('150.00'))
    await user.keyboard(desfazer)
    expect(campo.value).toBe('150,00')
    expect(valorDoPai).toBe('150.00')
  })
})

describe('MoneyInput — zeros à esquerda colados (#333)', () => {
  it.each([
    ['R$ 00012', '12,00'],
    ['00012,50', '12,50'],
    ['R$ 0,50', '0,50'],
    ['R$ 000', '0,00'],
  ])('%j aparece como %s já ao colar', async (texto, esperado) => {
    const { user, campo } = montar()
    await user.click(campo)
    await user.paste(texto)
    expect(campo.value).toBe(esperado)
    expect(valorDoPai).toBe(esperado.replace(',', '.'))
  })
})
