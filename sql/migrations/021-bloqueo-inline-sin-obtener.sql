-- 021: bloqueo de los reenvíos retenidos por imágenes inline de Outlook sin obtener (#368). La aplica
-- scripts/migrate.ps1 como superusuario, en una transacción y una sola vez. Diseño: docs/plan-adjuntos-ia.md, 5.1.
--
-- Con la 008, un forward de un correo con inline_missing > 0 no se reclama nunca y se quedaba pending para siempre.
-- Ahora, pasados attachments_pipeline_timeout_min minutos (60 por defecto, el ajuste del modo estricto), pasa a error
-- sin más reintentos (attempts = 99), con el modo estricto encendido o apagado, y hay una sola alerta inline_bloqueado
-- por correo, aparte de la inline_sin_obtener de la 008. Nunca sale sin escanear. Solo cambia mail.claim_actions.

\set ON_ERROR_STOP on

-- Como en la 008 y, antes que el modo estricto, el bloqueo por imágenes inline sin obtener. El JSON de 04 no cambia.
CREATE OR REPLACE FUNCTION mail.claim_actions(p_limit int DEFAULT 20)
RETURNS TABLE (id bigint, provider text, account text, action text, payload jsonb, email jsonb)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
    v_strict  boolean := coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'attachments_pipeline'), false);
    v_timeout int := coalesce((SELECT s.value::int FROM mail.settings s WHERE s.key = 'attachments_pipeline_timeout_min'), 60);
BEGIN
    -- Bloquea también la fila de attachment_parts del correo: dos llamadas simultáneas no crean dos alertas (la otra
    -- salta esos forward y los bloquea en la siguiente llamada, cuando ya ve la alerta).
    WITH vencidas AS (
        SELECT a.id
          FROM mail.actions a
          JOIN mail.attachment_parts x ON x.email_id = a.email_id AND x.inline_missing > 0
         WHERE a.action = 'forward'
           AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3))
           AND a.created_at < now() - make_interval(mins => v_timeout)
         FOR UPDATE OF a, x SKIP LOCKED
    ), bloqueadas AS (
        UPDATE mail.actions a
           SET status = 'error', attempts = 99, last_error = 'bloqueado: imágenes inline sin obtener de Outlook',
               updated_at = now()
          FROM vencidas v
         WHERE a.id = v.id
        RETURNING a.email_id
    )
    INSERT INTO mail.notifications (email_id, rule, message)
    SELECT e.id, 'inline_bloqueado',
           format('Reenvío BLOQUEADO: "%s" tiene imágenes inline que no se pudieron obtener de Outlook y siguen sin escanear tras %s min. No se reenviará: reenvíalo a mano si es de confianza.',
                  left(coalesce(e.subject, '(sin asunto)'), 100), v_timeout)
      FROM (SELECT DISTINCT b.email_id FROM bloqueadas b) b
      JOIN mail.emails e ON e.id = b.email_id
     WHERE NOT EXISTS (SELECT 1 FROM mail.notifications n WHERE n.email_id = e.id AND n.rule = 'inline_bloqueado');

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
