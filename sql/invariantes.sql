-- Invariantes de los elementos asincronos de mailhub (#822): una fila por invariante, separada por |:
--   area | nombre | severidad (alta: puede dar FALLO; media: solo AVISO) | valor | umbral | estado (OK, AVISO, FALLO) | tendencia
-- tendencia = 1 marca las colas que scripts/verificar-invariantes.ps1 compara con la ejecucion anterior (si no bajan, AVISO).
-- Lo ejecuta scripts/verificar-invariantes.ps1 (psql -f -, SQL por stdin) con el usuario del contenedor de Postgres, porque
-- mail_reader no lee las colas ni las tablas de n8n: la sesion es de solo lectura (default_transaction_read_only y una
-- transaccion READ ONLY que se deshace) y la primera fila lo comprueba. No escribe, no crea objetos, no toma bloqueos de
-- escritura y no devuelve contenido: solo numeros, nombres fijos de invariante, #id de cuenta e id de workflow. Nunca
-- direcciones, asuntos, cuerpos, remitentes, nombres de archivo, textos de error ni ids de mensaje.
-- Umbrales y que mirar si falla: docs/invariantes.md. Necesita el esquema hasta la 051. Solo ASCII: va por stdin.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
\pset fieldsep '|'
\pset footer off
SET default_transaction_read_only = on;
BEGIN TRANSACTION READ ONLY;
-- 55 s: con 4 cuentas Gmail la consulta principal ya tarda ~29 s (#926); por debajo del idle de 60 s.
SET LOCAL statement_timeout = '55s';
SET LOCAL lock_timeout = '3s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SELECT current_setting('transaction_read_only') = 'on' AS solo_lectura
\gset
\if :solo_lectura

WITH cfg AS (
    SELECT coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false) AS reenvios_on,
           'qwen3-embedding:0.6b'::text AS modelo
), cuenta AS (
    SELECT a.id, a.provider, a.address, a.kind, a.enabled FROM mail.accounts a
), activa AS (
    SELECT * FROM cuenta WHERE enabled
), r (orden, area, nombre, valor, aviso, fallo, tendencia) AS (
    -- Sesion -------------------------------------------------------------------------------------------------------
    SELECT 0, 'sesion', 'sesion_escribible', (current_setting('transaction_read_only') <> 'on')::int::bigint,
           NULL::bigint, 1::bigint, 0
    -- Reservas dobles: dos claims activos sobre el mismo trabajo a la vez --------------------------------------------
    UNION ALL
    SELECT 10, 'reservas', 'acciones_reserva_doble', count(*), NULL, 1, 0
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
    -- Reservas y leases caducados sin liberar (minutos de la mas antigua) ------------------------------------------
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
    -- Acciones -----------------------------------------------------------------------------------------------------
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
    -- Transitorias que se siguen reintentando (045) y las que no se repiten solas por si se duplican.
    SELECT 36, 'acciones', 'acciones_reintentos_altos', count(*), 1, NULL, 0
      FROM mail.actions a JOIN activa c ON c.provider = a.provider AND c.address = a.account
     WHERE a.status = 'error' AND a.attempts BETWEEN 6 AND 98 AND mail.accion_reintentable(a.rule, a.action)
       AND mail.error_transitorio(a.last_error)
    UNION ALL
    SELECT 37, 'acciones', 'acciones_no_repetibles_en_error', count(*), 1, NULL, 0
      FROM mail.actions a
     WHERE a.status = 'error' AND a.attempts BETWEEN 3 AND 98 AND a.action IN ('forward', 'draft_reply', 'draft_new', 'create_filter')
       AND mail.error_transitorio(a.last_error)
    -- Outlook (051): acciones fuera de la lista blanca bloqueadas en 7 dias, o no permitidas que llegaron a ejecutarse.
    UNION ALL
    SELECT 38, 'acciones', 'outlook_acciones_bloqueadas_7d', count(*), NULL, 1, 0
      FROM mail.actions a
     WHERE a.provider = 'outlook' AND a.status = 'error' AND coalesce(a.last_error, '') LIKE 'bloqueado%'
       AND a.updated_at > now() - interval '7 days'
    UNION ALL
    SELECT 39, 'acciones', 'outlook_acciones_no_permitidas_hechas', count(*), NULL, 1, 0
      FROM mail.actions a
     WHERE a.provider = 'outlook' AND a.status IN ('running', 'done')
       AND a.action NOT IN ('sync_labels', 'create_label', 'patch_label', 'add_labels', 'check_marca', 'mark_read')
    -- Topes por cuenta en 24 h -------------------------------------------------------------------------------------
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
    -- Antivirus y adjuntos -----------------------------------------------------------------------------------------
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
    -- Error reintentable (045) que ya no se reintenta: 5 vueltas agotadas o sin binario.
    SELECT 56, 'antivirus', 'adjuntos_error_reintentos_agotados', count(*), 1, NULL, 0
      FROM mail.attachments x LEFT JOIN mail.attachment_retries r ON r.attachment_id = x.id
     WHERE x.status = 'error' AND mail.adjunto_error_reintentable(x.status_reason)
       AND (coalesce(r.requeues, 0) >= 5 OR x.storage_path IS NULL)
    UNION ALL
    -- Binarios vaciados por la retencion de 14 (011): con la retencion indefinida (066, #988, por defecto) ninguno.
    SELECT 57, 'antivirus', 'adjuntos_binarios_vaciados_retencion', count(*),
           CASE WHEN (SELECT s.value FROM mail.settings s WHERE s.key = 'attachments_binary_retention') = 'plazos' THEN 1 END,
           CASE WHEN (SELECT s.value FROM mail.settings s WHERE s.key = 'attachments_binary_retention') = 'plazos' THEN NULL ELSE 1 END, 0
      FROM mail.attachments x WHERE x.binary_purged_at IS NOT NULL
    -- Datos: duplicados, huerfanos y vectorizacion -----------------------------------------------------------------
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
    -- Historico por cuenta -----------------------------------------------------------------------------------------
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
    -- Ids que siguen sin llegar tras 6 intentos (045: ya no se omiten, se reintentan cada 6 h).
    SELECT 76, 'historico', 'historico_ids_muchos_intentos #' || coalesce(c.id::text, '?'),
           (SELECT count(*) FROM mail.history_import_ids i
             WHERE i.provider = h.provider AND i.account = h.account AND i.state IN ('pendiente', 'pedido') AND i.tries >= 6),
           1, NULL, 0
      FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
    UNION ALL
    -- Horas desde la ultima reconciliacion del correo nuevo (045, cada 6 h con el historico terminado).
    SELECT 77, 'historico', 'historico_reconciliacion_h #' || c.id,
           CASE WHEN h.state <> 'terminado' THEN 0
                ELSE greatest(0, floor(extract(epoch FROM now() - coalesce(h.reconciled_at, h.finished_at, h.started_at)) / 3600)) END::bigint,
           13, NULL, 0
      FROM mail.history_import h JOIN activa c ON c.provider = h.provider AND c.address = h.account
    UNION ALL
    -- Inventario de carpetas de Outlook (051, solo lectura): errores seguidos al leerlas.
    SELECT 78, 'historico', 'carpetas_outlook_errores_seguidos #' || c.id, s.errors_in_row::bigint, 3, NULL, 0
      FROM mail.mail_folder_scans s JOIN activa c ON c.provider = s.provider AND c.address = s.account
    -- Etiquetas de Gmail -------------------------------------------------------------------------------------------
    UNION ALL
    SELECT 80, 'etiquetas', 'reglas_no_activas', (mail.rules_mode() <> 'activo')::int::bigint, 1, NULL, 0
    UNION ALL
    SELECT 81, 'etiquetas', 'etiquetas_por_encolar #' || c.id, (SELECT count(*) FROM mail.gmail_labels_missing(c.address)), NULL, NULL, 1
      FROM activa c WHERE c.provider = 'gmail'
    UNION ALL
    -- Correos con un add_labels fallido sin remedio hace mas de 25 h que siguen sin esa etiqueta y sin otro en cola.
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
    -- Copias de seguridad (scripts\copia-diaria.ps1, 045) ------------------------------------------------------------
    UNION ALL
    SELECT 96, 'copias', 'copia_ultima_buena_h',
           greatest(0, coalesce((SELECT floor(extract(epoch FROM now() - max(k.hecha_en)) / 3600)::bigint
                       FROM obs.copias k WHERE k.ok), 99999)), 26, 50, 0
    UNION ALL
    SELECT 97, 'copias', 'copia_ultima_fallida',
           coalesce((SELECT (NOT k.ok)::int::bigint FROM obs.copias k ORDER BY k.hecha_en DESC, k.id DESC LIMIT 1), 0), NULL, 1, 0
)
SELECT r.area, r.nombre, CASE WHEN r.fallo IS NOT NULL THEN 'alta' ELSE 'media' END, r.valor,
       coalesce(nullif(concat_ws(';', 'aviso>=' || r.aviso, 'fallo>=' || r.fallo), ''), 'tendencia'),
       CASE WHEN r.fallo IS NOT NULL AND r.valor >= r.fallo THEN 'FALLO'
            WHEN r.aviso IS NOT NULL AND r.valor >= r.aviso THEN 'AVISO' ELSE 'OK' END,
       r.tendencia
  FROM r ORDER BY r.orden, r.nombre;

-- n8n (tablas del esquema public de la misma base): ejecuciones en curso, errores y ultima ejecucion de cada workflow
-- publicado con disparadores programados; latido de los leases programados de los workflows publicados. Solo ids,
-- estados y tiempos: no se lee execution_data.
SELECT to_regclass('public.execution_entity') IS NOT NULL AND to_regclass('public.workflow_entity') IS NOT NULL AS hay_n8n
\gset
\if :hay_n8n
WITH prog AS (
    -- Periodo en minutos de cada disparador programado de los workflows publicados.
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
SELECT r.area, r.nombre, CASE WHEN r.fallo IS NOT NULL THEN 'alta' ELSE 'media' END, r.valor,
       coalesce(nullif(concat_ws(';', 'aviso>=' || r.aviso, 'fallo>=' || r.fallo), ''), 'tendencia'),
       CASE WHEN r.fallo IS NOT NULL AND r.valor >= r.fallo THEN 'FALLO'
            WHEN r.aviso IS NOT NULL AND r.valor >= r.aviso THEN 'AVISO' ELSE 'OK' END,
       r.tendencia
  FROM r ORDER BY r.orden, r.nombre;
\endif
\else
-- Sin solo lectura no se consulta nada: una sola fila en FALLO y el script sale con 3.
SELECT 'sesion', 'sesion_escribible', 'alta', 1, 'fallo>=1', 'FALLO', 0;
\endif
ROLLBACK;
