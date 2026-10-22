-- 042: tope de etiquetas de Gmail temporal por cuenta, con caducidad (#852, petición del usuario del 22-oct). La aplica
-- scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.gmail_labels_cap_temp: como mucho un ajuste por cuenta (tope de 0 a 20000 y "hasta", como mucho 7 días después
--     de crearlo). Solo lo escribe el superusuario; mail_app, mail_reader y los demás roles no tienen ningún permiso.
--   * mail.gmail_labels_daily_cap(cuenta): el tope de esa cuenta mientras su ajuste esté vigente; caducado o sin ajuste,
--     el global de la 029 (gmail_labels_daily_cap, 3000). Al pasar "hasta" vuelve solo, sin borrar nada.
--   * Lo usan mail.enqueue_gmail_labels (la de 035, con el tope calculado por cuenta), panel.estado (037),
--     obs.cuentas y obs.invariantes (041), sql/invariantes.sql y sql/conteos-colas.sql: el resto, igual.
--   * Sigue: 50 por llamada a 04 y pausa de 10 min ante 429/5xx/cuota, freno de 300 y regla del 50 % para lo que no es
--     etiqueta, D35, modo estricto y política M365 sin cambios.
--
-- Subir una cuenta (superusuario, por #id; vuelve sola al global al llegar "hasta"):
--   INSERT INTO mail.gmail_labels_cap_temp (account_id, cap, hasta, motivo) VALUES (<id>, 6000, now() + interval '24 hours', '#852')
--   ON CONFLICT (account_id) DO UPDATE SET cap = EXCLUDED.cap, hasta = EXCLUDED.hasta, motivo = EXCLUDED.motivo, created_at = now();
-- Volver antes al global: DELETE FROM mail.gmail_labels_cap_temp WHERE account_id = <id>;

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS mail.gmail_labels_cap_temp (
    account_id int PRIMARY KEY REFERENCES mail.accounts (id) ON DELETE CASCADE,
    cap        int NOT NULL CHECK (cap BETWEEN 0 AND 20000),
    hasta      timestamptz NOT NULL,
    motivo     text CHECK (length(motivo) <= 200),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT gmail_labels_cap_temp_hasta_check CHECK (hasta > created_at AND hasta <= created_at + interval '7 days')
);
REVOKE ALL ON TABLE mail.gmail_labels_cap_temp FROM PUBLIC;

CREATE OR REPLACE FUNCTION mail.gmail_labels_daily_cap(p_account text) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce((SELECT t.cap FROM mail.gmail_labels_cap_temp t JOIN mail.accounts a ON a.id = t.account_id
                      WHERE a.provider = 'gmail' AND a.address = p_account AND t.hasta > now()),
                    mail.gmail_labels_daily_cap());
$$;
REVOKE ALL ON FUNCTION mail.gmail_labels_daily_cap(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.gmail_labels_daily_cap(text) TO mail_app;

-- La de 035 con el tope de cada cuenta.
CREATE OR REPLACE FUNCTION mail.enqueue_gmail_labels(p_limit int DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_limit    int := least(greatest(coalesce(p_limit, 20), 0), 50);
    v_mode     text := mail.rules_mode();
    v_cap      int;
    v_names    jsonb := (SELECT jsonb_agg(m.name ORDER BY m.orden) FROM mail.gmail_managed_labels m);
    v_acc      text;
    v_used     int;
    v_budget   int;
    v_unmapped text[];
    v_n        int;
    v_k        int;
    v_pend     int;
    v_added    int;
    v_total    int := 0;
    v_cuentas  jsonb := '[]'::jsonb;
    v_motivo   text;
    v_papelera boolean;
    v_sweep    mail.gmail_sweeps%ROWTYPE;
BEGIN
    IF v_mode <> 'activo' THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reglas_' || v_mode);
    END IF;
    PERFORM pg_advisory_xact_lock(769028);

    FOR v_acc IN SELECT a.address FROM mail.accounts a WHERE a.provider = 'gmail' AND a.enabled ORDER BY a.address LOOP
        v_motivo := NULL;
        v_n := 0;
        v_added := 0;
        v_pend := 0;
        v_cap := mail.gmail_labels_daily_cap(v_acc);
        SELECT count(*) INTO v_used
          FROM mail.actions a
         WHERE a.source = 'rule' AND a.provider = 'gmail' AND a.account = v_acc
           AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action)
           AND NOT mail.action_gone(a.last_error);
        v_budget := least(v_limit, v_cap - v_used);
        SELECT coalesce(a.gmail_trash_candidates, true) INTO v_papelera FROM mail.accounts a WHERE a.provider = 'gmail' AND a.address = v_acc;

        -- Nada sobre correos borrados en Gmail: lo que quede en cola se cancela (no gasta freno ni tope).
        UPDATE mail.actions a SET status = 'error', attempts = 99, last_error = 'borrado en Gmail: cancelada', updated_at = now()
          FROM mail.gmail_deleted d
         WHERE d.email_id = a.email_id AND a.provider = 'gmail' AND a.account = v_acc
           AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3));

        -- Barrido de borrados (antes de etiquetar y luego una vez al día): una página de ids por vez.
        SELECT * INTO v_sweep FROM mail.gmail_sweeps WHERE provider = 'gmail' AND account = v_acc;
        IF NOT FOUND OR (v_sweep.state IN ('terminado', 'sospechoso') AND v_sweep.finished_at < now() - interval '24 hours') THEN
            INSERT INTO mail.gmail_sweeps (provider, account, state) VALUES ('gmail', v_acc, 'pendiente')
            ON CONFLICT (provider, account) DO UPDATE SET state = 'pendiente', page_token = NULL, updated_at = now();
            SELECT * INTO v_sweep FROM mail.gmail_sweeps WHERE provider = 'gmail' AND account = v_acc;
        END IF;

        IF v_sweep.state IN ('pendiente', 'listando') THEN
            v_pend := 0;
            IF v_budget <= 0 THEN
                v_motivo := 'tope_etiquetas_24h';
            ELSIF NOT EXISTS (SELECT 1 FROM mail.actions a
                               WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'list_ids'
                                 AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3))) THEN
                IF v_sweep.state = 'pendiente' THEN
                    DELETE FROM mail.gmail_sweep_ids WHERE provider = 'gmail' AND account = v_acc;
                    UPDATE mail.gmail_sweeps SET state = 'listando', started_at = now(), finished_at = NULL, pages = 0,
                                                 listed = 0, marked = NULL, page_token = NULL, updated_at = now()
                     WHERE provider = 'gmail' AND account = v_acc;
                END IF;
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                VALUES ('gmail', v_acc, 'list_ids',
                        CASE WHEN v_sweep.state = 'listando' AND v_sweep.page_token IS NOT NULL
                             THEN jsonb_build_object('pageToken', v_sweep.page_token) ELSE '{}'::jsonb END,
                        'rule', 'mailhub-etiquetas');
                v_n := 1;
                v_motivo := 'comprobando_borrados';
            ELSE
                v_motivo := 'comprobando_borrados';
            END IF;
        ELSE
        DROP TABLE IF EXISTS pg_temp.plan_etiquetas;
        CREATE TEMP TABLE plan_etiquetas ON COMMIT DROP AS SELECT * FROM mail.gmail_label_plan(v_acc);
        SELECT count(*) INTO v_pend FROM plan_etiquetas;

        IF v_budget <= 0 THEN
            v_motivo := 'tope_etiquetas_24h';
        ELSIF EXISTS (SELECT 1 FROM mail.actions a
                       WHERE a.provider = 'gmail' AND a.account = v_acc AND a.rule = 'mailhub-etiquetas'
                         AND a.status = 'error' AND a.updated_at > now() - interval '10 minutes'
                         AND (mail.gmail_label_retry_error(a.last_error) OR coalesce(a.last_error, '') ~* '(reconnect|invalid_grant|HTTP 401)')
                         AND coalesce(a.last_error, '') !~* 'invalid label') THEN
            v_motivo := 'backoff_api';
        ELSIF EXISTS (SELECT 1 FROM mail.actions a
                       WHERE a.provider = 'gmail' AND a.account = v_acc AND a.rule = 'mailhub-etiquetas'
                         AND a.action IN ('sync_labels', 'create_label', 'patch_label', 'check_label', 'delete_label')
                         AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3))) THEN
            v_motivo := 'esperando_etiquetas';
        ELSE
            -- 1. Todas las etiquetas de la taxonomía existen en Gmail (las padre primero). Si falta alguna, se leen las de
            -- Gmail (como mucho cada 30 min) y se crean las que sigan faltando, con su color.
            SELECT coalesce(array_agg(m.name ORDER BY position('/' IN m.name) > 0, m.orden), '{}') INTO v_unmapped
              FROM mail.gmail_managed_labels m
             WHERE m.kind = 'taxonomia'
               AND (v_papelera OR m.name <> '10 ARCHIVO Y CONTROL/Candidato a papelera')
               AND NOT EXISTS (SELECT 1 FROM mail.gmail_labels g WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = m.name);
            IF cardinality(v_unmapped) > 0 THEN
                IF NOT EXISTS (SELECT 1 FROM mail.actions a
                                WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'sync_labels'
                                  AND a.status = 'done' AND a.executed_at > now() - interval '30 minutes') THEN
                    INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                    VALUES ('gmail', v_acc, 'sync_labels', jsonb_build_object('names', v_names), 'rule', 'mailhub-etiquetas');
                    v_n := 1;
                    v_motivo := 'leyendo_etiquetas';
                ELSE
                    INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                    SELECT 'gmail', v_acc, 'create_label',
                           jsonb_build_object('name', m.name) || CASE WHEN m.bg IS NULL THEN '{}'::jsonb
                               ELSE jsonb_build_object('color', jsonb_build_object('backgroundColor', m.bg, 'textColor', m.fg)) END,
                           'rule', 'mailhub-etiquetas'
                      FROM unnest(v_unmapped) WITH ORDINALITY u (n, i)
                      JOIN mail.gmail_managed_labels m ON m.name = u.n
                     WHERE NOT EXISTS (SELECT 1 FROM mail.actions a
                                        WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'create_label'
                                          AND a.payload->>'name' = m.name AND a.status = 'error'
                                          AND a.created_at > now() - interval '1 hour')
                     ORDER BY u.i
                     LIMIT v_budget;
                    GET DIAGNOSTICS v_n = ROW_COUNT;
                    v_motivo := CASE WHEN v_n > 0 THEN 'creando_etiquetas' ELSE 'esperando_etiquetas' END;
                END IF;
                v_budget := v_budget - v_n;
            END IF;

            -- 2. Colores: una sola vez por etiqueta que exista con otro color (si luego el usuario lo cambia, se respeta).
            IF v_budget > 0 AND cardinality(v_unmapped) = 0 THEN
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                SELECT 'gmail', v_acc, 'patch_label',
                       jsonb_build_object('labelId', g.label_id, 'name', m.name,
                                          'color', jsonb_build_object('backgroundColor', m.bg, 'textColor', m.fg)),
                       'rule', 'mailhub-etiquetas'
                  FROM mail.gmail_managed_labels m
                  JOIN mail.gmail_labels g ON g.provider = 'gmail' AND g.account = v_acc AND g.name = m.name
                 WHERE m.bg IS NOT NULL AND (g.bg IS DISTINCT FROM m.bg OR g.fg IS DISTINCT FROM m.fg)
                   AND NOT EXISTS (SELECT 1 FROM mail.actions a
                                    WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'patch_label'
                                      AND a.payload->>'name' = m.name
                                      AND (a.status = 'done' OR a.created_at > now() - interval '6 hours'))
                 ORDER BY m.orden
                 LIMIT v_budget;
                GET DIAGNOSTICS v_k = ROW_COUNT;
                v_n := v_n + v_k;
                v_budget := v_budget - v_k;
            END IF;

            -- 3. Un messages.modify por correo: añadir y quitar a la vez, del más reciente al más antiguo. Solo con todos
            -- los ids de lo que se añade; lo que se quita sin id (etiqueta ya borrada) se olvida en finish_action.
            IF v_budget > 0 THEN
                INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
                SELECT 'gmail', v_acc, p.email_id, 'add_labels',
                       jsonb_build_object('labelIds', to_jsonb(coalesce(ia.ids, '{}')), 'labelNames', to_jsonb(p.agregar),
                                          'removeLabelIds', to_jsonb(coalesce(iq.ids, '{}')), 'removeLabelNames', to_jsonb(p.quitar)),
                       'rule', 'mailhub-etiquetas'
                  FROM plan_etiquetas p
                  LEFT JOIN LATERAL (SELECT array_agg(g.label_id ORDER BY g.name) AS ids, count(*) AS n FROM mail.gmail_labels g
                                      WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = ANY (p.agregar)) ia ON true
                  LEFT JOIN LATERAL (SELECT array_agg(g.label_id ORDER BY g.name) AS ids FROM mail.gmail_labels g
                                      WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = ANY (p.quitar)) iq ON true
                 WHERE coalesce(ia.n, 0) = cardinality(p.agregar)
                 ORDER BY p.received_at DESC, p.email_id DESC
                 LIMIT v_budget;
                GET DIAGNOSTICS v_added = ROW_COUNT;
                v_n := v_n + v_added;
                v_budget := v_budget - v_added;
                IF v_added > 0 THEN
                    v_motivo := 'etiquetando';
                END IF;
            END IF;

            -- 4. Etiquetas antiguas que ningún correo conserva: comprobar en Gmail que están vacías y borrarlas
            -- (mailhub, la padre, la última).
            IF v_budget > 0 AND NOT EXISTS (SELECT 1 FROM plan_etiquetas p WHERE p.quitar && ARRAY(
                       SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'antigua')) THEN
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                SELECT 'gmail', v_acc,
                       CASE WHEN g.checked_at > now() - interval '30 minutes' AND g.messages_total = 0 THEN 'delete_label'
                            ELSE 'check_label' END,
                       jsonb_build_object('labelId', g.label_id, 'name', g.name), 'rule', 'mailhub-etiquetas'
                  FROM mail.gmail_labels g
                  JOIN mail.gmail_managed_labels m ON m.name = g.name AND m.kind = 'antigua'
                 WHERE g.provider = 'gmail' AND g.account = v_acc
                   AND NOT EXISTS (SELECT 1 FROM mail.gmail_label_applied ap JOIN mail.emails e ON e.id = ap.email_id
                                    WHERE ap.name = g.name AND e.provider = 'gmail' AND e.account = v_acc
                                      AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id))
                   AND (g.name <> 'mailhub' OR NOT EXISTS (SELECT 1 FROM mail.gmail_labels h
                                                           WHERE h.provider = 'gmail' AND h.account = v_acc AND h.name LIKE 'mailhub/%'))
                   -- Una con mensajes que no son de mailhub (puestos a mano) se deja: se vuelve a mirar cada 6 h.
                   AND (g.checked_at IS NULL OR g.messages_total = 0 OR g.checked_at < now() - interval '6 hours')
                   AND NOT EXISTS (SELECT 1 FROM mail.actions a
                                    WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action IN ('check_label', 'delete_label')
                                      AND a.payload->>'labelId' = g.label_id AND a.created_at > now() - interval '30 minutes'
                                      AND NOT (a.action = 'check_label' AND a.status = 'done'))
                 ORDER BY g.name = 'mailhub', g.name
                 LIMIT v_budget;
                GET DIAGNOSTICS v_k = ROW_COUNT;
                v_n := v_n + v_k;
                IF v_k > 0 AND v_motivo IS NULL THEN
                    v_motivo := 'borrando_antiguas';
                END IF;
            END IF;
            IF v_motivo IS NULL THEN
                v_motivo := CASE WHEN v_pend = 0 THEN 'al_dia' ELSE 'esperando_etiquetas' END;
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

-- La de 037 con el tope de cada cuenta.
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
                              'ultimo_error', panel.redactar(h.last_error),
                              'ultimo_paso', h.last_step_at, 'terminado', h.finished_at,
                              'listados', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account),
                              'importados', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'importado'),
                              'pendientes', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pendiente'),
                              'en_curso', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pedido'),
                              'omitidos', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'omitido'))
                     FROM mail.history_import h WHERE h.provider = a.provider AND h.account = a.address),
               'etiquetas', CASE WHEN a.provider = 'gmail' THEN (
                   SELECT jsonb_build_object('por_encolar', count(*) FILTER (WHERE cardinality(p.agregar) > 0),
                                             'por_quitar', count(*) FILTER (WHERE cardinality(p.quitar) > 0))
                     FROM mail.gmail_label_plan(a.address) p) || jsonb_build_object(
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
                'version', 'int-v2',
                'pendientes', (SELECT count(*) FROM mail.emails e
                                WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results r
                                                   WHERE r.email_id = e.id AND r.prompt_version = 'int-v2')),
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
                'pendientes', (SELECT count(*) FROM mail.emails e WHERE mail.taxonomy_labels(e) IS NULL),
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
        (SELECT h.updated_at, 'historico', c.id, NULL, h.errors_in_row, panel.redactar(h.last_error)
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

-- Las de 041 con el tope de cada cuenta.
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
           CASE WHEN a.provider = 'gmail' AND a.enabled THEN (SELECT count(*) FROM mail.gmail_labels_missing(a.address)) END,
           CASE WHEN a.provider = 'gmail' THEN (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                                  AND x.rule = 'mailhub-etiquetas' AND x.status IN ('pending', 'running')) END,
           CASE WHEN a.provider = 'gmail' THEN (SELECT count(*) FROM mail.actions x
                                                 WHERE x.source = 'rule' AND x.provider = a.provider AND x.account = a.address
                                                   AND x.created_at > now() - interval '24 hours' AND mail.is_label_action(x.rule, x.action)
                                                   AND NOT mail.action_gone(x.last_error)) END,
           CASE WHEN a.provider = 'gmail' THEN mail.gmail_labels_daily_cap(a.address) END,
           mail.rule_actions_24h(a.provider, a.address),
           300,
           (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
              AND coalesce(x.rule, '') <> 'mailhub-etiquetas' AND x.status IN ('pending', 'running')),
           (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
              AND x.status = 'error' AND NOT mail.action_gone(x.last_error))
      FROM mail.accounts a
     ORDER BY a.id;
$$;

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
        SELECT 80, 'etiquetas', 'reglas_no_activas', (mail.rules_mode() <> 'activo')::int::bigint, 1, NULL, 0
        UNION ALL
        SELECT 81, 'etiquetas', 'etiquetas_por_encolar #' || c.id, (SELECT count(*) FROM mail.gmail_labels_missing(c.address)), NULL, NULL, 1
          FROM activa c WHERE c.provider = 'gmail'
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
    )
    SELECT r.area::text, r.nombre::text, CASE WHEN r.fallo IS NOT NULL THEN 'alta' ELSE 'media' END, r.valor::bigint,
           coalesce(nullif(concat_ws(';', 'aviso>=' || r.aviso, 'fallo>=' || r.fallo), ''), 'tendencia'),
           CASE WHEN r.fallo IS NOT NULL AND r.valor >= r.fallo THEN 'FALLO'
                WHEN r.aviso IS NOT NULL AND r.valor >= r.aviso THEN 'AVISO' ELSE 'OK' END,
           r.tendencia = 1
      FROM r ORDER BY r.orden, r.nombre;
END;
$$;
