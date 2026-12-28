// PorQueNaoGratuito — bloco que trata a objeção central do tráfego pago de
// cidades já obrigadas (Manaus etc.): "o emissor do governo é grátis, por que
// pagar?". Copy fonte: docs/notafacil-plano-ajuste-manaus.docx §4.3.
//
// Resposta: não desmerecer o gov (gera desconfiança); mostrar onde o NotaFácil
// economiza tempo de quem emite com frequência.
//
// O que o emissor público faz foi conferido no guia oficial v1.4 (24/11/2026):
// recupera os últimos tomadores (p. 29 e 90), guarda serviços favoritos (p. 113)
// e aceita usuário e senha, sem certificado (p. 7). Releia o guia antes de mudar.

interface Props {
  /** Ajusta tom: 'home' fica mais editorial; 'lp' fica mais objetivo. */
  variant?: 'home' | 'lp'
}

const ROWS: ReadonlyArray<readonly [feature: string, gov: string, nf: string]> = [
  ['Custo da emissão',                'Grátis',     'Plano mensal'],
  ['Certificado digital A1',          'Opcional',   'Obrigatório'],
  ['Reaproveitar dados do cliente',   'Últimos tomadores', 'Cadastro completo'],
  ['Emitir outra nota igual',         'Não consta no guia', '✓'],
  ['Nota enviada ao cliente por e-mail', 'Não consta no guia', '✓'],
]

export default function PorQueNaoGratuito({ variant = 'home' }: Props) {
  return (
    <section
      aria-labelledby="por-que-nao-gratuito-title"
      className={variant === 'lp' ? 'bg-navy-800/40' : 'bg-navy-900'}
    >
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-16">
        <h2
          id="por-que-nao-gratuito-title"
          className="font-display text-2xl sm:text-3xl font-extrabold text-text-1 mb-5"
        >
          O emissor público é grátis. Então por que o NotaFácil?
        </h2>

        <p className="text-text-1 leading-relaxed">
          O <strong>Emissor Nacional do governo funciona — e é grátis</strong>. Ele resolve quem
          emite uma ou duas notas por mês, e recupera os dados dos seus últimos clientes.
        </p>
        <p className="text-text-1 leading-relaxed mt-4">
          O <strong className="text-brand-cyan">NotaFácil</strong> passa a valer quando são
          várias notas para os mesmos clientes: você abre a nota do mês passado, clica em
          &ldquo;Emitir outra igual&rdquo;, confere e envia. O cliente recebe por e-mail o link
          oficial para baixar a nota.
        </p>

        <div className="mt-8 rounded-xl border border-navy-600 overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-navy-700 text-text-2 text-xs uppercase tracking-wider">
                <th className="px-4 py-3 text-left">Recurso</th>
                <th className="px-4 py-3 text-center">Emissor público</th>
                <th className="px-4 py-3 text-center text-brand-cyan">NotaFácil</th>
              </tr>
            </thead>
            <tbody className="text-text-1">
              {ROWS.map(([feature, gov, nf], i) => (
                <tr
                  key={feature}
                  className={`border-t border-navy-600 ${i % 2 === 1 ? 'bg-navy-900/30' : ''}`}
                >
                  <td className="px-4 py-3">{feature}</td>
                  <td className="px-4 py-3 text-center text-text-2">{gov}</td>
                  <td className="px-4 py-3 text-center font-semibold text-brand-cyan">{nf}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-text-3">
          Emissor público: conferido no{' '}
          <a
            href="https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/producao-restrita/prod-res-guia-emissor-publico-nacional-web-snnfse-ern-v1-4-20261124.pdf"
            target="_blank"
            rel="noopener noreferrer"
            className="underline hover:text-text-2"
          >
            guia oficial do Emissor Nacional, versão 1.4
          </a>
          , de 24/11/2026.
        </p>
      </div>
    </section>
  )
}
