-- Recorrência: tentativa com espera, recusa com motivo e, o principal, uma nota
-- viva por recorrência e competência. Só acréscimo; a volta está em
-- supabase/rollback/. Aplicar ANTES de publicar a API que usa estas colunas.

ALTER TABLE notas_fiscais
  ADD COLUMN IF NOT EXISTS recorrencia_id UUID REFERENCES nota_recorrencias(id) ON DELETE SET NULL;

-- Nota "viva" é a que a Receita autorizou ou ainda pode ter autorizado. Só a
-- rejeitada e a que o reconciliador confirmou não recebida liberam outra.
CREATE UNIQUE INDEX IF NOT EXISTS notas_fiscais_recorrencia_competencia_viva_idx
  ON notas_fiscais (recorrencia_id, competencia)
  WHERE recorrencia_id IS NOT NULL
    AND status <> 'REJEITADA'
    AND NOT (status = 'ERRO_TEMPORARIO' AND COALESCE(erro_codigo, '') = 'NAO_RECEBIDA');

ALTER TABLE nota_recorrencias
  ADD COLUMN IF NOT EXISTS tentativas              INTEGER     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS proxima_tentativa_em    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS tentativa_dados         VARCHAR(32),
  ADD COLUMN IF NOT EXISTS recusada_em             TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recusa_competencia      VARCHAR(7),
  ADD COLUMN IF NOT EXISTS recusa_codigo           VARCHAR(20),
  ADD COLUMN IF NOT EXISTS recusa_motivo           TEXT,
  ADD COLUMN IF NOT EXISTS recusa_avisada_competencia VARCHAR(7);
