-- 008: imágenes inline de Outlook que Graph no devolvió (#127). La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez. Diseño: docs/plan-adjuntos-ia.md, secciones 3.2 (C6) y 5.1.
--
-- Con hasAttachments = false el trigger de Outlook no descarga nada y 01 pide los adjuntos a Graph. Si Graph falla,
-- devuelve una lista vacía o menos partes que las referencias cid: únicas del HTML, 02 anuncia cuántas faltan
-- (inline_missing). Esas imágenes no se pueden escanear, así que el forward del correo no se reclama nunca, con el modo
-- estricto encendido o apagado, y hay una sola alerta por correo. Las partes que Graph sí lista pero no se pudieron
-- descargar no cuentan aquí: 08 las registra unscannable (missing_binary o too_large), con su alerta, como cualquier
-- otro adjunto.

\set ON_ERROR_STOP on

ALTER TABLE mail.attachment_parts
    ADD COLUMN inline_missing int NOT NULL DEFAULT 0 CHECK (inline_missing BETWEEN 0 AND 100);

-- Como en la 005 y, si p trae inline_missing (02 lo manda al anunciar las partes), anota cuántas imágenes inline
-- faltan (nunca baja) y, la primera vez que hay alguna, crea la alerta del correo.
CREATE OR REPLACE FUNCTION mail.register_attachments(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_email_id bigint := (p->>'email_id')::bigint;
    v_parts    int;
    v_missing  int;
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
    IF p ? 'inline_missing' THEN
        v_missing := (p->>'inline_missing')::int;
        IF v_missing IS NULL OR v_missing NOT BETWEEN 0 AND 100 THEN
            RAISE EXCEPTION 'inline_missing debe estar entre 0 y 100';
        END IF;
        -- La fila queda bloqueada hasta el final de la transacción: otra llamada para el mismo correo espera y, al
        -- seguir, ya ve la alerta de esta.
        INSERT INTO mail.attachment_parts AS x (email_id, expected, inline_missing)
        VALUES (v_email_id, 0, v_missing)
        ON CONFLICT (email_id) DO UPDATE SET inline_missing = greatest(x.inline_missing, EXCLUDED.inline_missing), updated_at = now();
        IF v_missing > 0 THEN
            INSERT INTO mail.notifications (email_id, rule, message)
            SELECT e.id, 'inline_sin_obtener',
                   format('Reenvío RETENIDO: "%s" tiene %s imagen(es) inline que no se pudieron obtener de Outlook. No se reenvía sin escanear.',
                          left(coalesce(e.subject, '(sin asunto)'), 100), v_missing)
              FROM mail.emails e
             WHERE e.id = v_email_id
               AND NOT EXISTS (SELECT 1 FROM mail.notifications n WHERE n.email_id = e.id AND n.rule = 'inline_sin_obtener');
        END IF;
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

-- ¿Le faltan a este correo imágenes inline que Graph no devolvió?
CREATE FUNCTION mail.inline_missing(p_email_id bigint)
RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM mail.attachment_parts x WHERE x.email_id = p_email_id AND x.inline_missing > 0);
$$;

-- Como en la 007, y false si faltan imágenes inline.
CREATE OR REPLACE FUNCTION mail.attachments_safe(p_email_id bigint)
RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT coalesce((
        SELECT (NOT e.has_attachments OR EXISTS (SELECT 1 FROM mail.attachments a WHERE a.email_id = e.id))
           AND NOT EXISTS (SELECT 1 FROM mail.attachments a
                            WHERE a.email_id = e.id
                              AND NOT mail.attachment_forwardable(a.status, a.av_scanned_at))
           AND NOT mail.inline_missing(e.id)
          FROM mail.emails e
         WHERE e.id = p_email_id), false);
$$;

-- Como en la 007 (modo estricto incluido) y, siempre, sin reclamar un forward de un correo al que le faltan imágenes
-- inline. El JSON de 04 no cambia.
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
                      AND NOT mail.attachment_forwardable(x.status, x.av_scanned_at)))
           AND (a.action <> 'forward' OR NOT mail.inline_missing(a.email_id))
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

REVOKE EXECUTE ON FUNCTION mail.inline_missing(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.inline_missing(bigint) TO mail_app;
