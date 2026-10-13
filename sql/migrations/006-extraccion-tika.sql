-- 006: extracción de texto de adjuntos limpios (HU #60, workflow 10). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez. Necesita la 001 y la 004 (notificaciones sin correo).
-- Diseño: docs/plan-adjuntos-ia.md, secciones 4 y 5.2.

\set ON_ERROR_STOP on

-- Reserva de 10: clean -> extracting, como claim_attachments('clean', 'extracting'), pero sin los adjuntos que 10 ya
-- dejó en "clean" con motivo pending_ocr (PDF escaneados e imágenes, para el OCR y la visión de la Fase 3). Con
-- claim_attachments se volverían a reservar en cada lote, siempre los primeros, y taparían a los nuevos.
-- Recupera los atascados en "extracting" más de 30 min.
CREATE FUNCTION mail.claim_extraction(p_limit int DEFAULT 50)
RETURNS SETOF mail.attachments
LANGUAGE plpgsql AS $$
BEGIN
    RETURN QUERY
    WITH picked AS (
        SELECT a.id
          FROM mail.attachments a
         WHERE (a.status = 'clean' AND a.status_reason IS DISTINCT FROM 'pending_ocr')
            OR (a.status = 'extracting' AND a.updated_at < now() - interval '30 minutes')
         ORDER BY a.id
         LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
         FOR UPDATE SKIP LOCKED
    )
    UPDATE mail.attachments a
       SET status = 'extracting', attempts = a.attempts + 1, updated_at = now()
      FROM picked
     WHERE a.id = picked.id
    RETURNING a.*;
END;
$$;

-- Un adjunto en "extracting" cuyo sha256 (y tamaño) ya tiene texto extraído copia ese texto sin volver a llamar a
-- Tika. Devuelve true si lo marcó.
CREATE FUNCTION mail.reuse_extraction(p_id bigint)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v mail.attachments%ROWTYPE;
    o mail.attachments%ROWTYPE;
BEGIN
    SELECT * INTO v FROM mail.attachments WHERE id = p_id FOR UPDATE;
    IF NOT FOUND OR v.status <> 'extracting' THEN
        RETURN false;
    END IF;
    SELECT * INTO o
      FROM mail.attachments x
     WHERE x.sha256 = v.sha256 AND x.size_bytes = v.size_bytes AND x.id <> v.id
       AND x.status = 'extracted' AND x.extracted_text IS NOT NULL
     ORDER BY x.id
     LIMIT 1;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    UPDATE mail.attachments
       SET status = 'extracted', status_reason = 'dedupe_sha256', extraction_method = o.extraction_method,
           extracted_text = o.extracted_text, pages = o.pages, last_error = NULL, updated_at = now()
     WHERE id = v.id;
    RETURN true;
END;
$$;

-- Cierre de una extracción de 10. status "deferred" = Tika no respondió (no es culpa del archivo): vuelve a "clean"
-- sin gastar el intento que sumó claim_extraction (p = {id, status: 'deferred', error}). El resto va a
-- finish_attachment.
CREATE FUNCTION mail.finish_extraction(p jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p->>'status' IS DISTINCT FROM 'deferred' THEN
        PERFORM mail.finish_attachment(p);
        RETURN;
    END IF;
    UPDATE mail.attachments
       SET status = 'clean', status_reason = NULL, attempts = greatest(attempts - 1, 0),
           last_error = left(p->>'error', 2000), updated_at = now()
     WHERE id = (p->>'id')::bigint AND status = 'extracting';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'adjunto % no existe o no está en extracting', p->>'id';
    END IF;
END;
$$;

-- Tika no responde y hay adjuntos esperando extracción: alerta tika_no_disponible, como mucho una cada 24 h (el
-- perfil tika es opcional; sin él los adjuntos se quedan en "clean", sin extraer). Devuelve true si alertó.
CREATE FUNCTION mail.extraction_outage_alert(p_error text)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v_waiting bigint;
BEGIN
    SELECT count(*) INTO v_waiting
      FROM mail.attachments
     WHERE status = 'clean' AND status_reason IS DISTINCT FROM 'pending_ocr';
    IF v_waiting = 0 OR EXISTS (SELECT 1 FROM mail.notifications
                                 WHERE rule = 'tika_no_disponible' AND created_at > now() - interval '24 hours') THEN
        RETURN false;
    END IF;
    INSERT INTO mail.notifications (email_id, rule, message)
    VALUES (NULL, 'tika_no_disponible',
            format('Tika no disponible (%s %s esperando extracción de texto): %s',
                   v_waiting, CASE WHEN v_waiting = 1 THEN 'adjunto' ELSE 'adjuntos' END,
                   left(coalesce(p_error, 'sin detalle'), 300)));
    RETURN true;
END;
$$;

REVOKE EXECUTE ON FUNCTION
    mail.claim_extraction(int), mail.reuse_extraction(bigint), mail.finish_extraction(jsonb),
    mail.extraction_outage_alert(text)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    mail.claim_extraction(int), mail.reuse_extraction(bigint), mail.finish_extraction(jsonb),
    mail.extraction_outage_alert(text)
    TO mail_app;
