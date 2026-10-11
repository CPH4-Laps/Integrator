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
-- Varios adjuntos pueden compartir archivo porque 08 lo nombra por sha256: el contenido es idéntico, así que el
-- veredicto también y vaciarlo es correcto para todos. Si otra fila con ese archivo quedó "clean" con firmas
-- anteriores, al leerlo de nuevo no cuadra el tamaño ni el hash y falla cerrado (error/integridad).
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

-- Disponibilidad del antivirus (una sola fila). Una caída no gasta intentos de los adjuntos: mientras dura,
-- 09 no reserva nada y espera cada vez más entre comprobaciones (base * 2^(fallos-1) minutos, hasta un máximo).
CREATE TABLE mail.av_service (
    id            boolean PRIMARY KEY DEFAULT true CHECK (id),
    down_since    timestamptz,                -- NULL = disponible
    failures      int NOT NULL DEFAULT 0,     -- comprobaciones fallidas seguidas
    retry_after   timestamptz,                -- no se vuelve a comprobar antes
    last_error    text,
    last_alert_at timestamptz,
    updated_at    timestamptz NOT NULL DEFAULT now()
);
INSERT INTO mail.av_service DEFAULT VALUES;

-- Alerta antivirus_no_disponible, como mucho una por hora mientras dure la caída. La llaman las de abajo con la
-- fila de mail.av_service ya bloqueada.
CREATE FUNCTION mail.av_outage_alert()
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    s mail.av_service%ROWTYPE;
BEGIN
    SELECT * INTO s FROM mail.av_service WHERE id;
    IF s.down_since IS NULL OR s.last_alert_at > now() - interval '1 hour' THEN
        RETURN false;
    END IF;
    INSERT INTO mail.notifications (email_id, rule, message)
    VALUES (NULL, 'antivirus_no_disponible',
            format('Antivirus no disponible desde %s (%s comprobaciones fallidas; %s adjuntos esperando): %s',
                   to_char(s.down_since AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"'), s.failures,
                   (SELECT count(*) FROM mail.attachments WHERE status IN ('pending', 'scanning')),
                   left(coalesce(s.last_error, 'sin detalle'), 300)));
    UPDATE mail.av_service SET last_alert_at = now() WHERE id;
    RETURN true;
END;
$$;

-- 09 la llama al empezar: wait = true si el antivirus está caído y aún no toca volver a comprobarlo (entonces no
-- consulta clamav-rest ni reserva adjuntos). Mientras espera, repite la alerta si ya pasó una hora.
CREATE FUNCTION mail.av_wait_state()
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    s         mail.av_service%ROWTYPE;
    v_alerted boolean := false;
BEGIN
    SELECT * INTO s FROM mail.av_service WHERE id FOR UPDATE;
    IF s.down_since IS NOT NULL AND s.retry_after > now() THEN
        v_alerted := mail.av_outage_alert();
        RETURN jsonb_build_object('wait', true, 'retry_after', s.retry_after, 'failures', s.failures, 'alerted', v_alerted);
    END IF;
    RETURN jsonb_build_object('wait', false, 'failures', s.failures);
END;
$$;

-- Resultado de comprobar clamav-rest (GET /api/v1/version): p = {ok, error?, base_min, max_min, if_up?}.
-- ok: vuelve a disponible. Fallo: suma uno a failures, fija la próxima comprobación y alerta (una por hora).
-- Con if_up = true solo cuenta si estaba disponible (lo usa finish_scan para no sumar un fallo por adjunto).
CREATE FUNCTION mail.av_report(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_base    int := coalesce((p->>'base_min')::int, 5);
    v_max     int := coalesce((p->>'max_min')::int, 60);
    s         mail.av_service%ROWTYPE;
    v_alerted boolean := false;
BEGIN
    IF v_base NOT BETWEEN 1 AND 60 OR v_max NOT BETWEEN v_base AND 1440 THEN
        RAISE EXCEPTION 'av_report: base_min entre 1 y 60 y max_min entre base_min y 1440';
    END IF;
    SELECT * INTO s FROM mail.av_service WHERE id FOR UPDATE;
    IF coalesce((p->>'ok')::boolean, false) THEN
        UPDATE mail.av_service
           SET down_since = NULL, failures = 0, retry_after = NULL, last_error = NULL, last_alert_at = NULL, updated_at = now()
         WHERE id;
        RETURN jsonb_build_object('available', true, 'was_down', s.down_since IS NOT NULL);
    END IF;
    IF coalesce((p->>'if_up')::boolean, false) AND s.down_since IS NOT NULL THEN
        RETURN jsonb_build_object('available', false, 'failures', s.failures, 'retry_after', s.retry_after, 'alerted', false);
    END IF;
    UPDATE mail.av_service
       SET down_since  = coalesce(down_since, now()),
           failures    = failures + 1,
           retry_after = now() + make_interval(mins => least(v_base * power(2, least(failures, 20))::bigint, v_max)::int),
           last_error  = left(coalesce(p->>'error', 'sin detalle'), 500),
           updated_at  = now()
     WHERE id
    RETURNING * INTO s;
    v_alerted := mail.av_outage_alert();
    RETURN jsonb_build_object('available', false, 'failures', s.failures, 'retry_after', s.retry_after, 'alerted', v_alerted);
END;
$$;

-- Cierre de un escaneo de 09. status "deferred" = no se pudo escanear por el antivirus, no por el archivo: vuelve a
-- "pending" sin gastar el intento que sumó claim_attachments y, con outage = true, marca el antivirus caído
-- (p = {id, status: 'deferred', error, outage, base_min, max_min}). Cualquier otro status va a finish_attachment.
CREATE FUNCTION mail.finish_scan(p jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p->>'status' IS DISTINCT FROM 'deferred' THEN
        PERFORM mail.finish_attachment(p);
        RETURN;
    END IF;
    UPDATE mail.attachments
       SET status = 'pending', attempts = greatest(attempts - 1, 0), last_error = left(p->>'error', 2000), updated_at = now()
     WHERE id = (p->>'id')::bigint AND status = 'scanning';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'adjunto % no existe o no está en scanning', p->>'id';
    END IF;
    IF coalesce((p->>'outage')::boolean, false) THEN
        PERFORM mail.av_report(jsonb_build_object('ok', false, 'if_up', true, 'error', p->>'error',
                                                  'base_min', p->'base_min', 'max_min', p->'max_min'));
    END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION
    mail.check_av_signatures(jsonb), mail.reuse_clean_scan(bigint), mail.attachment_neutralized(bigint),
    mail.av_outage_alert(), mail.av_wait_state(), mail.av_report(jsonb), mail.finish_scan(jsonb)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    mail.check_av_signatures(jsonb), mail.reuse_clean_scan(bigint), mail.attachment_neutralized(bigint),
    mail.av_outage_alert(), mail.av_wait_state(), mail.av_report(jsonb), mail.finish_scan(jsonb)
    TO mail_app;
GRANT SELECT, UPDATE ON mail.av_service TO mail_app;
