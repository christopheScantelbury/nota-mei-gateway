import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import StatusBadge from './StatusBadge'

// O âmbar do tema (#D97706) em letra pequena dá 3:1 no claro.
afterEach(cleanup)

describe('selo âmbar', () => {
  it.each([
    ['PROCESSANDO', null, 'Processando'],
    ['ERRO_TEMPORARIO', 'E0014', 'Conferir no portal'],
    ['ERRO_TEMPORARIO', 'AGUARDANDO_RECEITA', 'Aguardando Receita'],
  ] as const)('%s %s: letra escura no claro, a de antes no escuro', (status, erroCodigo, texto) => {
    render(<StatusBadge status={status} erroCodigo={erroCodigo} />)
    expect(screen.getByText(texto)).toHaveClass('text-amber-800', 'dark:text-nota-processando')
  })
})
