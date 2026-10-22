-- 045: que no se pierda nada por un fallo transitorio (#866, petición del usuario del 22-oct, 06:30). La aplica
-- scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
-- Necesita la 044 (#861): parte de su mail.history_failed, con la hora del error en last_error_at.
--
--   * mail.error_transitorio(texto): red, 401/408/429/5xx, cuota, timeouts, conexión cortada, servicio no disponible y
--     credencial caducada. mail.espera_reintento(n): 2, 5, 15 y 60 min y después 6 h.
--   * Histórico: un id ya no pasa nunca a «omitido». Cada vez que vuelve a pendiente espera según sus intentos
--     (history_import_ids.retry_after) y la cuenta no termina mientras le queden ids. Solo pasa a «borrado» (lo
--     permanente, como un 404) si tras 3 intentos no aparece en el barrido completo del buzón (035) empezado después
--     de pedirlo y no sospechoso. Los «omitido» que hubiera vuelven a pendiente y su cuenta deja de estar terminada.
--   * Reconciliación del correo nuevo: con el histórico terminado, cada 6 h vuelve a listar con after: (la reconciliación
--     anterior, o el inicio del histórico, menos 1 día) y pide solo los ids que no estén en la base. Cubre lo que el
--     disparador de Gmail se salta si n8n cae a mitad de lote o llegan más de 25 correos entre dos lecturas. Solo con
--     las reglas activas y la cuenta activa, como el histórico.
--   * Acciones: claim_actions sigue reintentando mark_read, archive y add_labels de reglas (las de etiquetas de mailhub
--     las regenera el plan por estado) con error transitorio después del tercer intento, con espera creciente; attempts
--     no pasa de 98 (99 sigue siendo «cancelada»). forward, borradores y filtros no se repiten solos (podrían
--     duplicarse): quedan en error y en el invariante acciones_no_repetibles_en_error.
--   * Adjuntos: mail.reintentar_adjuntos devuelve a pending (como la 039) los error por causa transitoria o interna
--     (escaneo_fallido, sin_binario, extraccion_fallida, ocr_fallido, vision_fallida) que conservan el binario, con
--     espera creciente y 5 reintentos como mucho (mail.attachment_retries); integridad, unscannable, blocked e infected
--     siguen siendo finales. La llama mail.try_lease al tomar el lease de 13 (orquestador_lotes), sin tocar workflows.
--   * obs.copias: registro de la copia diaria (scripts\copia-diaria.ps1, como superusuario); sin direcciones ni rutas.
--   * obs.invariantes(): las filas nuevas de sql/invariantes.sql (acciones_reintentos_altos,
--     acciones_no_repetibles_en_error, adjuntos_error_reintentos_agotados, historico_ids_muchos_intentos,
--     historico_reconciliacion_h, etiquetas_fallidas_sin_aplicar_25h, copia_ultima_buena_h y copia_ultima_fallida).
-- Sin deshacer: volver a dar por perdidos ids, acciones o adjuntos no recupera nada; para volver atrás, la copia previa.

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '044-hora-error-historico') THEN
        RAISE EXCEPTION '045 necesita la 044-hora-error-historico aplicada antes (su history_failed sustituiria a la de 045)';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION mail.error_transitorio(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') ~* ('(^HTTP (401|408|429|5[0-9][0-9])\M|status code (401|408|429|5[0-9][0-9])\M'
                                     '|rate ?limit|quota|backenderror|too many requests|time ?out|timed out|etimedout'
                                     '|econnreset|econnrefused|econnaborted|eai_again|enotfound|epipe|socket hang up'
                                     '|closed unexpectedly|connection (closed|terminated|reset|refused)|network|unavailable'
                                     '|temporar|no disponible|no responde|needs to be reconnected|invalid_grant|unauthori[sz]ed'
                                     '|token (expired|has been expired|revoked))')
       AND coalesce(p_error, '') !~* '(^HTTP 404|borrado en Gmail|bloquead|desactivad|invalid label)';
$$;

CREATE OR REPLACE FUNCTION mail.espera_reintento(p_intentos int) RETURNS interval
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN coalesce(p_intentos, 0) <= 1 THEN interval '2 minutes'
                WHEN p_intentos = 2 THEN interval '5 minutes'
                WHEN p_intentos = 3 THEN interval '15 minutes'
                WHEN p_intentos = 4 THEN interval '60 minutes'
                ELSE interval '6 hours' END;
$$;

-- Acciones que se pueden repetir sin efecto doble y que nadie más vuelve a encolar.
CREATE OR REPLACE FUNCTION mail.accion_reintentable(p_rule text, p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_action IN ('mark_read', 'archive', 'add_labels') AND NOT mail.is_label_action(p_rule, p_action), false);
$$;

-- Histórico ---------------------------------------------------------------------------------------------------------
ALTER TABLE mail.history_import_ids ADD COLUMN IF NOT EXISTS retry_after timestamptz;
ALTER TABLE mail.history_import_ids DROP CONSTRAINT IF EXISTS history_import_ids_state_check;
ALTER TABLE mail.history_import_ids ADD CONSTRAINT history_import_ids_state_check
    CHECK (state IN ('pendiente', 'pedido', 'importado', 'omitido', 'borrado'));
ALTER TABLE mail.history_import ADD COLUMN IF NOT EXISTS reconciled_at timestamptz;
ALTER TABLE mail.history_import ADD COLUMN IF NOT EXISTS reconcile_from timestamptz;

SELECT count(*) AS omitidos_antes FROM mail.history_import_ids WHERE state = 'omitido' \gset
UPDATE mail.history_import_ids SET state = 'pendiente', retry_after = NULL, updated_at = now() WHERE state = 'omitido';
UPDATE mail.history_import h
   SET state = 'importando', finished_at = NULL, updated_at = now()
 WHERE h.state = 'terminado'
   AND EXISTS (SELECT 1 FROM mail.history_import_ids i
                WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pendiente');
SELECT count(*) AS omitidos_despues FROM mail.history_import_ids WHERE state = 'omitido' \gset
\echo 045: ids omitidos devueltos a pendiente: :omitidos_antes -> :omitidos_despues

-- La de 029 sin «omitido»: espera por id, reconciliación cada 6 h con el histórico terminado.
-- p: {provider, account, lote (1-20, 20), reserva (0-200, 40), acciones_por_correo (1-10, 3), q, por_pagina (1-500, 500)}.
CREATE OR REPLACE FUNCTION mail.history_step(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_provider text := coalesce(nullif(p->>'provider', ''), 'gmail');
    v_account  text := lower(btrim(coalesce(p->>'account', '')));
    v_lote     int := CASE WHEN p->>'lote' ~ '^[0-9]{1,3}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 20 END;
    v_reserva  int := CASE WHEN p->>'reserva' ~ '^[0-9]{1,3}$' THEN least((p->>'reserva')::int, 200) ELSE 40 END;
    v_por      int := CASE WHEN p->>'acciones_por_correo' ~ '^[0-9]{1,2}$'
                           THEN least(greatest((p->>'acciones_por_correo')::int, 1), 10) ELSE 3 END;
    v_pagina   int := CASE WHEN p->>'por_pagina' ~ '^[0-9]{1,3}$' THEN least(greatest((p->>'por_pagina')::int, 1), 500) ELSE 500 END;
    v_q        text := coalesce(nullif(p->>'q', ''), '-in:sent -in:chats -in:drafts');
    v_h        mail.history_import%ROWTYPE;
    v_espera   text;
    v_n        int;
    v_listos   int;
    v_ids      text[];
BEGIN
    IF v_account !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
        RAISE EXCEPTION 'history_step: cuenta no valida';
    END IF;
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    INSERT INTO mail.history_import (provider, account) VALUES (v_provider, v_account) ON CONFLICT DO NOTHING;
    SELECT * INTO v_h FROM mail.history_import WHERE provider = v_provider AND account = v_account FOR UPDATE;

    IF v_h.state = 'terminado' AND coalesce(v_h.reconciled_at, v_h.finished_at, v_h.started_at) < now() - interval '6 hours'
       AND mail.rules_mode() = 'activo'
       AND NOT EXISTS (SELECT 1 FROM mail.accounts a WHERE a.provider = v_provider AND a.address = v_account AND NOT a.enabled) THEN
        UPDATE mail.history_import
           SET state = 'listando', page_token = NULL, reconcile_from = now(), finished_at = NULL, updated_at = now()
         WHERE provider = v_provider AND account = v_account
        RETURNING * INTO v_h;
    END IF;
    IF v_h.state = 'terminado' THEN
        RETURN jsonb_build_object('accion', 'terminado');
    END IF;
    IF v_h.reconcile_from IS NOT NULL THEN
        v_q := 'after:' || floor(extract(epoch FROM coalesce(v_h.reconciled_at, v_h.started_at) - interval '1 day'))::bigint || ' ' || v_q;
    END IF;

    -- Conciliar: lo que ya está en la bandeja (por el trigger o por un lote anterior) no se vuelve a pedir.
    UPDATE mail.history_import_ids i SET state = 'importado', retry_after = NULL, updated_at = now()
     WHERE i.provider = v_provider AND i.account = v_account AND i.state NOT IN ('importado', 'borrado')
       AND EXISTS (SELECT 1 FROM mail.emails e
                    WHERE e.provider = i.provider AND e.account = i.account AND e.message_id = i.message_id);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n > 0 THEN
        UPDATE mail.history_import SET errors_in_row = 0, retry_after = NULL
         WHERE provider = v_provider AND account = v_account;
    END IF;
    UPDATE mail.history_import_ids
       SET state = 'pendiente', retry_after = now() + mail.espera_reintento(tries), updated_at = now()
     WHERE provider = v_provider AND account = v_account AND state = 'pedido'
       AND requested_at < now() - interval '15 minutes';

    IF mail.rules_mode() <> 'activo' THEN
        v_espera := 'reglas_' || mail.rules_mode();
    ELSIF EXISTS (SELECT 1 FROM mail.accounts a WHERE a.provider = v_provider AND a.address = v_account AND NOT a.enabled) THEN
        v_espera := 'cuenta_desactivada';
    ELSIF (SELECT retry_after FROM mail.history_import WHERE provider = v_provider AND account = v_account) > now() THEN
        v_espera := 'reintento';
    ELSIF EXISTS (SELECT 1 FROM mail.history_import_ids
                   WHERE provider = v_provider AND account = v_account AND state = 'pedido') THEN
        v_espera := 'lote_en_curso';
    ELSE
        v_n := mail.rule_actions_24h(v_provider, v_account);
        IF v_n + 2 * v_lote * v_por + v_reserva > 300 THEN
            v_espera := 'tope_24h';
        END IF;
    END IF;
    IF v_espera IS NOT NULL THEN
        UPDATE mail.history_import SET last_wait = v_espera, last_step_at = now(), updated_at = now()
         WHERE provider = v_provider AND account = v_account;
        RETURN jsonb_build_object('accion', 'esperar', 'motivo', v_espera);
    END IF;

    SELECT count(*), count(*) FILTER (WHERE retry_after IS NULL OR retry_after <= now()) INTO v_n, v_listos
      FROM mail.history_import_ids
     WHERE provider = v_provider AND account = v_account AND state = 'pendiente';
    IF v_listos < v_lote AND v_h.state = 'listando' THEN
        UPDATE mail.history_import SET last_wait = NULL, last_step_at = now(), updated_at = now()
         WHERE provider = v_provider AND account = v_account;
        RETURN jsonb_build_object('accion', 'listar', 'page_token', v_h.page_token, 'por_pagina', v_pagina, 'q', v_q);
    END IF;
    IF v_n = 0 THEN
        UPDATE mail.history_import
           SET state = 'terminado', page_token = NULL, finished_at = now(), last_wait = NULL, last_step_at = now(),
               reconciled_at = coalesce(reconcile_from, reconciled_at), reconcile_from = NULL, updated_at = now()
         WHERE provider = v_provider AND account = v_account;
        RETURN jsonb_build_object('accion', 'terminado', 'recien', true);
    END IF;
    IF v_listos = 0 THEN
        UPDATE mail.history_import SET last_wait = 'reintento_ids', last_step_at = now(), updated_at = now()
         WHERE provider = v_provider AND account = v_account;
        RETURN jsonb_build_object('accion', 'esperar', 'motivo', 'reintento_ids');
    END IF;

    WITH c AS (
        SELECT message_id FROM mail.history_import_ids
         WHERE provider = v_provider AND account = v_account AND state = 'pendiente'
           AND (retry_after IS NULL OR retry_after <= now())
         ORDER BY seq LIMIT v_lote FOR UPDATE
    ), u AS (
        UPDATE mail.history_import_ids i
           SET state = 'pedido', tries = i.tries + 1, requested_at = now(), retry_after = NULL, updated_at = now()
          FROM c WHERE i.provider = v_provider AND i.account = v_account AND i.message_id = c.message_id
        RETURNING i.message_id, i.seq
    )
    SELECT array_agg(message_id ORDER BY seq) INTO v_ids FROM u;
    UPDATE mail.history_import SET last_wait = NULL, last_step_at = now(), updated_at = now()
     WHERE provider = v_provider AND account = v_account;
    RETURN jsonb_build_object('accion', 'obtener', 'ids', to_jsonb(v_ids));
END;
$$;

-- La de 044 sin «omitido»: lo pedido que no llegó vuelve a pendiente con la espera de sus intentos.
CREATE OR REPLACE FUNCTION mail.history_failed(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_provider text := coalesce(nullif(p->>'provider', ''), 'gmail');
    v_account  text := lower(btrim(coalesce(p->>'account', '')));
    v_error    text := left(regexp_replace(regexp_replace(coalesce(p->>'error', 'sin mensaje'),
                                                          '[^[:space:]@<>"'']+@[^[:space:]@<>"'']+', '<direccion>', 'g'),
                                           '[[:space:]]+', ' ', 'g'), 200);
    v_n        int;
    v_ids      int;
BEGIN
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    UPDATE mail.history_import
       SET errors_in_row = errors_in_row + 1,
           retry_after = now() + make_interval(mins => least(60, (2 ^ least(errors_in_row + 1, 6))::int)),
           last_error = v_error,
           last_error_at = now(),
           updated_at = now()
     WHERE provider = v_provider AND account = v_account
    RETURNING errors_in_row INTO v_n;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'history_failed: no hay importacion de esa cuenta';
    END IF;
    UPDATE mail.history_import_ids i
       SET state = 'pendiente', retry_after = now() + mail.espera_reintento(i.tries), updated_at = now()
     WHERE i.provider = v_provider AND i.account = v_account AND i.state = 'pedido'
       AND NOT EXISTS (SELECT 1 FROM mail.emails e
                        WHERE e.provider = i.provider AND e.account = i.account AND e.message_id = i.message_id);
    GET DIAGNOSTICS v_ids = ROW_COUNT;
    RETURN jsonb_build_object('errores_seguidos', v_n, 'devueltos', v_ids);
END;
$$;

-- La de 035 y además: un id del histórico pedido 3 veces o más antes de empezar el barrido que no sale en él ya no está en
-- Gmail (como un 404): queda «borrado». Si el barrido es sospechoso no se marca nada.
CREATE OR REPLACE FUNCTION mail.gmail_sweep_finish(p_account text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_s     mail.gmail_sweeps%ROWTYPE;
    v_total int;
    v_n     int;
BEGIN
    SELECT * INTO v_s FROM mail.gmail_sweeps WHERE provider = 'gmail' AND account = p_account FOR UPDATE;
    SELECT count(*) INTO v_total FROM mail.emails e
     WHERE e.provider = 'gmail' AND e.account = p_account AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id);
    SELECT count(*) INTO v_n FROM mail.emails e
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.ingested_at < v_s.started_at
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id)
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_sweep_ids i WHERE i.provider = 'gmail' AND i.account = p_account AND i.message_id = e.message_id);
    IF v_total > 20 AND v_n * 10 > v_total * 6 THEN
        UPDATE mail.gmail_sweeps SET state = 'sospechoso', finished_at = now(), marked = 0, page_token = NULL, updated_at = now()
         WHERE provider = 'gmail' AND account = p_account;
        DELETE FROM mail.gmail_sweep_ids WHERE provider = 'gmail' AND account = p_account;
        RETURN 0;
    END IF;
    INSERT INTO mail.gmail_deleted (email_id, origen)
    SELECT e.id, 'barrido' FROM mail.emails e
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.ingested_at < v_s.started_at
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_sweep_ids i WHERE i.provider = 'gmail' AND i.account = p_account AND i.message_id = e.message_id)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    UPDATE mail.actions a SET status = 'error', attempts = 99, last_error = 'borrado en Gmail: cancelada', updated_at = now()
      FROM mail.gmail_deleted d
     WHERE d.email_id = a.email_id AND a.provider = 'gmail' AND a.account = p_account
       AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 99));
    UPDATE mail.history_import_ids i SET state = 'borrado', retry_after = NULL, updated_at = now()
     WHERE i.provider = 'gmail' AND i.account = p_account AND i.state = 'pendiente' AND i.tries >= 3
       AND i.requested_at < v_s.started_at
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_sweep_ids s WHERE s.provider = 'gmail' AND s.account = p_account AND s.message_id = i.message_id)
       AND NOT EXISTS (SELECT 1 FROM mail.emails e WHERE e.provider = i.provider AND e.account = i.account AND e.message_id = i.message_id);
    UPDATE mail.gmail_sweeps SET state = 'terminado', finished_at = now(), marked = v_n, page_token = NULL, updated_at = now()
     WHERE provider = 'gmail' AND account = p_account;
    DELETE FROM mail.gmail_sweep_ids WHERE provider = 'gmail' AND account = p_account;
    RETURN v_n;
END;
$$;

-- Acciones ----------------------------------------------------------------------------------------------------------
-- La de 035 con espera creciente: los dos primeros reintentos a los 2 y 5 min y, si la acción se puede repetir sin
-- efecto doble y el error es transitorio, después cada 15 min, 60 min y 6 h sin límite (attempts como mucho 98).
CREATE OR REPLACE FUNCTION mail.claim_actions(p_limit int DEFAULT 20, p_account text DEFAULT NULL)
RETURNS TABLE (id bigint, provider text, account text, action text, payload jsonb, email jsonb)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
    v_forwards boolean := coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false);
    v_strict   boolean := coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'attachments_pipeline'), false);
    v_timeout  int := coalesce((SELECT s.value::int FROM mail.settings s WHERE s.key = 'attachments_pipeline_timeout_min'), 60);
    v_account  text := nullif(lower(btrim(coalesce(p_account, ''))), '');
BEGIN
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
                OR (a.status = 'error' AND a.attempts < 3 AND a.updated_at < now() - mail.espera_reintento(a.attempts))
                OR (a.status = 'error' AND a.attempts BETWEEN 3 AND 98 AND mail.accion_reintentable(a.rule, a.action)
                    AND mail.error_transitorio(a.last_error) AND a.updated_at < now() - mail.espera_reintento(a.attempts))
                OR (a.status = 'running' AND a.updated_at < now() - interval '15 minutes'))
           AND (v_account IS NULL OR a.account = v_account)
           AND (a.email_id IS NULL OR NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = a.email_id))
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
           SET status = 'running', attempts = least(a.attempts + 1, 98), updated_at = now()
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

-- Adjuntos ----------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mail.attachment_retries (
    attachment_id   bigint PRIMARY KEY REFERENCES mail.attachments (id) ON DELETE CASCADE,
    requeues        int NOT NULL DEFAULT 0 CHECK (requeues >= 0),
    last_requeue_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION mail.adjunto_error_reintentable(p_reason text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_reason IN ('escaneo_fallido', 'sin_binario', 'extraccion_fallida', 'ocr_fallido', 'vision_fallida'), false);
$$;

-- Devuelve a pending (para escanear y extraer otra vez) como mucho p_limit adjuntos en error reintentable que conservan
-- el binario y ya cumplieron su espera (15 min, 60 min y luego 6 h tras cada vuelta), 5 vueltas como mucho. Como la
-- 039: attempts a 0 y, en las imágenes inline, el motivo de filtro de 08 (tracking_pixel e icon). No toca el veredicto.
CREATE OR REPLACE FUNCTION mail.reintentar_adjuntos(p_limit int DEFAULT 50) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    WITH c AS (
        SELECT a.id
          FROM mail.attachments a
          LEFT JOIN mail.attachment_retries r ON r.attachment_id = a.id
         WHERE a.status = 'error' AND mail.adjunto_error_reintentable(a.status_reason) AND a.storage_path IS NOT NULL
           AND coalesce(r.requeues, 0) < 5
           AND a.updated_at < now() - mail.espera_reintento(coalesce(r.requeues, 0) + 3)
         ORDER BY a.id
         LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
         FOR UPDATE OF a SKIP LOCKED
    ), u AS (
        UPDATE mail.attachments a
           SET status        = 'pending',
               status_reason = CASE
                   WHEN NOT a.is_inline OR coalesce(a.detected_mime, '') NOT LIKE 'image/%' THEN NULL
                   WHEN a.size_bytes < 2048 OR (a.width_px <= 2 AND a.height_px <= 2) THEN 'tracking_pixel'
                   WHEN a.width_px IS NOT NULL AND a.height_px IS NOT NULL
                        AND (greatest(a.width_px, a.height_px) < 64
                             OR (a.width_px <= 200 AND a.height_px <= 200 AND a.size_bytes < 20480)) THEN 'icon'
               END,
               attempts      = 0,
               updated_at    = now()
          FROM c
         WHERE a.id = c.id
        RETURNING a.id
    ), r AS (
        INSERT INTO mail.attachment_retries AS t (attachment_id, requeues, last_requeue_at)
        SELECT u.id, 1, now() FROM u
        ON CONFLICT (attachment_id) DO UPDATE SET requeues = t.requeues + 1, last_requeue_at = now()
        RETURNING 1
    )
    SELECT count(*) INTO v_n FROM r;
    RETURN v_n;
END;
$$;

-- La de 001 y, al tomar el lease de 13, la vuelta de los adjuntos en error reintentable. Un fallo ahí no impide el lote.
CREATE OR REPLACE FUNCTION mail.try_lease(p_name text, p_minutes int)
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
    IF v_taken AND p_name = 'orquestador_lotes' THEN
        BEGIN
            PERFORM mail.reintentar_adjuntos(50);
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'reintentar_adjuntos: %', left(SQLERRM, 200);
        END;
    END IF;
    RETURN v_taken;
END;
$$;

-- Copias de seguridad -----------------------------------------------------------------------------------------------
-- Una fila por ejecución de scripts\copia-diaria.ps1 (la escribe el superusuario del contenedor). Solo el nombre del
-- archivo, nunca la ruta; el error es técnico y corto. Se conservan las 400 últimas.
CREATE TABLE IF NOT EXISTS obs.copias (
    id         bigserial PRIMARY KEY,
    hecha_en   timestamptz NOT NULL DEFAULT now(),
    ok         boolean NOT NULL,
    archivo    text CHECK (archivo ~ '^[A-Za-z0-9._-]{1,200}$'),
    bytes      bigint CHECK (bytes >= 0),
    sha256     text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    adjuntos_bytes bigint CHECK (adjuntos_bytes >= 0),
    duracion_s int CHECK (duracion_s >= 0),
    error      text CHECK (length(error) <= 300)
);
REVOKE ALL ON obs.copias FROM PUBLIC;
REVOKE ALL ON SEQUENCE obs.copias_id_seq FROM PUBLIC;

-- Invariantes ---------------------------------------------------------------------------------------------------------
-- Copia de sql/invariantes.sql (mismas filas, umbrales y estados). Sin la fila sesion_escribible: la función es STABLE
-- y el rol de Grafana es de solo lectura.
CREATE OR REPLACE FUNCTION obs.invariantes()
RETURNS TABLE (area text, nombre text, severidad text, valor bigint, umbral text, estado text, tendencia boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
    RETURN QUERY
    WITH cfg AS (
        SELECT coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false) AS reenvios_on,
               'qwen3-embedding:0.6b'::text AS modelo
    ), cuenta AS (
        SELECT a.id, a.provider, a.address, a.kind, a.enabled FROM mail.accounts a
    ), activa AS (
        SELECT * FROM cuenta WHERE enabled
    ), r (orden, area, nombre, valor, aviso, fallo, tendencia) AS (
        SELECT 10, 'reservas', 'acciones_reserva_doble', count(*), NULL::bigint, 1::bigint, 0
          FROM (SELECT 1 FROM mail.actions a
                 WHERE a.status = 'running' AND a.email_id IS NOT NULL AND a.updated_at > now() - interval '15 minutes'
                 GROUP BY a.account, a.email_id, a.action, a.rule HAVING count(*) > 1) t
        UNION ALL
        SELECT 11, 'reservas', 'ia_reserva_doble_16_y_17', count(*), NULL, 1, 0
          FROM mail.interest_results i
          JOIN mail.taxonomy_results t ON t.email_id = i.email_id
         WHERE i.status = 'en_curso' AND t.status = 'en_curso'
           AND i.updated_at > now() - interval '15 minutes' AND t.updated_at > now() - interval '15 minutes'
        UNION ALL
        SELECT 12, 'reservas', 'ia_reserva_doble_mismo_tramo', count(*), NULL, 1, 0
          FROM (SELECT 1 FROM mail.interest_results x WHERE x.status = 'en_curso' AND x.updated_at > now() - interval '15 minutes'
                 GROUP BY x.email_id HAVING count(*) > 1
                UNION ALL
                SELECT 1 FROM mail.taxonomy_results x WHERE x.status = 'en_curso' AND x.updated_at > now() - interval '15 minutes'
                 GROUP BY x.email_id HAVING count(*) > 1
                UNION ALL
                SELECT 1 FROM mail.study_extractions x WHERE x.status = 'en_curso' AND x.updated_at > now() - interval '15 minutes'
                 GROUP BY x.email_id HAVING count(*) > 1) t
        UNION ALL
        SELECT 13, 'reservas', 'leases_16_y_17_a_la_vez', count(*), NULL, 2, 0
          FROM mail.batch_runs b WHERE b.name IN ('interesantes', 'taxonomia') AND b.lease_until > now()
        UNION ALL
        SELECT 14, 'reservas', 'lease_vigente_excesivo', count(*), NULL, 1, 0
          FROM mail.batch_runs b WHERE b.lease_until > now() + interval '241 minutes'
        UNION ALL
        SELECT 20, 'caducadas', 'lotes_sin_terminar', count(*), 1, NULL, 0
          FROM mail.batch_runs b
         WHERE b.lease_until < now() AND b.last_started IS NOT NULL
           AND (b.last_finished IS NULL OR b.last_finished < b.last_started)
        UNION ALL
        SELECT 21, 'caducadas', 'acciones_running_15min', count(*), NULL, 1, 0
          FROM mail.actions a WHERE a.status = 'running' AND a.updated_at < now() - interval '15 minutes'
        UNION ALL
        SELECT 22, 'caducadas', 'adjuntos_reserva_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - x.updated_at)) / 60), 0))::bigint,
               31, 120, 0
          FROM mail.attachments x WHERE x.status IN ('scanning', 'extracting')
        UNION ALL
        SELECT 23, 'caducadas', 'ia_reserva_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - x.u)) / 60), 0))::bigint, 30, 120, 0
          FROM (SELECT updated_at AS u FROM mail.interest_results WHERE status = 'en_curso'
                UNION ALL SELECT updated_at FROM mail.taxonomy_results WHERE status = 'en_curso'
                UNION ALL SELECT updated_at FROM mail.study_extractions WHERE status = 'en_curso') x
        UNION ALL
        SELECT 24, 'caducadas', 'historico_pedido_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - i.requested_at)) / 60), 0))::bigint,
               30, 120, 0
          FROM mail.history_import_ids i WHERE i.state = 'pedido'
        UNION ALL
        SELECT 30, 'acciones', 'reenvios_hechos', count(*), 1, CASE WHEN (SELECT reenvios_on FROM cfg) THEN NULL ELSE 1 END, 0
          FROM mail.actions a WHERE a.action = 'forward' AND a.status = 'done'
        UNION ALL
        SELECT 31, 'acciones', 'reenvios_sin_veredicto_limpio', count(*), NULL, 1, 0
          FROM mail.actions a
         WHERE a.action = 'forward' AND a.status IN ('running', 'done')
           AND (mail.attachments_incomplete(a.email_id)
                OR EXISTS (SELECT 1 FROM mail.attachments x
                            WHERE x.email_id = a.email_id AND NOT mail.attachment_forwardable(x.status, x.av_scanned_at)))
        UNION ALL
        SELECT 32, 'acciones', 'reenvios_m365', count(*), NULL, 1, 0
          FROM mail.actions a JOIN cuenta c ON c.provider = a.provider AND c.address = a.account AND c.kind = 'm365'
         WHERE a.action = 'forward' AND a.status IN ('pending', 'running', 'done')
        UNION ALL
        SELECT 33, 'acciones', 'acciones_pendientes_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - a.created_at)) / 60), 0))::bigint,
               30, 360, 0
          FROM mail.actions a JOIN activa c ON c.provider = a.provider AND c.address = a.account
         WHERE a.status = 'pending'
        UNION ALL
        SELECT 34, 'acciones', 'acciones_error_reintentables_30min', count(*), 1, NULL, 0
          FROM mail.actions a JOIN activa c ON c.provider = a.provider AND c.address = a.account
         WHERE a.status = 'error' AND a.attempts < 3 AND a.updated_at < now() - interval '30 minutes'
        UNION ALL
        SELECT 35, 'acciones', 'borrados_gmail_con_acciones_vivas', count(*), NULL, 1, 0
          FROM mail.actions a JOIN mail.gmail_deleted d ON d.email_id = a.email_id
         WHERE d.detected_at < now() - interval '10 minutes'
           AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3))
        UNION ALL
        SELECT 36, 'acciones', 'acciones_reintentos_altos', count(*), 1, NULL, 0
          FROM mail.actions a JOIN activa c ON c.provider = a.provider AND c.address = a.account
         WHERE a.status = 'error' AND a.attempts BETWEEN 6 AND 98 AND mail.accion_reintentable(a.rule, a.action)
           AND mail.error_transitorio(a.last_error)
        UNION ALL
        SELECT 37, 'acciones', 'acciones_no_repetibles_en_error', count(*), 1, NULL, 0
          FROM mail.actions a
         WHERE a.status = 'error' AND a.attempts BETWEEN 3 AND 98 AND a.action IN ('forward', 'draft_reply', 'draft_new', 'create_filter')
           AND mail.error_transitorio(a.last_error)
        UNION ALL
        SELECT 40, 'topes', 'etiquetas_24h #' || c.id, count(a.id), mail.gmail_labels_daily_cap(c.address)::bigint,
               mail.gmail_labels_daily_cap(c.address)::bigint + 1, 0
          FROM activa c
          LEFT JOIN mail.actions a ON a.provider = c.provider AND a.account = c.address AND a.source = 'rule'
               AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action)
               AND NOT mail.action_gone(a.last_error)
         WHERE c.provider = 'gmail' GROUP BY c.id, c.address
        UNION ALL
        SELECT 41, 'topes', 'freno_24h #' || c.id, mail.rule_actions_24h(c.provider, c.address)::bigint, 270, 301, 0
          FROM activa c
        UNION ALL
        SELECT 50, 'antivirus', 'antivirus_caido_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - s.down_since)) / 60), 0))::bigint, 1, 60, 0
          FROM mail.av_service s
        UNION ALL
        SELECT 51, 'antivirus', 'adjuntos_limpios_sin_antivirus', count(*), NULL, 1, 0
          FROM mail.attachments x WHERE x.status IN ('clean', 'extracting', 'extracted') AND x.av_scanned_at IS NULL
        UNION ALL
        SELECT 52, 'antivirus', 'adjuntos_pendientes_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - x.created_at)) / 60), 0))::bigint,
               31, 240, 0
          FROM mail.attachments x WHERE x.status = 'pending'
        UNION ALL
        SELECT 53, 'antivirus', 'adjuntos_en_error', count(*), 1, NULL, 0
          FROM mail.attachments x WHERE x.status = 'error'
        UNION ALL
        SELECT 54, 'antivirus', 'correos_adjuntos_sin_registrar_30min', count(*), 1, NULL, 0
          FROM mail.emails e
         WHERE e.has_attachments AND e.ingested_at < now() - interval '30 minutes' AND mail.attachments_incomplete(e.id)
        UNION ALL
        SELECT 55, 'antivirus', 'trozos_de_adjuntos_no_extraidos', count(*), NULL, 1, 0
          FROM mail.chunks k JOIN mail.attachments x ON x.id = k.attachment_id
         WHERE k.source = 'attachment' AND x.status <> 'extracted'
        UNION ALL
        SELECT 56, 'antivirus', 'adjuntos_error_reintentos_agotados', count(*), 1, NULL, 0
          FROM mail.attachments x LEFT JOIN mail.attachment_retries r ON r.attachment_id = x.id
         WHERE x.status = 'error' AND mail.adjunto_error_reintentable(x.status_reason)
           AND (coalesce(r.requeues, 0) >= 5 OR x.storage_path IS NULL)
        UNION ALL
        SELECT 60, 'datos', 'correos_duplicados', count(*), NULL, 1, 0
          FROM (SELECT 1 FROM mail.emails e GROUP BY e.provider, e.account, e.message_id HAVING count(*) > 1) t
        UNION ALL
        SELECT 61, 'datos', 'extracciones_huerfanas', count(*), NULL, 1, 0
          FROM mail.extractions x WHERE NOT EXISTS (SELECT 1 FROM mail.emails e WHERE e.id = x.email_id)
        UNION ALL
        SELECT 62, 'datos', 'adjuntos_extraidos_sin_metodo', count(*), 1, NULL, 0
          FROM mail.attachments x WHERE x.status = 'extracted' AND x.extraction_method IS NULL
        UNION ALL
        SELECT 63, 'datos', 'trozos_huerfanos', count(*), NULL, 1, 0
          FROM mail.chunks k
         WHERE NOT EXISTS (SELECT 1 FROM mail.emails e WHERE e.id = k.email_id)
            OR (k.source = 'attachment' AND (k.attachment_id IS NULL
                                             OR NOT EXISTS (SELECT 1 FROM mail.attachments x WHERE x.id = k.attachment_id)))
            OR (k.source <> 'attachment' AND k.attachment_id IS NOT NULL)
        UNION ALL
        SELECT 64, 'datos', 'trozos_sin_vector', count(*), 1, NULL, 0
          FROM mail.chunks k WHERE k.embedding IS NULL
        UNION ALL
        SELECT 65, 'datos', 'correos_sin_trozos_6h', count(*), 1, NULL, 0
          FROM mail.embedding_pending((SELECT modelo FROM cfg)) p JOIN mail.emails e ON e.id = p.email_id
         WHERE p.source = 'body' AND e.ingested_at < now() - interval '6 hours'
        UNION ALL
        SELECT 66, 'datos', 'embeddings_pendientes', count(*), NULL, NULL, 1
          FROM mail.embedding_pending((SELECT modelo FROM cfg))
        UNION ALL
        SELECT 70, 'historico', 'historico_errores_seguidos #' || coalesce(c.id::text, '?'), h.errors_in_row::bigint, 3, 10, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 71, 'historico', 'historico_reintento_lejano_min #' || coalesce(c.id::text, '?'),
               greatest(0, ceil(extract(epoch FROM coalesce(h.retry_after, now()) - now()) / 60))::bigint, 30, 61, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 72, 'historico', 'historico_omitidos #' || coalesce(c.id::text, '?'),
               (SELECT count(*) FROM mail.history_import_ids i
                 WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'omitido'), 1, NULL, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 73, 'historico', 'historico_parado_min #' || coalesce(c.id::text, '?'),
               CASE WHEN h.state = 'terminado' THEN 0
                    ELSE greatest(0, floor(extract(epoch FROM now() - coalesce(h.last_step_at, h.updated_at)) / 60)) END::bigint, 10, 60, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 74, 'historico', 'historico_terminado_con_pendientes #' || coalesce(c.id::text, '?'),
               CASE WHEN h.state <> 'terminado' THEN 0
                    ELSE (SELECT count(*) FROM mail.history_import_ids i
                           WHERE i.provider = h.provider AND i.account = h.account AND i.state IN ('pendiente', 'pedido')) END,
               1, NULL, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 75, 'historico', 'historico_pendientes #' || coalesce(c.id::text, '?'),
               (SELECT count(*) FROM mail.history_import_ids i
                 WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pendiente'), NULL, NULL, 1
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 76, 'historico', 'historico_ids_muchos_intentos #' || coalesce(c.id::text, '?'),
               (SELECT count(*) FROM mail.history_import_ids i
                 WHERE i.provider = h.provider AND i.account = h.account AND i.state IN ('pendiente', 'pedido') AND i.tries >= 6),
               1, NULL, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 77, 'historico', 'historico_reconciliacion_h #' || c.id,
               CASE WHEN h.state <> 'terminado' THEN 0
                    ELSE greatest(0, floor(extract(epoch FROM now() - coalesce(h.reconciled_at, h.finished_at, h.started_at)) / 3600)) END::bigint,
               13, NULL, 0
          FROM mail.history_import h JOIN activa c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 80, 'etiquetas', 'reglas_no_activas', (mail.rules_mode() <> 'activo')::int::bigint, 1, NULL, 0
        UNION ALL
        SELECT 81, 'etiquetas', 'etiquetas_por_encolar #' || c.id, (SELECT count(*) FROM mail.gmail_labels_missing(c.address)), NULL, NULL, 1
          FROM activa c WHERE c.provider = 'gmail'
        UNION ALL
        SELECT 82, 'etiquetas', 'etiquetas_fallidas_sin_aplicar_25h', count(DISTINCT a.email_id), 1, NULL, 0
          FROM mail.actions a
         WHERE a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.status = 'error' AND a.attempts BETWEEN 3 AND 98
           AND a.updated_at < now() - interval '25 hours'
           AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = a.email_id)
           AND NOT EXISTS (SELECT 1 FROM mail.actions b
                            WHERE b.email_id = a.email_id AND b.action = 'add_labels' AND b.rule = 'mailhub-etiquetas'
                              AND b.id > a.id AND b.status IN ('pending', 'running'))
           AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(a.payload->'labelNames', '[]'::jsonb)) n
                        WHERE n IN (SELECT m.name FROM mail.gmail_managed_labels m)
                          AND NOT EXISTS (SELECT 1 FROM mail.gmail_label_applied ap WHERE ap.email_id = a.email_id AND ap.name = n))
        UNION ALL
        SELECT 96, 'copias', 'copia_ultima_buena_h',
               coalesce((SELECT greatest(0, floor(extract(epoch FROM now() - max(k.hecha_en)) / 3600))::bigint
                           FROM obs.copias k WHERE k.ok), 99999), 26, 50, 0
        UNION ALL
        SELECT 97, 'copias', 'copia_ultima_fallida',
               coalesce((SELECT (NOT k.ok)::int::bigint FROM obs.copias k ORDER BY k.hecha_en DESC, k.id DESC LIMIT 1), 0), NULL, 1, 0
    )
    SELECT r.area::text, r.nombre::text, CASE WHEN r.fallo IS NOT NULL THEN 'alta' ELSE 'media' END, r.valor::bigint,
           coalesce(nullif(concat_ws(';', 'aviso>=' || r.aviso, 'fallo>=' || r.fallo), ''), 'tendencia'),
           CASE WHEN r.fallo IS NOT NULL AND r.valor >= r.fallo THEN 'FALLO'
                WHEN r.aviso IS NOT NULL AND r.valor >= r.aviso THEN 'AVISO' ELSE 'OK' END,
           r.tendencia = 1
      FROM r ORDER BY r.orden, r.nombre;

    IF to_regclass('public.execution_entity') IS NULL OR to_regclass('public.workflow_entity') IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH prog AS (
        SELECT w.id AS wf,
               min(CASE i ->> 'field'
                       WHEN 'seconds' THEN 1
                       WHEN 'minutes' THEN greatest(coalesce((i ->> 'minutesInterval')::int, 1), 1)
                       WHEN 'hours' THEN 60 * greatest(coalesce((i ->> 'hoursInterval')::int, 1), 1)
                       WHEN 'days' THEN 1440 * greatest(coalesce((i ->> 'daysInterval')::int, 1), 1)
                       WHEN 'weeks' THEN 10080 * greatest(coalesce((i ->> 'weeksInterval')::int, 1), 1)
                       ELSE 1440 END) AS periodo
          FROM public.workflow_entity w,
               jsonb_array_elements(w.nodes::jsonb) n,
               jsonb_array_elements(coalesce(n -> 'parameters' -> 'rule' -> 'interval', '[]'::jsonb)) i
         WHERE w.active AND n ->> 'type' = 'n8n-nodes-base.scheduleTrigger' AND NOT coalesce((n ->> 'disabled')::boolean, false)
         GROUP BY w.id
    ), lease (nombre, periodo, aviso) AS (
        VALUES ('orquestador_lotes', 15, 50), ('interesantes', 3, 45), ('taxonomia', 2, 45)
    ), r (orden, area, nombre, valor, aviso, fallo, tendencia) AS (
        SELECT 90, 'n8n', 'n8n_en_curso_max_min',
               greatest(0, coalesce(floor(max(extract(epoch FROM now() - e."startedAt")) / 60), 0))::bigint, 15::bigint, 30::bigint, 0
          FROM public.execution_entity e
         WHERE e."deletedAt" IS NULL AND e.status IN ('new', 'running') AND e."stoppedAt" IS NULL AND e."startedAt" IS NOT NULL
        UNION ALL
        SELECT 91, 'n8n', 'n8n_errores_1h', count(*), 1, 10, 0
          FROM public.execution_entity e
         WHERE e."deletedAt" IS NULL AND e.status IN ('error', 'crashed') AND e."startedAt" > now() - interval '1 hour'
        UNION ALL
        SELECT 92, 'n8n', 'n8n_ultima_ejecucion_min ' || p.wf,
               coalesce((SELECT greatest(0, floor(extract(epoch FROM now() - max(e."startedAt")) / 60))::bigint
                           FROM public.execution_entity e
                          WHERE e."workflowId" = p.wf AND e.mode = 'trigger' AND e."deletedAt" IS NULL), 99999),
               3 * p.periodo + 5, 10 * p.periodo + 30, 0
          FROM prog p
        UNION ALL
        SELECT 93, 'n8n', 'lease_latido_min ' || l.nombre,
               coalesce(greatest(0, floor(extract(epoch FROM now() - b.last_started) / 60))::bigint, 99999), l.aviso, 240, 0
          FROM lease l LEFT JOIN mail.batch_runs b ON b.name = l.nombre
         WHERE EXISTS (SELECT 1 FROM public.workflow_entity w
                        WHERE w.active AND strpos(w.nodes::text, '''' || l.nombre || '''') > 0)
        UNION ALL
        SELECT 94, 'n8n', 'registro_errores_fallido_24h', count(*), 1, NULL, 0
          FROM public.execution_entity e
         WHERE e."deletedAt" IS NULL AND e."workflowId" = 'mhRegistroErr018' AND e.status IN ('error', 'crashed')
           AND e."startedAt" > now() - interval '24 hours'
    )
    SELECT r.area::text, r.nombre::text, CASE WHEN r.fallo IS NOT NULL THEN 'alta' ELSE 'media' END, r.valor::bigint,
           coalesce(nullif(concat_ws(';', 'aviso>=' || r.aviso, 'fallo>=' || r.fallo), ''), 'tendencia'),
           CASE WHEN r.fallo IS NOT NULL AND r.valor >= r.fallo THEN 'FALLO'
                WHEN r.aviso IS NOT NULL AND r.valor >= r.aviso THEN 'AVISO' ELSE 'OK' END,
           r.tendencia = 1
      FROM r ORDER BY r.orden, r.nombre;
END;
$$;

REVOKE ALL ON FUNCTION mail.error_transitorio(text), mail.espera_reintento(int), mail.accion_reintentable(text, text),
    mail.adjunto_error_reintentable(text), mail.reintentar_adjuntos(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.error_transitorio(text), mail.espera_reintento(int), mail.accion_reintentable(text, text),
    mail.adjunto_error_reintentable(text), mail.reintentar_adjuntos(int) TO mail_app;
REVOKE ALL ON mail.attachment_retries FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON mail.attachment_retries TO mail_app;
