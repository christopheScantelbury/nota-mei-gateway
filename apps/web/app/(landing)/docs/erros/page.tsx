import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: 'Erros da API e rejeições da NFS-e Nacional (E0014, E0166, E0625, E0714)',
  description:
    'Códigos de erro da API do NotaFácil e rejeições reais da Receita no padrão nacional da NFS-e: E0014, E0121, E0166, E0600, E0625, E0710 e E0714, com a causa e o que fazer.',
  alternates: { canonical: '/docs/erros' },
}

export default function ErrosPage() {
  const errors = [
    {
      code: 'INVALID_API_KEY',
      http: 401,
      desc: 'API Key ausente, malformada ou revogada.',
      fix: 'Verifique o header Authorization: Bearer sk_live_<chave>. Confirme que a chave não foi revogada no dashboard.',
    },
    {
      code: 'PLAN_LIMIT_REACHED',
      http: 402,
      desc: 'Limite de emissões do plano atual atingido para o mês corrente.',
      fix: 'Faça upgrade do plano em GET /v1/billing/portal ou aguarde a renovação mensal.',
    },
    {
      code: 'FORBIDDEN',
      http: 403,
      desc: 'A API Key não tem permissão para acessar o recurso (ex.: nota de outro MEI).',
      fix: 'Cada MEI só acessa suas próprias notas. Verifique se está usando a chave correta.',
    },
    {
      code: 'API_KEY_PENDENTE',
      http: 403,
      desc: 'A API Key foi criada no cadastro e ainda não foi ativada. Até lá, ela só envia o primeiro certificado.',
      fix: 'Abra o e-mail de boas-vindas, clique em "Ativar chave de API" e confirme na página. Se o link venceu, a própria página envia outro. Chaves criadas no painel já nascem ativas.',
    },
    {
      code: 'NOT_FOUND',
      http: 404,
      desc: 'Recurso não encontrado.',
      fix: 'Confirme o ID da nota. Notas de outros MEIs retornam 404 (não 403) por isolamento.',
    },
    {
      code: 'ALREADY_CANCELLED',
      http: 409,
      desc: 'Tentativa de cancelar uma nota que já foi cancelada.',
      fix: 'Verifique o status atual com GET /v1/nfse/:id antes de cancelar.',
    },
    {
      code: 'VALIDATION_ERROR',
      http: 422,
      desc: 'Campos obrigatórios ausentes ou com formato inválido.',
      fix: 'Verifique o campo "fields" no payload de erro — ele lista cada campo problemático.',
    },
    {
      code: 'RECEITA_REJECTION',
      http: 422,
      desc: 'A Receita Federal rejeitou a NFS-e. O corpo traz nota_id, status "REJEITADA", erro_codigo e erro_descricao.',
      fix: 'Corrija os dados conforme erro_descricao e reenvie com uma NOVA Idempotency-Key (a antiga devolve a nota rejeitada).',
    },
    {
      code: 'IBS_CBS_CONFIGURACAO_INVALIDA',
      http: 422,
      desc: 'A classificação padrão de IBS/CBS do cadastro da empresa está incompleta ou inválida. Nada foi enviado à Receita.',
      fix: 'Envie os três códigos (cst, codigo_classificacao_tributaria e codigo_indicador_operacao) na nota, em servico.ibs_cbs, ou fale com o suporte para corrigir o padrão da empresa.',
    },
    {
      code: 'INVALID_NBS',
      http: 422,
      desc: 'Código NBS inválido ou não encontrado.',
      fix: 'Confira o código em servico.codigo_nbs na tabela NBS da Receita.',
    },
    {
      code: 'CERTIFICADO_AUSENTE',
      http: 422,
      desc: 'A empresa emissora ainda não enviou o certificado A1.',
      fix: 'Faça o upload do certificado (.pfx) no painel em Configurações → Certificado A1.',
    },
    {
      code: 'CERTIFICADO_SEM_CNPJ',
      http: 422,
      desc: 'O certificado enviado não traz um CNPJ, como o e-CPF. Ele não foi guardado.',
      fix: 'Envie o e-CNPJ A1 (.pfx) da empresa.',
    },
    {
      code: 'CERTIFICADO_DE_OUTRO_CNPJ',
      http: 422,
      desc: 'O certificado enviado é de outra empresa. Ele não foi guardado, e o atual continua valendo.',
      fix: 'Envie o e-CNPJ A1 (.pfx) da empresa, da matriz ou de uma filial: os 8 primeiros caracteres do CNPJ têm de ser os mesmos.',
    },
    {
      code: 'CERTIFICADO_VENCIDO',
      http: 422,
      desc: 'O certificado enviado já venceu; a mensagem traz a data. Ele não foi guardado, e o atual continua como está.',
      fix: 'Envie um e-CNPJ A1 (.pfx) dentro da validade. No último dia, ele ainda é aceito.',
    },
    {
      code: 'INVALID_CERTIFICATE',
      http: 422,
      desc: 'O arquivo não abriu com a senha enviada, a chave privada dele não corresponde ao certificado, ou há mais de um certificado para a mesma chave. Ele não foi guardado.',
      fix: 'Confira a senha. Se ela está certa, exporte de novo só o e-CNPJ A1 (.pfx) atual, com a chave privada.',
    },
    {
      code: 'INSCRICAO_MUNICIPAL_OBRIGATORIA',
      http: 422,
      desc: 'ME/EPP sem Inscrição Municipal cadastrada — a Receita rejeitaria a nota.',
      fix: 'Cadastre a Inscrição Municipal no painel em Configurações → Dados.',
    },
    {
      code: 'MUNICIPIO_NAO_HABILITADO',
      http: 422,
      desc: 'O município da empresa emissora ainda não aderiu à NFS-e Nacional.',
      fix: 'Consulte a lista de municípios ativos em gov.br/nfse.',
    },
    {
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      http: 409,
      desc: 'A Idempotency-Key enviada já está em uso por outra requisição.',
      fix: 'Use uma chave única por nota (ex.: o ID do pedido no seu sistema ou um UUID).',
    },
    {
      code: 'INTERNAL_ERROR',
      http: 500,
      desc: 'Erro inesperado no servidor.',
      fix: 'Aguarde e tente novamente. Se persistir, abra um issue com o request_id retornado.',
    },
  ]

  // Códigos reais da SEFIN Nacional já vistos em produção e tratados pelo
  // NotaFácil na montagem da DPS (apps/api/internal/document/dps_builder.go,
  // xmldsig.go e apps/api/internal/nfse/nacional_client.go).
  const receita = [
    {
      codigo: 'E0014',
      quando: 'DPS já existe: a combinação de série, número, município e CNPJ desta DPS já gerou uma NFS-e. Costuma aparecer quando a mesma DPS é reenviada depois de um timeout.',
      acao: 'O NotaFácil confere na Receita se a NFS-e existente é desta DPS e, se for, marca a nota como AUTORIZADA em vez de rejeitada. Não reemita a nota.',
    },
    {
      codigo: 'E0121',
      quando: 'Nome ou e-mail do prestador informados no grupo do prestador quando o próprio prestador emite a DPS. Esses dados já estão no cadastro do CNPJ.',
      acao: 'O NotaFácil não envia nome nem e-mail do prestador. Nenhuma ação sua.',
    },
    {
      codigo: 'E0166',
      quando: 'ME ou EPP optante do Simples Nacional sem o regime de apuração dos tributos do Simples (regApTribSN).',
      acao: 'O NotaFácil preenche o campo a partir do cadastro da empresa. Confira o regime tributário em Configurações.',
    },
    {
      codigo: 'E0600',
      quando: 'MEI informou a alíquota do ISS. O MEI recolhe o ISS em valor fixo no DAS, e o campo não pode ser enviado.',
      acao: 'O NotaFácil omite a alíquota para MEI, mesmo que servico.aliquota_iss venha preenchido.',
    },
    {
      codigo: 'E0625',
      quando: 'ME ou EPP do Simples, com ISS apurado pelo Simples e sem retenção, informou a alíquota do ISS. Com ISS retido pelo tomador, a alíquota passa a ser obrigatória.',
      acao: 'O NotaFácil envia ou omite a alíquota conforme a retenção do ISS na nota.',
    },
    {
      codigo: 'E0710',
      quando: 'MEI informou o percentual aproximado dos tributos do Simples Nacional. Para MEI esse percentual não pode ser informado.',
      acao: 'O NotaFácil envia o indicador de tributos sem percentual para MEI.',
    },
    {
      codigo: 'E0714',
      quando: 'Arquivo enviado com erro na assinatura: o resumo assinado não confere com o XML. Acontece quando a canonicalização (C14N) trata errado quebras de linha e aspas, por exemplo numa discriminação com várias linhas.',
      acao: 'O NotaFácil assina com a canonicalização correta. Discriminação com quebra de linha e aspas é aceita.',
    },
  ]

  return (
    <div className="max-w-3xl space-y-10">
      <div className="space-y-2">
        <h1 className="text-3xl font-bold font-outfit">Erros</h1>
        <p className="text-[#8AA0B8]">
          Todos os erros retornam JSON no formato padrão com o campo{' '}
          <code className="text-[#00E8FF]">request_id</code> para rastreabilidade.
        </p>
      </div>

      {/* Formato padrão */}
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Formato do erro</h2>
        <pre className="bg-[#0A0F1E] border border-[#1E3050] rounded-xl p-4 text-sm font-mono text-[#8AA0B8] overflow-x-auto">
{`{
  "error":      "VALIDATION_ERROR",     // código de erro
  "message":    "campos inválidos",     // mensagem em português
  "fields": [                           // apenas em VALIDATION_ERROR
    { "field": "tomador.documento", "message": "CNPJ deve ter 14 dígitos" }
  ],
  "request_id": "uuid"                  // para suporte
}`}
        </pre>
      </section>

      {/* Tabela de erros da API */}
      <section className="space-y-4">
        <h2 className="text-xl font-semibold">Códigos da API</h2>
        <div className="space-y-2">
          {errors.map((e) => (
            <div key={e.code} className="bg-[#142035] border border-[#1E3050] rounded-xl p-4 space-y-2">
              <div className="flex items-center gap-3 flex-wrap">
                <code className="text-[#FF3232] font-mono text-sm font-bold">{e.code}</code>
                <span className="text-xs bg-[#1E3050] text-[#8AA0B8] rounded px-2 py-0.5 font-mono">
                  HTTP {e.http}
                </span>
              </div>
              <p className="text-sm text-[#EEF4FF]">{e.desc}</p>
              <p className="text-sm text-[#8AA0B8]">
                <span className="text-[#00C85A] font-medium">Como resolver: </span>{e.fix}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* Erros da Receita Federal */}
      <section className="space-y-4">
        <h2 className="text-xl font-semibold">Rejeições da Receita Federal (NFS-e Nacional)</h2>
        <p className="text-sm text-[#8AA0B8]">
          Quando a Receita rejeita uma NFS-e, a resposta <code className="text-[#00E8FF]">RECEITA_REJECTION</code>,
          o webhook e <code className="text-[#00E8FF]">GET /v1/nfse/:id</code> trazem{' '}
          <code className="text-[#00E8FF]">erro_codigo</code> e <code className="text-[#00E8FF]">erro_descricao</code>{' '}
          exatamente como a Receita devolveu. Os códigos abaixo são rejeições reais do ambiente nacional que já
          vimos em produção e que o NotaFácil trata ao montar a DPS.
        </p>
        <div className="space-y-2">
          {receita.map((r) => (
            <div key={r.codigo} className="bg-[#142035] border border-[#1E3050] rounded-xl p-4 space-y-2">
              <code className="text-[#FF3232] font-mono text-sm font-bold">{r.codigo}</code>
              <p className="text-sm text-[#EEF4FF]">{r.quando}</p>
              <p className="text-sm text-[#8AA0B8]">
                <span className="text-[#00C85A] font-medium">No NotaFácil: </span>{r.acao}
              </p>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
