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

-- Campos de controle da recorrência: só o servidor grava. O painel usa a role
-- authenticated, que tem UPDATE na tabela inteira, então a RLS não basta.
CREATE OR REPLACE FUNCTION proteger_controle_recorrencia() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  livre CONSTANT jsonb := '{"tentativas":0,"proxima_tentativa_em":null,"tentativa_dados":null,"recusada_em":null,"recusa_competencia":null,"recusa_codigo":null,"recusa_motivo":null,"recusa_avisada_competencia":null,"recorrencia_id":null}';
  novo  jsonb := to_jsonb(NEW);
  antes jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE livre END;
  campo text;
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  FOR campo IN SELECT jsonb_object_keys(livre) LOOP
    IF novo ? campo AND (novo -> campo) IS DISTINCT FROM (antes -> campo) THEN
      RAISE EXCEPTION 'campo % é controlado pelo servidor', campo USING ERRCODE = '42501';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_recorrencias_controle ON nota_recorrencias;
CREATE TRIGGER trg_recorrencias_controle BEFORE INSERT OR UPDATE ON nota_recorrencias
  FOR EACH ROW EXECUTE FUNCTION proteger_controle_recorrencia();

DROP TRIGGER IF EXISTS trg_notas_recorrencia_controle ON notas_fiscais;
CREATE TRIGGER trg_notas_recorrencia_controle BEFORE INSERT OR UPDATE ON notas_fiscais
  FOR EACH ROW EXECUTE FUNCTION proteger_controle_recorrencia();
