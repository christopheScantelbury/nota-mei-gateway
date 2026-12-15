'use client'

import { forwardRef, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { VAZIO, colarValor, completarCentavos, interpretarTextoColado, lerDigitado, type Digitado } from '@/lib/dinheiro'
import { formatBRL } from '@/lib/format'

interface MoneyInputProps {
  /** Valor como string no formato BR (ex.: "1.234,56" ou "0,00"). Pode também
   *  ser passado em formato US ("1234.56") — o componente normaliza pra BR
   *  internamente. O `onChange` sempre devolve no formato US sem separadores
   *  de milhar (ex.: "1234.56"), pronto pra `parseFloat()`. */
  value: string
  /** Callback recebe sempre o valor em formato US ("1234.56"). Use parseFloat
   *  direto, sem `.replace(',', '.')`. */
  onChange: (valorUS: string) => void
  placeholder?: string
  required?: boolean
  disabled?: boolean
  className?: string
  id?: string
  name?: string
  'aria-label'?: string
}

const AVISO_COLAGEM = 'Texto não colado: não é um valor em reais válido, como 1.234,56. O valor do campo não mudou.'
const AVISO_CASAS = 'Só entram 2 casas depois da vírgula. Confira o valor.'

/** Posição do cursor em `valor` depois dos mesmos dígitos (e da vírgula) que
 *  estavam à esquerda dele no texto que o usuário acabou de mudar. */
function cursorEquivalente(esquerda: string, valor: string): number {
  let faltam = esquerda.replace(/\D/g, '').length
  let posicao = 0
  while (faltam > 0 && posicao < valor.length) {
    if (valor[posicao] !== ',') faltam--
    posicao++
  }
  return /[.,]$/.test(esquerda) && valor[posicao] === ',' ? posicao + 1 : posicao
}

/** Converte string interna ("1234,56") pra formato exibido com milhar
 *  ("1.234,56"). Só agrupa os dígitos antes da vírgula. */
function toBRDisplay(internal: string): string {
  if (!internal) return ''
  const [int, dec] = internal.split(',')
  const intFormatted = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')
  return dec !== undefined ? `${intFormatted},${dec}` : intFormatted
}

/** Recebe valor (US ou BR), devolve internal BR ("1234,56" sem milhar), com os
 *  dois centavos: um template de 999.9 aparece como "999,90". */
function parseIncoming(value: string): string {
  return completarCentavos(separadorBR(value))
}

function separadorBR(value: string): string {
  if (!value) return ''
  // Se tem ponto e vírgula, é formato BR com milhar — usa direto
  if (value.includes('.') && value.includes(',')) {
    return value.replace(/\./g, '')
  }
  // Se tem ponto sem vírgula, é formato US — converte
  if (value.includes('.') && !value.includes(',')) {
    return value.replace('.', ',')
  }
  // Senão, já é BR (só vírgula ou só dígitos)
  return value
}

/** Converte internal BR ("1234,56") pra formato US sem milhar ("1234.56"). */
function toUS(internal: string): string {
  return internal.replace(',', '.')
}

const MoneyInput = forwardRef<HTMLInputElement, MoneyInputProps>(function MoneyInput(
  { value, onChange, placeholder = '0,00', required, disabled, className, id, name, ...rest },
  ref,
) {
  // Estado interno: valor em BR sem separador de milhar ("1234,56").
  // Display formata com milhar só quando o input não está focado.
  const [digitado, setDigitado] = useState<Digitado>(() => ({ ...VAZIO, valor: parseIncoming(value) }))
  const internal = digitado.valor
  const [focused, setFocused] = useState(false)
  // Só depois que o usuário mexe: o valor que veio pronto já aparece formatado
  const [editado, setEditado] = useState(false)
  // `vez` recria o elemento, para o leitor de tela ler de novo o mesmo aviso
  const [aviso, setAviso] = useState({ texto: '', vez: 0 })
  // Último valor que saiu daqui ou que já foi recebido do pai
  const conhecido = useRef(value)
  const cursorPendente = useRef<{ campo: HTMLInputElement; posicao: number } | null>(null)
  // O campo reescreve o texto (ponto, colagem, milhar) e com isso o desfazer do
  // navegador se perde: o Ctrl+Z é feito aqui.
  const passado = useRef<Digitado[]>([])
  const futuro = useRef<Digitado[]>([])
  const idBase = useId()

  // Sincroniza quando o pai muda o value de fora (ex.: aplicar template). O que
  // o próprio campo emitiu volta igual e não mexe no texto que está sendo
  // digitado; o que veio de fora aparece mesmo com o campo em foco, para a tela
  // não mostrar um valor diferente do que será enviado.
  useEffect(() => {
    if (value === conhecido.current) return
    conhecido.current = value
    passado.current = []
    futuro.current = []
    setDigitado({ ...VAZIO, valor: parseIncoming(value) })
    setEditado(false)
    setAviso(a => ({ ...a, texto: '' }))
  }, [value])

  // Quando o campo reescreve o texto, o cursor fica onde o usuário estava
  useLayoutEffect(() => {
    const pendente = cursorPendente.current
    if (!pendente) return
    cursorPendente.current = null
    pendente.campo.setSelectionRange(pendente.posicao, pendente.posicao)
  })

  function mostrar(next: Digitado) {
    setDigitado(next)
    conhecido.current = toUS(next.valor)
    onChange(toUS(next.valor))
  }

  /** Mudança feita pelo usuário: pode ser desfeita. */
  function editar(next: Digitado, textoAviso = '') {
    if (next.valor !== internal) {
      passado.current.push(digitado)
      futuro.current = []
    }
    setEditado(true)
    avisar(textoAviso)
    mostrar(next)
  }

  function avisar(texto: string) {
    setAviso(a => ({ texto, vez: texto ? a.vez + 1 : a.vez }))
  }

  function voltar(de: Digitado[], para: Digitado[]) {
    const next = de.pop()
    if (!next) return
    para.push(digitado)
    setEditado(true)
    avisar('')
    mostrar(next)
  }
  const desfazer = () => voltar(passado.current, futuro.current)
  const refazer = () => voltar(futuro.current, passado.current)

  /** Texto que não é um valor válido não muda nada: fica o valor anterior. */
  function colar(campo: HTMLInputElement, antes: string, texto: string, depois: string) {
    const colado = colarValor(antes, texto, depois)
    if (!colado) return avisar(AVISO_COLAGEM)
    if (focused) cursorPendente.current = { campo, posicao: colado.cursor }
    editar({ ...VAZIO, valor: colado.valor })
  }

  function handlePaste(e: React.ClipboardEvent<HTMLInputElement>) {
    e.preventDefault()
    const campo = e.currentTarget
    const inicio = campo.selectionStart ?? campo.value.length
    const fim = campo.selectionEnd ?? inicio
    colar(campo, campo.value.slice(0, inicio), e.clipboardData.getData('text'), campo.value.slice(fim))
  }

  function handleDrop(e: React.DragEvent<HTMLInputElement>) {
    const texto = e.dataTransfer.getData('text')
    // só dígitos ou centavos: o navegador insere no ponto em que foi solto
    if (interpretarTextoColado(texto)?.tipo === 'trecho') return
    e.preventDefault()
    colar(e.currentTarget, '', texto, '')
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return
    const tecla = e.key.toLowerCase()
    if (tecla !== 'z' && tecla !== 'y') return
    e.preventDefault()
    if (tecla === 'y' || e.shiftKey) refazer()
    else desfazer()
  }

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const campo = e.target
    const { inputType, data } = e.nativeEvent as InputEvent
    // "Desfazer" do menu do navegador ou do celular
    if (inputType === 'historyUndo') return desfazer()
    if (inputType === 'historyRedo') return refazer()
    const cursor = campo.selectionStart ?? campo.value.length
    // A sugestão "colar" do teclado do celular não dispara paste: o texto chega
    // inteiro, como se fosse uma tecla só.
    if (inputType === 'insertText' && data && data.length > 1) {
      colar(campo, campo.value.slice(0, cursor - data.length), data, campo.value.slice(cursor))
      return
    }
    const { descartou, ...lido } = lerDigitado(digitado, campo.value)
    if (focused && lido.valor !== campo.value) {
      cursorPendente.current = { campo, posicao: cursorEquivalente(campo.value.slice(0, cursor), lido.valor) }
    }
    editar(lido, descartou ? AVISO_CASAS : '')
  }

  function handleBlur() {
    setFocused(false)
    if (!internal) return
    // Normaliza pra 2 casas decimais (sem arredondar pra cima)
    const n = parseFloat(toUS(internal))
    if (!isNaN(n) && n >= 0) {
      mostrar({ ...VAZIO, valor: n.toFixed(2).replace('.', ',') })
    }
  }

  const displayed = focused ? internal : toBRDisplay(internal)

  // Valor final escrito por extenso enquanto se digita ("1234" → R$ 1.234,00):
  // Enter envia sem passar pela formatação da saída do campo.
  const final = parseFloat(toUS(internal))
  const resumo = editado && !disabled && !isNaN(final) ? `Valor: ${formatBRL(final)}` : ''
  const textoAviso = disabled ? '' : aviso.texto
  const idResumo = `${idBase}-valor`
  const idAviso = `${idBase}-aviso`
  const descricao = [resumo && idResumo, textoAviso && idAviso].filter(Boolean).join(' ')

  return (
    <>
      <input
        ref={ref}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={displayed}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onDrop={handleDrop}
        onFocus={() => setFocused(true)}
        onBlur={handleBlur}
        placeholder={placeholder}
        required={required}
        disabled={disabled}
        className={className}
        id={id}
        name={name}
        aria-describedby={descricao || undefined}
        {...rest}
      />
      {resumo && <p id={idResumo} className="text-xs text-text-2">{resumo}</p>}
      {textoAviso && (
        <p key={aviso.vez} id={idAviso} role="alert" className="text-xs text-nota-rejeitada">{textoAviso}</p>
      )}
    </>
  )
})

export default MoneyInput
