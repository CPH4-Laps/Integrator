-- 005: modo estricto de reenvío (#225, HU #56). La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez. Diseño: docs/plan-adjuntos-ia.md, sección 3.2 (C6).
--
-- Con la 004, un correo con has_attachments = true y sin filas en mail.attachments se reenvía: si 08 no llega a
-- registrar sus adjuntos (falla entero o a mitad), el reenvío sale sin escanear. Con attachments_pipeline = 'on',
-- claim_actions retiene ese reenvío hasta que 08 haya registrado todas las partes que anunció y, si pasan
-- attachments_pipeline_timeout_min minutos, lo bloquea con alerta. Apagado (por defecto) se comporta como la 004.

\set ON_ERROR_STOP on

-- Ajustes de operación. Solo los cambia el superusuario (scripts/modo-estricto.ps1); mail_app solo los lee.
CREATE TABLE mail.settings (
    key        text PRIMARY KEY CHECK (key ~ '^[a-z0-9_]{1,60}$'),
    value      text NOT NULL CHECK (length(value) <= 200),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (key <> 'attachments_pipeline' OR value IN ('on', 'off')),
    CHECK (key <> 'attachments_pipeline_timeout_min'
           OR CASE WHEN value ~ '^[0-9]{1,4}$' THEN value::int BETWEEN 5 AND 1440 ELSE false END)
);
INSERT INTO mail.settings (key, value) VALUES
    ('attachments_pipeline', 'off'),
    ('attachments_pipeline_timeout_min', '60');

-- Cuántas partes anunció 08 para cada correo (las de attachments_meta, hasta 100). Si hay menos filas en
-- mail.attachments, 08 no terminó con ese correo.
CREATE TABLE mail.attachment_parts (
    email_id   bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    expected   int NOT NULL CHECK (expected BETWEEN 0 AND 100),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Igual que en la 001 y además, si p trae parts (08 lo manda en cada llamada), anota las partes esperadas.
CREATE OR REPLACE FUNCTION mail.register_attachments(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_email_id bigint := (p->>'email_id')::bigint;
    v_parts    int;
    v_inserted int;
    v_alerts   int;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.emails WHERE id = v_email_id) THEN
        RAISE EXCEPTION 'email_id % no existe', p->>'email_id';
    END IF;
    IF jsonb_typeof(p->'attachments') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'attachments') > 100 THEN
        RAISE EXCEPTION 'attachments debe ser una lista de como máximo 100 elementos';
    END IF;
    IF p ? 'parts' THEN
        v_parts := (p->>'parts')::int;
        IF v_parts IS NULL OR v_parts NOT BETWEEN 0 AND 100 THEN
            RAISE EXCEPTION 'parts debe estar entre 0 y 100';
        END IF;
        INSERT INTO mail.attachment_parts AS x (email_id, expected)
        VALUES (v_email_id, v_parts)
        ON CONFLICT (email_id) DO UPDATE SET expected = greatest(x.expected, EXCLUDED.expected), updated_at = now();
    END IF;

    WITH nuevos AS (
        INSERT INTO mail.attachments (
            email_id, part_index, filename, declared_mime, detected_mime, size_bytes, sha256,
            is_inline, content_id, width_px, height_px, storage_path, status, status_reason)
        SELECT v_email_id, x.part_index, left(x.filename, 255), left(x.declared_mime, 200), left(x.detected_mime, 200),
               x.size_bytes, lower(x.sha256), coalesce(x.is_inline, false), left(x.content_id, 500),
               x.width_px, x.height_px, x.storage_path, coalesce(x.status, 'pending'), left(x.reason, 100)
          FROM jsonb_to_recordset(p->'attachments') AS x(
               part_index int, filename text, declared_mime text, detected_mime text, size_bytes bigint,
               sha256 text, is_inline boolean, content_id text, width_px int, height_px int,
               storage_path text, status text, reason text)
        ON CONFLICT (email_id, part_index) DO NOTHING
        RETURNING part_index, filename, status, status_reason
    ), alertas AS (
        INSERT INTO mail.notifications (email_id, rule, message)
        SELECT v_email_id, 'antivirus', format('Adjunto %s: %s (%s)',
               CASE WHEN n.status = 'unscannable' THEN 'no escaneable'
                    WHEN n.status_reason = 'mime_mismatch' THEN 'BLOQUEADO, extensión engañosa'
                    ELSE 'BLOQUEADO' END,
               left(coalesce(n.filename, '(sin nombre)'), 100), coalesce(n.status_reason, 'sin detalle'))
          FROM nuevos n
         WHERE n.status IN ('blocked', 'unscannable')
         ORDER BY n.part_index
        RETURNING 1
    )
    SELECT (SELECT count(*) FROM nuevos), (SELECT count(*) FROM alertas) INTO v_inserted, v_alerts;

    IF v_alerts > 0 THEN
        UPDATE mail.actions
           SET status = 'error', attempts = 99, last_error = 'bloqueado por antivirus', updated_at = now()
         WHERE email_id = v_email_id AND action = 'forward' AND status IN ('pending', 'error');
    END IF;

    RETURN jsonb_build_object('email_id', v_email_id, 'inserted', v_inserted, 'alerts', v_alerts);
END;
$$;

-- ¿Le faltan adjuntos por registrar a este correo? Sí si el proveedor dice que trae adjuntos y no hay ninguna fila,
-- o si 08 anunció más partes de las registradas (falló a mitad). Las imágenes inline cuentan: 08 las anuncia.
CREATE FUNCTION mail.attachments_incomplete(p_email_id bigint)
RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT coalesce((
        SELECT (e.has_attachments AND n.registered = 0) OR n.registered < coalesce(x.expected, 0)
          FROM mail.emails e
          LEFT JOIN mail.attachment_parts x ON x.email_id = e.id
         CROSS JOIN LATERAL (SELECT count(*) AS registered FROM mail.attachments a WHERE a.email_id = e.id) n
         WHERE e.id = p_email_id), false);
$$;

-- Como la 004 y, con attachments_pipeline = 'on': (1) bloquea los forward que llevan más de
-- attachments_pipeline_timeout_min minutos esperando a 08 (status error, attempts 99, como "bloqueado por antivirus")
-- con una alerta adjuntos_sin_procesar por correo, y (2) no reclama un forward mientras falten adjuntos por registrar.
-- El JSON de 04 no cambia.
CREATE OR REPLACE FUNCTION mail.claim_actions(p_limit int DEFAULT 20)
RETURNS TABLE (id bigint, provider text, account text, action text, payload jsonb, email jsonb)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
    v_strict  boolean := coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'attachments_pipeline'), false);
    v_timeout int := coalesce((SELECT s.value::int FROM mail.settings s WHERE s.key = 'attachments_pipeline_timeout_min'), 60);
BEGIN
    IF v_strict THEN
        WITH vencidas AS (
            SELECT a.id
              FROM mail.actions a
             WHERE a.action = 'forward'
               AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3))
               AND a.created_at < now() - make_interval(mins => v_timeout)
               AND mail.attachments_incomplete(a.email_id)
             FOR UPDATE OF a SKIP LOCKED
        ), bloqueadas AS (
            UPDATE mail.actions a
               SET status = 'error', attempts = 99, last_error = 'bloqueado: adjuntos sin procesar (modo estricto)',
                   updated_at = now()
              FROM vencidas v
             WHERE a.id = v.id
            RETURNING a.email_id
        )
        INSERT INTO mail.notifications (email_id, rule, message)
        SELECT e.id, 'adjuntos_sin_procesar',
               format('Reenvío BLOQUEADO: los adjuntos de "%s" no se registraron en %s min. No se reenvía sin escanear: revisa 02 y 08.',
                      left(coalesce(e.subject, '(sin asunto)'), 100), v_timeout)
          FROM (SELECT DISTINCT b.email_id FROM bloqueadas b) b
          JOIN mail.emails e ON e.id = b.email_id;
    END IF;

    RETURN QUERY
    WITH picked AS (
        SELECT a.id
          FROM mail.actions a
          JOIN mail.accounts acc ON acc.provider = a.provider AND acc.address = a.account AND acc.enabled
         WHERE (a.status = 'pending'
                OR (a.status = 'error' AND a.attempts < 3 AND a.updated_at < now() - interval '5 minutes')
                OR (a.status = 'running' AND a.updated_at < now() - interval '15 minutes'))
           AND (a.action <> 'forward' OR NOT EXISTS (
                   SELECT 1 FROM mail.attachments x
                    WHERE x.email_id = a.email_id
                      AND x.status NOT IN ('clean', 'extracting', 'extracted', 'skipped')))
           AND (NOT v_strict OR a.action <> 'forward' OR NOT mail.attachments_incomplete(a.email_id))
         ORDER BY a.id
         LIMIT p_limit
         FOR UPDATE OF a SKIP LOCKED
    ), claimed AS (
        UPDATE mail.actions a
           SET status = 'running', attempts = a.attempts + 1, updated_at = now()
          FROM picked
         WHERE a.id = picked.id
        RETURNING a.*
    )
    SELECT c.id, c.provider, c.account, c.action, c.payload,
           CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', e.id, 'message_id', e.message_id, 'internet_message_id', e.internet_message_id,
               'thread_id', e.thread_id, 'from_addr', e.from_addr, 'from_name', e.from_name,
               'to_addrs', e.to_addrs, 'subject', e.subject, 'body_text', e.body_text,
               'labels', e.labels, 'received_at', e.received_at) END
      FROM claimed c
      LEFT JOIN mail.emails e ON e.id = c.email_id
     ORDER BY c.id;
END;
$$;

REVOKE EXECUTE ON FUNCTION mail.attachments_incomplete(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.attachments_incomplete(bigint) TO mail_app;
GRANT SELECT ON mail.settings TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.attachment_parts TO mail_app;
