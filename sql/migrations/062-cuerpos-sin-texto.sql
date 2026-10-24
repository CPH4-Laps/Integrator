-- 062: recuperación de los correos de Gmail guardados sin texto visible (#974). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
-- Muchos boletines mandan un text/plain vacío junto al text/html con todo el contenido; mailparser da text = "\n" y
-- Normalizar se quedaba con ese texto en vez del HTML. Normalizar ya usa el HTML cuando el texto no tiene nada visible;
-- los correos ya guardados se vuelven a pedir a Gmail con scripts\recuperar-cuerpos.ps1, como los del tope de #904.
--
--   * mail.body_recovery.motivo: 'tope' (los de 050) o 'sin_texto'.
--   * mail.body_recovery_mark_sin_texto() anota los de Gmail cuyo body_text no tiene texto visible (vacío, NULL o solo
--     espacios), los mismos que 12 no trocea.
--   * mail.body_recovery_finish: la de 050 y, con motivo 'sin_texto', solo guarda un texto con algo visible y rellena
--     el extracto si estaba vacío. Lo demás no cambia: solo body_text (y ese extracto), solo si es más largo; borra
--     entonces los trozos del cuerpo y 12 los vuelve a hacer. Un correo que sigue sin texto queda 'sin_cambio' y uno
--     que ya no está en Gmail 'no_encontrado': el correo local no cambia.

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '050-int-v4-y-cuerpos-completos') THEN
        RAISE EXCEPTION '062 necesita la 050-int-v4-y-cuerpos-completos aplicada antes (mail.body_recovery)';
    END IF;
END $$;

ALTER TABLE mail.body_recovery ADD COLUMN IF NOT EXISTS motivo text NOT NULL DEFAULT 'tope';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'body_recovery_motivo' AND conrelid = 'mail.body_recovery'::regclass) THEN
        ALTER TABLE mail.body_recovery ADD CONSTRAINT body_recovery_motivo CHECK (motivo IN ('tope', 'sin_texto'));
    END IF;
END $$;

-- Anota los correos de Gmail sin texto visible (una vez; los ya anotados no cambian). Devuelve cuántos ha anotado.
CREATE OR REPLACE FUNCTION mail.body_recovery_mark_sin_texto() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_n int;
BEGIN
    INSERT INTO mail.body_recovery (email_id, len_antes, motivo)
    SELECT e.id, length(e.body_text), 'sin_texto'
      FROM mail.emails e
     WHERE e.provider = 'gmail' AND NOT coalesce(mail.has_visible_text(e.body_text), false)
    ON CONFLICT (email_id) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- Resultado de un correo: p = {email_id, ok, body_text, snippet, http_status, error}. Con ok y un texto más largo que el
-- guardado (y, si el motivo es 'sin_texto', con algo visible), cambia body_text (y el extracto vacío) y borra los trozos
-- del cuerpo (12 los rehace); si no, el correo no cambia.
CREATE OR REPLACE FUNCTION mail.body_recovery_finish(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_id     bigint := CASE WHEN p->>'email_id' ~ '^[0-9]{1,18}$' THEN (p->>'email_id')::bigint END;
    v_ok     boolean := coalesce((p->>'ok')::boolean, false);
    v_body   text := p->>'body_text';
    v_snip   text := left(btrim(regexp_replace(coalesce(p->>'snippet', ''), '\s+', ' ', 'g')), 500);
    v_http   int := CASE WHEN p->>'http_status' ~ '^[0-9]{3}$' THEN (p->>'http_status')::int END;
    v_error  text := left(regexp_replace(coalesce(p->>'error', ''), '[^\s@<>"'']+@[^\s@<>"'']+', '<direccion>', 'g'), 300);
    v_antes  int;
    v_motivo text;
    v_estado text;
BEGIN
    SELECT length(e.body_text), r.motivo INTO v_antes, v_motivo
      FROM mail.body_recovery r JOIN mail.emails e ON e.id = r.email_id
     WHERE r.email_id = v_id AND r.status = 'en_curso'
       FOR UPDATE OF r;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('email_id', v_id, 'status', 'ignorado');
    END IF;
    IF v_ok AND v_body IS NOT NULL AND length(v_body) > coalesce(v_antes, 0)
       AND (v_motivo = 'tope' OR mail.has_visible_text(v_body)) THEN
        UPDATE mail.emails
           SET body_text = v_body,
               snippet = CASE WHEN v_motivo = 'sin_texto' AND NOT coalesce(mail.has_visible_text(snippet), false)
                               AND mail.has_visible_text(v_snip) THEN v_snip ELSE snippet END,
               updated_at = now()
         WHERE id = v_id;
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

REVOKE ALL ON FUNCTION mail.body_recovery_mark_sin_texto() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.body_recovery_mark_sin_texto() TO mail_app;
