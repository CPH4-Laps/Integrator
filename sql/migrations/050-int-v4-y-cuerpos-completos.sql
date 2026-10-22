-- 050: tramo 16 con int-v4 (#897) y recuperación de los cuerpos que 02 guardó recortados a 20000 (#904). La aplica
-- scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.interest_version() = 'int-v4'. Con la versión nueva, mail.claim_interest (047) vuelve a reservar solos, con
--     el intento a 1, los correos en error o en curso de int-v3 (los 10 del JSON cortado por length); lo ya clasificado
--     con int-v3 no se repite.
--   * mail.claim_interest: la de 047 y además devuelve el intento de cada correo ('intentos'): int-v4 manda menos
--     cuerpo en cada reintento en vez de repetir la misma petición.
--   * mail.body_recovery: un correo de Gmail guardado con el cuerpo en el tope de 20000 unidades UTF-16 de Normalizar
--     (con emojis, length() de Postgres da menos) se vuelve a pedir a Gmail desde n8n (scripts\recuperar-cuerpos.ps1).
--     mail.body_recovery_mark los anota, mail.body_recovery_claim reserva un lote de una cuenta, y
--     mail.body_recovery_finish guarda solo body_text, y solo si el texto nuevo es más largo; borra entonces los trozos
--     del cuerpo para que 12 los vuelva a hacer. Un 404 o 410 queda 'no_encontrado' y un fallo permanente 'fallido': el
--     correo local no cambia. Los fallos pasajeros (429, 5xx, 401, 403, sin respuesta) se reintentan con espera
--     creciente, como mucho 5 veces. mail.body_recovery_resumen da solo conteos por cuenta y estado.

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '047-sin-clasificar-promos') THEN
        RAISE EXCEPTION '050 necesita la 047-sin-clasificar-promos aplicada antes (mail.claim_interest de int-v3)';
    END IF;
END $$;

-- Tramo 16 (#897) ---------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION mail.interest_version() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT 'int-v4'::text;
$$;

-- La de 047 con el intento de cada correo reservado.
CREATE OR REPLACE FUNCTION mail.claim_interest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version text := coalesce(nullif(p->>'prompt_version', ''), mail.interest_version());
    v_lote    int := CASE WHEN p->>'lote' ~ '^[0-9]{1,2}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 6 END;
    v_sin     int;
    v_correos jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(774030);
    -- Los que no pasan el prefiltro (o son de banco, seguridad o facturas): anotados y nunca a Ollama.
    WITH nuevos AS MATERIALIZED (
        SELECT e.id, e.subject, e.body_text, e.tags
          FROM mail.emails e
         -- #871: lo ya clasificado con otra versión no se repite (lo corrige lo determinista).
         WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results x WHERE x.email_id = e.id)
    )
    INSERT INTO mail.interest_results AS r (email_id, prompt_version, status)
    SELECT n.id, v_version, 'sin_candidato'
      FROM nuevos n
     WHERE mail.interest_excluded(n.tags) OR NOT mail.interest_prefilter(n.subject, n.body_text)
    ON CONFLICT (email_id) DO UPDATE
       SET prompt_version = EXCLUDED.prompt_version, status = 'sin_candidato', attempts = 0, last_error = NULL,
           updated_at = now();
    GET DIAGNOSTICS v_sin = ROW_COUNT;

    WITH pend AS MATERIALIZED (
        SELECT e.id, e.received_at, e.subject, e.body_text, e.tags
          FROM mail.emails e
          LEFT JOIN mail.interest_results x ON x.email_id = e.id
         WHERE x.email_id IS NULL OR (x.prompt_version <> v_version AND x.status IN ('error', 'en_curso'))
            OR (x.status = 'error' AND x.attempts < 3 AND x.updated_at < now() - interval '10 minutes')
            OR (x.status = 'en_curso' AND x.updated_at < now() - interval '15 minutes' AND x.attempts < 3)
    ), c AS (
        SELECT p.id FROM pend p
         WHERE NOT mail.interest_excluded(p.tags) AND mail.interest_prefilter(p.subject, p.body_text)
         ORDER BY p.received_at DESC, p.id DESC
         LIMIT v_lote
    ), u AS (
        INSERT INTO mail.interest_results AS r (email_id, prompt_version, status, attempts)
        SELECT c.id, v_version, 'en_curso', 1 FROM c
        ON CONFLICT (email_id) DO UPDATE
           SET status = 'en_curso',
               attempts = CASE WHEN r.prompt_version = EXCLUDED.prompt_version THEN r.attempts + 1 ELSE 1 END,
               prompt_version = EXCLUDED.prompt_version, updated_at = now()
        RETURNING r.email_id, r.attempts
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'email_id', e.id, 'subject', e.subject, 'from_name', e.from_name, 'from_addr', e.from_addr,
               'received_at', e.received_at, 'body_text', left(coalesce(e.body_text, e.snippet, ''), 6000),
               'intentos', u.attempts)
               ORDER BY e.received_at DESC), '[]'::jsonb)
      INTO v_correos
      FROM u JOIN mail.emails e ON e.id = u.email_id;
    -- Los que agotaron los intentos quedan en error para siempre (hasta otra versión del prompt).
    UPDATE mail.interest_results SET status = 'error', updated_at = now(),
           last_error = coalesce(last_error, 'en_curso sin respuesta')
     WHERE status = 'en_curso' AND attempts >= 3 AND updated_at < now() - interval '15 minutes';
    RETURN jsonb_build_object('correos', v_correos, 'sin_candidato', v_sin);
END;
$$;

-- Cuerpos recortados (#904) -----------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mail.body_recovery (
    email_id    bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    status      text NOT NULL DEFAULT 'pendiente'
                CHECK (status IN ('pendiente', 'en_curso', 'recuperado', 'sin_cambio', 'no_encontrado', 'error', 'fallido')),
    attempts    int NOT NULL DEFAULT 0,
    len_antes   int,
    len_despues int,
    http_status int,
    last_error  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS body_recovery_status ON mail.body_recovery (status, updated_at);

-- ¿Llegó al tope de Normalizar? clip() corta en 20000 unidades UTF-16 (19999 si partía un emoji) y Postgres cuenta
-- puntos de código: cada carácter fuera del plano básico son dos unidades.
CREATE OR REPLACE FUNCTION mail.body_at_old_cap(t text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT t IS NOT NULL AND length(t) >= 9999 AND length(t) <= 20000
       AND length(t) + regexp_count(t, E'[\U00010000-\U0010FFFF]') BETWEEN 19999 AND 20000
$$;

-- Anota los correos de Gmail en el tope (una vez; los ya anotados no cambian). Devuelve cuántos ha anotado.
CREATE OR REPLACE FUNCTION mail.body_recovery_mark() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_n int;
BEGIN
    INSERT INTO mail.body_recovery (email_id, len_antes)
    SELECT e.id, length(e.body_text)
      FROM mail.emails e
     WHERE e.provider = 'gmail' AND mail.body_at_old_cap(e.body_text)
    ON CONFLICT (email_id) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- Reserva como mucho p.lote (1 a 50, 20 por defecto) correos de la cuenta p.account: pendientes, en error pasajero
-- pasada su espera (2^intentos minutos) o en curso abandonados (15 min). Tras 5 intentos, 'fallido'.
CREATE OR REPLACE FUNCTION mail.body_recovery_claim(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_account text := lower(btrim(coalesce(p->>'account', '')));
    v_lote    int := CASE WHEN p->>'lote' ~ '^[0-9]{1,2}$' THEN least(greatest((p->>'lote')::int, 1), 50) ELSE 20 END;
    v_kind    text;
    v_correos jsonb;
    v_quedan  int;
BEGIN
    SELECT a.kind INTO v_kind FROM mail.accounts a WHERE a.provider = 'gmail' AND a.address = v_account;
    IF v_kind IS NULL THEN
        RAISE EXCEPTION 'body_recovery_claim: la cuenta no es una cuenta Gmail registrada';
    END IF;
    PERFORM pg_advisory_xact_lock(904050);
    UPDATE mail.body_recovery r
       SET status = 'fallido', last_error = coalesce(r.last_error, 'sin respuesta'), updated_at = now()
      FROM mail.emails e
     WHERE e.id = r.email_id AND e.provider = 'gmail' AND e.account = v_account
       AND r.attempts >= 5 AND (r.status = 'error' OR (r.status = 'en_curso' AND r.updated_at < now() - interval '15 minutes'));
    WITH c AS (
        SELECT r.email_id
          FROM mail.body_recovery r JOIN mail.emails e ON e.id = r.email_id
         WHERE e.provider = 'gmail' AND e.account = v_account AND r.attempts < 5
           AND (r.status = 'pendiente'
                OR (r.status = 'error' AND r.updated_at < now() - make_interval(mins => (2 ^ r.attempts)::int))
                OR (r.status = 'en_curso' AND r.updated_at < now() - interval '15 minutes'))
         ORDER BY r.attempts, e.received_at DESC, r.email_id
         LIMIT v_lote
         FOR UPDATE OF r SKIP LOCKED
    ), u AS (
        UPDATE mail.body_recovery r SET status = 'en_curso', attempts = r.attempts + 1, updated_at = now()
          FROM c WHERE r.email_id = c.email_id
        RETURNING r.email_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('email_id', e.id, 'message_id', e.message_id) ORDER BY e.id), '[]'::jsonb)
      INTO v_correos
      FROM u JOIN mail.emails e ON e.id = u.email_id;
    SELECT count(*) INTO v_quedan
      FROM mail.body_recovery r JOIN mail.emails e ON e.id = r.email_id
     WHERE e.provider = 'gmail' AND e.account = v_account AND r.status IN ('pendiente', 'error');
    RETURN jsonb_build_object('account', v_account, 'kind', v_kind, 'correos', v_correos, 'quedan', v_quedan);
END;
$$;

-- Resultado de un correo: p = {email_id, ok, body_text, http_status, error}. Con ok y un texto más largo que el
-- guardado, cambia solo body_text y borra los trozos del cuerpo (12 los rehace); si no, el correo no cambia.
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

-- Solo conteos: cuenta (#id), estado, correos y caracteres medios antes y después.
CREATE OR REPLACE FUNCTION mail.body_recovery_resumen()
RETURNS TABLE (cuenta_id int, estado text, correos bigint, media_antes int, media_despues int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT a.id, r.status, count(*), avg(r.len_antes)::int, avg(r.len_despues)::int
      FROM mail.body_recovery r
      JOIN mail.emails e ON e.id = r.email_id
      LEFT JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
     GROUP BY a.id, r.status
     ORDER BY a.id, r.status;
$$;

REVOKE ALL ON FUNCTION mail.body_recovery_mark(), mail.body_recovery_claim(jsonb), mail.body_recovery_finish(jsonb),
    mail.body_recovery_resumen() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.body_recovery_mark(), mail.body_recovery_claim(jsonb), mail.body_recovery_finish(jsonb),
    mail.body_recovery_resumen() TO mail_app;
GRANT EXECUTE ON FUNCTION mail.body_at_old_cap(text) TO mail_app, mail_reader;
GRANT SELECT ON mail.body_recovery TO mail_app;
