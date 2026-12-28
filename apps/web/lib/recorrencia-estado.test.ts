import { describe, it, expect } from 'vitest'
import { estadoDaRecorrencia, type CamposDeControle } from './recorrencia-estado'

// #410: os estados da automação em linguagem de cliente, e a ação de cada um.
const AGORA = new Date('2026-12-24T12:00:00-03:00')
const base: CamposDeControle = { ativo: true, proxima_emissao: '2026-12-05' }
const estado = (extra: Partial<CamposDeControle>) => estadoDaRecorrencia({ ...base, ...extra }, AGORA)
const recusada = (codigo: string, motivo = 'Motivo do servidor.') =>
  estado({ recusada_em: '2026-12-20T10:00:00Z', recusa_competencia: '2026-12', recusa_codigo: codigo, recusa_motivo: motivo })
const tipos = (e: ReturnType<typeof estadoDaRecorrencia>) => (e.aviso?.acoes ?? []).map(a => a.tipo)

describe('estadoDaRecorrencia', () => {
  it('banco ainda sem as colunas novas: ativa ou pausada, sem aviso', () => {
    expect(estado({})).toEqual({ selo: 'Ativa', tom: 'verde' })
    expect(estado({ ativo: false })).toEqual({ selo: 'Pausada', tom: 'neutro' })
  })

  it('aguardando certificado: manda enviar o certificado', () => {
    const e = estado({ pendente_certificado_desde: '2026-12-10T10:00:00Z' })
    expect(e.selo).toBe('Aguardando certificado')
    expect(tipos(e)).toEqual(['certificado'])
  })

  it('tentando de novo: não dá a nota como não emitida nem promete reenvio com horário', () => {
    const e = estado({ tentativas: 2, proxima_tentativa_em: '2026-12-24T18:00:00Z' })
    expect(e.selo).toBe('Tentando de novo')
    expect(e.aviso?.titulo).toBe('A nota de 12/2026 ainda não foi confirmada')
    expect(tipos(e)).toEqual([])
  })

  // A nota pode já estar autorizada e a API só esperar a confirmação (#411).
  it.each([null, '2026-12-24T10:00:00Z', '2026-12-24T18:00:00Z'])('tentando, próxima tentativa %s: só pede para não emitir outra', proxima_tentativa_em => {
    expect(estado({ tentativas: 1, proxima_tentativa_em }).aviso?.texto)
      .toBe('A automação está acompanhando. Não emita outra enquanto isso.')
  })

  it('REENVIO_PEDIDO: próxima tentativa no horário de Brasília, ou em até 1 hora se já passou', () => {
    const texto = (proxima_tentativa_em: string | null) =>
      estado({ recusa_codigo: 'REENVIO_PEDIDO', recusa_competencia: '2026-12', proxima_tentativa_em }).aviso?.texto
    expect(texto('2026-12-24T18:00:00Z')).toContain('a partir de 24/12 às 15:00')
    expect(texto('2026-12-24T10:00:00Z')).toContain('em até 1 hora')
    expect(texto(null)).toContain('em até 1 hora')
  })

  it('REENVIO_PEDIDO: aguardando a nova tentativa, sem botão', () => {
    const e = estado({ recusa_codigo: 'REENVIO_PEDIDO', recusa_competencia: '2026-12' })
    expect(e.selo).toBe('Tentando de novo')
    expect(e.aviso?.titulo).toBe('Pedido recebido')
    expect(tipos(e)).toEqual([])
  })

  it('pedido aceito e ainda não processado (recarregou a tela): não volta a dizer só "Ativa"', () => {
    const e = estado({ tentativas: 0, recusa_competencia: '2026-12' })
    expect(e.selo).toBe('Tentando de novo')
    expect(e.aviso?.titulo).toBe('Pedido recebido')
  })

  it('competência antiga sem código não conta como pedido', () => {
    expect(estado({ recusa_competencia: '2026-11' }).selo).toBe('Ativa')
  })

  it('EMITIDA_A_MAO: ativa, com o motivo do mês pulado', () => {
    const e = estado({ recusa_codigo: 'EMITIDA_A_MAO', recusa_competencia: '2026-11', recusa_motivo: 'A nota de 11/2026 já tinha sido emitida à mão.' })
    expect(e.selo).toBe('Ativa')
    expect(e.aviso?.texto).toBe('A nota de 11/2026 já tinha sido emitida à mão.')
    expect(tipos(e)).toEqual([])
  })

  it.each(['SEM_CONFIRMACAO', 'E0014'])('%s: diz que a nota pode existir e exige conferir o portal', codigo => {
    const e = recusada(codigo)
    expect(e.selo).toBe('Precisa de atenção')
    expect(e.aviso?.titulo).toBe('Confira a nota de 12/2026 no portal nacional')
    expect(e.aviso?.texto).toContain('pode já existir')
    expect(tipos(e)).toEqual(['portal', 'tentar'])
    expect(e.aviso?.acoes).toContainEqual({ tipo: 'tentar', conferirAntes: true })
  })

  it('SEM_RESPOSTA: só tentar novamente', () => {
    const e = recusada('SEM_RESPOSTA')
    expect(e.aviso?.titulo).toBe('A nota de 12/2026 não saiu')
    expect(e.aviso?.motivo).toBe('Motivo do servidor.')
    expect(tipos(e)).toEqual(['tentar'])
  })

  it.each(['DADOS_INVALIDOS', 'E0160', 'CODIGO_QUE_NAO_EXISTE'])('%s: corrigir os dados ou tentar novamente', codigo => {
    const e = recusada(codigo)
    expect(e.selo).toBe('Precisa de atenção')
    expect(e.aviso?.motivo).toBe('Motivo do servidor.')
    expect(tipos(e)).toEqual(['editar', 'cadastro', 'tentar'])
  })

  it('código desconhecido sem motivo nem mês continua legível', () => {
    const e = estado({ recusada_em: '2026-12-20T10:00:00Z' })
    expect(e.aviso?.titulo).toBe('A nota de 12/2026 não saiu')
    expect(e.aviso?.motivo).toBeTruthy()
  })

  it('AVULSA_PENDENTE: esperar, sem emitir outra e sem botão de tentar', () => {
    const e = recusada('AVULSA_PENDENTE')
    expect(e.aviso?.texto).toContain('Não emita outra')
    expect(tipos(e)).toEqual(['notas'])
  })

  it('recusa vale mais que certificado, que vale mais que tentativa', () => {
    const cert = { pendente_certificado_desde: '2026-12-10T10:00:00Z', tentativas: 3 }
    expect(estado(cert).selo).toBe('Aguardando certificado')
    expect(estado({ ...cert, recusada_em: '2026-12-20T10:00:00Z' }).selo).toBe('Precisa de atenção')
  })

  it('pausada e recusada: mantém o motivo, sem botão de tentar (a API responde 404)', () => {
    const e = estado({ ativo: false, recusada_em: '2026-12-20T10:00:00Z', recusa_codigo: 'SEM_CONFIRMACAO', recusa_competencia: '2026-12' })
    expect(e.selo).toBe('Pausada')
    expect(e.aviso?.texto).toContain('pode já existir')
    expect(tipos(e)).toEqual(['portal'])
  })

  it.each([
    ['SEM_CONFIRMACAO', 'A nota pode já existir. Se você emitir outra à mão e a primeira tiver saído, ficam duas. Se ela já estiver no portal, não emita de novo.'],
    ['E0014', 'A nota pode já existir. Se você emitir outra à mão e a primeira tiver saído, ficam duas. Se ela já estiver no portal, não emita de novo.'],
    ['SEM_RESPOSTA', 'A automação parou de tentar.'],
    ['AVULSA_PENDENTE', 'Não emita outra.'],
    ['DADOS_INVALIDOS', 'Corrija na automação ou no cadastro da empresa.'],
  ])('pausada com %s: não fala do botão nem de seguir sozinha', (codigo, antes) => {
    const e = estado({ ativo: false, recusada_em: '2026-12-20T10:00:00Z', recusa_competencia: '2026-12', recusa_codigo: codigo })
    expect(e.aviso?.texto).toBe(`${antes} A automação está pausada. Ative para voltar a emitir.`)
  })

  it.each([
    ['SEM_CONFIRMACAO', 'Tentar novamente usa o mesmo número e não cria uma segunda nota.'],
    ['SEM_RESPOSTA', 'A automação parou de tentar. Você pode pedir uma nova tentativa.'],
    ['AVULSA_PENDENTE', 'Não emita outra. A automação segue sozinha quando essa nota for autorizada ou rejeitada.'],
    ['DADOS_INVALIDOS', 'Corrija na automação ou no cadastro da empresa. Depois de salvar, tentamos de novo em até 1 hora.'],
  ])('ativa com %s: texto inteiro continua', (codigo, texto) => {
    expect(recusada(codigo).aviso?.texto).toContain(texto)
  })

  it('pausada e só tentando: sem aviso', () => {
    expect(estado({ ativo: false, tentativas: 2 }).aviso).toBeUndefined()
  })
})
