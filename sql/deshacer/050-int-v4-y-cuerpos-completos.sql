-- Deshace sql/migrations/050-int-v4-y-cuerpos-completos.sql (#897, #904). No lo aplica migrate.ps1: se ejecuta a mano,
-- como superusuario, con 16 de vuelta en int-v3 (scripts/generar-workflow-16.js). Los cuerpos ya recuperados se quedan
-- como están (son el texto completo del mensaje de Gmail); solo se borra el registro de la recuperación.
BEGIN;
CREATE OR REPLACE FUNCTION mail.interest_version() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT 'int-v3'::text;
$$;

-- La de 047, sin el intento.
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
        RETURNING r.email_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'email_id', e.id, 'subject', e.subject, 'from_name', e.from_name, 'from_addr', e.from_addr,
               'received_at', e.received_at, 'body_text', left(coalesce(e.body_text, e.snippet, ''), 6000))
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


DROP FUNCTION IF EXISTS mail.body_recovery_resumen();
DROP FUNCTION IF EXISTS mail.body_recovery_finish(jsonb);
DROP FUNCTION IF EXISTS mail.body_recovery_claim(jsonb);
DROP FUNCTION IF EXISTS mail.body_recovery_mark();
DROP FUNCTION IF EXISTS mail.body_at_old_cap(text);
DROP TABLE IF EXISTS mail.body_recovery;
DELETE FROM mail.schema_migrations WHERE version = '050-int-v4-y-cuerpos-completos';
COMMIT;