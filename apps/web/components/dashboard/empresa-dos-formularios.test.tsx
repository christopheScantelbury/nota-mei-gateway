import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// #347 — os formulários dizem a empresa e mandam o id dela. Dados fictícios.
const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  usePathname: () => '/x',
  useSearchParams: () => new URLSearchParams('aba=api-keys'),
}))

vi.mock('@/components/nota/NBSServicoPicker', () => ({
  default: ({ onSelect }: { onSelect: (codigo: string, descricao: string) => void }) => (
    <button type="button" onClick={() => onSelect('01.01.01.10', 'Suporte mensal')}>Escolher serviço</button>
  ),
}))

import ClienteForm from './ClienteForm'
import RecorrenciaModal from './RecorrenciaModal'
import LinksList from '@/app/(dashboard)/links/LinksList'
import TemplateModal from './TemplateModal'
import APIKeysManager from './APIKeysManager'
import ConfiguracoesTabs from './ConfiguracoesTabs'

const EMPRESA = { id: 'e-b', nome: 'Exemplo B LTDA', cnpj: '11222333000181' }
const SO_UMA = { id: 'e-b', nome: null, cnpj: null }
const FRASE = /Exemplo B LTDA, CNPJ 11\.222\.333\/0001-81/

const AUTOMACAO = {
  id: 'rec-1', nome: 'Mensal', ativo: true, dia_vencimento: 5, proxima_emissao: '2027-01-05',
  servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 100 },
  tomador: { tipo: 'PJ', documento: '11222333000181', razao_social: 'Cliente Exemplo', municipio_ibge: '3550308' },
  enviar_email_tomador: false, email_tomador: null,
}

const buscas: string[] = []
const automacoesPedidas: string[] = []
const enviados: { rota: string; metodo: string; body: Record<string, unknown> }[] = []
beforeEach(() => {
  enviados.length = 0
  buscas.length = 0
  automacoesPedidas.length = 0
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rota = String(input)
    if (init?.method) {
      enviados.push({ rota, metodo: init.method, body: JSON.parse(String(init.body)) })
      if (rota === '/api/keys') return Response.json({ id: 'k-nova', key: 'sk_test_ficticia', prefix: 'sk_test_' }, { status: 201 })
      return Response.json({ id: 'novo', cliente: { id: 'novo' } }, { status: 201 })
    }
    if (rota === '/api/empresa/me') return Response.json({ id: 'e-b', isMei: true, isSimplesNacional: true })
    if (rota === '/api/templates') return Response.json({ templates: [] })
    if (rota.startsWith('/api/clientes/autocomplete')) buscas.push(rota)
    if (rota.startsWith('/api/recorrencias')) {
      automacoesPedidas.push(rota)
      return Response.json({ data: [
        { id: 'r-a', nome: 'Automação da A', empresa_id: 'e-a' },
        { id: 'r-b', nome: 'Automação da B', empresa_id: 'e-b' },
      ] })
    }
    return Response.json({}, { status: 404 })
  }) as unknown as typeof fetch
})

const texto = (re: RegExp) => screen.getAllByText((_, el) => re.test(el?.textContent ?? ''))

describe('formulário de cliente', () => {
  async function cadastrar() {
    await userEvent.type(screen.getByPlaceholderText('00.000.000/0000-00'), '11444777000161')
    await userEvent.type(document.querySelector('input[required]')!, 'Cliente Exemplo')
    await userEvent.click(screen.getByRole('button', { name: 'Cadastrar cliente' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
  }

  it('várias empresas: diz em qual cadastra e manda o id dela', async () => {
    render(<ClienteForm empresa={EMPRESA} />)
    expect(texto(FRASE).length).toBeGreaterThan(0)
    await cadastrar()
    expect(enviados[0].body.empresa_id).toBe('e-b')
  })

  it('uma empresa: manda o id, sem a frase', async () => {
    render(<ClienteForm empresa={SO_UMA} />)
    expect(screen.queryByText(/CNPJ 11\.222/)).toBeNull()
    await cadastrar()
    expect(enviados[0].body.empresa_id).toBe('e-b')
  })

  it('editar não manda a empresa: o cliente fica onde está', async () => {
    render(<ClienteForm initial={{ id: 'c-1', tipo: 'PJ', documento: '11444777000161', razao_social: 'Cliente' }} />)
    await userEvent.click(screen.getByRole('button', { name: 'Salvar alterações' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    expect(enviados[0].metodo).toBe('PATCH')
    expect(enviados[0].body).not.toHaveProperty('empresa_id')
  })
})

describe('modal de automação', () => {
  it('nova: diz a empresa e manda o id dela', async () => {
    const onSaved = vi.fn()
    render(<RecorrenciaModal empresa={EMPRESA} existing={null} onClose={() => {}} onSaved={onSaved} />)
    expect(texto(FRASE).length).toBeGreaterThan(0)
    await userEvent.type(screen.getByLabelText('Nome da automação'), 'Mensal')
    await userEvent.click(screen.getByRole('button', { name: 'Escolher serviço' }))
    await userEvent.type(screen.getByPlaceholderText('0,00'), '10000')
    await userEvent.type(screen.getByLabelText('CNPJ'), '11444777000161')
    await userEvent.type(screen.getByLabelText('Razão social'), 'Cliente Exemplo')
    await userEvent.type(screen.getByLabelText('Email do tomador'), 'cliente@exemplo.com')
    await userEvent.click(screen.getByRole('button', { name: 'Criar' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(enviados[0]).toMatchObject({ rota: '/api/recorrencias', metodo: 'POST', body: { empresa_id: 'e-b' } })
  })

  it('editar não manda a empresa', async () => {
    render(<RecorrenciaModal empresa={EMPRESA} existing={AUTOMACAO} onClose={() => {}} onSaved={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Salvar' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    expect(enviados[0].body).not.toHaveProperty('empresa_id')
  })
})

describe('busca de cliente: traz os da empresa da tela (#372)', () => {
  const buscaPor = async (id: string) => {
    await waitFor(() => expect(buscas.length).toBeGreaterThan(0))
    expect(new URLSearchParams(buscas.at(-1)!.split('?')[1]).get('empresa_id')).toBe(id)
  }
  const automacao = (existing: Record<string, unknown> | null) =>
    render(<RecorrenciaModal empresa={EMPRESA} existing={existing as never} onClose={() => {}} onSaved={() => {}} />)

  it('automação nova: os da empresa da tela', async () => {
    automacao(null)
    await buscaPor('e-b')
  })

  it('automação que já tem empresa: os dela', async () => {
    automacao({ ...AUTOMACAO, empresa_id: 'e-a' })
    await buscaPor('e-a')
  })

  it('automação antiga, da conta toda: os da empresa da tela', async () => {
    automacao({ ...AUTOMACAO, empresa_id: null })
    await buscaPor('e-b')
  })

  it('template: os da empresa que a tela carregou', async () => {
    render(<TemplateModal open onClose={() => {}} onSaved={() => {}} />)
    await waitFor(() => expect(buscas.at(-1)).toContain('empresa_id=e-b'))
  })
})

describe('chave de API (#372)', () => {
  const MEI = { id: 'e-b', cnpj: '', razao_social: '', email: '', municipio_ibge: '', cert_valid_until: null }
  const TELAS = [
    ['API Keys', (e: typeof EMPRESA | typeof SO_UMA) => <APIKeysManager initialKeys={[]} planName="ME Pro" maxKeys={10} empresa={e} />, /\+ /, 'Criar chave'],
    ['Minha empresa', (e: typeof EMPRESA | typeof SO_UMA) => <ConfiguracoesTabs mei={MEI} apiKeys={[]} empresaTipo="ME" planTier="pro" empresa={e} />, /\+ Criar nova API Key/, 'Criar'],
  ] as const

  it.each(TELAS)('%s: diz de qual empresa é e manda o id dela', async (_n, tela, abrir, criar) => {
    render(tela(EMPRESA))
    expect(texto(/^Chaves de Exemplo B LTDA, CNPJ 11\.222\.333\/0001-81$/)).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: abrir }))
    expect(texto(/^A chave será de Exemplo B LTDA, CNPJ/)).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: criar }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    expect(enviados[0]).toMatchObject({ rota: '/api/keys', body: { empresa_id: 'e-b' } })
  })

  it.each(TELAS)('%s, uma empresa: manda o id, sem a frase', async (_n, tela, abrir, criar) => {
    render(tela(SO_UMA))
    await userEvent.click(screen.getByRole('button', { name: abrir }))
    expect(screen.queryByText(/CNPJ 11\.222/)).toBeNull()
    expect(screen.queryByText(/A chave será de/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: criar }))
    await waitFor(() => expect(enviados[0]?.body.empresa_id).toBe('e-b'))
  })
})

describe('modal de link', () => {
  it('diz a empresa, lista só as automações dela e manda o id dela', async () => {
    render(<LinksList initial={[]} empresa={EMPRESA} />)
    await userEvent.click(screen.getByRole('button', { name: '+ Novo link' }))
    expect(texto(FRASE).length).toBeGreaterThan(0)
    await userEvent.type(screen.getByLabelText('Nome do link'), 'Atalho')
    await waitFor(() => expect(screen.getByText('— Escolher —')).toBeTruthy())
    await userEvent.click(screen.getByText('— Escolher —'))
    expect(screen.queryByText(/Automação da A/)).toBeNull()
    expect(automacoesPedidas).toEqual(['/api/recorrencias?empresa_id=e-b'])
    await userEvent.click(await screen.findByText(/Automação da B/))
    await userEvent.click(screen.getByRole('button', { name: 'Criar link' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    expect(enviados[0].body).toMatchObject({ recorrencia_id: 'r-b', empresa_id: 'e-b' })
  })
})
