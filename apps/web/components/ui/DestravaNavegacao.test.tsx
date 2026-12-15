import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Profiler } from 'react'
import { act, render } from '@testing-library/react'
import DestravaNavegacao, { TENTATIVAS_MS } from './DestravaNavegacao'

type Aviso = (lista: { getEntries: () => { name: string }[] }) => void

let avisar: Aviso
const desconectar = vi.fn()

class ObservadorFalso {
  constructor(aviso: Aviso) { avisar = aviso }
  observe() {}
  disconnect = desconectar
}

const chegou = (url: string) =>
  avisar({ getEntries: () => [{ name: `https://exemplo.com${url}` }] })

function montar() {
  const aoAtualizar = vi.fn()
  const tela = render(
    <Profiler id="destrava" onRender={aoAtualizar}><DestravaNavegacao /></Profiler>,
  )
  aoAtualizar.mockClear()
  return { ...tela, aoAtualizar }
}

const passar = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
const ULTIMA = TENTATIVAS_MS[TENTATIVAS_MS.length - 1]

describe('DestravaNavegacao (#320)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('PerformanceObserver', ObservadorFalso)
    desconectar.mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('atualiza o React em cada tentativa quando chega a resposta de uma navegação', () => {
    const { aoAtualizar, container } = montar()
    chegou('/notas?status=REJEITADA&_rsc=abc')

    let antes = 0
    TENTATIVAS_MS.forEach((ms, i) => {
      passar(ms - antes)
      antes = ms
      expect(aoAtualizar).toHaveBeenCalledTimes(i + 1)
    })
    passar(ULTIMA)
    expect(aoAtualizar).toHaveBeenCalledTimes(TENTATIVAS_MS.length)
    expect(container).toBeEmptyDOMElement()
  })

  it('também age no "voltar", que pode não buscar nada', () => {
    const { aoAtualizar } = montar()
    window.dispatchEvent(new PopStateEvent('popstate'))
    passar(0)
    expect(aoAtualizar).toHaveBeenCalledTimes(1)
  })

  it('ignora o que não é navegação', () => {
    const { aoAtualizar } = montar()
    chegou('/api/notifications')
    chegou('/_next/static/chunks/a_rsc=.js')
    passar(ULTIMA)
    expect(aoAtualizar).not.toHaveBeenCalled()
  })

  it('para tudo ao sair da tela', () => {
    const limpar = vi.spyOn(globalThis, 'clearTimeout')
    const { unmount, aoAtualizar } = montar()
    chegou('/notas?_rsc=abc')
    unmount()
    passar(ULTIMA)
    expect(aoAtualizar).not.toHaveBeenCalled()
    expect(desconectar).toHaveBeenCalledTimes(1)
    expect(limpar).toHaveBeenCalledTimes(TENTATIVAS_MS.length)
  })

  it('não quebra em navegador sem PerformanceObserver', () => {
    vi.stubGlobal('PerformanceObserver', undefined)
    expect(() => montar()).not.toThrow()
  })
})
