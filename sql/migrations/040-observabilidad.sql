-- 040: observabilidad de la auditoría de logs (#832, #833, #834). Nada de lo que añade guarda contenido de correo.
--   * mail.con_ejecucion(p jsonb): deja p->>'_n8n_execution_id' en la variable mailhub.n8n_execution_id, local a la
--     transacción, y devuelve p sin esa clave. Los workflows envuelven su payload: mail.upsert_email(mail.con_ejecucion($1::jsonb)).
--   * n8n_execution_id (nullable) en emails, actions, attachments, interest_results, taxonomy_results y batch_runs: lo
--     pone un trigger BEFORE INSERT OR UPDATE con esa variable; sin ella, la columna no cambia.
--   * mail.ai_errors: una fila cada vez que un resultado de IA (16, 17 y la guía) pasa a error, con el código HTTP, el
--     mensaje técnico (sin direcciones, 300 como mucho), el modelo, la duración y el id de ejecución. Se guarda 30 días.
--   * mail.n8n_errors y mail.log_n8n_error(p jsonb): los fallos de ejecución que manda el workflow 18 (errorWorkflow de
--     los 00): ids, nombres de workflow y nodo y el mensaje redactado, nunca los ítems. Se guarda 30 días.
-- Idempotente. Deshacer: sql/deshacer/040-observabilidad.sql.

\set ON_ERROR_STOP on

-- Texto técnico sin direcciones ni textos largos entre comillas (pueden ser un valor del correo), en una línea y recortado.
CREATE OR REPLACE FUNCTION mail.redactar_error(p_texto text, p_max int) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT nullif(left(btrim(regexp_replace(regexp_replace(regexp_replace(coalesce(p_texto, ''),
               '[^[:space:]@<>"'']+@[^[:space:]@<>"'']+', '<direccion>', 'g'),
               '"[^"]{40,}"|''[^'']{40,}''', '"<texto>"', 'g'),
               '[[:space:]]+', ' ', 'g')), p_max), '');
$$;

CREATE OR REPLACE FUNCTION mail.con_ejecucion(p jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
    PERFORM set_config('mailhub.n8n_execution_id',
                       CASE WHEN p->>'_n8n_execution_id' ~ '^[A-Za-z0-9-]{1,36}$' THEN p->>'_n8n_execution_id' ELSE '' END,
                       true);
    RETURN p - '_n8n_execution_id';
END;
$$;

CREATE OR REPLACE FUNCTION mail.anotar_ejecucion() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v text := nullif(current_setting('mailhub.n8n_execution_id', true), '');
BEGIN
    IF v IS NOT NULL THEN
        NEW.n8n_execution_id := v;
    END IF;
    RETURN NEW;
END;
$$;

DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['emails', 'actions', 'attachments', 'interest_results', 'taxonomy_results', 'batch_runs'] LOOP
        EXECUTE format('ALTER TABLE mail.%I ADD COLUMN IF NOT EXISTS n8n_execution_id text CHECK (length(n8n_execution_id) <= 36)', t);
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON mail.%I', t || '_n8n_execution', t);
        EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON mail.%I FOR EACH ROW EXECUTE FUNCTION mail.anotar_ejecucion()',
                       t || '_n8n_execution', t);
    END LOOP;
END;
$$;

CREATE TABLE IF NOT EXISTS mail.ai_errors (
    id               bigserial PRIMARY KEY,
    created_at       timestamptz NOT NULL DEFAULT now(),
    origen           text NOT NULL CHECK (origen IN ('interesantes', 'taxonomia', 'guia')),
    email_id         bigint REFERENCES mail.emails (id) ON DELETE CASCADE,
    prompt_version   text CHECK (length(prompt_version) <= 40),
    http_status      int CHECK (http_status BETWEEN 100 AND 599),
    error            text NOT NULL CHECK (length(error) <= 300),
    model            text CHECK (length(model) <= 200),
    duration_ms      int CHECK (duration_ms >= 0),
    attempts         int,
    n8n_execution_id text CHECK (length(n8n_execution_id) <= 36)
);
CREATE INDEX IF NOT EXISTS ai_errors_created_idx ON mail.ai_errors (created_at);
CREATE INDEX IF NOT EXISTS ai_errors_email_idx ON mail.ai_errors (email_id);

-- TG_ARGV[0]: el origen. SECURITY DEFINER: quien marca el error (mail_app) no necesita borrar en mail.ai_errors.
CREATE OR REPLACE FUNCTION mail.registrar_error_ia() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    INSERT INTO mail.ai_errors (origen, email_id, prompt_version, http_status, error, model, duration_ms, attempts,
                                n8n_execution_id)
    VALUES (TG_ARGV[0], NEW.email_id, NEW.prompt_version,
            (substring(NEW.last_error FROM 'HTTP ([1-5][0-9]{2})'))::int,
            coalesce(mail.redactar_error(NEW.last_error, 300), 'sin detalle'),
            coalesce(NEW.model, substring(NEW.last_error FROM 'modelo ([^ ,)]{1,200})')),
            NEW.duration_ms, NEW.attempts,
            nullif(current_setting('mailhub.n8n_execution_id', true), ''));
    DELETE FROM mail.ai_errors WHERE created_at < now() - interval '30 days';
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS interest_results_ai_error ON mail.interest_results;
CREATE TRIGGER interest_results_ai_error AFTER UPDATE OF status, last_error ON mail.interest_results
    FOR EACH ROW WHEN (NEW.status = 'error' AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.last_error IS DISTINCT FROM NEW.last_error))
    EXECUTE FUNCTION mail.registrar_error_ia('interesantes');
DROP TRIGGER IF EXISTS taxonomy_results_ai_error ON mail.taxonomy_results;
CREATE TRIGGER taxonomy_results_ai_error AFTER UPDATE OF status, last_error ON mail.taxonomy_results
    FOR EACH ROW WHEN (NEW.status = 'error' AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.last_error IS DISTINCT FROM NEW.last_error))
    EXECUTE FUNCTION mail.registrar_error_ia('taxonomia');
DROP TRIGGER IF EXISTS study_extractions_ai_error ON mail.study_extractions;
CREATE TRIGGER study_extractions_ai_error AFTER UPDATE OF status, last_error ON mail.study_extractions
    FOR EACH ROW WHEN (NEW.status = 'error' AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.last_error IS DISTINCT FROM NEW.last_error))
    EXECUTE FUNCTION mail.registrar_error_ia('guia');

CREATE TABLE IF NOT EXISTS mail.n8n_errors (
    id           bigserial PRIMARY KEY,
    created_at   timestamptz NOT NULL DEFAULT now(),
    execution_id text CHECK (execution_id ~ '^[A-Za-z0-9-]{1,36}$'),
    retry_of     text CHECK (retry_of ~ '^[A-Za-z0-9-]{1,36}$'),
    workflow_id  text CHECK (workflow_id ~ '^[A-Za-z0-9]{1,36}$'),
    workflow     text CHECK (length(workflow) <= 120),
    mode         text CHECK (length(mode) <= 20),
    node         text CHECK (length(node) <= 120),
    error_type   text CHECK (length(error_type) <= 80),
    error        text NOT NULL CHECK (length(error) <= 300)
);
CREATE INDEX IF NOT EXISTS n8n_errors_created_idx ON mail.n8n_errors (created_at);

-- p: {execution_id, retry_of, workflow_id, workflow, mode, node, error_type, error} del workflow 18. Se redacta otra vez aquí.
CREATE OR REPLACE FUNCTION mail.log_n8n_error(p jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_id bigint;
    id_ok text := '^[A-Za-z0-9-]{1,36}$';
BEGIN
    INSERT INTO mail.n8n_errors (execution_id, retry_of, workflow_id, workflow, mode, node, error_type, error)
    VALUES (CASE WHEN p->>'execution_id' ~ id_ok THEN p->>'execution_id' END,
            CASE WHEN p->>'retry_of' ~ id_ok THEN p->>'retry_of' END,
            CASE WHEN p->>'workflow_id' ~ '^[A-Za-z0-9]{1,36}$' THEN p->>'workflow_id' END,
            mail.redactar_error(p->>'workflow', 120), mail.redactar_error(p->>'mode', 20), mail.redactar_error(p->>'node', 120),
            mail.redactar_error(p->>'error_type', 80), coalesce(mail.redactar_error(p->>'error', 300), 'sin mensaje'))
    RETURNING id INTO v_id;
    DELETE FROM mail.n8n_errors WHERE created_at < now() - interval '30 days';
    RETURN v_id;
END;
$$;

REVOKE ALL ON mail.ai_errors, mail.n8n_errors FROM PUBLIC;
REVOKE ALL ON FUNCTION mail.con_ejecucion(jsonb), mail.log_n8n_error(jsonb), mail.redactar_error(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.con_ejecucion(jsonb), mail.log_n8n_error(jsonb) TO mail_app;
GRANT SELECT ON mail.ai_errors, mail.n8n_errors TO mail_app, mail_reader;
