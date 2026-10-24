-- 061: el panel vuelve a conectar con Postgres (#970). panel.estado() tardaba unos 41 s con el correo del 23-oct y el
-- rol mail_panel corta a los 30 s, así que la pestaña Estado decía «Postgres: La base de datos tardo demasiado». Unos
-- 31 s eran mail.label_plan() de cada cuenta Gmail y Outlook, que evalúa mail.taxonomy_labels() sobre todos sus correos
-- solo para dar «por encolar» y «por quitar». La aplica scripts/migrate.ps1 como superusuario, en una transacción y una
-- sola vez; volver a ejecutarla no cambia nada. No toca la taxonomía, los topes, el freno ni las reglas.
--
--   * panel.estado(): la de 053 sin mail.label_plan(); las etiquetas de cada cuenta traen el resto de números de siempre.
--   * panel.etiquetas_plan(cuenta): por encolar y por quitar de una cuenta Gmail u Outlook (solo números, sin dirección).
--     El servidor del panel la llama cuenta a cuenta, en segundo plano y con caché propia, y la mezcla en el estado.
--   * mail_panel pasa de 30 s a 60 s de statement_timeout: el plan de la cuenta más grande ya tarda más de 10 s.
-- Deshacer: sql/deshacer/061-panel-estado-sin-plan.sql.

\set ON_ERROR_STOP on

-- Panel (la de 053) sin el plan de etiquetas ---------------------------------------------------------------------------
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
               'etiquetas', CASE WHEN a.provider IN ('gmail', 'outlook') THEN jsonb_build_object(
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
               'carpetas', CASE WHEN a.provider = 'outlook' THEN (
                   SELECT jsonb_build_object(
                              'modo', 'solo_lectura',
                              'marcar_leido', a.outlook_marcar_leido,
                              'importar_otras', a.outlook_importar_carpetas,
                              'estado', s.state, 'leidas_en', s.finished_at, 'errores_seguidos', coalesce(s.errors_in_row, 0),
                              'ultimo_error', panel.redactar(s.last_error),
                              'total', (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address),
                              'inventario', coalesce((
                                  SELECT jsonb_agg(jsonb_build_object('ruta', f.path, 'conocida', f.well_known, 'total', f.total_items,
                                                                      'no_leidos', f.unread_items) ORDER BY f.path)
                                    FROM (SELECT * FROM mail.mail_folders x WHERE x.provider = a.provider AND x.account = a.address
                                           ORDER BY x.path LIMIT 300) f), '[]'::jsonb),
                              'otras_importados', (SELECT count(*) FROM mail.outlook_folder_ids i
                                                    WHERE i.provider = a.provider AND i.account = a.address AND i.state = 'importado'),
                              'otras_pendientes', (SELECT count(*) FROM mail.outlook_folder_ids i
                                                    WHERE i.provider = a.provider AND i.account = a.address AND i.state IN ('pendiente', 'pedido')),
                              'acciones_bloqueadas', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                                        AND x.status = 'error' AND x.last_error LIKE 'bloqueado%'),
                              'indice', jsonb_build_object(
                                  'activo', a.outlook_indice_remitentes,
                                  'carpetas_indexables', (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address AND f.indexable),
                                  'carpetas_indexadas', (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address AND f.indexable AND f.indexed_at IS NOT NULL),
                                  'remitentes_unicos', (SELECT count(DISTINCT o.sender) FROM mail.outlook_sender_folders o WHERE o.provider = a.provider AND o.account = a.address),
                                  'correos_indexados', (SELECT coalesce(sum(o.n), 0) FROM mail.outlook_sender_folders o WHERE o.provider = a.provider AND o.account = a.address),
                                  'carpetas_con_categoria', (SELECT count(*) FROM mail.outlook_folder_categories c WHERE c.provider = a.provider AND c.account = a.address AND c.activa),
                                  'correos_con_sugerencia', (SELECT count(*) FROM mail.outlook_email_suggestions g JOIN mail.emails e ON e.id = g.email_id
                                                              WHERE e.provider = a.provider AND e.account = a.address AND g.folder_id IS NOT NULL)))
                     FROM (SELECT 1) uno
                     LEFT JOIN mail.mail_folder_scans s ON s.provider = a.provider AND s.account = a.address) END,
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

CREATE OR REPLACE FUNCTION panel.etiquetas_plan(p_cuenta int) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object('id', a.id,
                              'por_encolar', count(p.email_id) FILTER (WHERE cardinality(p.agregar) > 0),
                              'por_quitar', count(p.email_id) FILTER (WHERE cardinality(p.quitar) > 0))
      FROM mail.accounts a
      LEFT JOIN LATERAL mail.label_plan(a.provider, a.address) p ON true
     WHERE a.id = p_cuenta AND a.provider IN ('gmail', 'outlook')
     GROUP BY a.id;
$$;

REVOKE ALL ON FUNCTION panel.etiquetas_plan(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel.etiquetas_plan(int) TO mail_panel;

ALTER ROLE mail_panel SET statement_timeout = '60s';
