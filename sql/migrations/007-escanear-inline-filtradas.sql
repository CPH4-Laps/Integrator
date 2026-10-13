-- 007: las imágenes inline que 08 filtra (píxeles de seguimiento, iconos y logos repetidos) pasan por el antivirus
-- antes de reenviar (#291, decisión del usuario en #127).
-- 08 las guarda y las registra "pending" con el motivo del filtro en status_reason. Con un veredicto limpio (escaneo
-- de 09 o reutilización de 24 h) quedan "skipped" con ese motivo y con av_scanned_at, así no van a extracción ni a la
-- IA; luego 09 vacía su binario si ningún otro adjunto lo necesita (D8 y D15).
-- C6: "skipped" solo cuenta como apto para reenviar si tiene veredicto del antivirus (av_scanned_at).

-- ¿Es un motivo con el que 08 filtra una imagen inline?
CREATE OR REPLACE FUNCTION mail.inline_filter_reason(p_reason text)
RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_reason IN ('tracking_pixel', 'icon', 'repeated_logo'), false);
$$;

-- ¿Cuenta este estado como apto para reenviar? Igual que en la 001 salvo "skipped", que ahora exige veredicto.
CREATE OR REPLACE FUNCTION mail.attachment_forwardable(p_status text, p_av_scanned_at timestamptz)
RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT p_status IN ('clean', 'extracting', 'extracted')
        OR (p_status = 'skipped' AND p_av_scanned_at IS NOT NULL);
$$;

-- Como en la 001, más: una inline filtrada que sale limpia de "scanning" queda "skipped" con su motivo (no pasa a
-- extracción) y, si vuelve a "pending" para reintentar, conserva el motivo para que el siguiente escaneo la cierre igual.
CREATE OR REPLACE FUNCTION mail.finish_attachment(p jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v        mail.attachments%ROWTYPE;
    v_new    text := p->>'status';
    v_reason text := left(p->>'reason', 100);
BEGIN
    SELECT * INTO v FROM mail.attachments WHERE id = (p->>'id')::bigint FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'adjunto % no existe', p->>'id';
    END IF;
    IF v_new IS NULL
       OR NOT ((v.status = 'scanning'   AND v_new IN ('clean', 'infected', 'unscannable', 'pending', 'error'))
            OR (v.status = 'extracting' AND v_new IN ('extracted', 'skipped', 'clean', 'error'))) THEN
        RAISE EXCEPTION 'transición % -> % no permitida (adjunto %)', v.status, coalesce(v_new, 'null'), v.id;
    END IF;
    IF v.status = 'scanning' AND v.is_inline AND mail.inline_filter_reason(v.status_reason) THEN
        IF v_new = 'clean' THEN
            v_new := 'skipped';
            v_reason := v.status_reason;
        ELSIF v_new = 'pending' THEN
            v_reason := v.status_reason;
        END IF;
    END IF;

    UPDATE mail.attachments SET
        status            = v_new,
        status_reason     = v_reason,
        av_engine         = coalesce(left(p->>'av_engine', 200), av_engine),
        av_signature      = coalesce(left(p->>'av_signature', 200), av_signature),
        av_scanned_at     = CASE WHEN v.status = 'scanning' AND v_new <> 'pending' THEN now() ELSE av_scanned_at END,
        extraction_method = coalesce(p->>'extraction_method', extraction_method),
        extracted_text    = coalesce(left(p->>'extracted_text', 200000), extracted_text),
        pages             = coalesce((p->>'pages')::int, pages),
        last_error        = left(p->>'error', 2000),
        updated_at        = now()
     WHERE id = v.id;

    IF v_new IN ('infected', 'unscannable') THEN
        INSERT INTO mail.notifications (email_id, rule, message)
        VALUES (v.email_id, 'antivirus', format('Adjunto %s: %s (%s)',
                CASE v_new WHEN 'infected' THEN 'EN CUARENTENA' ELSE 'no escaneable' END,
                left(coalesce(v.filename, '(sin nombre)'), 100),
                coalesce(p->>'av_signature', p->>'reason', 'sin detalle')));
        -- Nunca reenviar un correo con un adjunto infectado o no escaneable.
        UPDATE mail.actions
           SET status = 'error', attempts = 99, last_error = 'bloqueado por antivirus', updated_at = now()
         WHERE email_id = v.email_id AND action = 'forward' AND status IN ('pending', 'error');
    END IF;
END;
$$;

-- Como en la 004, más: una inline filtrada que reutiliza el veredicto queda "skipped" con su motivo, no
-- "clean"/"dedupe_24h". El origen tiene que tener veredicto (av_scanned_at): un "skipped" sin escanear no sirve.
CREATE OR REPLACE FUNCTION mail.reuse_clean_scan(p_id bigint)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v        mail.attachments%ROWTYPE;
    r        record;
    v_filtro boolean;
BEGIN
    SELECT * INTO v FROM mail.attachments WHERE id = p_id FOR UPDATE;
    IF NOT FOUND OR v.status <> 'scanning' THEN
        RETURN false;
    END IF;
    SELECT o.av_engine, o.av_scanned_at INTO r
      FROM mail.attachments o
     WHERE o.sha256 = v.sha256 AND o.size_bytes = v.size_bytes AND o.id <> v.id
       AND mail.attachment_forwardable(o.status, o.av_scanned_at)
       AND o.av_scanned_at > now() - interval '24 hours'
     ORDER BY o.av_scanned_at DESC
     LIMIT 1;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    v_filtro := v.is_inline AND mail.inline_filter_reason(v.status_reason);
    UPDATE mail.attachments
       SET status        = CASE WHEN v_filtro THEN 'skipped' ELSE 'clean' END,
           status_reason = CASE WHEN v_filtro THEN v.status_reason ELSE 'dedupe_24h' END,
           av_engine = r.av_engine, av_signature = NULL, av_scanned_at = r.av_scanned_at, last_error = NULL,
           updated_at = now()
     WHERE id = v.id;
    RETURN true;
END;
$$;

-- Como en la 004, más las inline filtradas ya escaneadas: 09 vacía su binario (D8) solo si ninguna otra fila que lo
-- necesite comparte el archivo (la consulta "Por neutralizar" de 09 lo comprueba) y luego lo anota aquí.
CREATE OR REPLACE FUNCTION mail.attachment_neutralized(p_id bigint)
RETURNS boolean
LANGUAGE sql AS $$
    WITH n AS (
        UPDATE mail.attachments
           SET storage_path = NULL, updated_at = now()
         WHERE id = p_id AND storage_path IS NOT NULL
           AND (status IN ('infected', 'blocked')
                OR (status = 'skipped' AND is_inline AND mail.inline_filter_reason(status_reason)
                    AND av_scanned_at IS NOT NULL))
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM n);
$$;

-- Como en la 001, con "skipped" solo si tiene veredicto del antivirus.
CREATE OR REPLACE FUNCTION mail.attachments_safe(p_email_id bigint)
RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT coalesce((
        SELECT (NOT e.has_attachments OR EXISTS (SELECT 1 FROM mail.attachments a WHERE a.email_id = e.id))
           AND NOT EXISTS (SELECT 1 FROM mail.attachments a
                            WHERE a.email_id = e.id
                              AND NOT mail.attachment_forwardable(a.status, a.av_scanned_at))
          FROM mail.emails e
         WHERE e.id = p_email_id), false);
$$;

-- Como en la 005 (modo estricto incluido), con "skipped" solo si tiene veredicto del antivirus. El JSON de 04 no cambia.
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

-- Datos existentes: las inline que 08 dejó "skipped" sin escanear ya no tienen binario y no se pueden escanear.
-- Sus forward pendientes no salen nunca (fail-closed): error con attempts 99 y una alerta por correo. Idempotente:
-- un forward ya bloqueado (attempts 99) no se vuelve a tocar ni repite la alerta.
WITH sin_veredicto AS (
    SELECT DISTINCT a.email_id
      FROM mail.attachments a
     WHERE a.status = 'skipped' AND a.av_scanned_at IS NULL
), bloqueadas AS (
    UPDATE mail.actions x
       SET status = 'error', attempts = 99, last_error = 'bloqueado: adjuntos inline sin escanear', updated_at = now()
      FROM sin_veredicto s
     WHERE x.email_id = s.email_id AND x.action = 'forward'
       AND (x.status = 'pending' OR (x.status = 'error' AND x.attempts < 99))
    RETURNING x.email_id
)
INSERT INTO mail.notifications (email_id, rule, message)
SELECT e.id, 'antivirus',
       format('Reenvío BLOQUEADO: "%s" tiene imágenes inline que se descartaron sin pasar por el antivirus y ya no se pueden escanear.',
              left(coalesce(e.subject, '(sin asunto)'), 100))
  FROM (SELECT DISTINCT b.email_id FROM bloqueadas b) b
  JOIN mail.emails e ON e.id = b.email_id;

REVOKE EXECUTE ON FUNCTION
    mail.inline_filter_reason(text), mail.attachment_forwardable(text, timestamptz)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    mail.inline_filter_reason(text), mail.attachment_forwardable(text, timestamptz)
    TO mail_app;
