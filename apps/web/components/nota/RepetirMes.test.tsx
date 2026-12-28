import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import RepetirMes from './RepetirMes'
import type { LinhaRepetir } from '@/lib/repetir-mes'

// Dados fictícios.
const linha = (n: number, mais: Partial<LinhaRepetir> = {}): LinhaRepetir => ({
  origemId: `n${n}`, tomadorNome: `Cliente ${n}`, tomadorDoc: '11222333000181', email: 'c@exemplo.com',
  valor: '100.00', descricao: `Suporte ${n}`, mesTrocado: false, conferirMes: false, situacao: 'pronta', ...mais,
})
const pedidos: Record<string, unknown>[] = []
let responder: (b: Record<string, unknown>) => Response | Promise<Response>

beforeEach(() => {
  pedidos.length = 0
  responder = b => Response.json({ nota_id: `nova-${b.origem_id}`, status: 'AUTORIZADA' }, { status: 201 })
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body))
    pedidos.push(b)
    return responder(b)
  }))
})

const abrir = (linhas: LinhaRepetir[]) => render(<RepetirMes linhas={linhas} para="2027-01" empresaId="e1" />)
const emitir = async (quantas: RegExp) => {
  fireEvent.click(screen.getByRole('button', { name: quantas }))
  fireEvent.click(await screen.findByRole('button', { name: 'Emitir agora' }))
}

describe('Virada do mês', () => {
  it('não emite nada sem a confirmação', async () => {
    abrir([linha(1)])
    fireEvent.click(screen.getByRole('button', { name: 'Emitir 1 nota' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Voltar' }))
    expect(pedidos).toEqual([])
  })

  it('emite as marcadas, na ordem, com o que foi mudado', async () => {
    abrir([linha(1), linha(2), linha(3)])
    fireEvent.click(screen.getByLabelText('Emitir nota de Cliente 2'))
    fireEvent.change(screen.getByLabelText('Valor da nota de Cliente 3'), { target: { value: '250,00' } })
    await emitir(/^Emitir 2 notas$/)
    await waitFor(() => expect(pedidos).toHaveLength(2))
    expect(pedidos[0]).toEqual({
      origem_id: 'n1', competencia: '2027-01', valor: '100.00', descricao: 'Suporte 1', enviar_email: true, empresa_id: 'e1',
    })
    expect(pedidos[1]).toMatchObject({ origem_id: 'n3', valor: '250.00' })
    expect(await screen.findByRole('button', { name: 'Emitir 0 notas' })).toBeDisabled()
  })

  it('para na primeira recusa e oferece corrigir', async () => {
    responder = b => (b.origem_id === 'n2'
      ? Response.json({ error: 'RECEITA_REJECTION', status: 'REJEITADA', nota_id: 'r2', message: 'E0014' }, { status: 422 })
      : Response.json({ nota_id: 'ok', status: 'AUTORIZADA' }, { status: 201 }))
    abrir([linha(1), linha(2), linha(3)])
    await emitir(/3 notas/)
    expect(await screen.findByText('Paramos aqui')).toBeInTheDocument()
    expect(pedidos.map(p => p.origem_id)).toEqual(['n1', 'n2'])
    expect(screen.getByRole('link', { name: /Corrigir essa nota/ })).toHaveAttribute('href', '/notas/nova?de=r2')
    expect(screen.getByRole('button', { name: 'Emitir 1 nota' })).toBeEnabled()
  })

  it('queda de rede para, e a nota continua marcada para tentar de novo', async () => {
    responder = () => Promise.reject(new TypeError('rede'))
    abrir([linha(1), linha(2)])
    await emitir(/2 notas/)
    expect(await screen.findByText('Paramos aqui')).toBeInTheDocument()
    expect(pedidos).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Emitir 2 notas' })).toBeEnabled()
  })

  it('resposta repetida da API, com a nota que já tinha saído, conta como emitida', async () => {
    responder = () => Response.json({ id: 'ja', nota_id: 'ja', status: 'PROCESSANDO', idempotent_replay: true })
    abrir([linha(1)])
    await emitir(/1 nota/)
    expect(await screen.findByText(/Janeiro de 2027 fechado: 1 nota/)).toBeInTheDocument()
  })

  it('limite do plano leva aos planos', async () => {
    responder = () => Response.json({ error: 'PLAN_LIMIT_REACHED', message: 'Limite atingido' }, { status: 402 })
    abrir([linha(1)])
    await emitir(/1 nota/)
    expect(await screen.findByRole('link', { name: /Ver planos/ })).toHaveAttribute('href', '/billing')
  })

  it('já emitida, por horas e com mês antigo não entram marcadas', () => {
    abrir([
      linha(1, { situacao: 'ja_emitida', existente: { id: 'x', status: 'AUTORIZADA', erroCodigo: null } }),
      linha(2, { situacao: 'por_horas' }),
      linha(3, { conferirMes: true }),
    ])
    expect(screen.getByRole('button', { name: 'Emitir 0 notas' })).toBeDisabled()
    expect(screen.getByRole('link', { name: 'Ver nota' })).toHaveAttribute('href', '/notas/x')
    expect(screen.getByRole('link', { name: /Abrir no formulário/ })).toHaveAttribute('href', '/notas/nova?de=n2&competencia=2027-01')
    expect(screen.getByLabelText('Emitir nota de Cliente 3')).not.toBeChecked()
  })

  it('valor zero trava o botão e diz por quê', () => {
    abrir([linha(1, { valor: '0.00' })])
    expect(screen.getByRole('button', { name: 'Emitir 1 nota' })).toBeDisabled()
    expect(screen.getByText('O valor precisa ser maior que zero.')).toBeInTheDocument()
  })
})
