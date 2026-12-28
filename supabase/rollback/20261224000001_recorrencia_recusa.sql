-- Rode antes da volta da 20261224000001.
DROP TRIGGER IF EXISTS trg_notas_recorrencia_controle ON notas_fiscais;
DROP TRIGGER IF EXISTS trg_recorrencias_controle ON nota_recorrencias;
DROP FUNCTION IF EXISTS proteger_controle_recorrencia();

-- Volta de 20261224000001. Rode só depois de a API antiga estar no ar: a nova
-- lê estas colunas. Perde o estado das recusas e o vínculo nota x recorrência.
DROP INDEX IF EXISTS notas_fiscais_recorrencia_competencia_viva_idx;
ALTER TABLE notas_fiscais DROP COLUMN IF EXISTS recorrencia_id;
ALTER TABLE nota_recorrencias
  DROP COLUMN IF EXISTS tentativas,
  DROP COLUMN IF EXISTS proxima_tentativa_em,
  DROP COLUMN IF EXISTS tentativa_dados,
  DROP COLUMN IF EXISTS recusada_em,
  DROP COLUMN IF EXISTS recusa_competencia,
  DROP COLUMN IF EXISTS recusa_codigo,
  DROP COLUMN IF EXISTS recusa_motivo,
  DROP COLUMN IF EXISTS recusa_avisada_competencia;
