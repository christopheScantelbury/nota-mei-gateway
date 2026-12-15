import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

// Parâmetros da URL trocados por teste (?de=, ?template=)
let params = new URLSearchParams()
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/notas/nova',
}))

import NovaNota from './page'
import { salvarValorHoraTomador, CHAVE_STORAGE_VALOR_HORA } from '@/lib/horas'

const TRECHO = 'QUANTIDADE DE HORAS TRABALHADAS: 37,5 HORAS. VALOR DA HORA: R$ 120,00. COMPETÊNCIA: 12/2026.'
const EMPRESA_ID = '00000000-0000-4000-8000-000000000001'
// Dados fictícios (CNPJ de exemplo com dígitos válidos)
const TOMADOR = {
  tipo: 'PJ' as const,
  documento: '11222333000181',
  razao_social: 'Cliente Exemplo LTDA',
  email: 'financeiro@exemplo.com',
  municipio_ibge: '3550308',
}

type Rotas = Record<string, () => Promise<Response> | Response>
let rotas: Rotas = {}
const enviados: { url: string; body: Record<string, unknown> }[] = []

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function adiado() {
  let resolver!: (r: Response) => void
  const promessa = new Promise<Response>(r => { resolver = r })
  return { promessa, resolver }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 13))
  window.localStorage.clear()
  params = new URLSearchParams()
  enviados.length = 0
  rotas = {}
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/nfse' && init?.method === 'POST') {
      enviados.push({ url, body: JSON.parse(String(init.body)) })
      return json({ nota_id: 'nota-teste', status: 'PROCESSANDO' }, 202)
    }
    const rota = Object.keys(rotas).find(r => url.startsWith(r))
    return rota ? rotas[rota]() : json({}, 404)
  }) as unknown as typeof fetch
})

async function ligarHoras(user: ReturnType<typeof userEvent.setup>, horas = '37,5', valor = '120') {
  await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
  await user.type(screen.getByPlaceholderText('37,5'), horas)
  await user.type(screen.getByLabelText('Valor da hora'), valor)
}

const descricao = () => screen.getByPlaceholderText(/Descreva o serviço/) as HTMLTextAreaElement
const valorServico = () => (screen.getByLabelText('Valor do serviço') as HTMLInputElement).value

describe('#308 — nova nota calculada por horas', () => {
  it('calcula o valor, põe o trecho padrão no início e atualiza quando as horas mudam', async () => {
    const user = userEvent.setup()
    render(<NovaNota />)

    await user.type(descricao(), 'Suporte ao sistema')
    await ligarHoras(user)

    expect(descricao().value).toBe(`${TRECHO}\nSuporte ao sistema`)
    expect(valorServico()).toBe('4.500,00')

    const horas = screen.getByPlaceholderText('37,5')
    await user.clear(horas)
    await user.type(horas, '40')
    expect(descricao().value).toBe(
      'QUANTIDADE DE HORAS TRABALHADAS: 40 HORAS. VALOR DA HORA: R$ 120,00. COMPETÊNCIA: 12/2026.\nSuporte ao sistema',
    )
    expect(valorServico()).toBe('4.800,00')
  })

  it('horas zero mostra erro no campo e não calcula', async () => {
    const user = userEvent.setup()
    render(<NovaNota />)
    await ligarHoras(user, '0')
    expect(screen.getByText('As horas devem ser maiores que zero')).toBeTruthy()
    expect(descricao().value).toBe('')
  })

  it('avisa quando a descrição passa do limite da DPS', async () => {
    render(<NovaNota />)
    const user = userEvent.setup()
    await user.click(descricao())
    await user.paste('x'.repeat(2001))
    expect(screen.getByRole('alert').textContent).toMatch(/limite de 2000 caracteres/)
  })

  it('template escolhido no modo horas não troca o valor calculado, e o payload leva a multiplicação', async () => {
    rotas['/api/templates'] = () => json({
      templates: [{
        id: 'tpl-1', mei_id: 'x', nome: 'Mensal', descricao: null,
        servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Desenvolvimento de software', valor: 999, aliquota_iss: 2 },
        tomador: TOMADOR, webhook_url: null, ativo: true, created_at: '', updated_at: '',
      }],
    })
    const user = userEvent.setup()
    render(<NovaNota />)
    await ligarHoras(user)

    await user.click(await screen.findByRole('button', { name: 'Usar template' }))
    await user.click(screen.getByRole('button', { name: 'Mensal' }))

    expect(descricao().value).toBe(`${TRECHO}\nDesenvolvimento de software`)
    expect(valorServico()).toBe('4.500,00')

    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    const servico = enviados[0].body.servico as { valor: number; discriminacao: string }
    expect(servico.valor).toBe(4500)
    expect(servico.discriminacao).toBe(`${TRECHO}\nDesenvolvimento de software`)
  })

  it('nota copiada (?de=) que chega com o modo horas ligado mantém a multiplicação e o trecho', async () => {
    params = new URLSearchParams('de=nota-anterior')
    const rascunho = adiado()
    rotas['/api/nfse/nota-anterior/rascunho'] = () => rascunho.promessa
    const user = userEvent.setup()
    render(<NovaNota />)
    await ligarHoras(user)

    await act(async () => {
      rascunho.resolver(json({
        servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 999, aliquota_iss: null },
        tomador: TOMADOR, competencia: '2026-11', iss_retido: null, completo: true,
      }))
    })

    const trechoNov = TRECHO.replace('12/2026', '11/2026')
    await waitFor(() => expect(descricao().value).toBe(`${trechoNov}\nSuporte mensal`))
    expect(valorServico()).toBe('4.500,00')

    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    expect((enviados[0].body.servico as { valor: number }).valor).toBe(4500)
    expect(enviados[0].body.competencia).toBe('2026-11')
  })

  it('trecho editado: não acrescenta outro, avisa e reaplica sem apagar o texto livre', async () => {
    const user = userEvent.setup()
    render(<NovaNota />)
    await user.type(descricao(), 'Suporte')
    await ligarHoras(user)
    expect(descricao().value).toBe(`${TRECHO}\nSuporte`)

    // usuário mexe no trecho gerado
    const editada = `${TRECHO.replace('37,5 HORAS', '37,5 HORAS (ajuste)')}\nSuporte`
    await user.clear(descricao())
    await user.click(descricao())
    await user.paste(editada)
    expect(screen.getByText('O texto das horas foi editado; atualize a descrição.')).toBeTruthy()

    // nova mudança de horas não acrescenta um segundo trecho
    const horas = screen.getByPlaceholderText('37,5')
    await user.clear(horas)
    await user.type(horas, '40')
    expect(descricao().value).toBe(editada)
    expect(descricao().value.match(/QUANTIDADE DE HORAS TRABALHADAS/g)).toHaveLength(1)
    expect(valorServico()).toBe('4.800,00')

    await user.click(screen.getByRole('button', { name: 'Reaplicar texto padrão' }))
    expect(descricao().value).toBe(
      'QUANTIDADE DE HORAS TRABALHADAS: 40 HORAS. VALOR DA HORA: R$ 120,00. COMPETÊNCIA: 12/2026.\nSuporte',
    )
    expect(screen.queryByText('O texto das horas foi editado; atualize a descrição.')).toBeNull()
  })

  it('traz o último valor da hora da conta para o tomador', async () => {
    rotas['/api/empresa/me'] = () => json({ id: EMPRESA_ID, tipo: 'MEI', regime_tributario: 'SIMPLES_MEI', plano: 'Pro' })
    await salvarValorHoraTomador(EMPRESA_ID, TOMADOR.documento, '150.00')
    const user = userEvent.setup()
    render(<NovaNota />)
    await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
    await user.type(screen.getByPlaceholderText('00.000.000/0000-00'), TOMADOR.documento)
    await waitFor(() => expect(screen.getByText('Último valor usado para este tomador.')).toBeTruthy())
    expect((screen.getByLabelText('Valor da hora') as HTMLInputElement).value).toBe('150,00')
  })

  // Formulário completo via nota copiada (?de=), já com o modo horas ligado
  async function formularioCompletoComHoras(user: ReturnType<typeof userEvent.setup>) {
    params = new URLSearchParams('de=nota-anterior')
    rotas['/api/nfse/nota-anterior/rascunho'] = () => json({
      servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 999, aliquota_iss: null },
      tomador: TOMADOR, competencia: '2026-12', iss_retido: null, completo: true,
    })
    render(<NovaNota />)
    await waitFor(() => expect(descricao().value).toBe('Suporte mensal'))
    await ligarHoras(user)
    expect(descricao().value).toBe(`${TRECHO}\nSuporte mensal`)
  }

  const EDITADA = `${TRECHO.replace('37,5 HORAS', '37,5 HORAS (ajuste)')}\nSuporte mensal`
  const BLOQUEIO = /reaplique o texto padrão ou marque "Manter minha descrição como está"/

  async function editarTrechoEMudarHoras(user: ReturnType<typeof userEvent.setup>, horasNovas: string) {
    await user.clear(descricao())
    await user.click(descricao())
    await user.paste(EDITADA)
    const horas = screen.getByPlaceholderText('37,5')
    await user.clear(horas)
    await user.type(horas, horasNovas)
  }

  it('bloqueia a emissão com a descrição em 37,5 h e as horas em 40; a caixa "manter" libera e desmarca se as horas mudarem', async () => {
    const user = userEvent.setup()
    await formularioCompletoComHoras(user)
    await editarTrechoEMudarHoras(user, '40')

    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    expect(screen.getByText(BLOQUEIO)).toBeTruthy()
    expect(enviados).toHaveLength(0)

    const manter = screen.getByRole('checkbox', { name: /Manter minha descrição como está/ }) as HTMLInputElement
    await user.click(manter)
    expect(manter.checked).toBe(true)

    // horas mudam de novo: a caixa volta a desmarcar e o envio volta a bloquear
    const horas = screen.getByPlaceholderText('37,5')
    await user.type(horas, '1') // 401
    expect((screen.getByRole('checkbox', { name: /Manter minha descrição/ }) as HTMLInputElement).checked).toBe(false)
    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    expect(enviados).toHaveLength(0)

    await user.clear(horas)
    await user.type(horas, '40')
    await user.click(screen.getByRole('checkbox', { name: /Manter minha descrição/ }))
    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    const servico = enviados[0].body.servico as { valor: number; discriminacao: string }
    expect(servico.valor).toBe(4800)
    expect(servico.discriminacao).toBe(EDITADA)
  })

  it('"Reaplicar texto padrão" libera a emissão com o trecho atualizado', async () => {
    const user = userEvent.setup()
    await formularioCompletoComHoras(user)
    await editarTrechoEMudarHoras(user, '40')

    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    expect(enviados).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Reaplicar texto padrão' }))
    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    const servico = enviados[0].body.servico as { valor: number; discriminacao: string }
    expect(servico.valor).toBe(4800)
    expect(servico.discriminacao).toBe(
      'QUANTIDADE DE HORAS TRABALHADAS: 40 HORAS. VALOR DA HORA: R$ 120,00. COMPETÊNCIA: 12/2026.\nSuporte mensal',
    )
  })

  it('várias empresas sem preferência (409): calcula e emite sem lembrar o valor da hora', async () => {
    rotas['/api/empresa/me'] = () => json({ error: 'EMPRESA_NAO_SELECIONADA' }, 409)
    const user = userEvent.setup()
    await formularioCompletoComHoras(user)
    expect(screen.queryByText('Último valor usado para este tomador.')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    expect((enviados[0].body.servico as { valor: number }).valor).toBe(4500)
    expect(window.localStorage.getItem(CHAVE_STORAGE_VALOR_HORA)).toBeNull()
  })

  describe('valor da hora lembrado não passa de um tomador para outro (QA da PR #312)', () => {
    // Segundo tomador fictício, sem valor salvo (CNPJ de exemplo com dígitos válidos)
    const OUTRO_DOC = '11444777000161'
    const valorHoraCampo = () => (screen.getByLabelText('Valor da hora') as HTMLInputElement).value

    async function notaComValorLembrado(user: ReturnType<typeof userEvent.setup>) {
      rotas['/api/empresa/me'] = () => json({ id: EMPRESA_ID, tipo: 'MEI', regime_tributario: 'SIMPLES_MEI', plano: 'Pro' })
      await salvarValorHoraTomador(EMPRESA_ID, TOMADOR.documento, '130.00')
      params = new URLSearchParams('de=nota-anterior')
      rotas['/api/nfse/nota-anterior/rascunho'] = () => json({
        servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 999, aliquota_iss: null },
        tomador: TOMADOR, competencia: '2026-12', iss_retido: null, completo: true,
      })
      render(<NovaNota />)
      await waitFor(() => expect(descricao().value).toBe('Suporte mensal'))
      await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
      await user.type(screen.getByPlaceholderText('37,5'), '10')
      await waitFor(() => expect(valorHoraCampo()).toBe('130,00'))
      expect(valorServico()).toBe('1.300,00')
    }

    async function trocarTomador(user: ReturnType<typeof userEvent.setup>) {
      const doc = screen.getByPlaceholderText('00.000.000/0000-00')
      await user.clear(doc)
      await user.type(doc, OUTRO_DOC)
      const nome = screen.getByPlaceholderText('Empresa Cliente LTDA')
      await user.clear(nome)
      await user.type(nome, 'Outro Cliente Exemplo LTDA')
    }

    it('trocar para um tomador sem valor salvo limpa o valor que veio da memória e não emite com ele', async () => {
      const user = userEvent.setup()
      await notaComValorLembrado(user)
      await trocarTomador(user)

      await waitFor(() => expect(valorHoraCampo()).toBe(''))
      expect(screen.queryByText('Último valor usado para este tomador.')).toBeNull()
      expect(valorServico()).toBe('')
      // o trecho padrão com o valor de B sai da descrição junto
      expect(descricao().value).toBe('Suporte mensal')

      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      expect(screen.getByText('Informe o valor da hora')).toBeTruthy()
      expect(enviados).toHaveLength(0)

      // com o valor digitado para o novo tomador, emite com ele
      await user.type(screen.getByLabelText('Valor da hora'), '90')
      expect(descricao().value).toBe(
        'QUANTIDADE DE HORAS TRABALHADAS: 10 HORAS. VALOR DA HORA: R$ 90,00. COMPETÊNCIA: 12/2026.\nSuporte mensal',
      )
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      await waitFor(() => expect(enviados).toHaveLength(1))
      expect((enviados[0].body.servico as { valor: number }).valor).toBe(900)
      expect((enviados[0].body.tomador as { documento: string }).documento).toBe(OUTRO_DOC)
    })

    it('"Valor fixo": trocar o tomador depois de sair do modo horas não leva o total nem o trecho de B', async () => {
      const user = userEvent.setup()
      await notaComValorLembrado(user)
      await user.click(screen.getByRole('radio', { name: 'Valor fixo' }))
      await trocarTomador(user)

      await waitFor(() => expect(descricao().value).toBe('Suporte mensal'))
      expect(valorServico()).toBe('')
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      expect(enviados).toHaveLength(0)

      await user.type(screen.getByLabelText('Valor do serviço'), '500')
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      await waitFor(() => expect(enviados).toHaveLength(1))
      const servico = enviados[0].body.servico as { valor: number; discriminacao: string }
      expect(servico.valor).toBe(500)
      expect(servico.discriminacao).toBe('Suporte mensal')
      expect(servico.discriminacao).not.toContain('130,00')
    })

    it('variante: troca no modo horas, depois "Valor fixo" com 500 — a descrição não leva o preço de B', async () => {
      const user = userEvent.setup()
      await notaComValorLembrado(user)
      await trocarTomador(user)
      await waitFor(() => expect(valorHoraCampo()).toBe(''))
      await user.click(screen.getByRole('radio', { name: 'Valor fixo' }))
      await user.clear(screen.getByLabelText('Valor do serviço'))
      await user.type(screen.getByLabelText('Valor do serviço'), '500')
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      await waitFor(() => expect(enviados).toHaveLength(1))
      const servico = enviados[0].body.servico as { valor: number; discriminacao: string }
      expect(servico.valor).toBe(500)
      expect(servico.discriminacao).not.toContain('130,00')
    })

    it('"Valor fixo" digitado à mão continua ao trocar de tomador', async () => {
      const user = userEvent.setup()
      await notaComValorLembrado(user)
      await user.click(screen.getByRole('radio', { name: 'Valor fixo' }))
      await user.clear(screen.getByLabelText('Valor do serviço'))
      await user.type(screen.getByLabelText('Valor do serviço'), '700')
      await trocarTomador(user)
      await waitFor(() => expect(descricao().value).toBe('Suporte mensal'))
      expect(valorServico()).toBe('700,00')
    })

    // Origem do valor do serviço (Revisor da PR #312): decide quem fez o
    // valor, não o número. Total da memória de B: 10 h × R$ 130,00 = R$ 1.300,00.
    describe('origem do valor do serviço na troca de tomador', () => {
      it('valor fixo digitado à mão igual ao total calculado continua', async () => {
        const user = userEvent.setup()
        await notaComValorLembrado(user)
        await user.click(screen.getByRole('radio', { name: 'Valor fixo' }))
        const campo = screen.getByLabelText('Valor do serviço')
        await user.clear(campo)
        await user.type(campo, '1300')
        await trocarTomador(user)

        await waitFor(() => expect(descricao().value).toBe('Suporte mensal'))
        expect(valorServico()).toBe('1.300,00')
        await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
        await waitFor(() => expect(enviados).toHaveLength(1))
        expect((enviados[0].body.servico as { valor: number }).valor).toBe(1300)
      })

      it('valor calculado sai, mesmo depois de focar e sair do campo sem editar', async () => {
        const user = userEvent.setup()
        await notaComValorLembrado(user)
        await user.click(screen.getByRole('radio', { name: 'Valor fixo' }))
        await user.click(screen.getByLabelText('Valor do serviço'))
        await user.tab()
        expect(valorServico()).toBe('1.300,00')
        await trocarTomador(user)

        await waitFor(() => expect(valorServico()).toBe(''))
        await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
        expect(enviados).toHaveLength(0)
      })

      it('valor do template continua', async () => {
        rotas['/api/templates'] = () => json({
          templates: [{
            id: 'tpl-1', mei_id: 'x', nome: 'Mensal', descricao: null,
            servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Desenvolvimento de software', valor: 1300, aliquota_iss: 2 },
            tomador: null, webhook_url: null, ativo: true, created_at: '', updated_at: '',
          }],
        })
        const user = userEvent.setup()
        await notaComValorLembrado(user)
        await user.click(screen.getByRole('radio', { name: 'Valor fixo' }))
        await user.click(await screen.findByRole('button', { name: 'Usar template' }))
        await user.click(screen.getByRole('button', { name: 'Mensal' }))
        expect(descricao().value).toBe('Desenvolvimento de software')
        // passar pelo campo (Tab) formata "1300" como "1300.00", igual ao total
        await user.click(screen.getByLabelText('Valor do serviço'))
        await user.tab()
        await trocarTomador(user)

        expect(valorServico()).toBe('1.300,00')
        expect(descricao().value).toBe('Desenvolvimento de software')
        await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
        await waitFor(() => expect(enviados).toHaveLength(1))
        expect((enviados[0].body.servico as { valor: number }).valor).toBe(1300)
      })

      it('valor da nota copiada (?de=) continua', async () => {
        rotas['/api/empresa/me'] = () => json({ id: EMPRESA_ID, tipo: 'MEI', regime_tributario: 'SIMPLES_MEI', plano: 'Pro' })
        await salvarValorHoraTomador(EMPRESA_ID, TOMADOR.documento, '130.00')
        params = new URLSearchParams('de=nota-anterior')
        const rascunho = adiado()
        rotas['/api/nfse/nota-anterior/rascunho'] = () => rascunho.promessa
        const user = userEvent.setup()
        render(<NovaNota />)
        await user.type(screen.getByPlaceholderText('00.000.000/0000-00'), TOMADOR.documento)
        await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
        await user.type(screen.getByPlaceholderText('37,5'), '10')
        await waitFor(() => expect(valorServico()).toBe('1.300,00'))
        await user.click(screen.getByRole('radio', { name: 'Valor fixo' }))

        // a nota copiada chega depois, já no "Valor fixo", com o mesmo número
        await act(async () => {
          rascunho.resolver(json({
            servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 1300, aliquota_iss: null },
            tomador: TOMADOR, competencia: '2026-12', iss_retido: null, completo: true,
          }))
        })
        await waitFor(() => expect(descricao().value).toBe('Suporte mensal'))
        await user.click(screen.getByLabelText('Valor do serviço'))
        await user.tab()
        await trocarTomador(user)

        expect(valorServico()).toBe('1.300,00')
        // a memória de B saiu mesmo: de volta ao modo horas, o valor da hora está vazio
        await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
        expect(valorHoraCampo()).toBe('')
      })
    })

    it('trocar para um tomador com valor salvo traz o valor dele, não o do anterior', async () => {
      await salvarValorHoraTomador(EMPRESA_ID, OUTRO_DOC, '200.00')
      const user = userEvent.setup()
      await notaComValorLembrado(user)
      await trocarTomador(user)
      await waitFor(() => expect(valorHoraCampo()).toBe('200,00'))
      expect(valorServico()).toBe('2.000,00')
      expect(screen.getByText('Último valor usado para este tomador.')).toBeTruthy()
    })

    it('valor digitado à mão pelo emissor continua ao trocar de tomador', async () => {
      const user = userEvent.setup()
      await notaComValorLembrado(user)
      const campo = screen.getByLabelText('Valor da hora')
      await user.clear(campo)
      await user.type(campo, '140')
      await trocarTomador(user)

      expect(valorHoraCampo()).toBe('140,00')
      expect(valorServico()).toBe('1.400,00')
    })
  })

  describe('entrada das horas e total zero (QA da PR #312)', () => {
    const horasCampo = () => screen.getByPlaceholderText('37,5') as HTMLInputElement

    const AVISOS = [
      'As horas não podem ser negativas',
      'Use no máximo 2 casas decimais (ex.: 37,5)',
      'Formato inválido: use a vírgula só para as casas decimais (ex.: 37,5)',
      'Complete as horas (ex.: 37,5)',
    ]
    // O que a tela mostra para as horas: texto do campo, aviso e o resumo "X h × R$ Y"
    function estadoHoras() {
      return {
        campo: horasCampo().value,
        avisos: AVISOS.filter(a => screen.queryByText(a)),
        resumo: screen.getByText(/h × R\$|Informe as horas/).textContent,
      }
    }

    // digitar tecla por tecla e colar o mesmo texto dão o mesmo resultado
    it.each([
      ['1.000', '1000 h × R$ 160,00 = R$ 160.000,00'],
      ['12.345', '12345 h × R$ 160,00 = R$ 1.975.200,00'],
      ['37.5', '37,5 h × R$ 160,00 = R$ 6.000,00'],
      ['1,5', '1,5 h × R$ 160,00 = R$ 240,00'],
      ['1.000,5', '1000,5 h × R$ 160,00 = R$ 160.080,00'],
      ['-5', 'As horas não podem ser negativas'],
      ['1,555', 'Use no máximo 2 casas decimais (ex.: 37,5)'],
      ['1,2,3', 'Formato inválido: use a vírgula só para as casas decimais (ex.: 37,5)'],
    ])('digitar tecla por tecla = colar: "%s" → %s', async (texto, esperado) => {
      const user = userEvent.setup()
      render(<NovaNota />)
      await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
      await user.type(screen.getByLabelText('Valor da hora'), '160')

      await user.type(horasCampo(), texto)
      const digitado = estadoHoras()
      await user.clear(horasCampo())
      await user.click(horasCampo())
      await user.paste(texto)
      const colado = estadoHoras()

      expect(digitado).toEqual(colado)
      expect(digitado.campo).toBe(texto) // o campo não é reescrito enquanto digita
      if (esperado.includes(' h × R$ ')) {
        expect(digitado.resumo).toContain(esperado)
        expect(digitado.avisos).toEqual([])
      } else {
        expect(digitado.avisos).toEqual([esperado])
        expect(digitado.resumo).not.toMatch(/h × R\$/) // sem valor calculado
      }
    })

    it('"1.000" digitado tecla por tecla emite 1000 horas, e o resumo mostra o que vai no payload', async () => {
      const user = userEvent.setup()
      await formularioCompletoComHoras(user)
      await user.clear(horasCampo())
      await user.type(horasCampo(), '1.000')
      expect(screen.getByText(/h × R\$/).textContent).toContain('1000 h × R$ 120,00 = R$ 120.000,00')
      expect(horasCampo().value).toBe('1.000') // sem reescrever enquanto digita
      await user.tab()
      expect(horasCampo().value).toBe('1000') // normalizado só no blur

      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      await waitFor(() => expect(enviados).toHaveLength(1))
      const servico = enviados[0].body.servico as { valor: number; discriminacao: string }
      expect(servico.valor).toBe(120000)
      expect(servico.discriminacao).toMatch(/^QUANTIDADE DE HORAS TRABALHADAS: 1000 HORAS\. VALOR DA HORA: R\$ 120,00\./)
    })

    it('estado intermediário ("1.", "-") não avisa enquanto digita, mas não é enviado', async () => {
      const user = userEvent.setup()
      await formularioCompletoComHoras(user)
      for (const parcial of ['1.', '-']) {
        await user.clear(horasCampo())
        await user.type(horasCampo(), parcial)
        expect(AVISOS.filter(a => screen.queryByText(a))).toEqual([])
        await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
        expect(screen.getByText('Complete as horas (ex.: 37,5)')).toBeTruthy()
        expect(enviados).toHaveLength(0)
      }
    })

    it.each(['-5', '1,555', '1,2,3'])('com "%s" no campo (aviso na tela), o envio fica bloqueado', async texto => {
      const user = userEvent.setup()
      await formularioCompletoComHoras(user) // 37,5 h válidas antes
      await user.clear(horasCampo())
      await user.type(horasCampo(), texto)
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      expect(AVISOS.filter(a => screen.queryByText(a))).toHaveLength(1)
      expect(enviados).toHaveLength(0)
    })

    it('total R$ 0,00 (0,25 h × R$ 0,01) não é enviado', async () => {
      const user = userEvent.setup()
      await formularioCompletoComHoras(user)
      const horas = horasCampo()
      await user.clear(horas)
      await user.type(horas, '0,25')
      const valor = screen.getByLabelText('Valor da hora')
      await user.clear(valor)
      await user.type(valor, '0,01')
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      expect(screen.getByText('Horas × valor da hora dá R$ 0,00: aumente as horas ou o valor da hora')).toBeTruthy()
      expect(enviados).toHaveLength(0)
    })
  })

  describe('"Manter minha descrição como está" vale só para o estado confirmado', () => {
    const caixa = () => screen.getByRole('checkbox', { name: /Manter minha descrição/ }) as HTMLInputElement

    it('marcar e editar a descrição: desmarca e bloqueia', async () => {
      const user = userEvent.setup()
      await formularioCompletoComHoras(user)
      await editarTrechoEMudarHoras(user, '40')
      await user.click(caixa())
      expect(caixa().checked).toBe(true)

      await user.type(descricao(), ' extra')
      expect(caixa().checked).toBe(false)
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      expect(screen.getByText(BLOQUEIO)).toBeTruthy()
      expect(enviados).toHaveLength(0)
    })

    it('marcar e voltar as horas ao valor original (de uma vez): desmarca e continua bloqueado', async () => {
      const user = userEvent.setup()
      await formularioCompletoComHoras(user)
      await editarTrechoEMudarHoras(user, '40')
      await user.click(caixa())

      const horas = screen.getByPlaceholderText('37,5')
      await user.clear(horas)
      await user.click(horas)
      await user.paste('37,5') // mesmo trecho do último gerado: não passa por trecho !== ultimo
      expect(caixa().checked).toBe(false)
      expect(valorServico()).toBe('4.500,00')
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      expect(enviados).toHaveLength(0)

      // confirmando de novo, libera com o estado coerente
      await user.click(caixa())
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      await waitFor(() => expect(enviados).toHaveLength(1))
      const servico = enviados[0].body.servico as { valor: number; discriminacao: string }
      expect(servico.valor).toBe(4500)
      expect(servico.discriminacao).toBe(EDITADA)
    })

    it('marcar e enviar sem mudar nada: libera', async () => {
      const user = userEvent.setup()
      await formularioCompletoComHoras(user)
      await editarTrechoEMudarHoras(user, '40')
      await user.click(caixa())
      await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
      await waitFor(() => expect(enviados).toHaveLength(1))
      expect((enviados[0].body.servico as { valor: number }).valor).toBe(4800)
    })
  })
})

describe('#313 — o valor colado é o que aparece na tela e o que vai no envio', () => {
  // Formulário completo via nota copiada (?de=), com centavo final zero
  async function abrirPreenchido() {
    params = new URLSearchParams('de=nota-anterior')
    rotas['/api/nfse/nota-anterior/rascunho'] = () => json({
      servico: { codigo_nbs: '01.01.01.10', discriminacao: 'Suporte mensal', valor: 999.9, aliquota_iss: null },
      tomador: TOMADOR, competencia: '2026-12', iss_retido: null, completo: true,
    })
    const user = userEvent.setup()
    render(<NovaNota />)
    // o valor aparece um instante depois da descrição
    await waitFor(() => {
      expect(descricao().value).toBe('Suporte mensal')
      expect(valorServico()).toBe('999,90')
    })
    return user
  }
  async function emitir(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: 'Emitir nota' }))
    await waitFor(() => expect(enviados).toHaveLength(1))
    return (enviados[0].body.servico as { valor: number }).valor
  }

  it('valor do serviço: cola por cima do valor preenchido', async () => {
    const user = await abrirPreenchido()
    await user.tripleClick(screen.getByLabelText('Valor do serviço'))
    await user.paste('R$ 1.234,56')
    await user.click(descricao())
    expect(valorServico()).toBe('1.234,56')
    expect(await emitir(user)).toBe(1234.56)
  })

  it('valor do serviço: texto inválido mantém o valor, e 999,90 aparece com duas casas', async () => {
    const user = await abrirPreenchido()
    expect(valorServico()).toBe('999,90')
    await user.tripleClick(screen.getByLabelText('Valor do serviço'))
    await user.paste('-1.234,56')
    await user.click(descricao())
    expect(valorServico()).toBe('999,90')
    expect(await emitir(user)).toBe(999.9)
  })

  it('valor da hora: colar "1.234,56" com 2 horas emite 2.469,12', async () => {
    const user = await abrirPreenchido()
    await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
    await user.type(screen.getByPlaceholderText('37,5'), '2')
    await user.click(screen.getByLabelText('Valor da hora'))
    await user.paste('1.234,56')
    expect(valorServico()).toBe('2.469,12')
    expect(descricao().value).toContain('VALOR DA HORA: R$ 1.234,56.')
    expect(await emitir(user)).toBe(2469.12)
  })

  // #333 — o mesmo campo, agora digitando
  const resumo = () => screen.getByText(/^Valor: /).textContent!.replace(/\u00a0/g, ' ')

  it.each([
    ['1.234,56', 'Valor: R$ 1.234,56', 1234.56],
    ['1.234', 'Valor: R$ 1.234,00', 1234],
    ['1234.56', 'Valor: R$ 1.234,56', 1234.56],
    ['12.5', 'Valor: R$ 12,50', 12.5],
  ])('valor do serviço: digitar "%s" mostra o valor final e é o que vai no envio', async (teclas, mostra, vai) => {
    const user = await abrirPreenchido()
    await user.clear(screen.getByLabelText('Valor do serviço'))
    await user.type(screen.getByLabelText('Valor do serviço'), teclas)
    expect(resumo()).toBe(mostra)
    expect(await emitir(user)).toBe(vai)
  })

  it('valor do serviço: Enter, sem sair do campo, envia o mesmo valor que o resumo mostra', async () => {
    const user = await abrirPreenchido()
    await user.clear(screen.getByLabelText('Valor do serviço'))
    await user.type(screen.getByLabelText('Valor do serviço'), '1.234')
    expect(resumo()).toBe('Valor: R$ 1.234,00')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(enviados).toHaveLength(1))
    expect((enviados[0].body.servico as { valor: number }).valor).toBe(1234)
  })

  it.each([
    ['sem corrigir', '', 12505],
    ['com Backspace', '{Backspace}', 12.5],
    ['com Ctrl+Z', '{Control>}z{/Control}', 12.5],
  ])('valor do serviço: "12.505" avisa que é milhar; %s, Enter envia o que a tela mostra', async (_caso, corrigir, vai) => {
    const user = await abrirPreenchido()
    await user.clear(screen.getByLabelText('Valor do serviço'))
    await user.type(screen.getByLabelText('Valor do serviço'), '12.505')
    expect(screen.getByRole('alert').textContent).toMatch(/^Ponto lido como milhar: R\$\s12\.505,00\. Confira o valor\.$/)
    if (corrigir) {
      await user.keyboard(corrigir)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(resumo()).toBe('Valor: R$ 12,50')
    }
    await user.keyboard('{Enter}')
    await waitFor(() => expect(enviados).toHaveLength(1))
    expect((enviados[0].body.servico as { valor: number }).valor).toBe(vai)
  })

  it('valor da hora: "12.505" + Backspace com 2 horas emite 25,00', async () => {
    const user = await abrirPreenchido()
    await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
    await user.type(screen.getByPlaceholderText('37,5'), '2')
    await user.type(screen.getByLabelText('Valor da hora'), '12.505')
    expect(screen.getByRole('alert').textContent).toMatch(/^Ponto lido como milhar/)
    await user.keyboard('{Backspace}')
    expect(valorServico()).toBe('25,00')
    expect(await emitir(user)).toBe(25)
  })

  it('valor do serviço: colar texto recusado avisa; Ctrl+Z depois de colar envia o valor anterior', async () => {
    const user = await abrirPreenchido()
    await user.tripleClick(screen.getByLabelText('Valor do serviço'))
    await user.paste('-1.234,56')
    expect(screen.getByRole('alert').textContent).toMatch(/^Texto não colado/)
    await user.paste('1.234,56')
    expect(valorServico()).toBe('1234,56')
    await user.keyboard('{Control>}z{/Control}')
    expect(valorServico()).toBe('999,90')
    expect(await emitir(user)).toBe(999.9)
  })

  it('valor da hora: digitar "1.234,56" com 2 horas emite 2.469,12', async () => {
    const user = await abrirPreenchido()
    await user.click(screen.getByRole('radio', { name: 'Calcular por horas' }))
    await user.type(screen.getByPlaceholderText('37,5'), '2')
    await user.type(screen.getByLabelText('Valor da hora'), '1.234,56')
    expect(valorServico()).toBe('2.469,12')
    expect(descricao().value).toContain('VALOR DA HORA: R$ 1.234,56.')
    expect(await emitir(user)).toBe(2469.12)
  })
})
