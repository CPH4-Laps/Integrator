-- 004: antivirus de adjuntos (HU #48, workflow 09). La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez. 002 (extracciones) y 003 (pgvector) quedan reservadas por el plan.
-- Diseño: docs/plan-adjuntos-ia.md, secciones 3.2 (C6) y 7.3.

\set ON_ERROR_STOP on

-- C6 (#51): un reenvío no se reclama mientras algún adjunto registrado del correo (mail.attachments, los
-- crea 08) no tenga veredicto limpio. Un correo sin filas de adjuntos se reenvía como antes de la 004,
-- aunque has_attachments sea true: así develop arranca con bootstrap.ps1 aunque 08 no esté conectado a 02
-- (#56). Con 02 -> 08 -> 03 en ese orden, las filas existen antes de que 03 encole el reenvío.
-- Mismo cuerpo que en init.sql salvo el filtro; el JSON de 04 no cambia.
CREATE OR REPLACE FUNCTION mail.claim_actions(p_limit int DEFAULT 20)
RETURNS TABLE (id bigint, provider text, account text, action text, payload jsonb, email jsonb)
LANGUAGE sql AS $$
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
$$;

-- Alertas que no son de un correo concreto (p. ej. firmas del antivirus desactualizadas).
ALTER TABLE mail.notifications ALTER COLUMN email_id DROP NOT NULL;

-- 09 la llama al empezar con la versión de GET /api/v1/version: p = {av_engine, db_date, max_age_days}.
-- Si la base de firmas tiene más de max_age_days (o su fecha no se pudo leer), crea como mucho una alerta
-- antivirus_firmas_desactualizadas cada 24 h.
CREATE FUNCTION mail.check_av_signatures(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_engine  text := left(p->>'av_engine', 200);
    v_max     int  := coalesce((p->>'max_age_days')::int, 3);
    v_db_date timestamptz;
    v_stale   boolean;
    v_alerted boolean := false;
BEGIN
    IF v_max NOT BETWEEN 0 AND 30 THEN
        RAISE EXCEPTION 'check_av_signatures: max_age_days debe estar entre 0 y 30';
    END IF;
    BEGIN
        v_db_date := (p->>'db_date')::timestamptz;
    EXCEPTION WHEN others THEN
        v_db_date := NULL;
    END;
    v_stale := v_db_date IS NULL OR v_db_date < now() - make_interval(days => v_max);

    IF v_stale THEN
        PERFORM pg_advisory_xact_lock(hashtext('mail.check_av_signatures'));
        IF NOT EXISTS (SELECT 1 FROM mail.notifications
                        WHERE rule = 'antivirus_firmas_desactualizadas' AND created_at > now() - interval '24 hours') THEN
            INSERT INTO mail.notifications (email_id, rule, message)
            VALUES (NULL, 'antivirus_firmas_desactualizadas',
                    format('Firmas del antivirus con más de %s días (%s): revisa freshclam', v_max,
                           coalesce(v_engine, 'versión desconocida')));
            v_alerted := true;
        END IF;
    END IF;
    RETURN jsonb_build_object('stale', v_stale, 'alerted', v_alerted, 'db_date', v_db_date);
END;
$$;

-- Deduplicación de 09: un adjunto en "scanning" cuyo sha256 (y tamaño) ya tuvo un escaneo limpio en las últimas
-- 24 h pasa a "clean" sin reescanear. Copia av_scanned_at del escaneo original para que encadenar
-- reutilizaciones no alargue la ventana. Devuelve true si lo marcó.
CREATE FUNCTION mail.reuse_clean_scan(p_id bigint)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v mail.attachments%ROWTYPE;
    r record;
BEGIN
    SELECT * INTO v FROM mail.attachments WHERE id = p_id FOR UPDATE;
    IF NOT FOUND OR v.status <> 'scanning' THEN
        RETURN false;
    END IF;
    SELECT o.av_engine, o.av_scanned_at INTO r
      FROM mail.attachments o
     WHERE o.sha256 = v.sha256 AND o.size_bytes = v.size_bytes AND o.id <> v.id
       AND o.status IN ('clean', 'extracting', 'extracted', 'skipped')
       AND o.av_scanned_at > now() - interval '24 hours'
     ORDER BY o.av_scanned_at DESC
     LIMIT 1;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    UPDATE mail.attachments
       SET status = 'clean', status_reason = 'dedupe_24h', av_engine = r.av_engine, av_signature = NULL,
           av_scanned_at = r.av_scanned_at, last_error = NULL, updated_at = now()
     WHERE id = v.id;
    RETURN true;
END;
$$;

-- 09 sobrescribe con 0 bytes el binario de los adjuntos infectados o bloqueados (D15) y luego lo anota aquí:
-- storage_path NULL = ya no hay binario utilizable, así no se vuelve a neutralizar.
CREATE FUNCTION mail.attachment_neutralized(p_id bigint)
RETURNS boolean
LANGUAGE sql AS $$
    WITH n AS (
        UPDATE mail.attachments
           SET storage_path = NULL, updated_at = now()
         WHERE id = p_id AND status IN ('infected', 'blocked') AND storage_path IS NOT NULL
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM n);
$$;

REVOKE EXECUTE ON FUNCTION
    mail.check_av_signatures(jsonb), mail.reuse_clean_scan(bigint), mail.attachment_neutralized(bigint)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    mail.check_av_signatures(jsonb), mail.reuse_clean_scan(bigint), mail.attachment_neutralized(bigint)
    TO mail_app;
