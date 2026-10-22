-- Deshace sql/migrations/040-observabilidad.sql (#832, #833, #834). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. ANTES vuelve a importar 02, 03, 16, 17 y los 00 sin mail.con_ejecucion (los de antes de #834): si no,
-- «Guardar en bandeja», «Anunciar partes», «Guardar resultado», «Tomar lease» y «Guardar» fallan. Se pierden los
-- registros de mail.ai_errors y mail.n8n_errors y la columna n8n_execution_id.
BEGIN;
DROP TRIGGER IF EXISTS interest_results_ai_error ON mail.interest_results;
DROP TRIGGER IF EXISTS taxonomy_results_ai_error ON mail.taxonomy_results;
DROP TRIGGER IF EXISTS study_extractions_ai_error ON mail.study_extractions;
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['emails', 'actions', 'attachments', 'interest_results', 'taxonomy_results', 'batch_runs'] LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON mail.%I', t || '_n8n_execution', t);
        EXECUTE format('ALTER TABLE mail.%I DROP COLUMN IF EXISTS n8n_execution_id', t);
    END LOOP;
END;
$$;
DROP FUNCTION IF EXISTS mail.log_n8n_error(jsonb);
DROP FUNCTION IF EXISTS mail.registrar_error_ia();
DROP FUNCTION IF EXISTS mail.anotar_ejecucion();
DROP FUNCTION IF EXISTS mail.con_ejecucion(jsonb);
DROP TABLE IF EXISTS mail.n8n_errors;
DROP TABLE IF EXISTS mail.ai_errors;
DROP FUNCTION IF EXISTS mail.redactar_error(text, int);
DELETE FROM mail.schema_migrations WHERE version = '040-observabilidad';
COMMIT;
