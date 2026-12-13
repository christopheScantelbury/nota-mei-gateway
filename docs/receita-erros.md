# Mapeamento de Erros — Receita Federal NFS-e Nacional

Códigos reais da SEFIN Nacional já vistos em produção e tratados pelo NotaFácil na
montagem da DPS. Qualquer outro código chega em `erro_codigo` / `erro_descricao` como a
Receita devolveu. Versão pública: `/docs/erros`.

| Código | Quando acontece | Tratamento no NotaFácil | Onde no código |
|---|---|---|---|
| E0014 | DPS já existe (série, número, município e CNPJ já geraram NFS-e), comum após reenvio | Confere se a NFS-e é desta DPS e marca AUTORIZADA | `internal/nfse/nacional_client.go` (`CodigoDPSJaExiste`) |
| E0121 | xNome/email do prestador enviados com tpEmit=1 | Omite xNome e email | `internal/document/dps_builder.go` |
| E0166 | ME/EPP optante do SN sem `regApTribSN` | Preenche a partir da empresa | `dps_builder.go` (`regApTribSNFor`) |
| E0600 | MEI com `pAliq` | Omite `pAliq` para MEI | `dps_builder.go` (`pAliqFor`) |
| E0625 | ME/EPP do SN, ISS pelo SN, sem retenção, com `pAliq` | Omite sem retenção; envia com retenção | `dps_builder.go` (`pAliqFor`) |
| E0710 | MEI com `pTotTribSN` | `indTotTrib=0` para MEI | `dps_builder.go` (`buildTotTrib`) |
| E0714 | Erro na assinatura (C14N errado com quebra de linha e aspas) | C14N corrigido em 2026-11-03 | `internal/document/xmldsig.go` |

## Status do ciclo de vida da nota

```
PROCESSANDO → AUTORIZADA   (sucesso)
PROCESSANDO → REJEITADA    (erro permanente da Receita)
PROCESSANDO → ERRO_TEMPORARIO → retry → PROCESSANDO
AUTORIZADA  → CANCELADA    (via DELETE /v1/nfse/:id)
```
