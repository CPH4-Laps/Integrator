-- 023: mailhub nunca reenvía correos por su cuenta (#659, D35). La aplica scripts/migrate.ps1 como superusuario, en
-- una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
-- Reenviar es una decisión personal del usuario:
--   * mail.settings guarda forwards_enabled = 'off' por defecto. Solo lo cambia el superusuario con
--     scripts/reenvios.ps1 -Activar (con confirmación): mail_app, mail_reader, mail_ai y mail_av no pueden escribir en
--     mail.settings. Sin la fila, o con un valor que no sea 'on', cuenta como desactivado;
--   * con los reenvíos desactivados, claim_actions no reclama ningún forward: lo cierra en error sin reintentos
--     (attempts = 99) con una sola alerta reenvios_desactivados por correo. La defensa está aquí y no en 03, así que
--     protege aunque el 03 del stack sea una versión antigua que todavía encola forward;
--   * los forward que estaban en cola al aplicarla se cierran igual, con una sola alerta reenvios_cancelados que dice
--     cuántos son. Activar los reenvíos después no los envía: si el usuario quiere alguno, lo reenvía a mano.
-- Con los reenvíos activados, claim_actions es la de la 021 sin cambios (antivirus, inline, modo estricto). La política
-- M365 (009) no cambia: sus triggers siguen rechazando y cerrando cualquier forward de una cuenta m365.

\set ON_ERROR_STOP on

UPDATE mail.settings SET value = 'off', updated_at = now() WHERE key = 'forwards_enabled' AND value NOT IN ('on', 'off');
INSERT INTO mail.settings (key, value) VALUES ('forwards_enabled', 'off') ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'mail.settings'::regclass AND conname = 'settings_forwards_enabled_check') THEN
        ALTER TABLE mail.settings ADD CONSTRAINT settings_forwards_enabled_check
            CHECK (key <> 'forwards_enabled' OR value IN ('on', 'off'));
    END IF;
END $$;

-- Solo el superusuario cambia los ajustes (scripts/reenvios.ps1 y scripts/modo-estricto.ps1).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON mail.settings FROM PUBLIC, mail_app, mail_reader;
DO $$
DECLARE
    r text;
BEGIN
    FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('mail_ai', 'mail_av') LOOP
        EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON mail.settings FROM %I', r);
    END LOOP;
END $$;

CREATE OR REPLACE FUNCTION mail.forwards_disabled_reason() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT 'bloqueado: reenvíos desactivados (D35)'::text;
$$;
REVOKE EXECUTE ON FUNCTION mail.forwards_disabled_reason() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.forwards_disabled_reason() TO mail_app;

-- Forward en cola al aplicarla. Los de cuentas m365 los reescribe actions_m365_guard (009) con su motivo y su alerta:
-- no cuentan aquí. Con los reenvíos ya activados (la 023 aplicada otra vez tras -Activar) no se toca nada.
DO $$
DECLARE
    v_n     int;
    v_email bigint;
BEGIN
    IF coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false) THEN
        RETURN;
    END IF;
    WITH cerradas AS (
        UPDATE mail.actions a
           SET status = 'error', attempts = 99, last_error = mail.forwards_disabled_reason(), updated_at = now()
         WHERE a.action = 'forward'
           AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3))
        RETURNING a.email_id, a.last_error
    )
    SELECT count(*), min(c.email_id) INTO v_n, v_email
      FROM cerradas c
     WHERE c.last_error = mail.forwards_disabled_reason();
    IF v_n > 0 THEN
        INSERT INTO mail.notifications (email_id, rule, message)
        VALUES (v_email, 'reenvios_cancelados',
                format('Reenvíos automáticos desactivados (D35): %s reenvío(s) que estaban en cola se han cerrado sin enviar. '
                       'Activar los reenvíos después no los envía: si quieres alguno, reenvíalo tú a mano desde tu buzón.', v_n));
    END IF;
END $$;

-- La de la 021 con, antes que nada, el bloqueo de los forward mientras los reenvíos estén desactivados. El JSON de 04
-- no cambia.
CREATE OR REPLACE FUNCTION mail.claim_actions(p_limit int DEFAULT 20)
RETURNS TABLE (id bigint, provider text, account text, action text, payload jsonb, email jsonb)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
    v_forwards boolean := coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false);
    v_strict   boolean := coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'attachments_pipeline'), false);
    v_timeout  int := coalesce((SELECT s.value::int FROM mail.settings s WHERE s.key = 'attachments_pipeline_timeout_min'), 60);
BEGIN
    -- Reenvíos desactivados: ningún forward sale. El candado serializa solo las llamadas que tienen algo que cerrar, para
    -- que dos 04 simultáneos no dejen dos alertas del mismo correo.
    IF NOT v_forwards AND EXISTS (
        SELECT 1 FROM mail.actions a
         WHERE a.action = 'forward' AND a.status IN ('pending', 'error', 'running')
           AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3)
                OR (a.status = 'running' AND a.updated_at < now() - interval '15 minutes'))) THEN
        PERFORM pg_advisory_xact_lock(659035);
        WITH cerradas AS (
            SELECT a.id
              FROM mail.actions a
             WHERE a.action = 'forward'
               AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3)
                    OR (a.status = 'running' AND a.updated_at < now() - interval '15 minutes'))
             FOR UPDATE OF a SKIP LOCKED
        ), bloqueadas AS (
            UPDATE mail.actions a
               SET status = 'error', attempts = 99, last_error = mail.forwards_disabled_reason(), updated_at = now()
              FROM cerradas c
             WHERE a.id = c.id
            RETURNING a.email_id, a.last_error
        )
        INSERT INTO mail.notifications (email_id, rule, message)
        SELECT e.id, 'reenvios_desactivados',
               format('Reenvío NO enviado: "%s" coincide con una regla que reenvía, pero los reenvíos automáticos están desactivados (D35). Si quieres reenviarlo, hazlo tú a mano desde tu buzón.',
                      left(coalesce(e.subject, '(sin asunto)'), 100))
          FROM (SELECT DISTINCT b.email_id FROM bloqueadas b WHERE b.last_error = mail.forwards_disabled_reason()) b
          JOIN mail.emails e ON e.id = b.email_id
         WHERE NOT EXISTS (SELECT 1 FROM mail.notifications n WHERE n.email_id = e.id AND n.rule = 'reenvios_desactivados');
    END IF;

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
           AND (v_forwards OR a.action <> 'forward')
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
