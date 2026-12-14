// O cartão do X/Twitter usa a mesma arte do Open Graph (#321). A versão própria
// tinha um <div> com vários filhos sem display:flex, e o Satori devolvia o PNG
// vazio. As constantes ficam literais aqui porque o Next lê o runtime pelo código.
import OGImage from './opengraph-image'

export const runtime = 'edge'
export const alt = 'Nota MEI Gateway — Emissão de NFS-e para MEI'
export const size = { width: 1200, height: 630 }
export const contentType = 'image/png'

export default function TwitterImage() {
  return OGImage()
}
