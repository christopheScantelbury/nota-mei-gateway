import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RecorrenciasList from './RecorrenciasList'

// #410: a tela de automações mostra o estado e a ação de cada caso. Celular e
// computador têm marcação própria; o teste olha a do computador (a tabela).
const api = vi.fn()
const empresa = { id: 'e1', nome: null, cnpj: null }
const rec = (extra: Record<string, unknown> = {}) => ({
  id: 'r1', nome: 'Mensalidade Exemplo', ativo: true, dia_vencimento: 5,
  proxima_emissao: '2026-12-05', servico: { valor: 100 }, tomador: {}, ...extra,
})
const recusada = (codigo: string) =>
  rec({ recusada_em: '2026-12-20T10:00:00Z', recusa_competencia: '2026-12', recusa_codigo: codigo, recusa_motivo: 'Motivo fictício.' })
const desktop = () => within(screen.getByRole('list', { name: 'Automações' }))
const abrir = (r: ReturnType<typeof rec>) => render(<RecorrenciasList initialData={[r]} empresa={empresa} />)

beforeEach(() => {
  api.mockReset().mockResolvedValue(new Response('{"ok":true}', { status: 202 }))
  vi.stubGlobal('fetch', api)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('automações: estados', () => {
  it('linha sem as colunas novas aparece como hoje', () => {
    abrir(rec())
    expect(desktop().getByText('Ativa')).toBeInTheDocument()
    expect(desktop().queryByRole('button', { name: /Tentar novamente/ })).not.toBeInTheDocument()
  })

  it('aguardando certificado leva ao envio', () => {
    abrir(rec({ pendente_certificado_desde: '2026-12-10T10:00:00Z' }))
    expect(desktop().getByRole('link', { name: 'Enviar certificado' })).toHaveAttribute('href', '/configuracoes?aba=certificado')
  })

  it('tentar novamente: um pedido só no clique duplo, retorno claro e o botão sai', async () => {
    let responder!: (r: Response) => void
    api.mockReturnValue(new Promise<Response>(r => { responder = r }))
    abrir(recusada('SEM_RESPOSTA'))
    const botao = desktop().getByRole('button', { name: 'Tentar novamente: Mensalidade Exemplo' })
    await userEvent.dblClick(botao)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('/api/recorrencias/r1/tentar-novamente', { method: 'POST' })
    expect(botao).toBeDisabled()
    responder(new Response('{}', { status: 202 }))
    await waitFor(() => expect(desktop().getByText('Pedido recebido')).toBeInTheDocument())
    expect(desktop().getByText(/em até 1 hora/)).toBeInTheDocument()
    expect(desktop().queryByRole('button', { name: /Tentar novamente/ })).not.toBeInTheDocument()
    // Não escreve campo de controle: nenhum PUT.
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('sem confirmação: o botão só libera depois de marcar que conferiu no portal', async () => {
    abrir(recusada('SEM_CONFIRMACAO'))
    const botao = desktop().getByRole('button', { name: /Tentar novamente/ })
    expect(botao).toBeDisabled()
    expect(desktop().getByRole('link', { name: /portal nacional/i })).toHaveAttribute('href', 'https://www.nfse.gov.br/EmissorNacional')
    await userEvent.click(desktop().getByRole('checkbox', { name: 'Já conferi no portal nacional' }))
    await userEvent.click(botao)
    await waitFor(() => expect(desktop().getByText('Pedido recebido')).toBeInTheDocument())
  })

  it.each([
    [404, 'Não encontramos essa automação. Atualize a página.'],
    [409, 'Essa automação não precisa mais de uma nova tentativa. Atualize a página.'],
  ])('erro %i aparece como alerta e o botão continua', async (status, message) => {
    api.mockResolvedValue(new Response(JSON.stringify({ message }), { status }))
    abrir(recusada('SEM_RESPOSTA'))
    await userEvent.click(desktop().getByRole('button', { name: /Tentar novamente/ }))
    expect(await desktop().findByRole('alert')).toHaveTextContent(message)
    expect(desktop().getByRole('button', { name: /Tentar novamente/ })).toBeEnabled()
  })

  it('sem rede: avisa sem afirmar que o pedido falhou', async () => {
    api.mockRejectedValue(new Error('rede'))
    abrir(recusada('SEM_RESPOSTA'))
    await userEvent.click(desktop().getByRole('button', { name: /Tentar novamente/ }))
    expect(await desktop().findByRole('alert')).toHaveTextContent('Não conseguimos confirmar o pedido')
  })

  it('corrigir os dados abre a automação para editar', async () => {
    abrir(recusada('DADOS_INVALIDOS'))
    await userEvent.click(desktop().getByRole('button', { name: 'Corrigir os dados: Mensalidade Exemplo' }))
    expect(screen.getByRole('dialog', { name: 'Editar automação' })).toBeInTheDocument()
  })
})
