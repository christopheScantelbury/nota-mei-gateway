'use client'

import { useEffect, useReducer } from 'react'

// ── Contorno de um defeito do React embutido no Next 15.5 ────────────────────
//
// Às vezes a resposta de uma navegação chega, mas a tela não troca: o React
// perde o aviso de que os dados ficaram prontos e a atualização fica parada.
// Em /notas isso prendia a lista no filtro anterior, inclusive ao usar "voltar".
//
//   https://github.com/vercel/next.js/issues/86151
//   https://github.com/react/react/issues/35821
//
// Qualquer atualização de estado faz o React tentar de novo o que está parado.
// Este componente não desenha nada: só se atualiza logo depois de cada resposta
// de navegação. A correção veio no Next 16.3 — ao subir para lá, apague-o.

// Mais de uma tentativa porque, em aparelho lento, a tela ainda pode estar
// sendo montada quando a resposta termina de chegar.
export const TENTATIVAS_MS = [0, 100, 400, 1200, 3000]

export default function DestravaNavegacao() {
  const [, atualizar] = useReducer((n: number) => n + 1, 0)

  useEffect(() => {
    let timers: ReturnType<typeof setTimeout>[] = []

    function parar() {
      timers.forEach(clearTimeout)
      timers = []
    }

    function destravar() {
      parar()
      timers = TENTATIVAS_MS.map(ms => setTimeout(atualizar, ms))
    }

    // Toda busca de tela do App Router leva "_rsc" na URL.
    const observador = typeof PerformanceObserver === 'undefined'
      ? null
      : new PerformanceObserver(lista => {
          if (lista.getEntries().some(e => /[?&]_rsc=/.test(e.name))) destravar()
        })
    observador?.observe({ type: 'resource' })

    // "Voltar" pode reaproveitar a tela guardada, sem nova busca.
    window.addEventListener('popstate', destravar)

    return () => {
      parar()
      observador?.disconnect()
      window.removeEventListener('popstate', destravar)
    }
  }, [])

  return null
}
