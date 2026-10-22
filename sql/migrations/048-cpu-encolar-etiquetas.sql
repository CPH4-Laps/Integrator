-- 048: Postgres al 100 % de CPU por el encolado de etiquetas de Gmail (#889, pregunta del usuario del 22-oct, 11:10).
-- La aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.gmail_label_plan: el CTE w se inlineaba y mail.taxonomy_labels(e) se evaluaba una vez por cada uso de
--     w.quiere (≈3 por correo, ~35 000 llamadas por pasada con ~12 000 correos). Ahora es MATERIALIZED: una por correo,
--     mismas filas.
--   * mail.enqueue_gmail_labels: las tres cuentas la llaman cada minuto (nodo «04 · Encolar etiquetas» de los 00) y
--     cada llamada recorre todas las cuentas Gmail; se encadenaban tras el advisory lock 769028 y Postgres no paraba.
--     La pasada completa pasa a mail.enqueue_gmail_labels_pasada (sin cambios) y la función de siempre solo la repite
--     si la anterior terminó hace al menos mail.settings 'gmail_labels_min_interval_s' segundos (45; 0 = siempre);
--     si no, devuelve {"encoladas": 0, "motivo": "reciente"}. El fin de cada pasada queda en mail.batch_runs
--     'encolar_etiquetas'. El executor reserva 20 por cuenta y minuto, así que el ritmo de etiquetado no cambia.
--   * mail.taxonomy_domain_in: busca los sufijos del dominio por la clave primaria de mail.taxonomy_domains en vez de
--     recorrer la tabla en cada llamada (~10 por correo); mismo resultado (dominio exacto o subdominio).
--   * mail.sender_rule_label pasa a plpgsql (plan cacheado): ~4 veces menos CPU con el mismo resultado.
--   * obs.ia y panel.estado: el pendiente de 17 solo mira lo ingerido en las últimas 6 h (único caso en que
--     mail.taxonomy_labels devuelve NULL); mismo número.

CREATE OR REPLACE FUNCTION mail.gmail_label_plan(p_account text)
RETURNS TABLE(email_id bigint, received_at timestamp with time zone, agregar text[], quitar text[])
LANGUAGE sql STABLE AS $$
    WITH e AS (
        SELECT x.* FROM mail.emails x
         WHERE x.provider = 'gmail' AND x.account = p_account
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

CREATE OR REPLACE FUNCTION mail.taxonomy_domain_in(p_domain text, p_grupo text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT p_domain <> '' AND EXISTS (
        SELECT 1 FROM mail.taxonomy_domains d
         WHERE d.grupo = p_grupo
           AND d.domain = ANY (ARRAY(SELECT array_to_string(p[i:], '.')
                                       FROM (SELECT string_to_array(p_domain, '.') AS p) s, generate_subscripts(s.p, 1) i)));
$$;

-- La de 047 en plpgsql: misma consulta, pero con el plan guardado en la sesión en vez de planificarla en cada correo.
CREATE OR REPLACE FUNCTION mail.sender_rule_label(e mail.emails) RETURNS text
LANGUAGE plpgsql STABLE AS $$
BEGIN
    RETURN (SELECT r.label
              FROM mail.sender_rules r JOIN mail.accounts a ON a.id = r.account_id
             WHERE r.estado = 'activa' AND a.provider = e.provider AND a.address = e.account
               AND mail.sender_rule_match(mail.email_domain(e.from_addr), r.domain)
             ORDER BY length(r.domain) DESC, CASE r.origen WHEN 'manual' THEN 0 WHEN 'dominio' THEN 1 ELSE 2 END
             LIMIT 1);
END;
$$;

DO $$
BEGIN
    IF to_regprocedure('mail.enqueue_gmail_labels_pasada(integer)') IS NULL THEN
        ALTER FUNCTION mail.enqueue_gmail_labels(integer) RENAME TO enqueue_gmail_labels_pasada;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'mail.settings'::regclass
                                                 AND conname = 'settings_gmail_labels_min_interval_s_check') THEN
        ALTER TABLE mail.settings ADD CONSTRAINT settings_gmail_labels_min_interval_s_check
            CHECK (key <> 'gmail_labels_min_interval_s' OR (value ~ '^[0-9]{1,3}$' AND value::int <= 600));
    END IF;
END $$;

INSERT INTO mail.settings (key, value) VALUES ('gmail_labels_min_interval_s', '45') ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION mail.enqueue_gmail_labels(p_limit integer DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_espera int := coalesce((SELECT s.value::int FROM mail.settings s WHERE s.key = 'gmail_labels_min_interval_s'), 45);
    v_fin    timestamptz;
    v_ini    timestamptz;
    v_r      jsonb;
BEGIN
    IF mail.rules_mode() <> 'activo' THEN
        RETURN mail.enqueue_gmail_labels_pasada(p_limit);
    END IF;
    PERFORM pg_advisory_xact_lock(769028);
    -- clock_timestamp y no now(): quien esperaba el lock mientras otra cuenta hacía la pasada también se la salta.
    v_ini := clock_timestamp();
    SELECT b.last_finished INTO v_fin FROM mail.batch_runs b WHERE b.name = 'encolar_etiquetas';
    IF v_espera > 0 AND v_fin > v_ini - make_interval(secs => v_espera) THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reciente', 'cuentas', '[]'::jsonb);
    END IF;
    v_r := mail.enqueue_gmail_labels_pasada(p_limit);
    INSERT INTO mail.batch_runs AS b (name, last_started, last_finished, last_stats)
    VALUES ('encolar_etiquetas', v_ini, clock_timestamp(),
            jsonb_build_object('encoladas', v_r->'encoladas',
                               'duracion_ms', round(extract(epoch FROM clock_timestamp() - v_ini) * 1000)))
    ON CONFLICT (name) DO UPDATE
       SET last_started = EXCLUDED.last_started, last_finished = EXCLUDED.last_finished, last_stats = EXCLUDED.last_stats;
    RETURN v_r;
END;
$$;

REVOKE ALL ON FUNCTION mail.enqueue_gmail_labels(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.enqueue_gmail_labels(integer) TO mail_app;
REVOKE ALL ON FUNCTION mail.enqueue_gmail_labels_pasada(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.enqueue_gmail_labels_pasada(integer) TO mail_app;

-- Las de 047 con el mismo pendiente de 17, contado solo entre lo ingerido en las últimas 6 h: taxonomy_labels solo
-- devuelve NULL ahí, y así no se calcula para todo el correo en cada refresco del panel y de Grafana.
CREATE OR REPLACE FUNCTION obs.ia()
RETURNS TABLE (cola text, pendientes bigint, en_curso bigint, con_error bigint, hechos_1h bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT 'intereses',
           (SELECT count(*) FROM mail.emails e
             WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results r WHERE r.email_id = e.id)),
           count(*) FILTER (WHERE r.status = 'en_curso'),
           count(*) FILTER (WHERE r.status = 'error'),
           count(*) FILTER (WHERE r.status <> 'en_curso' AND r.updated_at > now() - interval '1 hour')
      FROM mail.interest_results r
    UNION ALL
    SELECT 'taxonomia',
           (SELECT count(*) FROM mail.emails e
             WHERE e.ingested_at >= now() - interval '6 hours' AND mail.taxonomy_labels(e) IS NULL),
           count(*) FILTER (WHERE r.status = 'en_curso'),
           count(*) FILTER (WHERE r.status = 'error'),
           count(*) FILTER (WHERE r.status IN ('clasificado', 'error') AND r.updated_at > now() - interval '1 hour')
      FROM mail.taxonomy_results r
    UNION ALL
    SELECT 'embeddings', (SELECT count(*) FROM mail.embedding_pending('qwen3-embedding:0.6b')), NULL, NULL, NULL;
$$;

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
