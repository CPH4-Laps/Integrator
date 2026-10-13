-- 017: visión con qwen3.5:4b para imágenes sin texto (HU #76, workflow 10 en modo "vision"). La aplica
-- scripts/migrate.ps1 como superusuario, en una transacción y una sola vez. Necesita la 001, la 006 y la 016.
-- Diseño: docs/plan-adjuntos-ia.md, secciones 5.2 y 8.1.

\set ON_ERROR_STOP on

-- Cierre del OCR con status "vision": la imagen no tiene texto suficiente y pasa a clean/pending_vision, con los
-- intentos a cero (la visión cuenta los suyos). Las inline de 200 px o menos de lado mayor (iconos, logos de firma) no
-- pasan por visión: quedan skipped/ocr_sin_texto con lo que leyó el OCR. El resto, como en la 016.
CREATE OR REPLACE FUNCTION mail.finish_ocr(p jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v mail.attachments%ROWTYPE;
BEGIN
    IF p->>'status' NOT IN ('deferred', 'clean', 'vision') THEN
        PERFORM mail.finish_attachment(p);
        RETURN;
    END IF;
    SELECT * INTO v FROM mail.attachments
     WHERE id = (p->>'id')::bigint AND status = 'extracting' AND status_reason = 'ocr_en_curso'
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'adjunto % no existe o no está en OCR', p->>'id';
    END IF;
    IF p->>'status' = 'vision' AND v.is_inline AND greatest(v.width_px, v.height_px) <= 200 THEN
        PERFORM mail.finish_attachment(p || '{"status": "skipped", "reason": "ocr_sin_texto"}'::jsonb);
        RETURN;
    END IF;
    UPDATE mail.attachments
       SET status = 'clean',
           status_reason = CASE WHEN p->>'status' = 'vision' THEN 'pending_vision' ELSE 'pending_ocr' END,
           attempts = CASE p->>'status' WHEN 'vision' THEN 0 WHEN 'deferred' THEN greatest(attempts - 1, 0) ELSE attempts END,
           last_error = left(p->>'error', 2000), updated_at = now()
     WHERE id = v.id;
END;
$$;

-- La GPU solo admite un modelo: OCR y visión no se reservan a la vez. Las dos reservas comparten el advisory lock
-- y ninguna reserva nada si la otra tiene adjuntos en curso desde hace menos de 30 min. Por lo demás, como en la 016.
CREATE OR REPLACE FUNCTION mail.claim_ocr(p_limit int DEFAULT 5, p_paginas int DEFAULT 40, p_max_paginas_doc int DEFAULT 20,
                                          p_max_intentos int DEFAULT 5)
RETURNS SETOF mail.attachments
LANGUAGE plpgsql AS $$
DECLARE
    v_limit    int := least(greatest(coalesce(p_limit, 5), 1), 20);
    v_paginas  int := least(greatest(coalesce(p_paginas, 40), 1), 200);
    v_por_doc  int := least(greatest(coalesce(p_max_paginas_doc, 20), 1), 200);
    v_intentos int := least(greatest(coalesce(p_max_intentos, 5), 1), 50);
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('mail.cola_gpu'));

    UPDATE mail.attachments
       SET status = 'error', status_reason = 'ocr_fallido', updated_at = now(),
           last_error = left(format('el OCR no terminó en %s intentos (atascado en extracting)', attempts), 2000)
     WHERE status = 'extracting' AND status_reason = 'ocr_en_curso'
       AND updated_at < now() - interval '30 minutes' AND attempts >= v_intentos;

    IF EXISTS (SELECT 1 FROM mail.attachments
                WHERE status = 'extracting' AND status_reason IN ('ocr_en_curso', 'vision_en_curso')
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

-- ¿Tiene el correo adjuntos por delante de la visión (antivirus, Tika u OCR)? Mientras los tenga, todavía no se
-- sabe cuáles de sus imágenes irán a visión ni en qué orden.
CREATE FUNCTION mail.vision_espera_correo(p_email_id bigint)
RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM mail.attachments o
                    WHERE o.email_id = p_email_id
                      AND (o.status IN ('pending', 'scanning')
                           OR (o.status IN ('clean', 'extracting')
                               AND coalesce(o.status_reason, '') NOT IN ('pending_vision', 'vision_en_curso'))));
$$;

-- Reserva de la cola de visión: clean/pending_vision -> extracting/vision_en_curso, hasta p_limit imágenes (1-20).
-- Solo toma imágenes de correos que ya no tienen adjuntos por delante (antivirus, Tika u OCR): así se conoce el orden
-- completo del correo. De cada correo pasan por visión las p_por_correo primeras por part_index (1-50, contando las
-- que ya pasaron); las demás quedan skipped/limite_vision, sin error. Atascados y GPU ocupada, como claim_ocr.
CREATE FUNCTION mail.claim_vision(p_limit int DEFAULT 5, p_por_correo int DEFAULT 5, p_max_intentos int DEFAULT 5)
RETURNS SETOF mail.attachments
LANGUAGE plpgsql AS $$
DECLARE
    v_limit      int := least(greatest(coalesce(p_limit, 5), 1), 20);
    v_por_correo int := least(greatest(coalesce(p_por_correo, 5), 1), 50);
    v_intentos   int := least(greatest(coalesce(p_max_intentos, 5), 1), 50);
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('mail.cola_gpu'));

    UPDATE mail.attachments
       SET status = 'error', status_reason = 'vision_fallida', updated_at = now(),
           last_error = left(format('la visión no terminó en %s intentos (atascada en extracting)', attempts), 2000)
     WHERE status = 'extracting' AND status_reason = 'vision_en_curso'
       AND updated_at < now() - interval '30 minutes' AND attempts >= v_intentos;

    IF EXISTS (SELECT 1 FROM mail.attachments
                WHERE status = 'extracting' AND status_reason IN ('ocr_en_curso', 'vision_en_curso')
                  AND updated_at >= now() - interval '30 minutes') THEN
        RETURN;
    END IF;

    WITH listos AS (
        SELECT DISTINCT a.email_id
          FROM mail.attachments a
         WHERE a.status = 'clean' AND a.status_reason = 'pending_vision'
           AND NOT mail.vision_espera_correo(a.email_id)
    ), orden AS (
        SELECT a.id, a.status, a.status_reason,
               row_number() OVER (PARTITION BY a.email_id ORDER BY a.part_index, a.id) AS n
          FROM mail.attachments a
          JOIN listos l ON l.email_id = a.email_id
         WHERE (a.status = 'clean' AND a.status_reason = 'pending_vision')
            OR (a.status = 'extracting' AND a.status_reason = 'vision_en_curso')
            OR (a.status = 'error' AND a.status_reason = 'vision_fallida')
            OR a.extraction_method = 'vlm'
    )
    UPDATE mail.attachments a
       SET status = 'skipped', status_reason = 'limite_vision', updated_at = now(),
           last_error = format('imagen %s del correo para visión; el límite es %s por correo', o.n, v_por_correo)
      FROM orden o
     WHERE a.id = o.id AND o.n > v_por_correo AND o.status = 'clean' AND o.status_reason = 'pending_vision';

    RETURN QUERY
    WITH candidatos AS (
        SELECT a.id
          FROM mail.attachments a
         WHERE ((a.status = 'clean' AND a.status_reason = 'pending_vision')
                OR (a.status = 'extracting' AND a.status_reason = 'vision_en_curso'
                    AND a.updated_at < now() - interval '30 minutes'))
           AND NOT mail.vision_espera_correo(a.email_id)
         ORDER BY a.email_id, a.part_index, a.id
         LIMIT v_limit
         FOR UPDATE SKIP LOCKED
    )
    UPDATE mail.attachments a
       SET status = 'extracting', status_reason = 'vision_en_curso', attempts = a.attempts + 1, updated_at = now()
      FROM candidatos c
     WHERE a.id = c.id
    RETURNING a.*;
END;
$$;

-- Cierre de una imagen de la visión. "deferred" = Ollama no respondió o no tiene el modelo: vuelve a
-- clean/pending_vision sin gastar el intento. "clean" vuelve a la cola gastándolo. El resto, finish_attachment.
CREATE FUNCTION mail.finish_vision(p jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p->>'status' NOT IN ('deferred', 'clean') THEN
        IF NOT EXISTS (SELECT 1 FROM mail.attachments
                        WHERE id = (p->>'id')::bigint AND status = 'extracting' AND status_reason = 'vision_en_curso') THEN
            RAISE EXCEPTION 'adjunto % no existe o no está en visión', p->>'id';
        END IF;
        PERFORM mail.finish_attachment(p);
        RETURN;
    END IF;
    UPDATE mail.attachments
       SET status = 'clean', status_reason = 'pending_vision',
           attempts = CASE WHEN p->>'status' = 'deferred' THEN greatest(attempts - 1, 0) ELSE attempts END,
           last_error = left(p->>'error', 2000), updated_at = now()
     WHERE id = (p->>'id')::bigint AND status = 'extracting' AND status_reason = 'vision_en_curso';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'adjunto % no existe o no está en visión', p->>'id';
    END IF;
END;
$$;

-- Ollama no responde o no tiene el modelo de visión y hay imágenes esperando: alerta vision_no_disponible, como
-- mucho una cada 24 h. Devuelve true si alertó.
CREATE FUNCTION mail.vision_outage_alert(p_error text)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v_waiting bigint;
BEGIN
    SELECT count(*) INTO v_waiting
      FROM mail.attachments
     WHERE status = 'clean' AND status_reason = 'pending_vision';
    IF v_waiting = 0 OR EXISTS (SELECT 1 FROM mail.notifications
                                 WHERE rule = 'vision_no_disponible' AND created_at > now() - interval '24 hours') THEN
        RETURN false;
    END IF;
    INSERT INTO mail.notifications (email_id, rule, message)
    VALUES (NULL, 'vision_no_disponible',
            format('Visión no disponible (%s %s esperando visión): %s',
                   v_waiting, CASE WHEN v_waiting = 1 THEN 'imagen' ELSE 'imágenes' END,
                   left(coalesce(p_error, 'sin detalle'), 300)));
    RETURN true;
END;
$$;

-- La reserva de Tika tampoco toma la cola de visión ni las imágenes en visión.
CREATE OR REPLACE FUNCTION mail.claim_extraction(p_limit int DEFAULT 50)
RETURNS SETOF mail.attachments
LANGUAGE plpgsql AS $$
BEGIN
    RETURN QUERY
    WITH picked AS (
        SELECT a.id
          FROM mail.attachments a
         WHERE (a.status = 'clean' AND coalesce(a.status_reason, '') NOT IN ('pending_ocr', 'pending_vision'))
            OR (a.status = 'extracting' AND coalesce(a.status_reason, '') NOT IN ('ocr_en_curso', 'vision_en_curso')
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

REVOKE EXECUTE ON FUNCTION mail.claim_vision(int, int, int), mail.finish_vision(jsonb), mail.vision_outage_alert(text),
    mail.vision_espera_correo(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.claim_vision(int, int, int), mail.finish_vision(jsonb), mail.vision_outage_alert(text),
    mail.vision_espera_correo(bigint) TO mail_app;
