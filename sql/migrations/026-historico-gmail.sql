-- 026: importación del histórico de Gmail en el 00 Mailhub Gmail completo (#759, la parte «Gmail primero» de #651). La
-- aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.history_import: un cursor por cuenta (estado, pageToken de users.messages.list, páginas, total estimado,
--     errores seguidos con su espera y el motivo de la última espera). mail.history_import_ids: los ids listados, en el
--     orden de Gmail (del más reciente al más antiguo), con su estado: pendiente, pedido, importado u omitido.
--   * mail.history_step(p): lo que toca hacer en esta ejecución: 'listar' (una página), 'obtener' (como mucho 20 ids),
--     'esperar' (con motivo) o 'terminado'. Antes concilia: un id que ya está en mail.emails (por el trigger o por un
--     lote anterior) pasa a importado sin pedirlo; uno pedido que no ha llegado en 15 min vuelve a pendiente, y al
--     tercer intento queda omitido.
--   * El histórico se adapta al freno de #670 sin cambiarlo: lotes de 20 como mucho (la regla del 50 % solo mira lotes de
--     más de 20 y el límite es de 50 por ejecución), solo con las reglas activas (en simulacro o pausa se perderían sus
--     acciones) y espera mientras las acciones de reglas de la cuenta en 24 h más el peor caso de dos lotes en vuelo
--     (2 x lote x acciones_por_correo) más una reserva para el correo nuevo pasen de 300, el tope del freno. Ninguna
--     acción se descarta: el histórico se reparte en los días que haga falta.
--   * mail.history_listed(p) guarda una página y devuelve el siguiente paso; mail.history_failed(p) anota un error
--     técnico (sin datos personales) con espera exponencial (2, 4, 8... hasta 60 min) sin perder el cursor.
-- mail_app las ejecuta (SECURITY INVOKER) y solo escribe en estas dos tablas. mail_reader no cambia: el diagnóstico lee
-- el progreso con el usuario de psql en una transacción READ ONLY (sql/diagnostico-historico.sql).

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS mail.history_import (
    provider      text NOT NULL CHECK (provider = 'gmail'),
    account       text NOT NULL,
    state         text NOT NULL DEFAULT 'listando' CHECK (state IN ('listando', 'importando', 'terminado')),
    page_token    text,
    pages         int NOT NULL DEFAULT 0,
    estimate      int,
    errors_in_row int NOT NULL DEFAULT 0,
    retry_after   timestamptz,
    last_error    text,
    last_wait     text,
    last_step_at  timestamptz,
    started_at    timestamptz NOT NULL DEFAULT now(),
    finished_at   timestamptz,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account)
);

CREATE TABLE IF NOT EXISTS mail.history_import_ids (
    provider     text NOT NULL,
    account      text NOT NULL,
    message_id   text NOT NULL CHECK (message_id ~ '^[A-Za-z0-9]{1,64}$'),
    seq          bigserial,
    state        text NOT NULL DEFAULT 'pendiente' CHECK (state IN ('pendiente', 'pedido', 'importado', 'omitido')),
    tries        int NOT NULL DEFAULT 0,
    requested_at timestamptz,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account, message_id),
    FOREIGN KEY (provider, account) REFERENCES mail.history_import (provider, account) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS history_import_ids_state_idx ON mail.history_import_ids (provider, account, state, seq);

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
        SELECT count(*) INTO v_n
          FROM mail.actions a
         WHERE a.source = 'rule' AND a.provider = v_provider AND a.account = v_account
           AND a.created_at > now() - interval '24 hours';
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

-- p: lo de history_step más {ids: [...], next_page_token, estimate} de una página de users.messages.list.
CREATE OR REPLACE FUNCTION mail.history_listed(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_provider text := coalesce(nullif(p->>'provider', ''), 'gmail');
    v_account  text := lower(btrim(coalesce(p->>'account', '')));
    v_next     text := nullif(p->>'next_page_token', '');
    v_estimate int := CASE WHEN p->>'estimate' ~ '^[0-9]{1,9}$' THEN (p->>'estimate')::int END;
BEGIN
    IF jsonb_typeof(p->'ids') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'history_listed: faltan los ids';
    END IF;
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    IF NOT EXISTS (SELECT 1 FROM mail.history_import
                    WHERE provider = v_provider AND account = v_account AND state = 'listando') THEN
        RAISE EXCEPTION 'history_listed: la importacion de esa cuenta no esta listando';
    END IF;
    -- En el orden de la página (Gmail lista del más reciente al más antiguo); un id repetido no cambia nada.
    INSERT INTO mail.history_import_ids (provider, account, message_id)
    SELECT v_provider, v_account, x.id
      FROM jsonb_array_elements_text(p->'ids') WITH ORDINALITY AS x (id, n)
     WHERE x.id ~ '^[A-Za-z0-9]{1,64}$'
     ORDER BY x.n
    ON CONFLICT DO NOTHING;
    UPDATE mail.history_import
       SET page_token = v_next,
           pages = pages + 1,
           estimate = CASE WHEN pages = 0 THEN v_estimate ELSE coalesce(estimate, v_estimate) END,
           state = CASE WHEN v_next IS NULL THEN 'importando' ELSE state END,
           errors_in_row = 0, retry_after = NULL, updated_at = now()
     WHERE provider = v_provider AND account = v_account;
    RETURN mail.history_step(p);
END;
$$;

-- p: {provider, account, error, fallos}. Espera 2^n min (hasta 60) con n errores seguidos; los ids pedidos que no están
-- en la bandeja vuelven a pendiente (al tercer intento, omitido). El texto se guarda sin direcciones y cortado.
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
           last_error = to_char(now(), 'YYYY-MM-DD HH24:MI') || ' ' || v_error,
           updated_at = now()
     WHERE provider = v_provider AND account = v_account
    RETURNING errors_in_row INTO v_n;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'history_failed: no hay importacion de esa cuenta';
    END IF;
    UPDATE mail.history_import_ids i
       SET state = CASE WHEN i.tries >= 3 THEN 'omitido' ELSE 'pendiente' END, updated_at = now()
     WHERE i.provider = v_provider AND i.account = v_account AND i.state = 'pedido'
       AND NOT EXISTS (SELECT 1 FROM mail.emails e
                        WHERE e.provider = i.provider AND e.account = i.account AND e.message_id = i.message_id);
    GET DIAGNOSTICS v_ids = ROW_COUNT;
    RETURN jsonb_build_object('errores_seguidos', v_n, 'devueltos', v_ids);
END;
$$;

REVOKE ALL ON mail.history_import, mail.history_import_ids FROM PUBLIC;
REVOKE ALL ON FUNCTION mail.history_step(jsonb), mail.history_listed(jsonb), mail.history_failed(jsonb) FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON mail.history_import, mail.history_import_ids TO mail_app;
GRANT USAGE ON SEQUENCE mail.history_import_ids_seq_seq TO mail_app;
GRANT EXECUTE ON FUNCTION mail.history_step(jsonb), mail.history_listed(jsonb), mail.history_failed(jsonb) TO mail_app;
