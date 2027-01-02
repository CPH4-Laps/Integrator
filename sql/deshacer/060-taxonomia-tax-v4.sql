-- Deshace sql/migrations/060-taxonomia-tax-v4.sql (#965). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve a las definiciones de 057 (tax-v3). Antes, vuelve a dejar el 17 de tax-v3 (git revert del PR) y
-- redespliega el 00 principal. Los resultados ya guardados con tax-v4 se conservan.
BEGIN;
CREATE OR REPLACE FUNCTION mail.taxonomy_version() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT 'tax-v3'::text;
$$;

-- La de 047 (tax-v1 que quedó sin nada) y lo de otras versiones solo con taxonomia_reclasificar. STABLE: lee el ajuste.
CREATE OR REPLACE FUNCTION mail.taxonomy_rerun(x mail.taxonomy_results) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT x.prompt_version <> mail.taxonomy_version() AND x.status = 'clasificado'
       AND CASE WHEN x.prompt_version = 'tax-v1' THEN cardinality(x.labels) = 0 AND NOT x.pending_reply
                ELSE CASE coalesce((SELECT s.value FROM mail.settings s WHERE s.key = 'taxonomia_reclasificar'), 'no')
                         WHEN 'todos' THEN true
                         WHEN 'vacios' THEN cardinality(x.labels) = 0 AND NOT x.pending_reply
                         ELSE false
                     END
           END;
$$;

-- La de 047 con el intento de cada correo reservado ('intentos': 1 la primera vez con esta versión).
CREATE OR REPLACE FUNCTION mail.claim_taxonomy(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version text := coalesce(nullif(p->>'prompt_version', ''), mail.taxonomy_version());
    v_lote    int := CASE WHEN p->>'lote' ~ '^[0-9]{1,2}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 8 END;
    v_sin     int;
    v_correos jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(796034);
    INSERT INTO mail.taxonomy_results AS r (email_id, prompt_version, status)
    SELECT e.id, v_version, 'sin_candidato'
      FROM mail.emails e
     WHERE NOT EXISTS (SELECT 1 FROM mail.taxonomy_results x WHERE x.email_id = e.id)
       AND NOT mail.taxonomy_candidate(e)
    ON CONFLICT (email_id) DO UPDATE
       SET prompt_version = EXCLUDED.prompt_version, status = 'sin_candidato', labels = '{}', pending_reply = false,
           attempts = 0, last_error = NULL, updated_at = now();
    GET DIAGNOSTICS v_sin = ROW_COUNT;

    WITH c AS (
        SELECT e.id
          FROM mail.emails e
          LEFT JOIN mail.taxonomy_results x ON x.email_id = e.id
         WHERE (x.email_id IS NULL
                -- De otra versión: lo que mail.taxonomy_rerun pide repetir y sigue sin contexto determinista, y los errores.
                OR (x.prompt_version <> v_version
                    AND (x.status IN ('error', 'en_curso')
                         OR (mail.taxonomy_rerun(x)
                             AND NOT EXISTS (SELECT 1 FROM unnest(mail.taxonomy_det(e)) y
                                              WHERE y !~ '^01 ' AND y <> '10 ARCHIVO Y CONTROL/Candidato a papelera'))))
                OR (x.prompt_version = v_version AND x.status = 'error' AND x.attempts < 3 AND x.updated_at < now() - interval '10 minutes')
                OR (x.prompt_version = v_version AND x.status = 'en_curso' AND x.updated_at < now() - interval '15 minutes' AND x.attempts < 3))
           AND mail.taxonomy_candidate(e)
         ORDER BY e.received_at DESC, e.id DESC
         LIMIT v_lote
    ), u AS (
        INSERT INTO mail.taxonomy_results AS r (email_id, prompt_version, status, attempts)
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
               'intentos', u.attempts,
               -- Señales de tax-v2 y tax-v3: las calcula mailhub, van fuera de los delimitadores del correo.
               'senales', jsonb_build_object(
                   'dominio', mail.email_domain(e.from_addr),
                   'lista', coalesce(e.raw->'headers'->>'list-unsubscribe', '') <> '' OR coalesce(e.raw->'headers'->>'list-id', '') <> '',
                   'categoria_gmail', (SELECT l FROM unnest(e.labels) l WHERE l LIKE 'CATEGORY\_%' ORDER BY l LIMIT 1),
                   'automatico', lower(split_part(coalesce(e.from_addr, ''), '@', 1)) ~ '(no-?reply|do-?not-?reply|notific|notify|alert|mailer|bounce)'))
               ORDER BY e.received_at DESC), '[]'::jsonb)
      INTO v_correos
      FROM u JOIN mail.emails e ON e.id = u.email_id;
    UPDATE mail.taxonomy_results SET status = 'error', updated_at = now(),
           last_error = coalesce(last_error, 'en_curso sin respuesta')
     WHERE status = 'en_curso' AND attempts >= 3 AND updated_at < now() - interval '15 minutes';
    RETURN jsonb_build_object('correos', v_correos, 'sin_candidato', v_sin);
END;
$$;

CREATE OR REPLACE FUNCTION mail.taxonomy_reclasificar_estimar() RETURNS jsonb
LANGUAGE sql STABLE AS $$
    WITH base AS MATERIALIZED (
        SELECT x.prompt_version, cardinality(x.labels) = 0 AND NOT x.pending_reply AS vacio
          FROM mail.taxonomy_results x JOIN mail.emails e ON e.id = x.email_id
         WHERE x.status = 'clasificado' AND x.prompt_version NOT IN (mail.taxonomy_version(), 'tax-v1')
           AND mail.taxonomy_candidate(e)
           AND NOT EXISTS (SELECT 1 FROM unnest(mail.taxonomy_det(e)) y
                            WHERE y !~ '^01 ' AND y <> '10 ARCHIVO Y CONTROL/Candidato a papelera')
    )
    SELECT jsonb_build_object('ajuste', coalesce((SELECT s.value FROM mail.settings s WHERE s.key = 'taxonomia_reclasificar'), 'no'),
                              'vacios', count(*) FILTER (WHERE vacio), 'todos', count(*))
      FROM base;
$$;

DELETE FROM mail.schema_migrations WHERE version = '060-taxonomia-tax-v4';
COMMIT;
