'use client'

import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { CepMunicipioInput } from '@/components/ui/CepMunicipioInput'
import { validarCNPJ } from '@/lib/cnpj'
import { notify } from '@/lib/notify'
import { formatCNPJ, maskCNPJ, maskCPF } from '@/lib/format'
import ISSRecolhimentoCard from '@/components/nota/ISSRecolhimentoCard'
import NBSServicoPicker from '@/components/nota/NBSServicoPicker'
import ClienteCombobox from '@/components/nota/ClienteCombobox'
import { Button } from '@/components/ui/Button'
import MoneyInput from '@/components/ui/MoneyInput'
import { Select } from '@/components/ui/Select'
import { hasFeature } from '@/lib/plans'
import {
  LIMITE_DESCRICAO_DPS,
  aplicarTrechoHoras,
  atualizarDescricaoHoras,
  centavosParaValorUS,
  formatarCentavos,
  formatarHoras,
  lerValorHoraTomador,
  montarTrechoHoras,
  parseHorasCentesimos,
  parseValorCentavos,
  salvarValorHoraTomador,
  interpretarHoras,
  removerTrechoHoras,
  validarHoras,
  type ErrosHoras,
} from '@/lib/horas'
import { competenciaValida } from '@/lib/repetir-mes'
import type { NotaTemplate } from '@/app/api/templates/route'
import type { Cliente, ClienteAutocomplete } from '@/lib/types-cliente'
import type { RegimeTributario } from '@/lib/types'
import type { RascunhoNota } from '@/app/api/nfse/[id]/rascunho/route'

// ── Helpers ──────────────────────────────────────────────────────────────────
function currentMonth() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

function validarCPF(cpf: string): boolean {
  const d = cpf.replace(/\D/g, '')
  if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false
  const calc = (len: number) =>
    d.split('').slice(0, len).reduce((s, n, i) => s + parseInt(n) * (len + 1 - i), 0)
  const r1 = (calc(9) * 10) % 11
  const r2 = (calc(10) * 10) % 11
  return parseInt(d[9]) === (r1 > 9 ? 0 : r1) && parseInt(d[10]) === (r2 > 9 ? 0 : r2)
}

// #308 — estado confirmado em "Manter minha descrição como está"
interface RetratoConfirmacao {
  descricao: string
  horas: string
  valorHora: string
  competencia: string
}

// Horas e valor comparados pelo número (o MoneyInput troca "120" por
// "120.00" no blur, e isso não é mudança); descrição e competência, pelo texto.
function mesmoRetrato(a: RetratoConfirmacao, b: RetratoConfirmacao): boolean {
  const mesmoNumero = (x: string, y: string, parse: (t: string) => number | null) => {
    const nx = parse(x)
    const ny = parse(y)
    return nx !== null && ny !== null ? nx === ny : x === y
  }
  return a.descricao === b.descricao
    && a.competencia === b.competencia
    && mesmoNumero(a.horas, b.horas, parseHorasCentesimos)
    && mesmoNumero(a.valorHora, b.valorHora, parseValorCentavos)
}

// ── Field + Label ─────────────────────────────────────────────────────────────
function Field({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-sm font-medium text-text-1">{label}</label>
      {children}
      {error && <p className="text-xs text-nota-rejeitada">{error}</p>}
    </div>
  )
}

const inputCls =
  'bg-navy-900 border border-navy-600 rounded-lg px-3 py-2.5 text-sm text-text-1 placeholder:text-text-2 focus:outline-none focus:border-brand-cyan transition'

// ── Dados pedidos pela URL (#336) ─────────────────────────────────────────────
// ?de=, ?template= e ?cliente= preenchem o formulário com o que a API devolver.
// Até lá os campos ficam bloqueados, para nada digitado ser trocado em silêncio.
const ORIGENS = { de: 'a nota anterior', template: 'o template', cliente: 'o cliente' } as const
type Origem = keyof typeof ORIGENS
const PRAZO_CARREGAMENTO_MS = 10_000

const listarOrigens = (origens: Origem[]) => origens.map(o => ORIGENS[o]).join(' e ')

// ── Main Component ────────────────────────────────────────────────────────────
type TipoDoc = 'PJ' | 'PF'

interface FormErrors {
  codigoNbs?: string
  discriminacao?: string
  valorServico?: string
  tipoPessoa?: string
  documento?: string
  razaoSocial?: string
  emailTomador?: string
  municipioIbge?: string
  competencia?: string
  aliquotaIss?: string
  horas?: string
  valorHora?: string
}

export default function NovaNota() {
  const searchParams = useSearchParams()

  // Serviço
  const [codigoNbs, setCodigoNbs] = useState('')
  const [nbsDescricao, setNbsDescricao] = useState('')
  const [discriminacao, setDiscriminacao] = useState('')
  const [valorServico, setValorServico] = useState('')
  // De onde veio o valor do serviço: 'calculado' (horas × valor da hora) ou
  // 'manual' (digitado pela pessoa, template ou nota copiada). Na troca de
  // tomador só o calculado sai, nunca deduzido pelo número (#308).
  const [valorServicoOrigem, setValorServicoOrigem] = useState<'calculado' | 'manual'>('manual')
  const [aliquotaIss, setAliquotaIss] = useState('2.0')
  const [competencia, setCompetencia] = useState(currentMonth())

  // #308 — Calcular por horas: horas × valor da hora → valor do serviço,
  // com o trecho padrão no início da descrição.
  const [modoHoras, setModoHoras] = useState(false)
  const [horasTexto, setHorasTexto] = useState('')
  const [valorHora, setValorHora] = useState('') // formato US ("120.00"), como o MoneyInput devolve
  const [errosHoras, setErrosHoras] = useState<ErrosHoras>({})
  // Documento do tomador de onde veio o valor da hora lembrado (null = digitado)
  const [valorHoraLembradoDe, setValorHoraLembradoDe] = useState<string | null>(null)
  // Último trecho padrão posto na descrição. Se o usuário mexer nele, o
  // próximo cálculo não acrescenta outro: a tela avisa e oferece reaplicar.
  const [ultimoTrecho, setUltimoTrecho] = useState<string | null>(null)
  // Horas, valor ou competência mudaram depois que o usuário editou o trecho:
  // a descrição e o valor podem divergir, então a emissão fica bloqueada até
  // reaplicar o texto padrão ou marcar "Manter minha descrição como está".
  const [mudouAposEdicao, setMudouAposEdicao] = useState(false)
  // "Manter minha descrição como está" vale só para o estado confirmado:
  // retrato de descrição, horas, valor da hora e competência no momento em
  // que a caixa foi marcada. Qualquer diferença desmarca a caixa.
  const [confirmacaoManter, setConfirmacaoManter] = useState<RetratoConfirmacao | null>(null)
  // Empresa da nota (vem de /api/empresa/me). Vai junto na emissão: a nota sai
  // pela empresa que a tela mostrou (#341). É também o escopo da memória do
  // valor da hora.
  const [empresaId, setEmpresaId] = useState<string | null>(null)
  const [prestador, setPrestador] = useState<{ nome: string; cnpj: string } | null>(null)
  const [faltaEscolherEmpresa, setFaltaEscolherEmpresa] = useState(false)
  // Valores atuais para os carregamentos assíncronos (?de=, ?template=,
  // valor lembrado), cujos callbacks enxergariam o estado da montagem.
  const horasRef = useRef({ modoHoras, horasTexto, valorHora, competencia, discriminacao, ultimoTrecho, valorHoraLembradoDe })
  horasRef.current = { modoHoras, horasTexto, valorHora, competencia, discriminacao, ultimoTrecho, valorHoraLembradoDe }

  // Tomador
  const [tipoPessoa, setTipoPessoa] = useState<TipoDoc>('PJ')
  const [documento, setDocumento] = useState('')
  const [razaoSocial, setRazaoSocial] = useState('')
  const [emailTomador, setEmailTomador] = useState('')
  const [municipioIbge, setMunicipioIbge] = useState('')
  // #274: envia a nota autorizada para o e-mail do tomador (como no portal da prefeitura)
  const [enviarEmail, setEnviarEmail] = useState(true)
  // #272: dados copiados de outra nota (?de=<id>)
  const [copiadaDe, setCopiadaDe] = useState<{ id: string; completo: boolean } | null>(null)

  // Opcionais
  const [webhookUrl, setWebhookUrl] = useState('')
  const [idempotencyKey, setIdempotencyKey] = useState('')
  // ME-41: ISS retido — only required for Lucro Presumido companies
  // null = not specified (MEI/Simples Nacional), true/false = explicit choice for LP
  const [issRetido, setIssRetido] = useState<boolean | null>(null)

  // Template selector state
  const [templates, setTemplates] = useState<NotaTemplate[]>([])
  const [selectedTemplate, setSelectedTemplate] = useState<string>('')

  // #336 — o que a URL pediu e ainda não chegou. O ref é para os callbacks do
  // fetch e do prazo: eles só aplicam o que ainda está sendo esperado.
  const [esperando, setEsperando] = useState<Origem[]>(
    () => (Object.keys(ORIGENS) as Origem[]).filter(o => searchParams.get(o)),
  )
  const esperandoRef = useRef(esperando)
  const [naoCarregou, setNaoCarregou] = useState<Origem[]>([])
  const carregando = esperando.length > 0
  const [anuncio, setAnuncio] = useState('')

  // UI state
  const [errors, setErrors] = useState<FormErrors>({})
  const [submitting, setSubmitting] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [notaId, setNotaId] = useState('')
  const [apiError, setApiError] = useState('')
  // ME-42: regime do usuário para exibir ISSRecolhimentoCard no sucesso
  const [userRegime, setUserRegime] = useState<RegimeTributario | null>(null)

  // Persona da empresa — controla quais campos de imposto aparecem.
  // MEI/SN não escolhem alíquota ISS nem retenção (recolhem via DAS).
  // LP/LR têm controle total por nota.
  // empresaTipo=null significa "ainda não resolvido" — usamos isso pra
  // esconder campos condicionais até o fetch retornar, evitando flash
  // visual (campos de webhook/idempotência aparecendo brevemente pra MEI).
  const [empresaTipo, setEmpresaTipo] = useState<'MEI' | 'ME' | 'EPP' | null>(null)
  const [empresaRegime, setEmpresaRegime] = useState<RegimeTributario | null>(null)
  const [planoNome, setPlanoNome] = useState<string | null>('Trial')
  const empresaResolved = empresaTipo !== null
  const isMei = empresaTipo === 'MEI'
  const isSimplesNacional = isMei || empresaRegime === 'SIMPLES_NACIONAL'
  // #279 — ME/EPP do Simples: ISS pode ser retido pelo tomador, e acima do
  // sublimite (apuração 2/3) o ISS sai do DAS. Nos dois casos a alíquota do
  // município vai na nota.
  const [regApSN, setRegApSN] = useState<1 | 2 | 3>(1)
  const isSimplesME = !isMei && empresaRegime === 'SIMPLES_NACIONAL'
  const pedeAliquota = !isSimplesNacional || (isSimplesME && (issRetido === true || regApSN !== 1))
  const podeUsarClientes = hasFeature(planoNome, 'clientesRead')

  /** Libera o formulário para essas origens. Sem efeito se o prazo já passou. */
  function concluir(origens: Origem[], carregou: boolean) {
    const concluidas = origens.filter(o => esperandoRef.current.includes(o))
    if (concluidas.length === 0) return
    esperandoRef.current = esperandoRef.current.filter(o => !concluidas.includes(o))
    setEsperando(esperandoRef.current)
    if (carregou) return
    setNaoCarregou(antes => [...antes, ...concluidas])
    notify.error(`Não foi possível carregar ${listarOrigens(concluidas)}`, 'Preencha os campos à mão.')
  }

  useEffect(() => {
    if (esperandoRef.current.length === 0) return
    const prazo = setTimeout(() => concluir(esperandoRef.current, false), PRAZO_CARREGAMENTO_MS)
    return () => clearTimeout(prazo)
  }, [])

  // Leitor de tela: só anuncia o que muda numa região que já está na página,
  // por isso o texto entra um instante depois. A falha é anunciada pelo toast.
  const textoAnuncio = carregando
    ? `Carregando ${listarOrigens(esperando)}. Os campos ficam bloqueados até terminar.`
    : naoCarregou.length === 0 ? 'Dados carregados. Confira antes de emitir.' : ''
  const pediuDados = useRef(carregando).current
  useEffect(() => {
    if (!pediuDados) return
    const t = setTimeout(() => setAnuncio(textoAnuncio), 100)
    return () => clearTimeout(t)
  }, [pediuDados, textoAnuncio])

  useEffect(() => {
    setIdempotencyKey(crypto.randomUUID())
    // Carrega o regime da empresa pra ajustar a UI
    fetch('/api/empresa/me')
      .then(r => {
        if (r.status === 409) setFaltaEscolherEmpresa(true)
        return r.ok ? r.json() : null
      })
      .then((d: { id?: string; cnpj?: string | null; razao_social?: string | null; tipo?: 'MEI' | 'ME' | 'EPP'; regime_tributario?: RegimeTributario; plano?: string | null; regime_apuracao_sn?: 1 | 2 | 3 } | null) => {
        if (d?.id) setEmpresaId(d.id)
        if (d?.razao_social && d.cnpj) setPrestador({ nome: d.razao_social, cnpj: d.cnpj })
        if (d?.tipo) setEmpresaTipo(d.tipo)
        if (d?.regime_tributario) setEmpresaRegime(d.regime_tributario)
        setPlanoNome(d?.plano ?? null) // null: não deu para conferir (#311)
        if (d?.regime_apuracao_sn) setRegApSN(d.regime_apuracao_sn)
        // MEI/SN no padrão: alíquota não é usada — limpa pra evitar confusão.
        // Acima do sublimite (apuração 2/3) a alíquota do município é exigida.
        if (d?.tipo === 'MEI' || (d?.regime_tributario === 'SIMPLES_NACIONAL' && (d?.regime_apuracao_sn ?? 1) === 1)) {
          setAliquotaIss('0')
        }
      })
      .catch(() => setPlanoNome(null)) // UI segue como LP padrão
  }, [])

  // #336 — nos três carregamentos abaixo, sair da tela cancela o pedido. Sem isso,
  // a falha que chegasse depois mostraria o aviso e rolaria a tela seguinte.

  // Preload cliente pelo ?cliente=ID (vem de /clientes/[id] "+ Emitir nota")
  useEffect(() => {
    const clienteId = searchParams.get('cliente')
    if (!clienteId) return
    const saida = new AbortController()
    fetch(`/api/clientes/${clienteId}`, { signal: saida.signal })
      .then(r => r.ok ? r.json() : null)
      .then((d: { cliente?: Cliente } | null) => {
        if (saida.signal.aborted || !esperandoRef.current.includes('cliente')) return
        if (d?.cliente) aplicarCliente({
          id: d.cliente.id,
          tipo: d.cliente.tipo,
          documento: d.cliente.documento,
          razao_social: d.cliente.razao_social,
          email: d.cliente.email,
          municipio_ibge: d.cliente.municipio_ibge,
          total_notas: d.cliente.total_notas,
          ultima_emissao_em: d.cliente.ultima_emissao_em,
        })
        concluir(['cliente'], Boolean(d?.cliente))
      })
      .catch(() => { if (!saida.signal.aborted) concluir(['cliente'], false) })
    return () => saida.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // #272 — "Corrigir e emitir novamente" / "Emitir outra igual": ?de=<nota_id>
  useEffect(() => {
    const deId = searchParams.get('de')
    if (!deId) return
    const saida = new AbortController()
    fetch(`/api/nfse/${deId}/rascunho`, { signal: saida.signal })
      .then(r => r.ok ? r.json() : null)
      .then((r: RascunhoNota | null) => {
        if (saida.signal.aborted || !esperandoRef.current.includes('de')) return
        if (!r?.servico || !r.tomador) return concluir(['de'], false)
        if (r.servico.codigo_nbs) setCodigoNbs(r.servico.codigo_nbs)
        // A Virada do mês manda o mês da nota nova; sem ele, vale o da copiada.
        const pedida = searchParams.get('competencia')
        const competenciaNova = competenciaValida(pedida) ? pedida : r.competencia
        // #308: no modo horas, o valor continua sendo horas × valor da hora
        // e o trecho padrão é mantido na descrição copiada.
        aplicarServicoBase(
          r.servico.discriminacao || horasRef.current.discriminacao,
          r.servico.valor != null ? String(r.servico.valor) : null,
          competenciaNova || horasRef.current.competencia,
        )
        if (r.servico.aliquota_iss != null && r.servico.aliquota_iss > 0) setAliquotaIss(String(r.servico.aliquota_iss))
        if (competenciaNova) setCompetencia(competenciaNova)
        setTipoPessoa(r.tomador.tipo)
        if (r.tomador.documento) {
          setDocumento(r.tomador.tipo === 'PJ' ? maskCNPJ(r.tomador.documento) : maskCPF(r.tomador.documento))
        }
        if (r.tomador.razao_social) setRazaoSocial(r.tomador.razao_social)
        if (r.tomador.email) setEmailTomador(r.tomador.email)
        if (r.tomador.municipio_ibge) setMunicipioIbge(r.tomador.municipio_ibge)
        if (r.iss_retido !== null) setIssRetido(r.iss_retido)
        setCopiadaDe({ id: deId, completo: r.completo })
        concluir(['de'], true)
      })
      .catch(() => { if (!saida.signal.aborted) concluir(['de'], false) })
    return () => saida.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function aplicarCliente(c: ClienteAutocomplete) {
    setTipoPessoa(c.tipo)
    setDocumento(c.tipo === 'PJ' ? maskCNPJ(c.documento) : maskCPF(c.documento))
    setRazaoSocial(c.razao_social)
    if (c.email) setEmailTomador(c.email)
    if (c.municipio_ibge) setMunicipioIbge(c.municipio_ibge)
  }

  // Load templates (silently — feature only for Pro/Business)
  useEffect(() => {
    const saida = new AbortController()
    fetch('/api/templates', { signal: saida.signal })
      .then(r => r.ok ? r.json() : null)
      .then((d: { templates?: NotaTemplate[] } | null) => {
        if (saida.signal.aborted) return
        const lista = d?.templates ?? []
        setTemplates(lista)
        // If ?template=<id> was passed (from Templates page "Usar →" link), auto-apply
        if (!esperandoRef.current.includes('template')) return
        const tpl = lista.find(t => t.id === searchParams.get('template'))
        if (tpl) applyTemplate(tpl)
        concluir(['template'], Boolean(tpl))
      })
      .catch(() => { if (!saida.signal.aborted) concluir(['template'], false) })
    return () => saida.abort()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function applyTemplate(tpl: NotaTemplate) {
    setSelectedTemplate(tpl.id)
    setCodigoNbs(tpl.servico.codigo_nbs)
    setNbsDescricao('')
    // #308: no modo horas, o valor fixo do template não substitui o cálculo
    aplicarServicoBase(tpl.servico.discriminacao, String(tpl.servico.valor), horasRef.current.competencia)
    setAliquotaIss(String(tpl.servico.aliquota_iss))
    if (tpl.webhook_url) setWebhookUrl(tpl.webhook_url)
    if (tpl.tomador) {
      setTipoPessoa(tpl.tomador.tipo)
      setDocumento(tpl.tomador.documento)
      setRazaoSocial(tpl.tomador.razao_social)
      setEmailTomador(tpl.tomador.email)
      setMunicipioIbge(tpl.tomador.municipio_ibge)
    }
  }

  function handleTemplateChange(id: string) {
    if (!id) { setSelectedTemplate(''); return }
    const tpl = templates.find(t => t.id === id)
    if (tpl) applyTemplate(tpl)
  }

  // #308 — recalcula valor e trecho padrão da descrição. Com horas ou valor
  // inválidos não mexe em nada e mostra o erro no campo (campo vazio só
  // acusa erro no envio, com `forcar`).
  function recalcularHoras(h: string, v: string, comp: string, forcar = false): boolean {
    const r = validarHoras(h, v)
    setErrosHoras({
      // "1.", "1,", "-": ainda digitando — sem aviso enganoso; acusa só no envio
      horas: (h.trim() && !r.horasIncompletas) || forcar ? r.erros.horas : undefined,
      valorHora: v.trim() || forcar ? r.erros.valorHora : undefined,
    })
    const { totalCentavos, horasCentesimos, valorHoraCentavos } = r
    if (totalCentavos === null || horasCentesimos === null || valorHoraCentavos === null) return false
    setValorServico(centavosParaValorUS(totalCentavos))
    setValorServicoOrigem('calculado')
    const trecho = montarTrechoHoras(horasCentesimos, valorHoraCentavos, comp)
    const { discriminacao: descAtual, ultimoTrecho: ultimo } = horasRef.current
    const res = atualizarDescricaoHoras(descAtual, ultimo, trecho)
    if (!res.editado) {
      setDiscriminacao(res.descricao)
      setUltimoTrecho(trecho)
    } else if (trecho !== ultimo) {
      // editado e os números mudaram: a descrição fica como está, a tela
      // avisa e a emissão fica bloqueada; a caixa "manter" volta a desmarcar
      setMudouAposEdicao(true)
      setConfirmacaoManter(null)
    }
    return true
  }

  // Trecho padrão para os valores atuais (null se horas/valor inválidos)
  function trechoCalculado(comp: string): { trecho: string; totalCentavos: number } | null {
    const { horasTexto: h, valorHora: v } = horasRef.current
    const r = validarHoras(h, v)
    if (r.totalCentavos === null || r.horasCentesimos === null || r.valorHoraCentavos === null) return null
    return { trecho: montarTrechoHoras(r.horasCentesimos, r.valorHoraCentavos, comp), totalCentavos: r.totalCentavos }
  }

  // Serviço vindo de template ou de nota copiada (?de=). Fora do modo horas,
  // usa descrição e valor como vieram. No modo horas, o valor é horas × valor
  // da hora e o trecho padrão entra no início da descrição recebida.
  function aplicarServicoBase(descricaoBase: string, valorBase: string | null, comp: string) {
    const calc = horasRef.current.modoHoras ? trechoCalculado(comp) : null
    if (calc) {
      setDiscriminacao(aplicarTrechoHoras(descricaoBase, calc.trecho))
      setUltimoTrecho(calc.trecho)
      setMudouAposEdicao(false)
      setConfirmacaoManter(null)
      setValorServico(centavosParaValorUS(calc.totalCentavos))
      setValorServicoOrigem('calculado')
      return
    }
    setDiscriminacao(descricaoBase)
    setUltimoTrecho(null) // descrição nova: o próximo cálculo aplica o trecho do zero
    setMudouAposEdicao(false)
    setConfirmacaoManter(null)
    // No modo horas com cálculo incompleto, esse valor só aparece se o usuário
    // voltar para "Valor fixo" (valorEfetivo usa a multiplicação).
    // Valor do template ou da nota copiada: escolha da pessoa, não da memória
    // de um tomador — a troca de tomador não apaga.
    if (valorBase !== null) {
      setValorServico(valorBase)
      setValorServicoOrigem('manual')
    }
  }

  function reaplicarTrechoPadrao() {
    const calc = trechoCalculado(competencia)
    if (!calc) return
    setDiscriminacao(aplicarTrechoHoras(discriminacao, calc.trecho))
    setUltimoTrecho(calc.trecho)
    setMudouAposEdicao(false)
    setConfirmacaoManter(null)
  }

  function alternarModoHoras(ativo: boolean) {
    setModoHoras(ativo)
    setErrosHoras({})
    if (ativo && (horasTexto || valorHora)) recalcularHoras(horasTexto, valorHora, competencia)
  }

  // #308 — traz o último valor da hora usado pela conta para o tomador
  // (guardado no navegador com o documento pseudonimizado por SHA-256), sem
  // sobrescrever o que o usuário digitou.
  const docDigits = documento.replace(/\D/g, '')
  useEffect(() => {
    if (valorHoraLembradoDe === docDigits) return
    // Trocou o tomador e o valor da hora veio da memória de outro: em qualquer
    // modo (horas ou "Valor fixo"), nada derivado dele continua — o valor da
    // hora, o total calculado com ele e o trecho padrão na descrição. Texto e
    // valor digitados à mão ficam (#308, QA da PR #312).
    let valorDigitado = Boolean(valorHora) && valorHoraLembradoDe === null
    if (valorHoraLembradoDe !== null) {
      if (valorServicoOrigem === 'calculado') {
        // total calculado com o valor da hora da memória; o digitado fica,
        // mesmo que o número seja igual ao total
        setValorServico('')
        setValorServicoOrigem('manual')
      }
      const semTrecho = removerTrechoHoras(discriminacao, ultimoTrecho)
      if (semTrecho !== discriminacao || !ultimoTrecho) {
        setDiscriminacao(semTrecho)
        setUltimoTrecho(null) // o próximo cálculo põe o trecho de novo, com os números novos
      } else {
        // trecho editado à mão: fica, mas os números mudaram — vale o bloqueio
        // de sempre (reaplicar ou "Manter minha descrição como está")
        setMudouAposEdicao(true)
      }
      setConfirmacaoManter(null)
      setValorHora('')
      setValorHoraLembradoDe(null)
      setErrosHoras({})
      valorDigitado = false
    }
    if (!modoHoras || !empresaId) return
    if (docDigits.length !== 11 && docDigits.length !== 14) return
    if (valorDigitado) return
    let cancelado = false
    lerValorHoraTomador(empresaId, docDigits).then(lembrado => {
      if (cancelado || !lembrado) return
      const atual = horasRef.current
      if (!atual.modoHoras || (atual.valorHora && atual.valorHoraLembradoDe === null)) return
      setValorHoraLembradoDe(docDigits)
      setValorHora(lembrado)
      recalcularHoras(atual.horasTexto, lembrado, atual.competencia)
    }).catch(() => {/* silencioso */})
    return () => { cancelado = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modoHoras, docDigits, empresaId])

  const calculoHoras = modoHoras ? validarHoras(horasTexto, valorHora) : null
  // No modo horas, o valor da nota é sempre o da multiplicação (o que a tela
  // mostra é o que vai no payload), seja qual for a origem do valorServico.
  const valorEfetivo = modoHoras
    ? (calculoHoras?.totalCentavos != null ? centavosParaValorUS(calculoHoras.totalCentavos) : '')
    : valorServico
  const trechoEditado = modoHoras && ultimoTrecho !== null && !discriminacao.includes(ultimoTrecho)
  const retratoAtual: RetratoConfirmacao = { descricao: discriminacao, horas: horasTexto, valorHora, competencia }
  const manterDescricao = confirmacaoManter !== null && mesmoRetrato(confirmacaoManter, retratoAtual)
  const emissaoBloqueadaPorTrecho = trechoEditado && mudouAposEdicao && !manterDescricao
  // Se o usuário desfaz a edição (o trecho volta ao texto), some o bloqueio
  useEffect(() => {
    if (!trechoEditado) {
      setMudouAposEdicao(false)
      setConfirmacaoManter(null)
    }
  }, [trechoEditado])
  const descricaoPassouLimite = discriminacao.length > LIMITE_DESCRICAO_DPS

  // ISS preview
  const issEstimado = (() => {
    const v = parseFloat(valorEfetivo.replace(',', '.'))
    const a = parseFloat(aliquotaIss.replace(',', '.'))
    if (isNaN(v) || isNaN(a) || v <= 0 || a < 0) return null
    return (v * a) / 100
  })()

  // Document formatting
  function handleDocumento(raw: string) {
    setDocumento(tipoPessoa === 'PJ' ? maskCNPJ(raw) : maskCPF(raw))
  }

  function validate(): boolean {
    const errs: FormErrors = {}
    if (!codigoNbs.trim()) errs.codigoNbs = 'Selecione o serviço prestado'
    if (!discriminacao.trim()) errs.discriminacao = 'Discriminação obrigatória'
    else if (discriminacao.trim().length > LIMITE_DESCRICAO_DPS) {
      errs.discriminacao = `A descrição passou do limite de ${LIMITE_DESCRICAO_DPS} caracteres da nota — encurte o texto`
    } else if (modoHoras && emissaoBloqueadaPorTrecho) {
      errs.discriminacao = 'As horas ou o valor mudaram depois que você editou o texto das horas: reaplique o texto padrão ou marque "Manter minha descrição como está".'
    }
    if (modoHoras) {
      const r = validarHoras(horasTexto, valorHora)
      if (r.erros.horas) errs.horas = r.erros.horas
      if (r.erros.valorHora) errs.valorHora = r.erros.valorHora
      setErrosHoras(r.erros)
    }
    const v = parseFloat(valorEfetivo.replace(',', '.'))
    if (isNaN(v) || v <= 0) errs.valorServico = 'Valor deve ser maior que zero'
    if (!competencia) errs.competencia = 'Competência obrigatória'

    const docDigits = documento.replace(/\D/g, '')
    if (tipoPessoa === 'PJ') {
      if (!validarCNPJ(docDigits)) errs.documento = 'CNPJ inválido — verifique os dígitos'
    } else {
      if (!validarCPF(docDigits)) errs.documento = 'CPF inválido — verifique os dígitos'
    }
    if (!razaoSocial.trim()) errs.razaoSocial = 'Nome / razão social obrigatório'
    if (!emailTomador.trim() || !emailTomador.includes('@')) errs.emailTomador = 'E-mail inválido'
    if (!municipioIbge) errs.municipioIbge = 'Município obrigatório'
    if (isSimplesME && pedeAliquota) {
      const a = parseFloat(aliquotaIss.replace(',', '.'))
      if (isNaN(a) || a <= 0) errs.aliquotaIss = 'Informe a alíquota de ISS do município'
    }

    setErrors(errs)
    return Object.keys(errs).length === 0
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (esperandoRef.current.length > 0) return
    setApiError('')
    if (!validate()) return
    if (submitting) return

    setSubmitting(true)
    try {
      const payload = {
        servico: {
          codigo_nbs: codigoNbs.trim(),
          discriminacao: discriminacao.trim(),
          valor: parseFloat(valorEfetivo.replace(',', '.')),
          // MEI/SN: alíquota não se aplica (recolhe ISS via DAS). Envia 0
          // para o backend manter o campo no DPS sem cobrar nada.
          aliquota_iss: pedeAliquota ? parseFloat(aliquotaIss.replace(',', '.')) : 0,
        },
        tomador: {
          tipo: tipoPessoa,
          documento: documento.replace(/\D/g, ''),
          razao_social: razaoSocial.trim(),
          email: emailTomador.trim(),
          municipio_ibge: municipioIbge,
        },
        competencia,
        enviar_email_tomador: enviarEmail,
        ...(webhookUrl.trim() ? { webhook_url: webhookUrl.trim() } : {}),
        ...(issRetido !== null ? { iss_retido: issRetido } : {}),
        idempotency_key: idempotencyKey,
        ...(empresaId ? { empresa_id: empresaId } : {}),
      }

      const res = await fetch('/api/nfse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })

      const data = await res.json()

      // REJEITADA nunca é sucesso — a API devolve 422 RECEITA_REJECTION
      // (antes vinha 202 e caía no toast verde de "enviada").
      if (res.ok && data.status !== 'REJEITADA') {
        setNotaId(data.nota_id ?? '')
        // #308 — lembra o valor da hora para a próxima nota deste tomador
        const vh = modoHoras ? parseValorCentavos(valorHora) : null
        if (vh !== null && vh > 0 && empresaId) {
          void salvarValorHoraTomador(empresaId, documento, centavosParaValorUS(vh))
        }
        if (data.regime_tributario) {
          setUserRegime(data.regime_tributario as RegimeTributario)
        }
        setSubmitted(true)
        notify.success('Nota enviada para processamento', 'Acompanhe o status na lista de notas.')
      } else {
        // Padrão obrigatório: toast flutuante + scroll-to-top automático
        // (lib/notify.ts) — banner inline morria abaixo da dobra em mobile.
        const msg = data.message ?? data.erro_descricao ?? 'Erro ao emitir a nota. Tente novamente.'

        // Mapeia error code do backend pra (título + CTA acionável). Cada
        // erro recoverable ganha link direto pra tela de fix.
        let title = 'Não foi possível emitir a nota'
        let action: { label: string; onClick: () => void } | undefined
        switch (data.status === 'REJEITADA' ? 'RECEITA_REJECTION' : data.error) {
          case 'RECEITA_REJECTION':
            title = data.erro_codigo
              ? `Nota rejeitada pela Receita (${data.erro_codigo})`
              : 'Nota rejeitada pela Receita'
            if (data.nota_id) {
              action = { label: 'Ver nota', onClick: () => (window.location.href = `/notas/${data.nota_id}`) }
            }
            break
          case 'PLAN_LIMIT_REACHED':
            title = 'Limite do plano atingido'
            action = { label: 'Ver planos', onClick: () => (window.location.href = '/billing') }
            break
          case 'CERTIFICADO_AUSENTE':
            title = 'Certificado A1 não configurado'
            action = {
              label: 'Configurar agora',
              onClick: () => (window.location.href = '/configuracoes?aba=certificado'),
            }
            break
          case 'INSCRICAO_MUNICIPAL_OBRIGATORIA':
            title = 'Inscrição Municipal obrigatória'
            action = {
              label: 'Cadastrar agora',
              onClick: () => (window.location.href = '/configuracoes?aba=perfil'),
            }
            break
          case 'MUNICIPIO_NAO_HABILITADO':
            title = 'Município não habilitado'
            break
          case 'EMPRESA_NAO_SELECIONADA':
            title = 'Escolha a empresa da nota'
            action = { label: 'Escolher empresa', onClick: () => (window.location.href = '/seletor-empresa') }
            break
          case 'EMPRESA_NAO_INFORMADA':
          case 'EMPRESA_NAO_AUTORIZADA':
            title = 'Confira a empresa da nota'
            action = { label: 'Recarregar', onClick: () => window.location.reload() }
            break
          case 'NO_ACCOUNT':
            title = 'Sessão sem empresa vinculada'
            action = {
              label: 'Fazer login',
              onClick: () => (window.location.href = '/login?produto=me'),
            }
            break
        }
        notify.error(title, msg, action ? { action } : undefined)
        setApiError(msg) // mantém banner inline como fallback acessibilidade
      }
    } catch {
      notify.error(
        'Falha de conexão',
        'Não foi possível alcançar o servidor. Verifique sua internet e tente novamente.',
      )
      setApiError('Falha de conexão — verifique sua internet.')
    } finally {
      setSubmitting(false)
    }
  }

  // ── Success state
  if (submitted) {
    return (
      <div className="p-4 sm:p-8 max-w-2xl">
        <div className="rounded-xl border border-nota-autorizada/40 bg-nota-autorizada/10 p-6 text-center">
          <div className="text-4xl mb-3">✅</div>
          <h2 className="font-display text-xl font-bold text-nota-autorizada mb-2">
            Nota enviada para processamento
          </h2>
          <p className="text-text-2 text-sm mb-6">
            A Receita Federal irá processar sua NFS-e em instantes.
            {enviarEmail && emailTomador
              ? <> Assim que for autorizada, enviamos a nota para <strong className="text-text-1">{emailTomador}</strong>.</>
              : ' Acompanhe o status na lista de notas.'}
          </p>
          {/* ME-42: ISS recolhimento card no sucesso */}
          {userRegime && (
            <div className="mt-4 mb-2 text-left">
              <ISSRecolhimentoCard
                regime={userRegime}
                issRetido={issRetido}
                competencia={competencia}
              />
            </div>
          )}

          <div className="flex gap-3 justify-center flex-wrap mt-4">
            {notaId && (
              <Link
                href={`/notas/${notaId}`}
                className="bg-brand-cyan text-navy-900 font-semibold text-sm px-5 py-2.5 rounded-lg hover:opacity-90 transition"
              >
                Ver status da nota →
              </Link>
            )}
            <Link
              href="/notas"
              className="border border-navy-600 text-text-1 font-semibold text-sm px-5 py-2.5 rounded-lg hover:border-brand-cyan transition"
            >
              Ver todas as notas
            </Link>
          </div>
        </div>
      </div>
    )
  }

  // ── Form
  return (
    <div className="p-4 sm:p-8 max-w-2xl">
      {/* Back */}
      <Link
        href="/notas"
        className="text-sm text-text-2 hover:text-brand-cyan transition mb-4 inline-block"
      >
        ← Voltar para lista
      </Link>

      <div className="mb-8">
        <h1 className="font-display text-3xl font-extrabold">Emitir NFS-e</h1>
        <p className="text-text-2 mt-1 text-sm">
          {isMei
            ? 'Como MEI, basta informar o serviço, o valor e o tomador. O DAS fixo mensal já cobre os impostos.'
            : isSimplesNacional
            ? 'Como Simples Nacional, basta informar o serviço, o valor e o tomador. O ISS é recolhido via DAS.'
            : 'Preencha os dados abaixo para emitir uma nova nota fiscal.'}
        </p>
        {prestador && (
          <p className="mt-3 text-sm text-text-2">
            A nota vai sair por <strong className="text-text-1">{prestador.nome}</strong>, CNPJ {formatCNPJ(prestador.cnpj)}
          </p>
        )}
        {faltaEscolherEmpresa && (
          <p role="alert" className="mt-3 text-sm text-nota-rejeitada">
            Sua conta tem mais de uma empresa.{' '}
            <Link href="/seletor-empresa" className="font-semibold underline">Escolha por qual delas a nota vai sair</Link>.
          </p>
        )}
      </div>

      <p role="status" className="sr-only">{anuncio}</p>

      <form onSubmit={handleSubmit}>
      {/* #336: fieldset desabilitado bloqueia de uma vez campos, botões e Enter.
          min-w-0: sem ele o fieldset não encolhe e estoura a largura no celular. */}
      <fieldset
        disabled={carregando}
        className="min-w-0 flex flex-col gap-8 [&:disabled>section]:opacity-60 [&:disabled>details]:opacity-60"
      >

        {/* aria-hidden: o mesmo texto já é lido na região role="status" acima */}
        {carregando && (
          <div
            aria-hidden="true"
            className="flex items-center gap-3 rounded-xl border border-brand-cyan/30 bg-brand-cyan/5 px-4 py-3 text-sm text-text-1"
          >
            <span className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-brand-cyan border-t-transparent" />
            Carregando {listarOrigens(esperando)}… Os campos ficam bloqueados até terminar.
          </div>
        )}

        {naoCarregou.length > 0 && (
          <div className="rounded-xl border border-nota-processando/40 bg-nota-processando/10 px-4 py-3 text-sm text-text-1">
            Não foi possível carregar {listarOrigens(naoCarregou)}. Preencha os campos à mão.
          </div>
        )}

        {/* Template selector — only rendered when user has Pro/Business templates */}
        {templates.length > 0 && (
          <div className="flex items-center gap-3 rounded-xl border border-navy-600 bg-navy-700/50 px-4 py-3">
            <span className="text-sm text-text-2 shrink-0">📄 Usar template:</span>
            <Select
              value={selectedTemplate}
              onChange={handleTemplateChange}
              placeholder="— Selecionar template —"
              options={templates.map(t => ({ value: t.id, label: t.nome }))}
              className="flex-1"
              aria-label="Usar template"
            />
            {selectedTemplate && (
              <button
                type="button"
                onClick={() => {
                  setSelectedTemplate('')
                }}
                className="text-xs text-text-2 hover:text-text-1 transition shrink-0"
                title="Limpar template"
              >
                ✕
              </button>
            )}
          </div>
        )}

        {copiadaDe && (
          <div className="rounded-xl border border-brand-cyan/30 bg-brand-cyan/5 px-4 py-3 text-sm text-text-2">
            📋 Dados copiados da nota anterior — confira e corrija o que for preciso antes de emitir.
            {!copiadaDe.completo && (
              <span className="block mt-1 text-xs">
                Essa nota é antiga: escolha de novo o <strong className="text-text-1">serviço prestado</strong> e
                confira o município do tomador.
              </span>
            )}
          </div>
        )}

        {/* API error banner */}
        {apiError && (
          <div className="rounded-xl border border-nota-rejeitada/40 bg-nota-rejeitada/10 px-4 py-3 text-sm text-nota-rejeitada">
            {apiError}
          </div>
        )}

        {/* Seção 1 — Serviço */}
        <section className="rounded-xl border border-navy-600 bg-navy-700 p-6 flex flex-col gap-4">
          <h2 className="font-display font-bold text-lg">1. Dados do Serviço</h2>

          <Field label="Serviço prestado" error={errors.codigoNbs}>
            <NBSServicoPicker
              value={codigoNbs}
              selectedDescricao={nbsDescricao}
              onSelect={(codigo, descricao) => {
                setCodigoNbs(codigo)
                setNbsDescricao(descricao)
              }}
              error={errors.codigoNbs}
            />
            <p className="text-xs text-text-2">
              Busque pelo nome do serviço. A lista é filtrada conforme a categoria da sua empresa.
            </p>
          </Field>

          {/* #308 — Como cobrar: valor fixo ou calculado por horas */}
          <div>
            <p className="text-sm font-medium text-text-1 mb-2">Como calcular o valor</p>
            <div className="flex gap-2" role="radiogroup" aria-label="Como calcular o valor">
              {([
                { label: 'Valor fixo', ativo: false },
                { label: 'Calcular por horas', ativo: true },
              ] as const).map(({ label, ativo }) => (
                <button
                  key={label}
                  type="button"
                  role="radio"
                  aria-checked={modoHoras === ativo}
                  onClick={() => alternarModoHoras(ativo)}
                  className={`flex-1 sm:flex-none px-4 py-2 rounded-lg text-sm font-semibold transition ${
                    modoHoras === ativo
                      ? 'bg-brand-cyan text-navy-900'
                      : 'border border-navy-600 text-text-2 hover:border-brand-cyan'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {modoHoras && (
            <div className="rounded-lg border border-brand-cyan/30 bg-brand-cyan/5 p-4 flex flex-col gap-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Field label="Horas trabalhadas" error={errosHoras.horas ?? errors.horas}>
                  <input
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    className={inputCls}
                    placeholder="37,5"
                    value={horasTexto}
                    // O texto fica como a pessoa digitou (digitar = colar); quem
                    // decide o número é interpretarHoras, sobre o texto inteiro.
                    onChange={e => {
                      setHorasTexto(e.target.value)
                      setErrors(prev => (prev.horas ? { ...prev, horas: undefined } : prev))
                      recalcularHoras(e.target.value, valorHora, competencia)
                    }}
                    onBlur={() => {
                      const { centesimos, aviso } = interpretarHoras(horasTexto)
                      if (centesimos === null || aviso) return
                      const normal = formatarHoras(centesimos) // "1.000" → "1000", "37.5" → "37,5"
                      if (normal !== horasTexto) setHorasTexto(normal)
                    }}
                  />
                </Field>
                <Field label="Valor da hora (R$)" error={errosHoras.valorHora ?? errors.valorHora}>
                  <MoneyInput
                    className={inputCls}
                    value={valorHora}
                    onChange={v => {
                      setValorHora(v)
                      setValorHoraLembradoDe(null)
                      recalcularHoras(horasTexto, v, competencia)
                    }}
                    aria-label="Valor da hora"
                  />
                  {valorHoraLembradoDe && valorHoraLembradoDe === docDigits && (
                    <p className="text-xs text-text-2">Último valor usado para este tomador.</p>
                  )}
                </Field>
              </div>
              <p className="text-xs text-text-2">
                {calculoHoras?.totalCentavos != null && calculoHoras.horasCentesimos != null && calculoHoras.valorHoraCentavos != null
                  ? <>{formatarHoras(calculoHoras.horasCentesimos)} h × R$ {formatarCentavos(calculoHoras.valorHoraCentavos)} = <strong className="text-text-1">R$ {formatarCentavos(calculoHoras.totalCentavos)}</strong>. O valor e o início da descrição são preenchidos automaticamente; você pode editar a descrição antes de emitir.</>
                  : 'Informe as horas (até 2 casas, ex.: 37,5) e o valor da hora para calcular o valor do serviço.'}
              </p>
            </div>
          )}

          <Field label="Discriminação do serviço" error={errors.discriminacao}>
            <div className="relative">
              <textarea
                className={`${inputCls} w-full resize-y min-h-24 pb-6 ${descricaoPassouLimite ? 'border-nota-rejeitada' : ''}`}
                placeholder="Descreva o serviço prestado conforme o contrato..."
                value={discriminacao}
                onChange={e => setDiscriminacao(e.target.value)}
                aria-invalid={descricaoPassouLimite || undefined}
              />
              <span className={`absolute bottom-2 right-3 text-xs ${descricaoPassouLimite ? 'text-nota-rejeitada font-semibold' : 'text-text-2'}`}>
                {discriminacao.length}/{LIMITE_DESCRICAO_DPS}
              </span>
            </div>
            {descricaoPassouLimite && !errors.discriminacao && (
              <p className="text-xs text-nota-rejeitada" role="alert">
                A descrição passou do limite de {LIMITE_DESCRICAO_DPS} caracteres da nota (DPS) em{' '}
                {discriminacao.length - LIMITE_DESCRICAO_DPS}. Encurte o texto antes de emitir.
              </p>
            )}
            {trechoEditado && (
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-lg border border-nota-processando/40 bg-nota-processando/10 px-3 py-2">
                <div className="flex-1 flex flex-col gap-1.5">
                  <p className="text-xs text-text-1" role="status">
                    O texto das horas foi editado; atualize a descrição.
                  </p>
                  {mudouAposEdicao && (
                    <label className="flex items-start gap-2 text-xs text-text-1 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        className="mt-0.5 h-4 w-4 accent-brand-cyan"
                        checked={manterDescricao}
                        onChange={e => setConfirmacaoManter(e.target.checked ? retratoAtual : null)}
                      />
                      <span>
                        Manter minha descrição como está
                        <span className="block text-text-2">
                          As horas ou o valor mudaram depois da edição. Sem reaplicar o texto padrão ou marcar esta caixa, a nota não é emitida.
                        </span>
                      </span>
                    </label>
                  )}
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={reaplicarTrechoPadrao}
                  disabled={!calculoHoras?.totalCentavos}
                >
                  Reaplicar texto padrão
                </Button>
              </div>
            )}
          </Field>

          <div className={`grid grid-cols-1 ${pedeAliquota ? 'sm:grid-cols-2' : ''} gap-4`}>
            <Field label="Valor do serviço (R$)" error={errors.valorServico}>
              <MoneyInput
                className={`${inputCls} ${modoHoras ? 'opacity-70 cursor-not-allowed' : ''}`}
                value={valorEfetivo}
                onChange={v => {
                  // só uma mudança de fato vira "manual": focar e sair sem
                  // editar não muda a origem do valor calculado
                  if (v === valorServico) return
                  setValorServico(v)
                  setValorServicoOrigem('manual')
                }}
                disabled={modoHoras}
                aria-label="Valor do serviço"
              />
              {modoHoras && (
                <p className="text-xs text-text-2">Calculado pelas horas. Para digitar o valor, escolha &quot;Valor fixo&quot;.</p>
              )}
            </Field>
            {/* Alíquota ISS — só pra LP/LR. MEI e SN recolhem ISS via DAS, alíquota não se aplica.
                Espera empresaResolved pra evitar flash do campo. */}
            {empresaResolved && pedeAliquota && (
              <Field label="Alíquota ISS (%)" error={errors.aliquotaIss}>
                <input
                  type="text"
                  inputMode="decimal"
                  className={inputCls}
                  placeholder="2,0"
                  value={aliquotaIss}
                  onChange={e => setAliquotaIss(e.target.value)}
                />
              </Field>
            )}
          </div>

          {/* MEI/SN: nota explicativa sobre o DAS — sem valor fixo (muda anualmente) */}
          {empresaResolved && isSimplesNacional && !pedeAliquota && (
            <div className="flex items-start gap-2 bg-brand-cyan/5 border border-brand-cyan/20 rounded-lg px-4 py-2.5">
              <span className="text-base shrink-0 mt-0.5">💡</span>
              <p className="text-xs text-text-2 leading-relaxed">
                {isMei ? (
                  <>Como <strong className="text-text-1">MEI</strong>, você paga apenas o <strong className="text-text-1">DAS mensal fixo</strong> (gerado pelo PGMEI). ISS por nota não se aplica — não é necessário informar alíquota nem retenção.</>
                ) : (
                  <>Como <strong className="text-text-1">Simples Nacional</strong>, o ISS é recolhido junto com o DAS mensal pela alíquota efetiva do seu anexo. Não é necessário informar alíquota por nota.</>
                )}
              </p>
            </div>
          )}

          {/* ISS preview — só pra LP/LR */}
          {empresaResolved && !isSimplesNacional && issEstimado !== null && (
            <div className="flex items-center gap-2 bg-brand-cyan/10 border border-brand-cyan/30 rounded-lg px-4 py-2.5">
              <span className="text-xs text-brand-cyan font-semibold">ISS estimado:</span>
              <span className="text-sm font-mono text-brand-cyan">
                {new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(issEstimado)}
              </span>
            </div>
          )}

          <Field label="Competência" error={errors.competencia}>
            <input
              type="month"
              className={inputCls}
              value={competencia}
              onChange={e => {
                setCompetencia(e.target.value)
                if (modoHoras) recalcularHoras(horasTexto, valorHora, e.target.value)
              }}
            />
          </Field>
        </section>

        {/* Seção 2 — Tomador */}
        <section className="rounded-xl border border-navy-600 bg-navy-700 p-6 flex flex-col gap-4">
          <h2 className="font-display font-bold text-lg">2. Dados do Tomador</h2>

          {/* Cliente combobox — autocomplete a partir do Starter */}
          {planoNome === null ? (
            <p className="text-sm text-text-2">
              Não deu para conferir o seu plano agora, e a busca de clientes ficou de fora.
              Preencha os dados do tomador abaixo.
            </p>
          ) : (
            <ClienteCombobox
              onSelect={aplicarCliente}
              locked={!podeUsarClientes}
              empresaId={empresaId}
            />
          )}

          {/* PF / PJ toggle */}
          <div>
            <p className="text-sm font-medium text-text-1 mb-2">Tipo de pessoa</p>
            <div className="flex gap-2">
              {(['PJ', 'PF'] as TipoDoc[]).map(t => (
                <button
                  key={t}
                  type="button"
                  onClick={() => { setTipoPessoa(t); setDocumento('') }}
                  className={`px-5 py-2 rounded-lg text-sm font-semibold transition ${
                    tipoPessoa === t
                      ? 'bg-brand-cyan text-navy-900'
                      : 'border border-navy-600 text-text-2 hover:border-brand-cyan'
                  }`}
                >
                  {t === 'PJ' ? 'Pessoa Jurídica' : 'Pessoa Física'}
                </button>
              ))}
            </div>
          </div>

          <Field label={tipoPessoa === 'PJ' ? 'CNPJ' : 'CPF'} error={errors.documento}>
            <input
              type="text"
              className={inputCls}
              placeholder={tipoPessoa === 'PJ' ? '00.000.000/0000-00' : '000.000.000-00'}
              value={documento}
              onChange={e => handleDocumento(e.target.value)}
            />
          </Field>

          <Field label={tipoPessoa === 'PJ' ? 'Razão social' : 'Nome completo'} error={errors.razaoSocial}>
            <input
              type="text"
              className={inputCls}
              placeholder={tipoPessoa === 'PJ' ? 'Empresa Cliente LTDA' : 'João da Silva'}
              value={razaoSocial}
              onChange={e => setRazaoSocial(e.target.value)}
            />
          </Field>

          <Field label="E-mail do tomador" error={errors.emailTomador}>
            <input
              type="email"
              className={inputCls}
              placeholder="financeiro@empresa.com"
              value={emailTomador}
              onChange={e => setEmailTomador(e.target.value)}
            />
          </Field>

          <label className="flex items-start gap-3 cursor-pointer select-none">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-brand-cyan"
              checked={enviarEmail}
              onChange={e => setEnviarEmail(e.target.checked)}
            />
            <span className="text-sm text-text-1">
              Enviar a nota para este e-mail assim que for autorizada
              <span className="block text-xs text-text-2">
                O cliente recebe o número da nota e o link oficial para baixar o PDF e o XML.
              </span>
            </span>
          </label>

          <Field label="Município do tomador" error={errors.municipioIbge}>
            <CepMunicipioInput
              value={municipioIbge}
              onChange={(code: string) => setMunicipioIbge(code)}
              error={errors.municipioIbge}
            />
          </Field>
        </section>

        {/* Seção 3 — Configurações opcionais.
            Para MEI a seção é completamente escondida: webhook e chave de
            idempotência são features de integração via API (produto separado
            do Nota Fácil MEI). O ISS retido também não se aplica (recolhe via
            DAS). A idempotency key continua sendo gerada e enviada por
            baixo dos panos pra evitar duplicação em caso de retry de rede.

            empresaResolved evita que a seção apareça brevemente durante o
            carregamento — sem isso, MEI via "Configurações opcionais" piscar
            no fim da página antes de sumir. */}
        {empresaResolved && !isMei && (
          <details className="rounded-xl border border-navy-600 bg-navy-700">
            <summary className="px-6 py-4 font-semibold text-sm cursor-pointer list-none flex justify-between items-center">
              <span>3. Configurações opcionais</span>
              <span className="text-brand-cyan text-lg group-open:rotate-45 transition-transform">+</span>
            </summary>
            <div className="px-6 pb-6 flex flex-col gap-4">
              <Field label="URL de webhook (esta nota)">
                <input
                  type="url"
                  className={inputCls}
                  placeholder="https://seu-erp.com/webhooks/nfse"
                  value={webhookUrl}
                  onChange={e => setWebhookUrl(e.target.value)}
                />
              </Field>

              {/* ME-41: ISS retido — LP/LR e, desde o #279, ME/EPP do Simples
                  (tomador PJ/órgão público pode reter). MEI nunca retém. */}
              {!isMei && (
                <div className="rounded-lg border border-navy-600 p-4">
                  <p className="text-sm font-semibold text-text-1 mb-1">Retenção de ISS</p>
                  <p className="text-xs text-text-2 mb-3">
                    Marque se o tomador é responsável pela retenção do ISS na fonte (regra do município).
                  </p>
                  <div className="flex flex-col sm:flex-row gap-2">
                    {([
                      { label: 'Não especificado', value: null },
                      { label: 'ISS retido na fonte', value: true },
                      { label: 'ISS não retido', value: false },
                    ] as const).map(({ label, value }) => (
                      <button
                        key={String(value)}
                        type="button"
                        onClick={() => setIssRetido(value)}
                        className={[
                          'flex-1 py-2 px-2 rounded-lg text-xs font-semibold transition border',
                          issRetido === value
                            ? 'bg-brand-cyan text-navy-900 border-brand-cyan'
                            : 'border-navy-600 text-text-2 hover:border-brand-cyan',
                        ].join(' ')}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <Field label="Chave de idempotência">
                <div className="flex gap-2">
                  <input
                    type="text"
                    className={`${inputCls} flex-1 font-mono text-xs`}
                    value={idempotencyKey}
                    onChange={e => setIdempotencyKey(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setIdempotencyKey(crypto.randomUUID())}
                    title="Gerar novo UUID"
                  >
                    ↺
                  </Button>
                </div>
                <p className="text-xs text-text-2">Reenvie com a mesma chave para evitar duplicatas.</p>
              </Field>
            </div>
          </details>
        )}

        {/* Submit */}
        <div className="flex items-center gap-4">
          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={submitting || carregando}
          >
            {submitting ? 'Enviando…' : carregando ? 'Carregando dados…' : 'Emitir nota'}
          </Button>
          <Link href="/notas" className="text-sm text-text-2 hover:text-text-1 transition">
            Cancelar
          </Link>
        </div>

      </fieldset>
      </form>
    </div>
  )
}
