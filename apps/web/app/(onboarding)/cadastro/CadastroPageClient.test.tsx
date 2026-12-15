import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

let produto = 'mei'
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams({ produto }) }))
vi.mock('@/components/ui/CepMunicipioInput', () => ({
  CepMunicipioInput: ({ onChange }: { onChange: (codigo: string, nome: string, uf: string) => void }) => (
    <button type="button" onClick={() => onChange('3550308', 'São Paulo', 'SP')}>Escolher município</button>
  ),
}))

import { CadastroPageInner } from './CadastroPageClient'

const pedidos: { url: string; init: RequestInit }[] = []
let cadastro: Record<string, unknown>

beforeEach(() => {
  produto = 'mei'
  pedidos.length = 0
  cadastro = { mei_id: 'm1', api_key: 'sk_live_ficticia', api_key_pendente: true }
  global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    pedidos.push({ url: String(url), init: init ?? {} })
    return Response.json(String(url).endsWith('/register') ? cadastro : {}, { status: 201 })
  }) as unknown as typeof fetch
})

async function preencherEEnviar() {
  const { container } = render(<CadastroPageInner />)
  await userEvent.type(screen.getByPlaceholderText('XX.XXX.XXX/XXXX-XX'), '11222333000181')
  await userEvent.type(screen.getByPlaceholderText(/^Nome d/), 'Empresa de Exemplo')
  await userEvent.type(screen.getByPlaceholderText('contato@empresa.com'), 'Contato@example.com')
  await userEvent.click(screen.getByRole('button', { name: /Próximo/ }))
  await userEvent.click(screen.getByRole('button', { name: 'Escolher município' }))
  await userEvent.click(screen.getByRole('button', { name: /Próximo/ }))
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'a1.pfx'))
  await userEvent.type(screen.getByPlaceholderText(/Senha do arquivo/), 'senha')
  await userEvent.click(screen.getByRole('button', { name: /Criar conta/ }))
  await screen.findByRole('heading', { name: 'Conta criada com sucesso!' })
}

describe('cadastro pelo site', () => {
  it('MEI: envia o certificado com a chave do cadastro e termina sem falar em chave', async () => {
    await preencherEEnviar()
    expect(pedidos.map(p => new URL(p.url).pathname)).toEqual(['/v1/auth/register', '/v1/auth/certificate'])
    expect(pedidos[1].init.headers).toEqual({ Authorization: 'Bearer sk_live_ficticia' })
    expect(screen.queryByText(/sk_live_/)).toBeNull()
    expect(screen.queryByText(/Falta ativar/)).toBeNull()
  })

  it('API: mostra a chave e diz que falta ativar', async () => {
    produto = 'outro'
    await preencherEEnviar()
    expect(screen.getByText('sk_live_ficticia')).toBeTruthy()
    expect(screen.getByText(/Falta ativar a chave/).parentElement?.textContent).toContain('contato@example.com')
  })

  it('API anterior, sem o campo novo: não fala em ativação', async () => {
    produto = 'outro'
    delete cadastro.api_key_pendente
    await preencherEEnviar()
    expect(screen.getByText('sk_live_ficticia')).toBeTruthy()
    expect(screen.queryByText(/Falta ativar/)).toBeNull()
  })
})
