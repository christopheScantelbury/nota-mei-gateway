// @vitest-environment node
import { describe, it, expect } from 'vitest'
import config from './next.config.mjs'

// #339: /notas/nova?substituir=<id> abria um formulário em branco que emitia uma
// segunda nota válida. Agora o link antigo leva à nota, com a explicação.
describe('link antigo /notas/nova?substituir=', () => {
  it('redireciona para a nota, sem cache permanente', async () => {
    const regras = await config.redirects!()
    const r = regras.find(x => x.source === '/notas/nova')!
    expect(r).toMatchObject({ destination: '/notas/:nota?acao=substituir', permanent: false })
    expect(r.has).toEqual([{ type: 'query', key: 'substituir', value: '(?<nota>[\\w-]+)' }])
  })
})
