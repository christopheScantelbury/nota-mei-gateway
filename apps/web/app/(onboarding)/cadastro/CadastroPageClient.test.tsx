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
let certificado: { status: number; corpo: unknown }

beforeEach(() => {
  produto = 'mei'
  pedidos.length = 0
  cadastro = { mei_id: 'm1', api_key: 'sk_live_ficticia', api_key_pendente: true }
  certificado = { status: 201, corpo: {} }
  global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    pedidos.push({ url: String(url), init: init ?? {} })
    return String(url).endsWith('/register')
      ? Response.json(cadastro, { status: 201 })
      : Response.json(certificado.corpo, { status: certificado.status })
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
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    ['mei', 'CERTIFICADO_DE_OUTRO_CNPJ', 'Este certificado é de outro CNPJ. Envie o e-CNPJ A1 da empresa'],
    ['outro', 'CERTIFICADO_VENCIDO', 'Este certificado venceu em 14/12/2026. Envie um e-CNPJ A1 dentro da validade'],
  ])('%s: conta criada com %s mostra o motivo', async (p, error, message) => {
    produto = p
    certificado = {
      status: 422,
      corpo: { error, message },
    }
    await preencherEEnviar()
    const aviso = screen.getByRole('alert').textContent
    expect(aviso).toBe(`Conta criada, mas o certificado não foi salvo. ${message}. Você pode enviar o certificado em Configurações.`)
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
