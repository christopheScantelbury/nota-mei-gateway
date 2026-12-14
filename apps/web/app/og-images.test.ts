// @vitest-environment node
/// <reference types="vite/client" />
// Gera as imagens de compartilhamento (Open Graph e X/Twitter) como a Vercel gera.
// O Satori não derruba a rota quando o JSX é inválido: a resposta sai 200 com o
// corpo vazio (#321). Por isso o teste lê o corpo inteiro e confere a assinatura PNG.
// O glob pega toda imagem nova de app/, sem precisar lembrar de incluir aqui.
import { describe, expect, it } from 'vitest'

type ModuloImagem = { default: () => Response | Promise<Response> }

const modulos = import.meta.glob<ModuloImagem>('./**/{opengraph,twitter}-image.tsx', { eager: true })
const ASSINATURA_PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

// Pulado só no Windows (#323): o @vercel/og embutido no Next monta a URL file://
// da fonte noto-sans com path.join, que no Windows usa "\" e gera "Invalid URL".
// No Linux (CI e Vercel) roda normalmente.
describe.skipIf(process.platform === 'win32')('imagens de compartilhamento', () => {
  it('encontra as imagens da raiz', () => {
    expect(Object.keys(modulos)).toEqual(
      expect.arrayContaining(['./opengraph-image.tsx', './twitter-image.tsx']),
    )
  })

  it.each(Object.entries(modulos))('%s gera um PNG não vazio', async (_caminho, modulo) => {
    const resposta = await modulo.default()
    const corpo = new Uint8Array(await resposta.arrayBuffer())

    expect(corpo.length).toBeGreaterThan(1000)
    expect(Array.from(corpo.slice(0, 8))).toEqual(ASSINATURA_PNG)
  }, 30_000)
})
