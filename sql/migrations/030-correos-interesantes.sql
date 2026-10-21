-- 030: correos interesantes con la IA local (#774, petición del usuario del 20-oct): cursos y becas gratis, herramientas
-- gratis y webinars (próximos, pasados con grabación y pasados sin grabación). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.interest_results: una fila por correo con la última clasificación (prompt_version, modelo, hash de la entrada,
--     resultado ya validado, etiquetas, fecha del evento, enlace principal y de grabación). Idempotente por versión: un
--     correo ya clasificado con la versión pedida no se vuelve a mandar a Ollama.
--   * mail.interest_prefilter: prefiltro barato por palabras clave (es/en) en asunto y cuerpo. Los que no pasan quedan
--     como 'sin_candidato' (versión del prefiltro incluida) y nunca van a Ollama. Tampoco van los de banco, seguridad o
--     facturas (etiquetas de 03).
--   * mail.claim_interest(p): reserva como mucho p.lote candidatos, de los más recientes a los más antiguos (correo nuevo
--     e histórico por igual). Un error se reintenta a los 10 min, como mucho 3 veces.
--   * mail.finish_interest(p): guarda el resultado del nodo «Validar» de 16 (lo determinista: citas literales, fecha frente
--     a hoy en America/Bogota, enlaces de grabación) y pone las etiquetas con mail.apply_ai_result (solo ia:*; nunca
--     acciones). mail.interest_refresh() pasa cada día los webinars próximos ya vencidos a vencido o grabado (la etiqueta
--     mailhub/webinar-proximo ya puesta en Gmail se queda: mailhub no quita etiquetas).
--   * En Gmail: ia:curso-gratis, ia:herramienta-gratis, ia:webinar-vencido, ia:webinar-grabado e ia:webinar-proximo se
--     reflejan como mailhub/<nombre sin ia:> por el mecanismo de 028/029 (solo añadir etiquetas, con su tope).
--   * Un error de credencial de Gmail («needs to be reconnected», invalid_grant, 401) también pausa las etiquetas 10 min
--     y se reencola al volver: así una credencial caducada no gasta los reintentos de las etiquetas.

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS mail.interest_results (
    email_id          bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    prompt_version    text NOT NULL CHECK (prompt_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    status            text NOT NULL CHECK (status IN ('sin_candidato', 'en_curso', 'clasificado', 'error')),
    model             text CHECK (length(model) <= 200),
    input_sha256      text CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
    result            jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    tags              text[] NOT NULL DEFAULT '{}',
    event_date        date,
    recording_url     text CHECK (length(recording_url) <= 1000),
    main_url          text CHECK (length(main_url) <= 1000),
    injection         boolean NOT NULL DEFAULT false,
    attempts          int NOT NULL DEFAULT 0,
    last_error        text CHECK (length(last_error) <= 500),
    duration_ms       int CHECK (duration_ms >= 0),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS interest_results_status_idx ON mail.interest_results (prompt_version, status);
CREATE INDEX IF NOT EXISTS interest_results_tags_idx ON mail.interest_results USING gin (tags);

CREATE OR REPLACE FUNCTION mail.interest_prefilter(p_subject text, p_body text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT (coalesce(p_subject, '') || ' ' || left(coalesce(p_body, ''), 20000)) ~*
        ('(gratis|gratuit[oa]s?|sin costo|sin coste|free|no cost|beca|becas|becad[oa]|scholarship|fellowship|grant'
         '|webinar|webinars|seminario web|en vivo|live session|livestream|masterclass|master class|workshop|taller'
         '|curso|cursos|course|courses|bootcamp|certificaci[oó]n|certification|certificado|diplomado'
         '|cr[eé]ditos|credits|licencia|license|trial|prueba gratuita|plan gratuito|free tier|evento virtual'
         '|virtual event|conferencia|summit|on-demand|on demand|grabaci[oó]n|recording|replay)');
$$;

CREATE OR REPLACE FUNCTION mail.interest_excluded(p_tags text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_tags && ARRAY['seguridad', 'banco', 'banco-posible', 'sospechoso-banco', 'factura'], false);
$$;

-- p: {prompt_version, prefiltro (versión), lote (1-20)}. Devuelve {correos: [...], sin_candidato: n}.
CREATE OR REPLACE FUNCTION mail.claim_interest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version text := coalesce(nullif(p->>'prompt_version', ''), 'int-v1');
    v_lote    int := CASE WHEN p->>'lote' ~ '^[0-9]{1,2}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 6 END;
    v_sin     int;
    v_correos jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(774030);
    -- Los que no pasan el prefiltro (o son de banco, seguridad o facturas): anotados y nunca a Ollama.
    WITH nuevos AS MATERIALIZED (
        SELECT e.id, e.subject, e.body_text, e.tags
          FROM mail.emails e
         WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results x WHERE x.email_id = e.id AND x.prompt_version = v_version)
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
         WHERE x.email_id IS NULL OR x.prompt_version <> v_version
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

-- Etiquetas a partir de lo ya validado: categorías con cita literal, fecha del evento y si hay grabación.
CREATE OR REPLACE FUNCTION mail.interest_tags(p_result jsonb, p_event date, p_recording boolean, p_today date)
RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
    SELECT ARRAY(SELECT DISTINCT t FROM (
        SELECT 'ia:curso-gratis' AS t WHERE coalesce((p_result->>'curso_gratis')::boolean, false)
        UNION ALL SELECT 'ia:herramienta-gratis' WHERE coalesce((p_result->>'herramienta_gratis')::boolean, false)
        UNION ALL SELECT CASE WHEN p_event IS NULL THEN 'ia:webinar-grabado'
                              WHEN p_event >= p_today THEN 'ia:webinar-proximo'
                              WHEN p_recording THEN 'ia:webinar-grabado'
                              ELSE 'ia:webinar-vencido' END
         WHERE coalesce((p_result->>'webinar')::boolean, false) AND (p_event IS NOT NULL OR p_recording)
    ) x ORDER BY t);
$$;

-- p: {email_id, prompt_version, model, entrada (el mensaje enviado al modelo: solo para su sha256, no se guarda), ok,
--     error, result, event_date, recording_url, main_url, injection, duration_ms}. Solo pone etiquetas ia:* (mail.apply_ai_result); cualquier otra cosa del modelo se ignora.
CREATE OR REPLACE FUNCTION mail.finish_interest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_id    bigint := (p->>'email_id')::bigint;
    v_ok    boolean := coalesce((p->>'ok')::boolean, false);
    v_event date := CASE WHEN p->>'event_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN (p->>'event_date')::date END;
    v_rec   text := CASE WHEN p->>'recording_url' ~ '^https?://' THEN left(p->>'recording_url', 1000) END;
    v_main  text := CASE WHEN p->>'main_url' ~ '^https?://' THEN left(p->>'main_url', 1000) END;
    v_tags  text[];
BEGIN
    IF NOT v_ok THEN
        UPDATE mail.interest_results
           SET status = 'error', last_error = left(coalesce(p->>'error', 'sin detalle'), 500), updated_at = now(),
               duration_ms = CASE WHEN p->>'duration_ms' ~ '^[0-9]{1,9}$' THEN (p->>'duration_ms')::int END
         WHERE email_id = v_id;
        RETURN jsonb_build_object('email_id', v_id, 'status', 'error');
    END IF;
    v_tags := mail.interest_tags(p->'result', v_event,
                                 v_rec IS NOT NULL OR coalesce((p->'result'->>'grabacion_mencionada')::boolean, false),
                                 (now() AT TIME ZONE 'America/Bogota')::date);
    UPDATE mail.interest_results
       SET status = 'clasificado', prompt_version = coalesce(nullif(p->>'prompt_version', ''), prompt_version),
           model = left(p->>'model', 200),
           input_sha256 = CASE WHEN p ? 'entrada' THEN encode(sha256(convert_to(p->>'entrada', 'UTF8')), 'hex') END,
           result = CASE WHEN jsonb_typeof(p->'result') = 'object' THEN p->'result' END,
           tags = v_tags, event_date = v_event, recording_url = v_rec, main_url = v_main,
           injection = coalesce((p->>'injection')::boolean, false), last_error = NULL,
           duration_ms = CASE WHEN p->>'duration_ms' ~ '^[0-9]{1,9}$' THEN (p->>'duration_ms')::int END,
           updated_at = now()
     WHERE email_id = v_id;
    IF cardinality(v_tags) > 0 THEN
        PERFORM mail.apply_ai_result(jsonb_build_object('email_id', v_id, 'tags', to_jsonb(v_tags)));
    END IF;
    RETURN jsonb_build_object('email_id', v_id, 'status', 'clasificado', 'tags', to_jsonb(v_tags));
END;
$$;

-- Webinars próximos cuya fecha ya pasó: etiqueta local nueva (vencido o grabado). Barato: solo filas con fecha pasada.
CREATE OR REPLACE FUNCTION mail.interest_refresh() RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_today date := (now() AT TIME ZONE 'America/Bogota')::date;
    v_n     int := 0;
    r       record;
    v_tags  text[];
BEGIN
    FOR r IN SELECT * FROM mail.interest_results
              WHERE status = 'clasificado' AND event_date < v_today AND 'ia:webinar-proximo' = ANY (tags) LOOP
        v_tags := mail.interest_tags(r.result, r.event_date,
                                     r.recording_url IS NOT NULL OR coalesce((r.result->>'grabacion_mencionada')::boolean, false), v_today);
        UPDATE mail.interest_results SET tags = v_tags, updated_at = now() WHERE email_id = r.email_id;
        UPDATE mail.emails SET tags = array_remove(tags, 'ia:webinar-proximo'), updated_at = now() WHERE id = r.email_id;
        PERFORM mail.apply_ai_result(jsonb_build_object('email_id', r.email_id, 'tags', to_jsonb(v_tags)));
        v_n := v_n + 1;
    END LOOP;
    RETURN v_n;
END;
$$;

-- 028/029 con las etiquetas de la IA: ia:<nombre> de esta lista se refleja como mailhub/<nombre>.
CREATE OR REPLACE FUNCTION mail.gmail_label_tags() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT ARRAY['factura', 'boletin', 'sospechoso-banco', 'seguridad', 'banco', 'banco-posible',
                 'candidato-papelera', 'redes', 'apps', 'promocion',
                 'ia:curso-gratis', 'ia:herramienta-gratis', 'ia:webinar-vencido', 'ia:webinar-grabado', 'ia:webinar-proximo'];
$$;

CREATE OR REPLACE FUNCTION mail.gmail_label_retry_error(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') ~* ('(invalid label|^HTTP (401|429|5[0-9][0-9])\M|ratelimitexceeded|quota|backenderror'
                                     '|needs to be reconnected|invalid_grant|unauthorized)');
$$;

CREATE OR REPLACE FUNCTION mail.gmail_labels_missing(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, nombres text[])
LANGUAGE sql STABLE AS $$
    SELECT e.id, e.received_at, d.nombres
      FROM mail.emails e
     CROSS JOIN LATERAL (
         SELECT coalesce(array_agg(x.n ORDER BY x.n), '{}') AS nombres
           FROM (SELECT DISTINCT 'mailhub/' || regexp_replace(t, '^ia:', '') AS n
                   FROM unnest(e.tags) t WHERE t = ANY (mail.gmail_label_tags())) x
          WHERE NOT EXISTS (
                SELECT 1 FROM mail.actions a
                 WHERE a.email_id = e.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                   AND a.payload->'labelNames' ? x.n
                   AND NOT (a.status = 'error' AND a.attempts >= 3 AND mail.gmail_label_retry_error(a.last_error)))
     ) d
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.tags && mail.gmail_label_tags()
       AND cardinality(d.nombres) > 0;
$$;

REVOKE ALL ON FUNCTION mail.interest_prefilter(text, text), mail.interest_excluded(text[]), mail.claim_interest(jsonb),
    mail.interest_tags(jsonb, date, boolean, date), mail.finish_interest(jsonb), mail.interest_refresh() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.interest_prefilter(text, text), mail.interest_excluded(text[]), mail.claim_interest(jsonb),
    mail.interest_tags(jsonb, date, boolean, date), mail.finish_interest(jsonb), mail.interest_refresh() TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.interest_results TO mail_app;
-- mail_reader (MCP, 06, 15) lee las clasificaciones, no el resultado completo con las citas.
GRANT SELECT (email_id, prompt_version, status, tags, event_date, recording_url, main_url, created_at, updated_at)
    ON mail.interest_results TO mail_reader;
