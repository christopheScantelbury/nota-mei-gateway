import { StrictMode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import AtivarChaveClient from './AtivarChaveClient'

const pedidos: { url: string; corpo: unknown }[] = []
let resposta: () => Response | Promise<Response>

beforeEach(() => {
  pedidos.length = 0
  resposta = () => Response.json({ message: 'ok' })
  global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    pedidos.push({ url: String(url), corpo: JSON.parse(String(init?.body)) })
    return resposta()
  }) as unknown as typeof fetch
})

function abrir(hash = '#codigo=abc123') {
  window.history.replaceState(null, '', `/ativar-chave${hash}`)
  // StrictMode monta duas vezes: a segunda já não encontra o código no endereço.
  render(<StrictMode><AtivarChaveClient /></StrictMode>)
}

const erroDaApi = (status: number, error: string, message = '') => () => Response.json({ error, message }, { status })
const botao = (name: string) => screen.findByRole('button', { name })

describe('página de ativação da chave de API', () => {
  it('só ativa depois do clique e tira o código do endereço', async () => {
    abrir()
    const ativar = await botao('Ativar chave de API')
    expect(pedidos).toHaveLength(0)
    expect(window.location.href).not.toContain('abc123')

    await userEvent.click(ativar)
    await screen.findByRole('heading', { name: 'Chave de API ativada' })
    expect(pedidos).toHaveLength(1)
    expect(pedidos[0].url).toMatch(/\/v1\/auth\/ativar-chave$/)
    expect(pedidos[0].corpo).toEqual({ codigo: 'abc123' })
  })

  it('sem código, explica e não oferece a ativação', async () => {
    abrir('')
    await screen.findByRole('heading', { name: 'Abra o link do e-mail' })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('link vencido: pede outro com o mesmo código', async () => {
    abrir()
    resposta = erroDaApi(410, 'CODIGO_EXPIRADO')
    await userEvent.click(await botao('Ativar chave de API'))
    const pedirOutro = await botao('Receber novo link')
    resposta = () => Response.json({ message: 'ok' })
    await userEvent.click(pedirOutro)
    await screen.findByRole('heading', { name: 'Novo link enviado' })
    expect(pedidos[1].url).toMatch(/\/v1\/auth\/ativar-chave\/reenviar$/)
    expect(pedidos[1].corpo).toEqual({ codigo: 'abc123' })
  })

  it('link já usado: avisa e não deixa repetir', async () => {
    abrir()
    resposta = erroDaApi(404, 'CODIGO_INVALIDO')
    await userEvent.click(await botao('Ativar chave de API'))
    await screen.findByRole('heading', { name: 'Este link não vale mais' })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('falha da API ou da rede: mostra o motivo e deixa tentar de novo', async () => {
    abrir()
    resposta = erroDaApi(500, 'INTERNAL_ERROR', 'Tente em alguns minutos.')
    await userEvent.click(await botao('Ativar chave de API'))
    expect((await screen.findByRole('alert')).textContent).toBe('Tente em alguns minutos.')

    resposta = () => Promise.reject(new TypeError('Failed to fetch'))
    await userEvent.click(await botao('Ativar chave de API'))
    expect((await screen.findByRole('alert')).textContent).toContain('Confira sua internet')

    resposta = () => Response.json({ message: 'ok' })
    await userEvent.click(await botao('Ativar chave de API'))
    await screen.findByRole('heading', { name: 'Chave de API ativada' })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
