'use client'

import { forwardRef, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { colarValor, completarCentavos, interpretarTextoColado } from '@/lib/dinheiro'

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

/** Digitação: limita a apenas dígitos + uma vírgula com no máx 2 decimais.
 *  Aceita ponto como atalho (vira vírgula). Texto colado não passa por aqui:
 *  nele o ponto costuma ser milhar (ver lib/dinheiro.ts, #313). */
function sanitizeInput(raw: string): string {
  // 1. Substitui ponto por vírgula (atalho pra teclado numérico mobile)
  const normalized = raw.replace(/\./g, ',')
  // 2. Remove tudo que não é dígito ou vírgula
  const onlyValid = normalized.replace(/[^\d,]/g, '')
  // 3. Só permite uma vírgula
  const parts = onlyValid.split(',')
  if (parts.length === 1) return parts[0]
  return `${parts[0]},${parts.slice(1).join('').slice(0, 2)}`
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
  const [internal, setInternal] = useState(() => parseIncoming(value))
  const [focused, setFocused] = useState(false)
  // Último valor que saiu daqui ou que já foi recebido do pai
  const conhecido = useRef(value)
  const cursorPendente = useRef<{ campo: HTMLInputElement; posicao: number } | null>(null)

  // Sincroniza quando o pai muda o value de fora (ex.: aplicar template). O que
  // o próprio campo emitiu volta igual e não mexe no texto que está sendo
  // digitado; o que veio de fora aparece mesmo com o campo em foco, para a tela
  // não mostrar um valor diferente do que será enviado.
  useEffect(() => {
    if (value === conhecido.current) return
    conhecido.current = value
    setInternal(parseIncoming(value))
  }, [value])

  // Depois de colar, o cursor fica no fim do trecho colado
  useLayoutEffect(() => {
    const pendente = cursorPendente.current
    if (!pendente) return
    cursorPendente.current = null
    pendente.campo.setSelectionRange(pendente.posicao, pendente.posicao)
  })

  function atualizar(next: string) {
    setInternal(next)
    conhecido.current = toUS(next)
    onChange(toUS(next))
  }

  /** Texto que não é um valor válido não muda nada: fica o valor anterior. */
  function colar(campo: HTMLInputElement, antes: string, texto: string, depois: string) {
    const colado = colarValor(antes, texto, depois)
    if (!colado) return
    if (focused) cursorPendente.current = { campo, posicao: colado.cursor }
    atualizar(colado.valor)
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

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const campo = e.target
    // A sugestão "colar" do teclado do celular não dispara paste: o texto chega
    // inteiro, como se fosse uma tecla só.
    const { inputType, data } = e.nativeEvent as InputEvent
    if (inputType === 'insertText' && data && data.length > 1) {
      const fim = campo.selectionStart ?? campo.value.length
      colar(campo, campo.value.slice(0, fim - data.length), data, campo.value.slice(fim))
      return
    }
    atualizar(sanitizeInput(campo.value))
  }

  function handleBlur() {
    setFocused(false)
    if (!internal) return
    // Normaliza pra 2 casas decimais (sem arredondar pra cima)
    const n = parseFloat(toUS(internal))
    if (!isNaN(n) && n >= 0) {
      atualizar(n.toFixed(2).replace('.', ','))
    }
  }

  const displayed = focused ? internal : toBRDisplay(internal)

  return (
    <input
      ref={ref}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      value={displayed}
      onChange={handleChange}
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
      {...rest}
    />
  )
})

export default MoneyInput
