-- 029: tope propio para las etiquetas mailhub/<etiqueta> en Gmail, fuera del freno de 300 acciones en 24 h (#773,
-- petición del usuario del 20-oct). La aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez;
-- volver a ejecutarla no cambia nada.
--
--   * mail.is_label_action(rule, action): las acciones de la regla interna 'mailhub-etiquetas' (028) que solo leen,
--     crean o añaden etiquetas mailhub/... (add_labels, sync_labels, create_label). No cambian nada más del buzón.
--   * mail.rule_actions_24h(provider, account): las acciones de reglas de 24 h que cuentan para el freno, SIN esas. La
--     usan mail.apply_rules_guarded (025: tope de 300 y regla del 50 %, que siguen igual para todo lo demás: archivar,
--     marcar leído, mover, quitar etiquetas, reenviar) y mail.history_step (026: ritmo del histórico).
--   * mail.enqueue_gmail_labels: su propio tope por cuenta y 24 h, mail.settings 'gmail_labels_daily_cap' (3000 por
--     defecto, de 0 a 20000; solo lo cambia el superusuario), también con el histórico en curso. Cuota de la API de
--     Gmail: como mucho 50 por llamada (04 la llama cada minuto) y pausa de 10 min ('backoff_api') si alguna acción de
--     etiquetas acabó en 429, 5xx o error de cuota. Una que agotó sus 3 intentos por eso vuelve a encolarse (como
--     «Invalid label» en 028): no se pierde ninguna etiqueta.
--   * Sigue: solo Gmail, solo etiquetas de mail.gmail_label_tags(), nada con las reglas en pausa o simulacro, D35, modo
--     estricto y política M365 sin cambios.

\set ON_ERROR_STOP on

INSERT INTO mail.settings (key, value) VALUES ('gmail_labels_daily_cap', '3000') ON CONFLICT (key) DO NOTHING;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'mail.settings'::regclass AND conname = 'settings_gmail_labels_daily_cap_check') THEN
        ALTER TABLE mail.settings ADD CONSTRAINT settings_gmail_labels_daily_cap_check
            CHECK (key <> 'gmail_labels_daily_cap' OR (value ~ '^[0-9]{1,5}$' AND value::int <= 20000));
    END IF;
END $$;

CREATE OR REPLACE FUNCTION mail.is_label_action(p_rule text, p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_rule = 'mailhub-etiquetas' AND p_action IN ('add_labels', 'sync_labels', 'create_label'), false);
$$;

-- Acciones de reglas en 24 h que cuentan para el freno de 300 (025) y el ritmo del histórico (026).
CREATE OR REPLACE FUNCTION mail.rule_actions_24h(p_provider text, p_account text) RETURNS int
LANGUAGE sql STABLE AS $$
    SELECT count(*)::int
      FROM mail.actions a
     WHERE a.source = 'rule' AND a.provider = p_provider AND a.account = p_account
       AND a.created_at > now() - interval '24 hours'
       AND NOT mail.is_label_action(a.rule, a.action);
$$;

CREATE OR REPLACE FUNCTION mail.gmail_labels_daily_cap() RETURNS int
LANGUAGE sql STABLE AS $$
    SELECT coalesce((SELECT value::int FROM mail.settings WHERE key = 'gmail_labels_daily_cap'), 3000);
$$;

-- Errores de Gmail tras los que una etiqueta se vuelve a encolar: la etiqueta ya no existe (028) o la API estaba
-- saturada (429, 5xx, cuota).
CREATE OR REPLACE FUNCTION mail.gmail_label_retry_error(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') ~* '(invalid label|^HTTP (429|5[0-9][0-9])\M|ratelimitexceeded|quota|backenderror)';
$$;

CREATE OR REPLACE FUNCTION mail.gmail_labels_missing(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, nombres text[])
LANGUAGE sql STABLE AS $$
    SELECT e.id, e.received_at, d.nombres
      FROM mail.emails e
     CROSS JOIN LATERAL (
         SELECT coalesce(array_agg(x.n ORDER BY x.n), '{}') AS nombres
           FROM (SELECT DISTINCT 'mailhub/' || t AS n FROM unnest(e.tags) t WHERE t = ANY (mail.gmail_label_tags())) x
          WHERE NOT EXISTS (
                SELECT 1 FROM mail.actions a
                 WHERE a.email_id = e.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                   AND a.payload->'labelNames' ? x.n
                   AND NOT (a.status = 'error' AND a.attempts >= 3 AND mail.gmail_label_retry_error(a.last_error)))
     ) d
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.tags && mail.gmail_label_tags()
       AND cardinality(d.nombres) > 0;
$$;

CREATE OR REPLACE FUNCTION mail.enqueue_gmail_labels(p_limit int DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_limit     int := least(greatest(coalesce(p_limit, 20), 0), 50);
    v_mode      text := mail.rules_mode();
    v_cap       int := mail.gmail_labels_daily_cap();
    v_acc       text;
    v_used      int;
    v_budget    int;
    v_unmapped  text[];
    v_admin     boolean;
    v_n         int;
    v_pend      int;
    v_added     int;
    v_total     int := 0;
    v_cuentas   jsonb := '[]'::jsonb;
    v_motivo    text;
BEGIN
    IF v_mode <> 'activo' THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reglas_' || v_mode);
    END IF;
    PERFORM pg_advisory_xact_lock(769028);

    FOR v_acc IN SELECT a.address FROM mail.accounts a WHERE a.provider = 'gmail' AND a.enabled ORDER BY a.address LOOP
        v_motivo := NULL;
        v_n := 0;
        v_added := 0;
        SELECT count(*) INTO v_used
          FROM mail.actions a
         WHERE a.source = 'rule' AND a.provider = 'gmail' AND a.account = v_acc
           AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action);
        v_budget := least(v_limit, v_cap - v_used);

        SELECT count(*) INTO v_pend FROM mail.gmail_labels_missing(v_acc);
        IF v_pend = 0 THEN
            v_motivo := 'al_dia';
        ELSIF v_budget <= 0 THEN
            v_motivo := 'tope_etiquetas_24h';
        ELSIF EXISTS (SELECT 1 FROM mail.actions a
                       WHERE a.provider = 'gmail' AND a.account = v_acc AND a.rule = 'mailhub-etiquetas'
                         AND a.status = 'error' AND a.updated_at > now() - interval '10 minutes'
                         AND mail.gmail_label_retry_error(a.last_error)
                         AND coalesce(a.last_error, '') !~* 'invalid label') THEN
            v_motivo := 'backoff_api';
        ELSE
            SELECT coalesce(array_agg(DISTINCT n ORDER BY n), '{}') INTO v_unmapped
              FROM (SELECT unnest(f.nombres) AS n FROM mail.gmail_labels_missing(v_acc) f UNION SELECT 'mailhub') x
             WHERE NOT EXISTS (SELECT 1 FROM mail.gmail_labels g
                                WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = x.n);
            IF cardinality(v_unmapped) > 0 THEN
                v_admin := EXISTS (SELECT 1 FROM mail.actions a
                                    WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action IN ('sync_labels', 'create_label')
                                      AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3)));
                IF v_admin THEN
                    v_motivo := 'esperando_etiquetas';
                ELSIF NOT EXISTS (SELECT 1 FROM mail.actions a
                                   WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'sync_labels'
                                     AND a.status = 'done' AND a.executed_at > now() - interval '30 minutes') THEN
                    INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                    VALUES ('gmail', v_acc, 'sync_labels', '{}', 'rule', 'mailhub-etiquetas');
                    v_n := 1;
                    v_motivo := 'leyendo_etiquetas';
                ELSE
                    -- La padre primero (orden por id en claim_actions); sin repetir un create_label que falló en la
                    -- última hora (409: ya existe; la siguiente sync_labels trae su id).
                    INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                    SELECT 'gmail', v_acc, 'create_label', jsonb_build_object('name', n), 'rule', 'mailhub-etiquetas'
                      FROM unnest(v_unmapped) n
                     WHERE NOT EXISTS (SELECT 1 FROM mail.actions a
                                        WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'create_label'
                                          AND a.payload->>'name' = n AND a.status = 'error'
                                          AND a.created_at > now() - interval '1 hour')
                     ORDER BY n <> 'mailhub', n
                     LIMIT v_budget;
                    GET DIAGNOSTICS v_n = ROW_COUNT;
                    v_motivo := CASE WHEN v_n > 0 THEN 'creando_etiquetas' ELSE 'esperando_etiquetas' END;
                END IF;
                v_budget := v_budget - v_n;
            END IF;

            -- Correos con todos sus ids conocidos, del más reciente al más antiguo.
            IF v_budget > 0 THEN
                INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
                SELECT 'gmail', v_acc, f.email_id, 'add_labels',
                       jsonb_build_object('labelIds', ids.ids, 'labelNames', to_jsonb(f.nombres)), 'rule', 'mailhub-etiquetas'
                  FROM mail.gmail_labels_missing(v_acc) f
                  CROSS JOIN LATERAL (
                      SELECT array_agg(g.label_id ORDER BY g.name) AS ids, count(*) AS n
                        FROM mail.gmail_labels g
                       WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = ANY (f.nombres)
                  ) ids
                 WHERE ids.n = cardinality(f.nombres)
                 ORDER BY f.received_at DESC, f.email_id DESC
                 LIMIT v_budget;
                GET DIAGNOSTICS v_added = ROW_COUNT;
                v_n := v_n + v_added;
                IF v_added > 0 THEN
                    v_motivo := 'etiquetando';
                END IF;
            END IF;
        END IF;
        v_total := v_total + v_n;
        v_cuentas := v_cuentas || jsonb_build_object('encoladas', v_n, 'motivo', v_motivo, 'pendientes', v_pend - v_added,
                                                     'usadas_24h', v_used + v_n, 'tope_24h', v_cap);
    END LOOP;
    RETURN jsonb_build_object('encoladas', v_total, 'cuentas', v_cuentas);
END;
$$;

-- La de 025 con el recuento de mail.rule_actions_24h: las etiquetas mailhub/... no gastan el tope de 300.
CREATE OR REPLACE FUNCTION mail.apply_rules_guarded(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_email   mail.emails%ROWTYPE;
    v_mode    text := mail.rules_mode();
    v_rule    text := nullif(p->>'rule', '');
    v_batch   text := nullif(p->>'lote', '');
    v_size    int := CASE WHEN p->>'lote_total' ~ '^[0-9]{1,6}$' THEN (p->>'lote_total')::int END;
    v_tags    jsonb := CASE WHEN jsonb_typeof(p->'tags') = 'array' THEN p->'tags' ELSE '[]'::jsonb END;
    v_notes   jsonb := CASE WHEN jsonb_typeof(p->'notifications') = 'array' THEN p->'notifications' ELSE '[]'::jsonb END;
    v_actions jsonb := CASE WHEN jsonb_typeof(p->'actions') = 'array' THEN p->'actions' ELSE '[]'::jsonb END;
    v_n       int;
    v_count   int;
    v_reason  text;
    v_result  jsonb;
BEGIN
    SELECT * INTO v_email FROM mail.emails WHERE id = (p->>'email_id')::bigint;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'email_id % no existe', p->>'email_id';
    END IF;
    v_n := jsonb_array_length(v_actions);

    IF v_mode = 'activo' AND v_n > 0 THEN
        v_count := mail.rule_actions_24h(v_email.provider, v_email.account);
        IF v_count + v_n > 300 THEN
            v_reason := format('%s acciones de reglas en 24 h en %s (tope 300)', v_count + v_n, v_email.account);
        ELSIF v_batch IS NOT NULL AND v_size > 20 THEN
            SELECT count(*) INTO v_count
              FROM mail.rule_log l
             WHERE l.batch = v_batch AND l.rule IS NOT DISTINCT FROM v_rule AND jsonb_array_length(l.actions) > 0;
            IF (v_count + 1) * 2 > v_size THEN
                v_reason := format('la regla %s tiene acciones en %s de los %s correos de un lote (más del 50 %%)',
                                   coalesce(v_rule, '(sin nombre)'), v_count + 1, v_size);
            END IF;
        END IF;
        IF v_reason IS NOT NULL THEN
            PERFORM mail.pause_rules(v_email.id, v_reason);
            v_mode := 'freno';
        END IF;
    END IF;

    IF v_mode = 'activo' AND v_n > 0 AND v_batch IS NOT NULL THEN
        SELECT count(DISTINCT l.email_id) INTO v_count
          FROM mail.rule_log l
         WHERE l.batch = v_batch AND l.mode = 'activo' AND jsonb_array_length(l.actions) > 0;
        IF v_count >= 50 THEN
            v_mode := 'limite';
        END IF;
    END IF;

    INSERT INTO mail.rule_log (email_id, provider, account, rule, mode, batch, batch_size, tags, notifications, actions)
    VALUES (v_email.id, v_email.provider, v_email.account, v_rule, v_mode, v_batch, v_size,
            ARRAY(SELECT jsonb_array_elements_text(v_tags)),
            ARRAY(SELECT coalesce(n->>'rule', '') FROM jsonb_array_elements(v_notes) n),
            v_actions);

    IF v_mode = 'activo' THEN
        v_result := mail.apply_rule_result(p);
    ELSIF v_mode = 'limite' THEN
        v_result := mail.apply_rule_result(p || jsonb_build_object('actions', '[]'::jsonb));
    ELSE
        v_result := jsonb_build_object('email_id', v_email.id, 'notifications', 0, 'actions', 0);
    END IF;
    RETURN v_result || jsonb_build_object('modo', v_mode);
END;
$$;

-- La de 026 con el recuento de mail.rule_actions_24h: las etiquetas mailhub/... no frenan el histórico.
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
    v_h        mail.history_import%ROWTYPE;
    v_espera   text;
    v_n        int;
    v_ids      text[];
BEGIN
    IF v_account !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN
        RAISE EXCEPTION 'history_step: cuenta no valida';
    END IF;
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    INSERT INTO mail.history_import (provider, account) VALUES (v_provider, v_account) ON CONFLICT DO NOTHING;
    SELECT * INTO v_h FROM mail.history_import WHERE provider = v_provider AND account = v_account FOR UPDATE;
    IF v_h.state = 'terminado' THEN
        RETURN jsonb_build_object('accion', 'terminado');
    END IF;

    -- Conciliar: lo que ya está en la bandeja (por el trigger o por un lote anterior) no se vuelve a pedir.
    UPDATE mail.history_import_ids i SET state = 'importado', updated_at = now()
     WHERE i.provider = v_provider AND i.account = v_account AND i.state <> 'importado'
       AND EXISTS (SELECT 1 FROM mail.emails e
                    WHERE e.provider = i.provider AND e.account = i.account AND e.message_id = i.message_id);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n > 0 THEN
        UPDATE mail.history_import SET errors_in_row = 0, retry_after = NULL
         WHERE provider = v_provider AND account = v_account;
    END IF;
    UPDATE mail.history_import_ids
       SET state = CASE WHEN tries >= 3 THEN 'omitido' ELSE 'pendiente' END, updated_at = now()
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

    SELECT count(*) INTO v_n FROM mail.history_import_ids
     WHERE provider = v_provider AND account = v_account AND state = 'pendiente';
    IF v_n < v_lote AND v_h.state = 'listando' THEN
        UPDATE mail.history_import SET last_wait = NULL, last_step_at = now(), updated_at = now()
         WHERE provider = v_provider AND account = v_account;
        RETURN jsonb_build_object('accion', 'listar', 'page_token', v_h.page_token, 'por_pagina', v_pagina,
                                  'q', coalesce(nullif(p->>'q', ''), '-in:sent -in:chats -in:drafts'));
    END IF;
    IF v_n = 0 THEN
        UPDATE mail.history_import
           SET state = 'terminado', page_token = NULL, finished_at = now(), last_wait = NULL, last_step_at = now(),
               updated_at = now()
         WHERE provider = v_provider AND account = v_account;
        RETURN jsonb_build_object('accion', 'terminado', 'recien', true);
    END IF;

    WITH c AS (
        SELECT message_id FROM mail.history_import_ids
         WHERE provider = v_provider AND account = v_account AND state = 'pendiente'
         ORDER BY seq LIMIT v_lote FOR UPDATE
    ), u AS (
        UPDATE mail.history_import_ids i
           SET state = 'pedido', tries = i.tries + 1, requested_at = now(), updated_at = now()
          FROM c WHERE i.provider = v_provider AND i.account = v_account AND i.message_id = c.message_id
        RETURNING i.message_id, i.seq
    )
    SELECT array_agg(message_id ORDER BY seq) INTO v_ids FROM u;
    UPDATE mail.history_import SET last_wait = NULL, last_step_at = now(), updated_at = now()
     WHERE provider = v_provider AND account = v_account;
    RETURN jsonb_build_object('accion', 'obtener', 'ids', to_jsonb(v_ids));
END;
$$;

REVOKE ALL ON FUNCTION mail.is_label_action(text, text), mail.rule_actions_24h(text, text), mail.gmail_labels_daily_cap(),
    mail.gmail_label_retry_error(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.is_label_action(text, text), mail.rule_actions_24h(text, text), mail.gmail_labels_daily_cap(),
    mail.gmail_label_retry_error(text) TO mail_app;
