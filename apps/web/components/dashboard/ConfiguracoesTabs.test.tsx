import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams({ aba: 'certificado' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/configuracoes',
}))

import ConfiguracoesTabs from './ConfiguracoesTabs'

const EMPRESA = {
  id: 'e1', cnpj: '11222333000181', razao_social: 'Empresa de Exemplo', email: 'contato@example.com',
  municipio_ibge: '3550308', cert_valid_until: null,
}

async function enviar(status: number, corpo: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(corpo, { status })))
  const { container } = render(<ConfiguracoesTabs mei={EMPRESA} apiKeys={[]} />)
  await userEvent.upload(container.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'a1.pfx'))
  await userEvent.type(container.querySelector<HTMLInputElement>('input[type=password]')!, 'senha')
  await userEvent.click(screen.getByRole('button', { name: 'Upload certificado' }))
}

afterEach(() => vi.unstubAllGlobals())

describe('envio do certificado em Configurações', () => {
  it('primeiro envio diz "enviado"', async () => {
    await enviar(201, {})
    expect(await screen.findByText('Certificado enviado com sucesso.')).toBeTruthy()
  })

  it('troca diz "atualizado"', async () => {
    await enviar(200, {})
    expect(await screen.findByText('Certificado atualizado com sucesso.')).toBeTruthy()
  })

  it('recusa mostra o motivo', async () => {
    await enviar(422, { error: 'CERTIFICADO_VENCIDO', message: 'Este certificado venceu em 14/12/2026' })
    expect(await screen.findByText('Este certificado venceu em 14/12/2026')).toBeTruthy()
  })
})
