-- 001: adjuntos y lotes (Fase 2, HU #35). La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez (mail.schema_migrations). No incluye BEGIN/COMMIT por eso.
-- Diseño: docs/plan-adjuntos-ia.md, sección 3.1.

\set ON_ERROR_STOP on

CREATE TABLE mail.attachments (
    id                bigserial PRIMARY KEY,
    email_id          bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    part_index        int NOT NULL CHECK (part_index >= 0),
    filename          text CHECK (length(filename) <= 255),  -- nombre declarado: NO confiable, solo para mostrar
    declared_mime     text,                                  -- MIME declarado por el proveedor
    detected_mime     text,                                  -- MIME real por magic bytes
    size_bytes        bigint NOT NULL CHECK (size_bytes >= 0),
    sha256            char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    is_inline         boolean NOT NULL DEFAULT false,
    content_id        text,
    width_px          int,
    height_px         int,
    -- Relativa a /home/node/.n8n-files; NULL si no se guardó el binario.
    storage_path      text CHECK (storage_path !~ '(^/|\\|\.\.)'),
    status            text NOT NULL DEFAULT 'pending' CHECK (status IN (
                          'pending', 'scanning', 'clean', 'infected', 'unscannable', 'blocked',
                          'extracting', 'extracted', 'skipped', 'error')),
    status_reason     text,
    av_engine         text,
    av_signature      text,
    av_scanned_at     timestamptz,
    extraction_method text CHECK (extraction_method IN ('tika', 'tika_unpack_ocr', 'tika_tesseract', 'glm_ocr', 'vlm', 'ics', 'none')),
    extracted_text    text,
    pages             int,
    attempts          int NOT NULL DEFAULT 0,
    last_error        text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (email_id, part_index)
);

CREATE INDEX attachments_work_idx  ON mail.attachments (status, id)
    WHERE status IN ('pending', 'scanning', 'clean', 'extracting', 'error');
CREATE INDEX attachments_sha_idx   ON mail.attachments (sha256);
CREATE INDEX attachments_email_idx ON mail.attachments (email_id);

-- Garantiza las transiciones aunque alguien actualice la tabla sin pasar por las funciones:
-- un adjunto entra sin veredicto, solo llega a "clean" desde el antivirus (scanning) o al soltar
-- una extracción (extracting), e "infected"/"blocked" son definitivos.
CREATE FUNCTION mail.attachments_guard()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status NOT IN ('pending', 'skipped', 'blocked', 'unscannable') THEN
            RAISE EXCEPTION 'un adjunto nuevo no puede entrar como "%" (transición no permitida)', NEW.status;
        END IF;
    ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
        IF OLD.status IN ('infected', 'blocked') THEN
            RAISE EXCEPTION 'transición % -> % no permitida (adjunto %)', OLD.status, NEW.status, OLD.id;
        END IF;
        IF NEW.status = 'clean' AND OLD.status NOT IN ('scanning', 'extracting') THEN
            RAISE EXCEPTION 'transición % -> clean no permitida sin veredicto del antivirus (adjunto %)', OLD.status, OLD.id;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER attachments_guard
    BEFORE INSERT OR UPDATE OF status ON mail.attachments
    FOR EACH ROW EXECUTE FUNCTION mail.attachments_guard();

-- Lease para que dos ejecuciones del orquestador no se pisen (los advisory locks no sirven:
-- el nodo Postgres de n8n usa un pool y la sesión no se mantiene entre nodos).
CREATE TABLE mail.batch_runs (
    name          text PRIMARY KEY,
    lease_until   timestamptz NOT NULL DEFAULT 'epoch',
    last_started  timestamptz,
    last_finished timestamptz,
    last_stats    jsonb
);

CREATE FUNCTION mail.try_lease(p_name text, p_minutes int)
RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    v_taken boolean;
BEGIN
    IF coalesce(p_name, '') = '' OR p_minutes IS NULL OR p_minutes NOT BETWEEN 1 AND 240 THEN
        RAISE EXCEPTION 'try_lease: nombre obligatorio y minutos entre 1 y 240';
    END IF;
    -- Con dos llamadas a la vez, la segunda espera el bloqueo de la fila y reevalúa el WHERE.
    WITH taken AS (
        INSERT INTO mail.batch_runs AS b (name, lease_until, last_started)
        VALUES (p_name, now() + make_interval(mins => p_minutes), now())
        ON CONFLICT (name) DO UPDATE
           SET lease_until = EXCLUDED.lease_until, last_started = now()
         WHERE b.lease_until < now()
        RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM taken) INTO v_taken;
    RETURN v_taken;
END;
$$;

-- 08 registra los adjuntos de un correo: p = {email_id, attachments: [{part_index, filename, declared_mime,
-- detected_mime, size_bytes, sha256, is_inline, content_id, width_px, height_px, storage_path, status, reason}]}.
-- Solo admite estados sin veredicto (pending, skipped, blocked, unscannable). Idempotente por (email_id, part_index).
CREATE FUNCTION mail.register_attachments(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_email_id bigint := (p->>'email_id')::bigint;
    v_inserted int;
    v_alerts   int;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.emails WHERE id = v_email_id) THEN
        RAISE EXCEPTION 'email_id % no existe', p->>'email_id';
    END IF;
    IF jsonb_typeof(p->'attachments') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'attachments') > 100 THEN
        RAISE EXCEPTION 'attachments debe ser una lista de como máximo 100 elementos';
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

    -- Igual que finish_attachment: nunca reenviar un correo con un adjunto bloqueado o no escaneable.
    IF v_alerts > 0 THEN
        UPDATE mail.actions
           SET status = 'error', attempts = 99, last_error = 'bloqueado por antivirus', updated_at = now()
         WHERE email_id = v_email_id AND action = 'forward' AND status IN ('pending', 'error');
    END IF;

    RETURN jsonb_build_object('email_id', v_email_id, 'inserted', v_inserted, 'alerts', v_alerts);
END;
$$;

-- Reserva trabajo: pending -> scanning (09) o clean -> extracting (10). Recupera los atascados > 30 min.
CREATE FUNCTION mail.claim_attachments(p_from text, p_to text, p_limit int DEFAULT 50)
RETURNS SETOF mail.attachments
LANGUAGE plpgsql AS $$
BEGIN
    IF (p_from, p_to) NOT IN (('pending', 'scanning'), ('clean', 'extracting')) THEN
        RAISE EXCEPTION 'transición % -> % no permitida', p_from, p_to;
    END IF;
    RETURN QUERY
    WITH picked AS (
        SELECT a.id
          FROM mail.attachments a
         WHERE a.status = p_from
            OR (a.status = p_to AND a.updated_at < now() - interval '30 minutes')
         ORDER BY a.id
         LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
         FOR UPDATE SKIP LOCKED
    )
    UPDATE mail.attachments a
       SET status = p_to, attempts = a.attempts + 1, updated_at = now()
      FROM picked
     WHERE a.id = picked.id
    RETURNING a.*;
END;
$$;

-- Cierra un paso. Solo permite transiciones válidas; un adjunto infectado nunca vuelve a "clean".
-- p = {id, status, reason?, av_engine?, av_signature?, extraction_method?, extracted_text?, pages?, error?}
CREATE FUNCTION mail.finish_attachment(p jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v     mail.attachments%ROWTYPE;
    v_new text := p->>'status';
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

    UPDATE mail.attachments SET
        status            = v_new,
        status_reason     = left(p->>'reason', 100),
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

-- ¿Se puede reenviar este correo? Todos sus adjuntos (también los inline) deben tener veredicto limpio y,
-- si el proveedor dice que trae adjuntos, tienen que estar registrados. Correo inexistente: false.
-- La usará mail.claim_actions (C6, tarea #51).
CREATE FUNCTION mail.attachments_safe(p_email_id bigint)
RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT coalesce((
        SELECT (NOT e.has_attachments OR EXISTS (SELECT 1 FROM mail.attachments a WHERE a.email_id = e.id))
           AND NOT EXISTS (SELECT 1 FROM mail.attachments a
                            WHERE a.email_id = e.id
                              AND a.status NOT IN ('clean', 'extracting', 'extracted', 'skipped'))
          FROM mail.emails e
         WHERE e.id = p_email_id), false);
$$;

-- Permisos: las funciones nuevas no se ejecutan por defecto (init.sql solo revocó las que ya existían).
REVOKE EXECUTE ON FUNCTION
    mail.attachments_guard(), mail.try_lease(text, int), mail.register_attachments(jsonb),
    mail.claim_attachments(text, text, int), mail.finish_attachment(jsonb), mail.attachments_safe(bigint)
    FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON mail.attachments, mail.batch_runs TO mail_app;
GRANT USAGE ON SEQUENCE mail.attachments_id_seq TO mail_app;
GRANT EXECUTE ON FUNCTION
    mail.try_lease(text, int), mail.register_attachments(jsonb), mail.claim_attachments(text, text, int),
    mail.finish_attachment(jsonb), mail.attachments_safe(bigint)
    TO mail_app;

-- El agente MCP ve metadatos, pero no la ruta en disco ni el texto extraído.
GRANT SELECT (id, email_id, filename, detected_mime, size_bytes, is_inline, status, status_reason,
              av_signature, pages, extraction_method, created_at) ON mail.attachments TO mail_reader;
