-- 042: el registro de errores de n8n (workflow 18, #832) no puede fallar (#853). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--   * mail.log_n8n_error(p jsonb) sanea y recorta cada campo a las restricciones de mail.n8n_errors (ids alfanuméricos
--     de 1 a 36, textos redactados, error de 300 como mucho) y, ante cualquier excepción, guarda un registro mínimo:
--     execution_id, workflow_id y error_type 'resumen_fallido'. Nunca devuelve error al workflow 18.
--   * Un registro por ejecución: índice único parcial sobre execution_id; si llega otra vez, no se duplica y devuelve el
--     id existente. Si ya hubiera duplicados, se queda el primero.
--   * obs.invariantes(): la fila nueva de sql/invariantes.sql, registro_errores_fallido_24h (AVISO si el propio 18 falló
--     en las últimas 24 h). El resto, igual que en 041.
-- Deshacer: sql/deshacer/042-registro-errores-robusto.sql.

\set ON_ERROR_STOP on

DELETE FROM mail.n8n_errors e USING mail.n8n_errors f
 WHERE e.execution_id = f.execution_id AND e.id > f.id;
CREATE UNIQUE INDEX IF NOT EXISTS n8n_errors_execution_uidx ON mail.n8n_errors (execution_id) WHERE execution_id IS NOT NULL;

-- Id de n8n (texto o número) sin los caracteres que rechaza mail.n8n_errors y con 36 como mucho; cualquier otra cosa, NULL.
CREATE OR REPLACE FUNCTION mail.n8n_error_id(v jsonb, p_fuera text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN jsonb_typeof(v) IN ('string', 'number') THEN nullif(left(regexp_replace(v #>> '{}', p_fuera, '', 'g'), 36), '') END;
$$;

-- p: {execution_id, retry_of, workflow_id, workflow, mode, node, error_type, error} del workflow 18. Se redacta otra vez aquí.
-- Si p no es un objeto, el registro queda como resumen_fallido.
CREATE OR REPLACE FUNCTION mail.log_n8n_error(p jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_id   bigint;
    v_exec text;
    v_wf   text;
BEGIN
    BEGIN
        v_exec := mail.n8n_error_id(p->'execution_id', '[^A-Za-z0-9-]');
        v_wf := mail.n8n_error_id(p->'workflow_id', '[^A-Za-z0-9]');
        INSERT INTO mail.n8n_errors (execution_id, retry_of, workflow_id, workflow, mode, node, error_type, error)
        VALUES (v_exec,
                mail.n8n_error_id(p->'retry_of', '[^A-Za-z0-9-]'),
                v_wf,
                mail.redactar_error(p->>'workflow', 120), mail.redactar_error(p->>'mode', 20),
                mail.redactar_error(p->>'node', 120),
                CASE WHEN jsonb_typeof(p) = 'object' THEN mail.redactar_error(p->>'error_type', 80) ELSE 'resumen_fallido' END,
                coalesce(mail.redactar_error(p->>'error', 300), 'sin mensaje'))
        ON CONFLICT (execution_id) WHERE execution_id IS NOT NULL DO NOTHING
        RETURNING id INTO v_id;
    EXCEPTION WHEN OTHERS THEN
        INSERT INTO mail.n8n_errors (execution_id, workflow_id, error_type, error)
        VALUES (v_exec, v_wf, 'resumen_fallido', 'no se pudo guardar el resumen del error')
        ON CONFLICT (execution_id) WHERE execution_id IS NOT NULL DO NOTHING
        RETURNING id INTO v_id;
    END;
    IF v_id IS NULL AND v_exec IS NOT NULL THEN
        SELECT e.id INTO v_id FROM mail.n8n_errors e WHERE e.execution_id = v_exec;
    END IF;
    DELETE FROM mail.n8n_errors WHERE created_at < now() - interval '30 days';
    RETURN v_id;
END;
$$;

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
               mail.gmail_labels_daily_cap()::bigint AS tope_etiquetas,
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
        SELECT 40, 'topes', 'etiquetas_24h #' || c.id, count(a.id), (SELECT tope_etiquetas FROM cfg), (SELECT tope_etiquetas + 1 FROM cfg), 0
          FROM activa c
          LEFT JOIN mail.actions a ON a.provider = c.provider AND a.account = c.address AND a.source = 'rule'
               AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action)
               AND NOT mail.action_gone(a.last_error)
         WHERE c.provider = 'gmail' GROUP BY c.id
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

REVOKE ALL ON FUNCTION mail.n8n_error_id(jsonb, text), mail.log_n8n_error(jsonb), obs.invariantes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.log_n8n_error(jsonb) TO mail_app;
GRANT EXECUTE ON FUNCTION obs.invariantes() TO mail_grafana;
