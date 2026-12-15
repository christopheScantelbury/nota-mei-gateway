'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/Button'

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.emitirnotafacil.com.br'

type Tela = 'lendo' | 'sem-codigo' | 'confirmar' | 'ativada' | 'vencido' | 'invalido' | 'link-enviado'

const TITULO: Record<Tela, string> = {
  lendo: 'Ativar chave de API',
  'sem-codigo': 'Abra o link do e-mail',
  confirmar: 'Ativar chave de API',
  ativada: 'Chave de API ativada',
  vencido: 'Este link venceu',
  invalido: 'Este link não vale mais',
  'link-enviado': 'Novo link enviado',
}

const TEXTO: Record<Tela, string> = {
  lendo: '',
  'sem-codigo':
    'Para ativar sua chave de API, clique no botão do e-mail que enviamos quando a conta foi criada.',
  confirmar:
    'Depois de ativada, a chave que você recebeu no cadastro emite notas pela API em nome da sua empresa. Se não foi você quem fez o cadastro, feche esta página.',
  ativada: 'Pronto! A chave que você recebeu no cadastro já pode ser usada na API.',
  vencido: 'O link vale por 7 dias. Peça outro aqui: ele vai para o e-mail do cadastro.',
  invalido:
    'Ele já foi usado ou foi trocado por um mais novo. Se você já ativou a chave, não precisa fazer mais nada.',
  'link-enviado': 'Confira o e-mail do cadastro e clique no botão do novo link. Este aqui não vale mais.',
}

// O que cada erro da API mostra. Os demais deixam a pessoa tentar de novo.
const TELA_DO_ERRO: Record<string, Tela> = {
  CODIGO_EXPIRADO: 'vencido',
  CODIGO_INVALIDO: 'invalido',
  CODIGO_AINDA_VALIDO: 'confirmar',
}

const FALHA = 'Não conseguimos concluir agora. Confira sua internet e tente de novo.'

export default function AtivarChaveClient() {
  const [tela, setTela] = useState<Tela>('lendo')
  const [codigo, setCodigo] = useState('')
  const [enviando, setEnviando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

  // O código vem depois do "#". Sai da barra de endereço assim que é lido.
  useEffect(() => {
    function ler() {
      const lido = new URLSearchParams(window.location.hash.slice(1)).get('codigo')
      if (!lido) {
        setTela(atual => (atual === 'lendo' ? 'sem-codigo' : atual))
        return
      }
      window.history.replaceState(null, '', window.location.pathname)
      setCodigo(lido)
      setErro(null)
      setTela('confirmar')
    }
    ler()
    window.addEventListener('hashchange', ler)
    return () => window.removeEventListener('hashchange', ler)
  }, [])

  async function enviar(rota: string, aoDarCerto: Tela) {
    setErro(null)
    setEnviando(true)
    try {
      const res = await fetch(`${API_BASE}${rota}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ codigo }),
      })
      if (res.ok) {
        setTela(aoDarCerto)
        return
      }
      const corpo = (await res.json().catch(() => ({}))) as { error?: string; message?: string }
      const destino = TELA_DO_ERRO[corpo.error ?? '']
      if (destino) setTela(destino)
      else setErro(corpo.message ?? FALHA)
    } catch {
      setErro(FALHA)
    } finally {
      setEnviando(false)
    }
  }

  return (
    <main
      id="main-content"
      className="min-h-screen bg-navy-900 flex items-center justify-center px-4 py-12"
    >
      <div className="bg-navy-700 border border-navy-600 rounded-xl p-6 sm:p-8 w-full max-w-md text-center">
        <div aria-live="polite">
          <h1 className="font-display text-2xl font-extrabold text-text-1 mb-3">{TITULO[tela]}</h1>
          <p className="text-text-2 text-sm mb-6">{TEXTO[tela]}</p>
        </div>

        {erro && (
          <p
            role="alert"
            className="bg-nota-rejeitada/10 border border-nota-rejeitada/30 text-nota-rejeitada rounded-lg px-3 py-2 text-sm mb-4"
          >
            {erro}
          </p>
        )}

        {tela === 'confirmar' && (
          <Button
            size="lg"
            className="w-full"
            loading={enviando}
            disabled={enviando}
            onClick={() => enviar('/v1/auth/ativar-chave', 'ativada')}
          >
            Ativar chave de API
          </Button>
        )}
        {tela === 'vencido' && (
          <Button
            size="lg"
            className="w-full"
            loading={enviando}
            disabled={enviando}
            onClick={() => enviar('/v1/auth/ativar-chave/reenviar', 'link-enviado')}
          >
            Receber novo link
          </Button>
        )}
        {tela === 'ativada' && (
          <Link
            href="/docs/quickstart"
            className="block text-sm bg-brand-cyan text-navy-900 font-bold px-4 py-3 rounded-lg hover:bg-brand-cyan/90 transition"
          >
            Ver como usar a API
          </Link>
        )}
        {tela !== 'lendo' && (
          <p className="text-xs text-text-2 mt-5">
            Para emitir pelo site você não precisa da chave.{' '}
            <Link href="/login" className="text-brand-cyan hover:underline">
              Entrar na conta
            </Link>
          </p>
        )}
      </div>
    </main>
  )
}
