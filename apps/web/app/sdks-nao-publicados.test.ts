// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// O site já mandou instalar pacotes que não existiam no npm nem no PyPI. Além do
// erro para quem tentava, qualquer pessoa podia registrar aqueles nomes.
// Publicou um pacote? Ajuste este teste junto com o texto.
const PASTAS = ['app/(landing)', 'components/landing', 'data', 'public/llms.txt', '../../content']

function arquivos(caminho: string): string[] {
  if (/\.\w+$/.test(caminho)) return [caminho]
  return readdirSync(caminho, { recursive: true, encoding: 'utf8' })
    .filter(f => /\.(tsx?|json|mdx?|txt)$/.test(f) && !f.includes('.test.'))
    .map(f => join(caminho, f))
}

describe('textos públicos', () => {
  it('não prometem SDK nem plugin que não foi publicado', () => {
    const lista = PASTAS.flatMap(p => arquivos(join(process.cwd(), p)))
    expect(lista.length).toBeGreaterThan(50)
    const promessas = lista.filter(f =>
      /npm install|pip install|\bSDKs\b|SDK (Node|Python|PHP)|notamei\/|pypi\.org|npmjs\.com|WooCommerce/.test(readFileSync(f, 'utf8')))
    expect(promessas).toEqual([])
  })
})
