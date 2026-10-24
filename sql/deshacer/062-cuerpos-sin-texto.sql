-- Deshace sql/migrations/062-cuerpos-sin-texto.sql (#974). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve la mail.body_recovery_finish de 050 y quita las anotaciones 'sin_texto' (solo el seguimiento):
-- los cuerpos ya recuperados se quedan en mail.emails.
\set ON_ERROR_STOP on
BEGIN;
DROP FUNCTION IF EXISTS mail.body_recovery_mark_sin_texto();
CREATE OR REPLACE FUNCTION mail.body_recovery_finish(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_id     bigint := CASE WHEN p->>'email_id' ~ '^[0-9]{1,18}$' THEN (p->>'email_id')::bigint END;
    v_ok     boolean := coalesce((p->>'ok')::boolean, false);
    v_body   text := p->>'body_text';
    v_http   int := CASE WHEN p->>'http_status' ~ '^[0-9]{3}$' THEN (p->>'http_status')::int END;
    v_error  text := left(regexp_replace(coalesce(p->>'error', ''), '[^\s@<>"'']+@[^\s@<>"'']+', '<direccion>', 'g'), 300);
    v_antes  int;
    v_estado text;
BEGIN
    SELECT length(e.body_text) INTO v_antes
      FROM mail.body_recovery r JOIN mail.emails e ON e.id = r.email_id
     WHERE r.email_id = v_id AND r.status = 'en_curso'
       FOR UPDATE OF r;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('email_id', v_id, 'status', 'ignorado');
    END IF;
    IF v_ok AND v_body IS NOT NULL AND length(v_body) > coalesce(v_antes, 0) THEN
        UPDATE mail.emails SET body_text = v_body, updated_at = now() WHERE id = v_id;
        DELETE FROM mail.chunks WHERE email_id = v_id AND source = 'body';
        DELETE FROM mail.embedding_skips WHERE email_id = v_id AND source = 'body';
        v_estado := 'recuperado';
    ELSIF v_ok THEN
        v_estado := 'sin_cambio';
    ELSIF v_http IN (404, 410) THEN
        v_estado := 'no_encontrado';
    ELSIF v_http = 400 THEN
        v_estado := 'fallido';
    ELSE
        v_estado := 'error';
    END IF;
    UPDATE mail.body_recovery
       SET status = v_estado, http_status = v_http, updated_at = now(),
           len_despues = CASE WHEN v_estado = 'recuperado' THEN length(v_body) ELSE len_despues END,
           last_error = CASE WHEN v_ok THEN NULL ELSE nullif(v_error, '') END
     WHERE email_id = v_id;
    RETURN jsonb_build_object('email_id', v_id, 'status', v_estado);
END;
$$;
DELETE FROM mail.body_recovery WHERE motivo = 'sin_texto';
ALTER TABLE mail.body_recovery DROP CONSTRAINT IF EXISTS body_recovery_motivo;
ALTER TABLE mail.body_recovery DROP COLUMN IF EXISTS motivo;
DELETE FROM mail.schema_migrations WHERE version = '062-cuerpos-sin-texto';
COMMIT;
