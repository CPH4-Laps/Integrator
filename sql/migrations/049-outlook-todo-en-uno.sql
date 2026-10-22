-- 049: cuentas Outlook y Microsoft 365 en el modelo «todo en uno» (#893, petición del usuario del 22-oct, 12:22). La
-- aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
-- Lo usa la plantilla workflows/00-mailhub-outlook-cuenta.json (scripts\agregar-cuenta-outlook.ps1). Para las cuentas
-- Gmail no cambia nada: sus funciones de etiquetas, su barrido y sus workflows siguen igual.
--
--   * Histórico (026, 045) con ids de Graph: mail.history_import admite provider 'outlook' y mail.history_import_ids
--     acepta sus ids (base64 de Graph, hasta 512 caracteres). mail.history_listed los filtra por proveedor y
--     mail.history_failed espera también el Retry-After de Graph si llega (retry_after_s, como mucho 1 h).
--   * Categorías: la taxonomía 01–10 de mail.gmail_managed_labels son también las únicas categorías de Outlook que
--     mailhub crea, pone, quita o colorea, con el color preset de Outlook equivalente (gmail_managed_labels.outlook_color;
--     las subcategorías llevan el de su categoría). Nunca las antiguas mailhub/*, y nunca se borra una categoría.
--     mail.outlook_categories: las categorías maestras administradas que hay en cada cuenta (id y color).
--   * mail.outlook_category_plan(cuenta): como mail.gmail_label_plan, qué añadir y qué quitar en cada correo.
--     mail.enqueue_outlook_categories(cuenta, límite): la llama cada minuto el 04 de esa cuenta (solo esa cuenta, sin el
--     lock global de 048) y encola, con las mismas acciones y la misma regla que Gmail (mailhub-etiquetas: sync_labels,
--     create_label, patch_label y add_labels con labelNames/removeLabelNames), lo que cuenta en el tope de etiquetas de
--     24 h de la cuenta (3000) y no en el freno de 300. Sin esperar a las categorías maestras: Outlook empareja por nombre.
--   * mail.finish_action: la de 035 y además las categorías maestras de Outlook; un 404 de Graph sobre un correo (movido
--     de carpeta, su id cambia, o borrado) lo marca en mail.gmail_deleted como los de Gmail: no se reintenta ni gasta
--     freno ni tope. El paso que olvidaba etiquetas sin id de Gmail queda solo para Gmail.
--   * mail.label_plan(proveedor, cuenta) y panel.estado, obs.cuentas y obs.invariantes con las cuentas outlook (sus
--     categorías por encolar, en cola, usadas y tope de 24 h). Lo demás de esas funciones, igual que en 048, 042 y 046.
-- Política sin cambios: D35, modo estricto, freno de 300 y regla del 50 %, y m365 nunca reenvía (009). El 04 de Outlook
-- además bloquea cualquier reenvío desde Outlook (la credencial no tiene Mail.Send).

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '048-cpu-encolar-etiquetas') THEN
        RAISE EXCEPTION '049 necesita la 048-cpu-encolar-etiquetas aplicada antes (parte de su panel.estado)';
    END IF;
END $$;

-- Histórico ---------------------------------------------------------------------------------------------------------
DO $$
DECLARE
    r record;
BEGIN
    -- El CHECK (provider = 'gmail') de 026, tenga el nombre que tenga.
    FOR r IN SELECT c.conname FROM pg_constraint c
              WHERE c.conrelid = 'mail.history_import'::regclass AND c.contype = 'c'
                AND pg_get_constraintdef(c.oid) ~ 'provider' LOOP
        EXECUTE format('ALTER TABLE mail.history_import DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;
ALTER TABLE mail.history_import ADD CONSTRAINT history_import_provider_check CHECK (provider IN ('gmail', 'outlook'));
ALTER TABLE mail.history_import_ids DROP CONSTRAINT IF EXISTS history_import_ids_message_id_check;
ALTER TABLE mail.history_import_ids ADD CONSTRAINT history_import_ids_message_id_check
    CHECK (CASE WHEN provider = 'gmail' THEN message_id ~ '^[A-Za-z0-9]{1,64}$'
                ELSE message_id ~ '^[A-Za-z0-9_=+/-]{1,512}$' END);

-- La de 026 con los ids de cada proveedor.
CREATE OR REPLACE FUNCTION mail.history_listed(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_provider text := coalesce(nullif(p->>'provider', ''), 'gmail');
    v_account  text := lower(btrim(coalesce(p->>'account', '')));
    v_next     text := nullif(p->>'next_page_token', '');
    v_estimate int := CASE WHEN p->>'estimate' ~ '^[0-9]{1,9}$' THEN (p->>'estimate')::int END;
    v_id       text := CASE WHEN v_provider = 'gmail' THEN '^[A-Za-z0-9]{1,64}$' ELSE '^[A-Za-z0-9_=+/-]{1,512}$' END;
BEGIN
    IF jsonb_typeof(p->'ids') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'history_listed: faltan los ids';
    END IF;
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    IF NOT EXISTS (SELECT 1 FROM mail.history_import
                    WHERE provider = v_provider AND account = v_account AND state = 'listando') THEN
        RAISE EXCEPTION 'history_listed: la importacion de esa cuenta no esta listando';
    END IF;
    -- En el orden de la página (del más reciente al más antiguo); un id repetido no cambia nada.
    INSERT INTO mail.history_import_ids (provider, account, message_id)
    SELECT v_provider, v_account, x.id
      FROM jsonb_array_elements_text(p->'ids') WITH ORDINALITY AS x (id, n)
     WHERE x.id ~ v_id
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

-- La de 045 y además el Retry-After de Graph (retry_after_s): la espera es la mayor de las dos.
CREATE OR REPLACE FUNCTION mail.history_failed(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_provider text := coalesce(nullif(p->>'provider', ''), 'gmail');
    v_account  text := lower(btrim(coalesce(p->>'account', '')));
    v_error    text := left(regexp_replace(regexp_replace(coalesce(p->>'error', 'sin mensaje'),
                                                          '[^[:space:]@<>"'']+@[^[:space:]@<>"'']+', '<direccion>', 'g'),
                                           '[[:space:]]+', ' ', 'g'), 200);
    v_retry    int := CASE WHEN p->>'retry_after_s' ~ '^[0-9]{1,5}$' THEN least((p->>'retry_after_s')::int, 3600) ELSE 0 END;
    v_n        int;
    v_ids      int;
BEGIN
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    UPDATE mail.history_import
       SET errors_in_row = errors_in_row + 1,
           retry_after = now() + greatest(make_interval(mins => least(60, (2 ^ least(errors_in_row + 1, 6))::int)),
                                          make_interval(secs => v_retry)),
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

-- Categorías de Outlook -----------------------------------------------------------------------------------------------
-- Colores preset de Outlook (outlookCategory.color): preset0 rojo, 1 naranja, 2 marrón, 3 amarillo, 4 verde, 5 verde
-- azulado, 6 oliva, 7 azul, 8 morado, 9 arándano, 10 acero, 11 acero oscuro, 12 gris, 13 gris oscuro, 14 negro, 15-24
-- las versiones oscuras de 0-9. El equivalente más cercano al color de Gmail de cada categoría (035).
ALTER TABLE mail.gmail_managed_labels ADD COLUMN IF NOT EXISTS outlook_color text;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'mail.gmail_managed_labels'::regclass
                                                 AND conname = 'gmail_managed_labels_outlook_color_check') THEN
        ALTER TABLE mail.gmail_managed_labels ADD CONSTRAINT gmail_managed_labels_outlook_color_check
            CHECK (outlook_color IS NULL OR (kind = 'taxonomia' AND outlook_color ~ '^preset([0-9]|1[0-9]|2[0-4])$'));
    END IF;
END $$;
UPDATE mail.gmail_managed_labels m
   SET outlook_color = CASE WHEN m.name = '01 ACCIÓN/Urgente' THEN 'preset15'
                            ELSE (ARRAY['preset0', 'preset7', 'preset8', 'preset4', 'preset19', 'preset1', 'preset9',
                                        'preset12', 'preset3', 'preset13'])[left(m.name, 2)::int] END
 WHERE m.kind = 'taxonomia' AND m.name ~ '^(0[1-9]|10) ' AND m.outlook_color IS NULL;

CREATE TABLE IF NOT EXISTS mail.outlook_categories (
    provider    text NOT NULL DEFAULT 'outlook' CHECK (provider = 'outlook'),
    account     text NOT NULL,
    name        text NOT NULL REFERENCES mail.gmail_managed_labels (name) ON DELETE CASCADE,
    category_id text NOT NULL CHECK (category_id ~ '^[A-Za-z0-9-]{1,64}$'),
    color       text CHECK (color IS NULL OR color ~ '^(none|preset([0-9]|1[0-9]|2[0-4]))$'),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account, name),
    FOREIGN KEY (provider, account) REFERENCES mail.accounts (provider, address) ON DELETE CASCADE
);

-- Acciones que no gastan ni el freno ni el tope: también las de correos que ya no están en Outlook (404).
CREATE OR REPLACE FUNCTION mail.action_gone(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') LIKE 'borrado en Gmail%' OR coalesce(p_error, '') LIKE 'no está en Outlook%';
$$;

-- La de 048 para una cuenta Outlook: las categorías administradas que quiere cada correo frente a las que mailhub ya le
-- puso (mail.gmail_label_applied, por email_id, sirve igual). Sin correos con una acción de categorías en curso, ni los
-- que ya no están en Outlook, ni los que fallaron 3 veces sin remedio en 24 h.
CREATE OR REPLACE FUNCTION mail.outlook_category_plan(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, agregar text[], quitar text[])
LANGUAGE sql STABLE AS $$
    WITH e AS (
        SELECT x.* FROM mail.emails x
         WHERE x.provider = 'outlook' AND x.account = p_account
           AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = x.id)
           AND NOT EXISTS (SELECT 1 FROM mail.actions a
                            WHERE a.email_id = x.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                              AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3)))
           AND (SELECT count(*) FROM mail.actions a
                 WHERE a.email_id = x.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.status = 'error'
                   AND a.attempts >= 3 AND a.updated_at > now() - interval '24 hours') < 3
    ), w AS MATERIALIZED (
        SELECT e.id, e.received_at, mail.taxonomy_labels(e) AS quiere,
               coalesce((SELECT array_agg(g.name) FROM mail.gmail_label_applied g WHERE g.email_id = e.id), '{}') AS tiene
          FROM e
    )
    SELECT w.id, w.received_at,
           ARRAY(SELECT q FROM unnest(w.quiere) q WHERE q <> ALL (w.tiene) ORDER BY q),
           ARRAY(SELECT h FROM unnest(w.tiene) h WHERE h <> ALL (w.quiere) ORDER BY h)
      FROM w
     WHERE w.quiere IS NOT NULL AND NOT (w.quiere <@ w.tiene AND w.tiene <@ w.quiere);
$$;

-- El plan de cualquier cuenta (panel, Grafana, invariantes).
CREATE OR REPLACE FUNCTION mail.label_plan(p_provider text, p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, agregar text[], quitar text[])
LANGUAGE plpgsql STABLE AS $$
BEGIN
    IF p_provider = 'gmail' THEN
        RETURN QUERY SELECT * FROM mail.gmail_label_plan(p_account);
    ELSIF p_provider = 'outlook' THEN
        RETURN QUERY SELECT * FROM mail.outlook_category_plan(p_account);
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION mail.enqueue_outlook_categories(p_account text, p_limit int DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_acc      text := lower(btrim(coalesce(p_account, '')));
    v_limit    int := least(greatest(coalesce(p_limit, 20), 0), 50);
    v_mode     text := mail.rules_mode();
    v_espera   int := coalesce((SELECT s.value::int FROM mail.settings s WHERE s.key = 'gmail_labels_min_interval_s'), 45);
    v_names    jsonb := (SELECT jsonb_agg(m.name ORDER BY m.orden) FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia');
    v_id       int;
    v_papelera boolean;
    v_lote     text;
    v_ini      timestamptz := clock_timestamp();
    v_fin      timestamptz;
    v_cap      int;
    v_used     int;
    v_budget   int;
    v_faltan   text[];
    v_n        int := 0;
    v_k        int;
    v_pend     int := 0;
    v_added    int := 0;
    v_motivo   text;
BEGIN
    IF v_mode <> 'activo' THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reglas_' || v_mode);
    END IF;
    SELECT a.id, coalesce(a.gmail_trash_candidates, true) INTO v_id, v_papelera
      FROM mail.accounts a WHERE a.provider = 'outlook' AND a.address = v_acc AND a.enabled;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'sin_cuenta');
    END IF;
    PERFORM pg_advisory_xact_lock(769049, v_id);
    -- Como mucho una pasada cada gmail_labels_min_interval_s (048), por cuenta.
    v_lote := 'encolar_categorias_' || v_id;
    SELECT b.last_finished INTO v_fin FROM mail.batch_runs b WHERE b.name = v_lote;
    IF v_espera > 0 AND v_fin > v_ini - make_interval(secs => v_espera) THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reciente');
    END IF;

    v_cap := mail.gmail_labels_daily_cap(v_acc);
    SELECT count(*) INTO v_used
      FROM mail.actions a
     WHERE a.source = 'rule' AND a.provider = 'outlook' AND a.account = v_acc
       AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action)
       AND NOT mail.action_gone(a.last_error);
    v_budget := least(v_limit, v_cap - v_used);

    -- Nada sobre correos que ya no están en Outlook: lo que quede en cola se cancela (no gasta freno ni tope).
    UPDATE mail.actions a SET status = 'error', attempts = 99, last_error = 'no está en Outlook: cancelada', updated_at = now()
      FROM mail.gmail_deleted d
     WHERE d.email_id = a.email_id AND a.provider = 'outlook' AND a.account = v_acc
       AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3));

    DROP TABLE IF EXISTS pg_temp.plan_categorias;
    CREATE TEMP TABLE plan_categorias ON COMMIT DROP AS SELECT * FROM mail.outlook_category_plan(v_acc);
    SELECT count(*) INTO v_pend FROM plan_categorias;

    IF v_budget <= 0 THEN
        v_motivo := 'tope_etiquetas_24h';
    ELSIF EXISTS (SELECT 1 FROM mail.actions a
                   WHERE a.provider = 'outlook' AND a.account = v_acc AND a.rule = 'mailhub-etiquetas'
                     AND a.status = 'error' AND a.updated_at > now() - interval '10 minutes'
                     AND (mail.gmail_label_retry_error(a.last_error) OR coalesce(a.last_error, '') ~* '(reconnect|invalid_grant|HTTP 401)')) THEN
        v_motivo := 'backoff_api';
    ELSE
        -- 1. Categorías maestras con su color: leerlas (como mucho cada 30 min) y crear las que falten. Los correos no
        -- las esperan: Outlook empareja las categorías por nombre y les da el color en cuanto existen.
        SELECT coalesce(array_agg(m.name ORDER BY m.orden), '{}') INTO v_faltan
          FROM mail.gmail_managed_labels m
         WHERE m.kind = 'taxonomia'
           AND (v_papelera OR m.name <> '10 ARCHIVO Y CONTROL/Candidato a papelera')
           AND NOT EXISTS (SELECT 1 FROM mail.outlook_categories c
                            WHERE c.provider = 'outlook' AND c.account = v_acc AND c.name = m.name);
        IF cardinality(v_faltan) > 0 AND NOT EXISTS (
               SELECT 1 FROM mail.actions a
                WHERE a.provider = 'outlook' AND a.account = v_acc
                  AND a.action IN ('sync_labels', 'create_label', 'patch_label')
                  AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3))) THEN
            IF NOT EXISTS (SELECT 1 FROM mail.actions a
                            WHERE a.provider = 'outlook' AND a.account = v_acc AND a.action = 'sync_labels'
                              AND a.status = 'done' AND a.executed_at > now() - interval '30 minutes') THEN
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                VALUES ('outlook', v_acc, 'sync_labels', jsonb_build_object('names', v_names), 'rule', 'mailhub-etiquetas');
                v_n := 1;
                v_motivo := 'leyendo_categorias';
            ELSE
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                SELECT 'outlook', v_acc, 'create_label',
                       jsonb_build_object('name', m.name, 'color', coalesce(m.outlook_color, 'preset12')),
                       'rule', 'mailhub-etiquetas'
                  FROM unnest(v_faltan) WITH ORDINALITY u (n, i)
                  JOIN mail.gmail_managed_labels m ON m.name = u.n
                 WHERE NOT EXISTS (SELECT 1 FROM mail.actions a
                                    WHERE a.provider = 'outlook' AND a.account = v_acc AND a.action = 'create_label'
                                      AND a.payload->>'name' = m.name AND a.status = 'error'
                                      AND a.created_at > now() - interval '6 hours')
                 ORDER BY u.i
                 LIMIT v_budget;
                GET DIAGNOSTICS v_n = ROW_COUNT;
                IF v_n > 0 THEN
                    v_motivo := 'creando_categorias';
                END IF;
            END IF;
            v_budget := v_budget - v_n;
        END IF;

        -- 2. Colores: una sola vez por categoría que exista con otro color (si luego el usuario lo cambia, se respeta).
        IF v_budget > 0 AND cardinality(v_faltan) = 0 THEN
            INSERT INTO mail.actions (provider, account, action, payload, source, rule)
            SELECT 'outlook', v_acc, 'patch_label',
                   jsonb_build_object('labelId', c.category_id, 'name', m.name, 'color', m.outlook_color),
                   'rule', 'mailhub-etiquetas'
              FROM mail.gmail_managed_labels m
              JOIN mail.outlook_categories c ON c.provider = 'outlook' AND c.account = v_acc AND c.name = m.name
             WHERE m.outlook_color IS NOT NULL AND c.color IS DISTINCT FROM m.outlook_color
               AND NOT EXISTS (SELECT 1 FROM mail.actions a
                                WHERE a.provider = 'outlook' AND a.account = v_acc AND a.action = 'patch_label'
                                  AND a.payload->>'name' = m.name
                                  AND (a.status = 'done' OR a.created_at > now() - interval '6 hours'))
             ORDER BY m.orden
             LIMIT v_budget;
            GET DIAGNOSTICS v_k = ROW_COUNT;
            v_n := v_n + v_k;
            v_budget := v_budget - v_k;
        END IF;

        -- 3. Un PATCH por correo (04 lee antes sus categorías): añadir y quitar a la vez, del más reciente al más antiguo.
        IF v_budget > 0 THEN
            INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
            SELECT 'outlook', v_acc, p.email_id, 'add_labels',
                   jsonb_build_object('labelNames', to_jsonb(p.agregar), 'removeLabelNames', to_jsonb(p.quitar)),
                   'rule', 'mailhub-etiquetas'
              FROM plan_categorias p
             ORDER BY p.received_at DESC, p.email_id DESC
             LIMIT v_budget;
            GET DIAGNOSTICS v_added = ROW_COUNT;
            v_n := v_n + v_added;
            IF v_added > 0 AND v_motivo IS NULL THEN
                v_motivo := 'categorizando';
            END IF;
        END IF;
        IF v_motivo IS NULL THEN
            v_motivo := CASE WHEN v_pend = 0 THEN 'al_dia' ELSE 'esperando_categorias' END;
        END IF;
    END IF;

    INSERT INTO mail.batch_runs AS b (name, last_started, last_finished, last_stats)
    VALUES (v_lote, v_ini, clock_timestamp(),
            jsonb_build_object('encoladas', v_n, 'duracion_ms', round(extract(epoch FROM clock_timestamp() - v_ini) * 1000)))
    ON CONFLICT (name) DO UPDATE
       SET last_started = EXCLUDED.last_started, last_finished = EXCLUDED.last_finished, last_stats = EXCLUDED.last_stats;
    RETURN jsonb_build_object('encoladas', v_n, 'motivo', v_motivo, 'pendientes', v_pend - v_added,
                              'usadas_24h', v_used + v_n, 'tope_24h', v_cap);
END;
$$;

-- La de 035 y además: las categorías maestras de Outlook (sync_labels guarda las administradas que hay y olvida las que
-- ya no; create_label la nueva; patch_label su color) y el 404 de Graph sobre un correo. El paso que olvida lo que se
-- quería quitar sin id de etiqueta es solo de Gmail (en Outlook se quita por nombre).
CREATE OR REPLACE FUNCTION mail.finish_action(p jsonb)
RETURNS void
LANGUAGE sql AS $$
    UPDATE mail.actions
       SET status      = CASE WHEN (p->>'ok')::boolean THEN 'done' ELSE 'error' END,
           last_error  = CASE WHEN (p->>'ok')::boolean THEN NULL ELSE left(p->>'error', 2000) END,
           result      = p->'result',
           executed_at = CASE WHEN (p->>'ok')::boolean THEN now() ELSE executed_at END,
           updated_at  = now()
     WHERE id = (p->>'id')::bigint;

    UPDATE mail.emails e
       SET is_read = true, updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean
       AND a.action = 'mark_read' AND e.id = a.email_id;

    -- Un 404 sobre un correo: ya no está en Gmail. Se marca, no se reintenta y no gasta freno ni tope.
    INSERT INTO mail.gmail_deleted (email_id, origen)
    SELECT a.email_id, '404' FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false) AND a.provider = 'gmail'
       AND a.email_id IS NOT NULL AND coalesce(p->>'error', '') ~ '^HTTP 404'
    ON CONFLICT DO NOTHING;
    UPDATE mail.actions a SET last_error = 'borrado en Gmail (HTTP 404)', attempts = 99
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false) AND a.provider = 'gmail'
       AND a.email_id IS NOT NULL AND coalesce(p->>'error', '') ~ '^HTTP 404';

    -- Outlook: un 404 sobre un correo es que ya no está donde se guardó (movido de carpeta, que cambia su id, o borrado).
    INSERT INTO mail.gmail_deleted (email_id, origen)
    SELECT a.email_id, '404' FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false) AND a.provider = 'outlook'
       AND a.email_id IS NOT NULL AND coalesce(p->>'error', '') ~ '^HTTP 404'
    ON CONFLICT DO NOTHING;
    UPDATE mail.actions a SET last_error = 'no está en Outlook (HTTP 404: movido de carpeta o borrado)', attempts = 99
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false) AND a.provider = 'outlook'
       AND a.email_id IS NOT NULL AND coalesce(p->>'error', '') ~ '^HTTP 404';

    SELECT mail.gmail_sweep_page(p);

    DELETE FROM mail.gmail_labels g
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'sync_labels' AND a.provider = 'gmail'
       AND jsonb_typeof(p->'result'->'labels') = 'array'
       AND g.provider = a.provider AND g.account = a.account
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p->'result'->'labels') l WHERE l->>'name' = g.name);

    INSERT INTO mail.gmail_labels (provider, account, name, label_id, bg, fg)
    SELECT DISTINCT ON (l->>'name') a.provider, a.account, l->>'name', l->>'id',
           lower(nullif(l->'color'->>'backgroundColor', '')), lower(nullif(l->'color'->>'textColor', ''))
      FROM mail.actions a
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p->'result'->'labels') = 'array'
                                                  THEN p->'result'->'labels' ELSE '[]'::jsonb END) l
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean
       AND a.action IN ('sync_labels', 'create_label') AND a.provider = 'gmail'
       AND (l->>'name') IN (SELECT m.name FROM mail.gmail_managed_labels m)
       AND (l->>'id') ~ '^[A-Za-z0-9_-]{1,64}$'
       AND (a.action = 'sync_labels' OR (l->>'name') = a.payload->>'name')
    ON CONFLICT (provider, account, name) DO UPDATE
       SET label_id = EXCLUDED.label_id, bg = EXCLUDED.bg, fg = EXCLUDED.fg, updated_at = now();

    UPDATE mail.gmail_labels g
       SET bg = lower(a.payload->'color'->>'backgroundColor'), fg = lower(a.payload->'color'->>'textColor'), updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'patch_label'
       AND g.provider = a.provider AND g.account = a.account AND g.label_id = a.payload->>'labelId';

    UPDATE mail.gmail_labels g
       SET messages_total = CASE WHEN p->'result'->>'messagesTotal' ~ '^[0-9]{1,9}$' THEN (p->'result'->>'messagesTotal')::int END,
           checked_at = now(), updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'check_label'
       AND g.provider = a.provider AND g.account = a.account AND g.label_id = a.payload->>'labelId';

    DELETE FROM mail.gmail_label_applied ap
     USING mail.actions a, mail.emails e
     WHERE a.id = (p->>'id')::bigint AND a.action IN ('check_label', 'delete_label')
       AND ((p->>'ok')::boolean AND a.action = 'delete_label' OR coalesce(p->>'error', '') ~ '^HTTP 404')
       AND ap.name = a.payload->>'name' AND e.id = ap.email_id AND e.provider = a.provider AND e.account = a.account;

    DELETE FROM mail.gmail_labels g
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND a.action IN ('check_label', 'delete_label')
       AND ((p->>'ok')::boolean AND a.action = 'delete_label' OR coalesce(p->>'error', '') ~ '^HTTP 404')
       AND g.provider = a.provider AND g.account = a.account AND g.label_id = a.payload->>'labelId'
       AND g.name IN (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'antigua');

    -- Categorías maestras de Outlook: solo las administradas de la taxonomía, con su id y su color.
    DELETE FROM mail.outlook_categories c
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'sync_labels' AND a.provider = 'outlook'
       AND jsonb_typeof(p->'result'->'labels') = 'array'
       AND c.provider = a.provider AND c.account = a.account
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p->'result'->'labels') l WHERE l->>'name' = c.name);

    INSERT INTO mail.outlook_categories (provider, account, name, category_id, color)
    SELECT DISTINCT ON (l->>'name') a.provider, a.account, l->>'name', l->>'id',
           CASE WHEN l->>'color' ~ '^(none|preset([0-9]|1[0-9]|2[0-4]))$' THEN l->>'color' END
      FROM mail.actions a
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p->'result'->'labels') = 'array'
                                                  THEN p->'result'->'labels' ELSE '[]'::jsonb END) l
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean
       AND a.action IN ('sync_labels', 'create_label') AND a.provider = 'outlook'
       AND (l->>'name') IN (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia')
       AND (l->>'id') ~ '^[A-Za-z0-9-]{1,64}$'
       AND (a.action = 'sync_labels' OR (l->>'name') = a.payload->>'name')
       AND EXISTS (SELECT 1 FROM mail.accounts x WHERE x.provider = a.provider AND x.address = a.account)
    ON CONFLICT (provider, account, name) DO UPDATE
       SET category_id = EXCLUDED.category_id, color = EXCLUDED.color, updated_at = now();

    UPDATE mail.outlook_categories c
       SET color = a.payload->>'color', updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'patch_label' AND a.provider = 'outlook'
       AND c.provider = a.provider AND c.account = a.account AND c.category_id = a.payload->>'labelId'
       AND a.payload->>'color' ~ '^preset([0-9]|1[0-9]|2[0-4])$';

    INSERT INTO mail.gmail_label_applied (email_id, name)
    SELECT a.email_id, n
      FROM mail.actions a
     CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(a.payload->'labelNames', '[]'::jsonb)) n
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
       AND n IN (SELECT m.name FROM mail.gmail_managed_labels m)
    ON CONFLICT DO NOTHING;

    DELETE FROM mail.gmail_label_applied ap
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
       AND ap.email_id = a.email_id
       AND ap.name IN (SELECT jsonb_array_elements_text(coalesce(a.payload->'removeLabelNames', '[]'::jsonb)));

    -- Gmail: lo que se quería quitar pero ya no tiene id en Gmail (etiqueta borrada) ya no está puesto.
    DELETE FROM mail.gmail_label_applied ap
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
       AND a.provider = 'gmail' AND ap.email_id = a.email_id
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_labels g WHERE g.provider = a.provider AND g.account = a.account AND g.name = ap.name);

    DELETE FROM mail.gmail_labels g
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false)
       AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.provider = 'gmail'
       AND coalesce(p->>'error', '') ~* 'invalid label'
       AND g.provider = a.provider AND g.account = a.account
       AND g.label_id IN (SELECT jsonb_array_elements_text(a.payload->'labelIds')
                          UNION SELECT jsonb_array_elements_text(coalesce(a.payload->'removeLabelIds', '[]'::jsonb)));
$$;

REVOKE ALL ON mail.outlook_categories FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON mail.outlook_categories TO mail_app;
REVOKE ALL ON FUNCTION mail.outlook_category_plan(text), mail.label_plan(text, text),
    mail.enqueue_outlook_categories(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.outlook_category_plan(text), mail.label_plan(text, text),
    mail.enqueue_outlook_categories(text, int) TO mail_app;

-- Panel, Grafana e invariantes (las de 048, 042 y 046 con las cuentas outlook) --------------------------------------
-- La de 048: la cuenta outlook con sus categorías (plan, cola, hechas, usadas y tope de 24 h).
CREATE OR REPLACE FUNCTION panel.estado() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_cuentas  jsonb;
    v_ia       jsonb;
    v_lote     jsonb;
    v_errores  jsonb;
BEGIN
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', a.id,
               'proveedor', a.provider,
               'tipo', a.kind,
               'activa', a.enabled,
               'direccion', panel.enmascarar(a.address),
               'papelera', CASE WHEN a.provider = 'gmail' THEN a.gmail_trash_candidates END,
               'correos', (SELECT count(*) FROM mail.emails e WHERE e.provider = a.provider AND e.account = a.address),
               'ultimo_correo', (SELECT max(e.received_at) FROM mail.emails e WHERE e.provider = a.provider AND e.account = a.address),
               'borrados_en_gmail', (SELECT count(*) FROM mail.gmail_deleted d JOIN mail.emails e ON e.id = d.email_id
                                      WHERE e.provider = a.provider AND e.account = a.address),
               'historico', (
                   SELECT jsonb_build_object(
                              'estado', h.state, 'espera', h.last_wait, 'paginas', h.pages, 'estimado', h.estimate,
                              'errores_seguidos', h.errors_in_row,
                              'reintento_en_min', CASE WHEN h.retry_after > now()
                                                       THEN ceil(extract(epoch FROM h.retry_after - now()) / 60)::int END,
                              'ultimo_error', panel.redactar(regexp_replace(h.last_error, '^\d{4}-\d{2}-\d{2} \d{2}:\d{2} ', '')),
                              'ultimo_error_en', h.last_error_at,
                              'ultimo_paso', h.last_step_at, 'terminado', h.finished_at,
                              'listados', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account),
                              'importados', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'importado'),
                              'pendientes', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pendiente'),
                              'en_curso', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pedido'),
                              'omitidos', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'omitido'))
                     FROM mail.history_import h WHERE h.provider = a.provider AND h.account = a.address),
               'etiquetas', CASE WHEN a.provider IN ('gmail', 'outlook') THEN (
                   SELECT jsonb_build_object('por_encolar', count(*) FILTER (WHERE cardinality(p.agregar) > 0),
                                             'por_quitar', count(*) FILTER (WHERE cardinality(p.quitar) > 0))
                     FROM mail.label_plan(a.provider, a.address) p) || jsonb_build_object(
                   'pendientes', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                    AND x.rule = 'mailhub-etiquetas' AND x.status IN ('pending', 'running')),
                   'hechas', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                AND x.rule = 'mailhub-etiquetas' AND x.status = 'done'),
                   'con_error', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                   AND x.rule = 'mailhub-etiquetas' AND x.status = 'error' AND NOT mail.action_gone(x.last_error)),
                   'correos_etiquetados', (SELECT count(DISTINCT g.email_id) FROM mail.gmail_label_applied g
                                            JOIN mail.emails e ON e.id = g.email_id
                                           WHERE e.provider = a.provider AND e.account = a.address),
                   'usadas_24h', (SELECT count(*) FROM mail.actions x
                                   WHERE x.source = 'rule' AND x.provider = a.provider AND x.account = a.address
                                     AND x.created_at > now() - interval '24 hours' AND mail.is_label_action(x.rule, x.action)
                                     AND NOT mail.action_gone(x.last_error)),
                   'tope_24h', mail.gmail_labels_daily_cap(a.address)) END,
               'freno', jsonb_build_object('usadas_24h', mail.rule_actions_24h(a.provider, a.address), 'tope_24h', 300),
               'acciones', jsonb_build_object(
                   'pendientes', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                    AND coalesce(x.rule, '') <> 'mailhub-etiquetas' AND x.status IN ('pending', 'running')),
                   'con_error', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                   AND coalesce(x.rule, '') <> 'mailhub-etiquetas' AND x.status = 'error'
                                   AND NOT mail.action_gone(x.last_error)))
           ) ORDER BY a.id), '[]'::jsonb)
      INTO v_cuentas
      FROM mail.accounts a;

    SELECT jsonb_build_object(
        'intereses', (
            SELECT jsonb_build_object(
                'version', mail.interest_version(),
                'pendientes', (SELECT count(*) FROM mail.emails e
                                WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results r
                                                   WHERE r.email_id = e.id)),
                'en_curso', count(*) FILTER (WHERE r.status = 'en_curso'),
                'con_error', count(*) FILTER (WHERE r.status = 'error'),
                'clasificados', count(*) FILTER (WHERE r.status = 'clasificado'),
                'hechos_1h', count(*) FILTER (WHERE r.status <> 'en_curso' AND r.updated_at > now() - interval '1 hour'),
                'seg_por_correo', round(avg(r.duration_ms) FILTER (WHERE r.status IN ('clasificado', 'error')
                                        AND r.updated_at > now() - interval '1 hour') / 1000.0, 1))
              FROM mail.interest_results r),
        'taxonomia', (
            SELECT jsonb_build_object(
                'version', mail.taxonomy_version(),
                'pendientes', (SELECT count(*) FROM mail.emails e
                                WHERE e.ingested_at >= now() - interval '6 hours' AND mail.taxonomy_labels(e) IS NULL),
                'en_curso', count(*) FILTER (WHERE r.status = 'en_curso'),
                'con_error', count(*) FILTER (WHERE r.status = 'error'),
                'clasificados', count(*) FILTER (WHERE r.status = 'clasificado'),
                'hechos_1h', count(*) FILTER (WHERE r.status IN ('clasificado', 'error') AND r.updated_at > now() - interval '1 hour'),
                'seg_por_correo', round(avg(r.duration_ms) FILTER (WHERE r.status IN ('clasificado', 'error')
                                        AND r.updated_at > now() - interval '1 hour') / 1000.0, 1))
              FROM mail.taxonomy_results r))
      INTO v_ia;

    SELECT jsonb_build_object(
        'adjuntos', coalesce((SELECT jsonb_object_agg(t.status, t.n)
                                FROM (SELECT a.status, count(*) AS n FROM mail.attachments a GROUP BY a.status) t), '{}'::jsonb),
        'embeddings_pendientes', (SELECT count(*) FROM mail.embedding_pending('qwen3-embedding:0.6b')),
        'ultimo_fin', (SELECT b.last_finished FROM mail.batch_runs b WHERE b.name = 'orquestador_lotes'),
        'ultimo_duracion_s', (SELECT b.last_stats->>'duracion_s' FROM mail.batch_runs b WHERE b.name = 'orquestador_lotes'))
      INTO v_lote;

    SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.cuando DESC), '[]'::jsonb)
      INTO v_errores
      FROM (
        (SELECT x.updated_at AS cuando, 'accion ' || x.action AS origen, c.id AS cuenta_id, x.rule AS regla,
                x.attempts AS intentos, panel.redactar(x.last_error) AS error
           FROM mail.actions x LEFT JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account
          WHERE x.status = 'error' AND NOT mail.action_gone(x.last_error)
          ORDER BY x.updated_at DESC LIMIT 8)
        UNION ALL
        (SELECT coalesce(h.last_error_at, h.updated_at), 'historico', c.id, NULL, h.errors_in_row,
                panel.redactar(regexp_replace(h.last_error, '^\d{4}-\d{2}-\d{2} \d{2}:\d{2} ', ''))
           FROM mail.history_import h LEFT JOIN mail.accounts c ON c.provider = h.provider AND c.address = h.account
          WHERE h.last_error IS NOT NULL AND h.errors_in_row > 0)
        UNION ALL
        (SELECT r.updated_at, 'ia taxonomia', NULL, NULL, r.attempts, panel.redactar(r.last_error)
           FROM mail.taxonomy_results r WHERE r.status = 'error' ORDER BY r.updated_at DESC LIMIT 3)
        UNION ALL
        (SELECT r.updated_at, 'ia intereses', NULL, NULL, r.attempts, panel.redactar(r.last_error)
           FROM mail.interest_results r WHERE r.status = 'error' ORDER BY r.updated_at DESC LIMIT 3)
        UNION ALL
        (SELECT x.updated_at, 'adjunto', NULL, NULL, x.attempts, panel.redactar(x.last_error)
           FROM mail.attachments x WHERE x.status = 'error' ORDER BY x.updated_at DESC LIMIT 3)
      ) t;

    RETURN jsonb_build_object(
        'generado', now(),
        'reglas', jsonb_build_object(
            'modo', mail.rules_mode(),
            'ajuste', (SELECT s.value FROM mail.settings s WHERE s.key = 'rules_mode'),
            'simulacro_hasta', (SELECT s.value FROM mail.settings s WHERE s.key = 'rules_simulation_until')),
        'cuentas', v_cuentas,
        'ia', v_ia,
        'lote13', v_lote,
        'n8n', panel.n8n_estado(),
        'errores', v_errores,
        'auditoria', coalesce((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.creado DESC)
                                 FROM (SELECT u.creado, u.accion, u.cuenta_id, u.antes, u.despues, u.cambio
                                         FROM panel.auditoria u ORDER BY u.creado DESC LIMIT 15) t), '[]'::jsonb));
END;
$$;

-- La de 042: categorías de Outlook por encolar, en cola, usadas y tope, como las etiquetas de Gmail.
CREATE OR REPLACE FUNCTION obs.cuentas()
RETURNS TABLE (cuenta text, proveedor text, activa boolean, historico_pendiente bigint, historico_en_curso bigint,
               historico_errores_seguidos int, etiquetas_por_encolar bigint, etiquetas_en_cola bigint,
               etiquetas_usadas_24h bigint, etiquetas_tope_24h int, freno_usadas_24h int, freno_tope_24h int,
               acciones_pendientes bigint, acciones_error bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT '#' || a.id,
           a.provider,
           a.enabled,
           (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = a.provider AND i.account = a.address AND i.state = 'pendiente'),
           (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = a.provider AND i.account = a.address AND i.state = 'pedido'),
           (SELECT h.errors_in_row FROM mail.history_import h WHERE h.provider = a.provider AND h.account = a.address),
           CASE WHEN a.provider IN ('gmail', 'outlook') AND a.enabled
                THEN (SELECT count(*) FROM mail.label_plan(a.provider, a.address) p WHERE cardinality(p.agregar) > 0) END,
           CASE WHEN a.provider IN ('gmail', 'outlook') THEN (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                                  AND x.rule = 'mailhub-etiquetas' AND x.status IN ('pending', 'running')) END,
           CASE WHEN a.provider IN ('gmail', 'outlook') THEN (SELECT count(*) FROM mail.actions x
                                                 WHERE x.source = 'rule' AND x.provider = a.provider AND x.account = a.address
                                                   AND x.created_at > now() - interval '24 hours' AND mail.is_label_action(x.rule, x.action)
                                                   AND NOT mail.action_gone(x.last_error)) END,
           CASE WHEN a.provider IN ('gmail', 'outlook') THEN mail.gmail_labels_daily_cap(a.address) END,
           mail.rule_actions_24h(a.provider, a.address),
           300,
           (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
              AND coalesce(x.rule, '') <> 'mailhub-etiquetas' AND x.status IN ('pending', 'running')),
           (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
              AND x.status = 'error' AND NOT mail.action_gone(x.last_error))
      FROM mail.accounts a
     ORDER BY a.id;
$$;

-- La de 046: tope de 24 h y por encolar también para las cuentas outlook.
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
         WHERE c.provider IN ('gmail', 'outlook') GROUP BY c.id, c.address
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
        SELECT 81, 'etiquetas', 'etiquetas_por_encolar #' || c.id, (SELECT count(*) FROM mail.label_plan(c.provider, c.address) p WHERE cardinality(p.agregar) > 0), NULL, NULL, 1
          FROM activa c WHERE c.provider IN ('gmail', 'outlook')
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
               greatest(0, coalesce((SELECT floor(extract(epoch FROM now() - max(k.hecha_en)) / 3600)::bigint
                           FROM obs.copias k WHERE k.ok), 99999)), 26, 50, 0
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
