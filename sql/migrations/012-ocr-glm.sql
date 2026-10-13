-- 012: OCR local de escaneos y fotos de documentos (HU #75, workflow 10 en modo "ocr"). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez. Necesita la 001 y la 006.
-- Diseño: docs/plan-adjuntos-ia.md, secciones 5.2 y 8.1.

\set ON_ERROR_STOP on

-- Reserva de la cola de OCR: clean/pending_ocr -> extracting/ocr_en_curso. Una sola ejecución de OCR a la vez (la GPU
-- solo admite un modelo): si hay adjuntos en OCR desde hace menos de 30 min no reserva nada. Ese estado hace de lease
-- y se libera solo al cerrar el último adjunto, sin depender de que la ejecución termine bien.
-- Topes por lote: p_limit adjuntos (1-20) y p_paginas páginas (1-200), contando cada PDF como sus páginas (pages, que
-- dejó 10 al detectar el escaneo) hasta p_max_paginas_doc; el primero entra siempre. Los atascados en OCR más de
-- 30 min se recuperan, salvo que ya hayan agotado los intentos (p_max_intentos): esos pasan a error/ocr_fallido.
CREATE FUNCTION mail.claim_ocr(p_limit int DEFAULT 5, p_paginas int DEFAULT 40, p_max_paginas_doc int DEFAULT 20,
                               p_max_intentos int DEFAULT 5)
RETURNS SETOF mail.attachments
LANGUAGE plpgsql AS $$
DECLARE
    v_limit    int := least(greatest(coalesce(p_limit, 5), 1), 20);
    v_paginas  int := least(greatest(coalesce(p_paginas, 40), 1), 200);
    v_por_doc  int := least(greatest(coalesce(p_max_paginas_doc, 20), 1), 200);
    v_intentos int := least(greatest(coalesce(p_max_intentos, 5), 1), 50);
BEGIN
    -- Dos reservas a la vez se ordenan aquí: la segunda ve los adjuntos que acaba de reservar la primera.
    PERFORM pg_advisory_xact_lock(hashtext('mail.claim_ocr'));

    UPDATE mail.attachments
       SET status = 'error', status_reason = 'ocr_fallido', updated_at = now(),
           last_error = left(format('el OCR no terminó en %s intentos (atascado en extracting)', attempts), 2000)
     WHERE status = 'extracting' AND status_reason = 'ocr_en_curso'
       AND updated_at < now() - interval '30 minutes' AND attempts >= v_intentos;

    IF EXISTS (SELECT 1 FROM mail.attachments
                WHERE status = 'extracting' AND status_reason = 'ocr_en_curso'
                  AND updated_at >= now() - interval '30 minutes') THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH candidatos AS (
        SELECT a.id, least(greatest(coalesce(a.pages, 1), 1), v_por_doc) AS paginas
          FROM mail.attachments a
         WHERE (a.status = 'clean' AND a.status_reason = 'pending_ocr')
            OR (a.status = 'extracting' AND a.status_reason = 'ocr_en_curso'
                AND a.updated_at < now() - interval '30 minutes')
         ORDER BY a.id
         LIMIT v_limit
         FOR UPDATE SKIP LOCKED
    ), acumulado AS (
        SELECT c.id, sum(c.paginas) OVER (ORDER BY c.id) AS hasta, row_number() OVER (ORDER BY c.id) AS n
          FROM candidatos c
    )
    UPDATE mail.attachments a
       SET status = 'extracting', status_reason = 'ocr_en_curso', attempts = a.attempts + 1, updated_at = now()
      FROM acumulado x
     WHERE a.id = x.id AND (x.hasta <= v_paginas OR x.n = 1)
    RETURNING a.*;
END;
$$;

-- Cierre de un adjunto del OCR. status "deferred" = Ollama o Tika no respondieron (no es culpa del archivo): vuelve a
-- clean/pending_ocr sin gastar el intento que sumó claim_ocr. status "clean" vuelve a la cola gastándolo (reason
-- pending_ocr). El resto (extracted, skipped, error) va a finish_attachment.
CREATE FUNCTION mail.finish_ocr(p jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p->>'status' NOT IN ('deferred', 'clean') THEN
        PERFORM mail.finish_attachment(p);
        RETURN;
    END IF;
    UPDATE mail.attachments
       SET status = 'clean', status_reason = 'pending_ocr',
           attempts = CASE WHEN p->>'status' = 'deferred' THEN greatest(attempts - 1, 0) ELSE attempts END,
           last_error = left(p->>'error', 2000), updated_at = now()
     WHERE id = (p->>'id')::bigint AND status = 'extracting' AND status_reason = 'ocr_en_curso';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'adjunto % no existe o no está en OCR', p->>'id';
    END IF;
END;
$$;

-- Ollama no responde o no tiene el modelo de OCR y hay adjuntos esperando: alerta ocr_no_disponible, como mucho una
-- cada 24 h. Devuelve true si alertó.
CREATE FUNCTION mail.ocr_outage_alert(p_error text)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v_waiting bigint;
BEGIN
    SELECT count(*) INTO v_waiting
      FROM mail.attachments
     WHERE status = 'clean' AND status_reason = 'pending_ocr';
    IF v_waiting = 0 OR EXISTS (SELECT 1 FROM mail.notifications
                                 WHERE rule = 'ocr_no_disponible' AND created_at > now() - interval '24 hours') THEN
        RETURN false;
    END IF;
    INSERT INTO mail.notifications (email_id, rule, message)
    VALUES (NULL, 'ocr_no_disponible',
            format('OCR no disponible (%s %s esperando OCR): %s',
                   v_waiting, CASE WHEN v_waiting = 1 THEN 'adjunto' ELSE 'adjuntos' END,
                   left(coalesce(p_error, 'sin detalle'), 300)));
    RETURN true;
END;
$$;

-- La reserva de Tika (006) recuperaba cualquier adjunto atascado en extracting; ahora deja los del OCR a claim_ocr.
CREATE OR REPLACE FUNCTION mail.claim_extraction(p_limit int DEFAULT 50)
RETURNS SETOF mail.attachments
LANGUAGE plpgsql AS $$
BEGIN
    RETURN QUERY
    WITH picked AS (
        SELECT a.id
          FROM mail.attachments a
         WHERE (a.status = 'clean' AND a.status_reason IS DISTINCT FROM 'pending_ocr')
            OR (a.status = 'extracting' AND a.status_reason IS DISTINCT FROM 'ocr_en_curso'
                AND a.updated_at < now() - interval '30 minutes')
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

REVOKE EXECUTE ON FUNCTION mail.claim_ocr(int, int, int, int), mail.finish_ocr(jsonb), mail.ocr_outage_alert(text)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.claim_ocr(int, int, int, int), mail.finish_ocr(jsonb), mail.ocr_outage_alert(text)
    TO mail_app;
