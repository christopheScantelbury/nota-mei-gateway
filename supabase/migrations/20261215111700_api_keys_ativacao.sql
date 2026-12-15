-- Chave de API do cadastro de MEI: nasce pendente e é ativada pelo botão do
-- e-mail de boas-vindas.
--
--   pendente            true = a chave só envia o primeiro certificado da conta.
--                       O padrão é false: as chaves que já existem, e as criadas
--                       sem informar a coluna, continuam ativas.
--   ativacao_hash       SHA-256 (hex) do código que vai no e-mail. O código em si
--                       não é guardado. Fica NULL depois de usado.
--   ativacao_expira_em  até quando o código vale.
--
-- Só acrescenta colunas: a versão anterior da API continua funcionando com esta
-- migration aplicada.
--
-- Para desfazer, revogue antes as chaves pendentes, porque a versão anterior da
-- API não lê a coluna "pendente":
--
--   BEGIN;
--   UPDATE api_keys SET revoked_at = now() WHERE pendente AND revoked_at IS NULL;
--   DROP INDEX IF EXISTS api_keys_ativacao_hash_key;
--   ALTER TABLE api_keys
--     DROP COLUMN IF EXISTS ativacao_expira_em,
--     DROP COLUMN IF EXISTS ativacao_hash,
--     DROP COLUMN IF EXISTS pendente;
--   COMMIT;

ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS pendente           BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ativacao_hash      VARCHAR(64),
  ADD COLUMN IF NOT EXISTS ativacao_expira_em TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_ativacao_hash_key
  ON api_keys (ativacao_hash)
  WHERE ativacao_hash IS NOT NULL;

COMMENT ON COLUMN api_keys.pendente IS
  'true = chave do cadastro ainda não ativada pelo e-mail; só envia o primeiro certificado da conta.';
COMMENT ON COLUMN api_keys.ativacao_hash IS
  'SHA-256 (hex) do código de ativação enviado por e-mail. NULL depois de usado.';
COMMENT ON COLUMN api_keys.ativacao_expira_em IS
  'Validade do código de ativação.';
