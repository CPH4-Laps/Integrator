-- 037: panel local en React (#811, petición del usuario del 21-oct, 14:57). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * Rol mail_panel: el del servicio panel de docker compose. Sin acceso a ninguna tabla ni hereda de mail_reader
--     (que puede encolar borradores) ni de mail_app: solo EXECUTE sobre las funciones de este archivo. Se crea sin
--     LOGIN; scripts/panel.ps1 -Preparar le pone la clave PANEL_DB_PASSWORD de .env y el LOGIN.
--   * Esquema panel, solo para mail_panel. Funciones SECURITY DEFINER con search_path fijo y sin SQL dinámico:
--       panel.estado()           cuentas (#id, proveedor y dirección enmascarada a***@dominio), histórico, etiquetas,
--                                tope y freno de 24 h, IA local (16 y tramo 17), lote 13, n8n, errores técnicos
--                                redactados y modo de reglas. Solo conteos, estados y tiempos.
--       panel.etiquetas()        correos por categoría 01-10 y subetiqueta por cuenta, con los colores de la 035.
--       panel.buscar_correos(p)  y panel.correo(id): el buscador del panel (lo ve solo el usuario en su navegador).
--       panel.reglas_cambiar     pausar o activar las reglas de 03, como scripts\reglas-modo.ps1 -Pausar | -Activar.
--       panel.papelera_cambiar   candidato a papelera por cuenta, como scripts\candidato-papelera.ps1.
--       panel.historico_reintentar  quita la espera del histórico tras errores (errors_in_row = 0, retry_after = NULL).
--     Las tres que escriben dejan una fila en panel.auditoria (cuándo, acción, cuenta, antes, después, IP y navegador).

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_panel') THEN
        CREATE ROLE mail_panel NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
    END IF;
END $$;
ALTER ROLE mail_panel SET statement_timeout = '30s';
ALTER ROLE mail_panel SET lock_timeout = '5s';
ALTER ROLE mail_panel SET idle_in_transaction_session_timeout = '60s';

CREATE SCHEMA IF NOT EXISTS panel;
REVOKE ALL ON SCHEMA panel FROM PUBLIC;
GRANT USAGE ON SCHEMA panel TO mail_panel;

CREATE TABLE IF NOT EXISTS panel.auditoria (
    id        bigserial PRIMARY KEY,
    creado    timestamptz NOT NULL DEFAULT now(),
    accion    text NOT NULL CHECK (accion IN ('reglas_pausar', 'reglas_activar', 'papelera_activar', 'papelera_desactivar',
                                              'historico_reintentar')),
    cuenta_id int,
    antes     text CHECK (length(antes) <= 200),
    despues   text CHECK (length(despues) <= 200),
    cambio    boolean NOT NULL,
    ip        text CHECK (length(ip) <= 64),
    navegador text CHECK (length(navegador) <= 200)
);
CREATE INDEX IF NOT EXISTS auditoria_creado_idx ON panel.auditoria (creado DESC);
REVOKE ALL ON panel.auditoria FROM PUBLIC;

-- a***@dominio: la parte local nunca sale entera del panel salvo en el detalle de un correo.
CREATE OR REPLACE FUNCTION panel.enmascarar(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE WHEN p IS NULL THEN NULL
                WHEN position('@' IN p) < 2 THEN '***'
                ELSE left(p, 1) || '***@' || split_part(p, '@', 2) END;
$$;

-- Texto de error técnico sin direcciones ni identificadores largos, en una línea y cortado.
CREATE OR REPLACE FUNCTION panel.redactar(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT left(regexp_replace(regexp_replace(regexp_replace(coalesce(p, ''),
                '[^[:space:]@<>"'']+@[^[:space:]@<>"'']+', '<direccion>', 'g'),
                '[A-Za-z0-9_-]{24,}', '<id>', 'g'),
                '[[:space:]]+', ' ', 'g'), 200);
$$;

-- Estado de n8n desde sus propias tablas (esquema public): aparte para que un cambio de esquema de n8n no tumbe el panel.
CREATE OR REPLACE FUNCTION panel.n8n_estado() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v jsonb;
BEGIN
    SELECT jsonb_build_object(
        'publicados', (SELECT count(*) FROM public.workflow_entity w WHERE w.active),
        'errores_24h', (SELECT count(*) FROM public.execution_entity x
                         WHERE x.status IN ('error', 'crashed') AND x."startedAt" > now() - interval '24 hours'),
        'colgadas_10m', (SELECT count(*) FROM public.execution_entity x
                          WHERE x.status IN ('running', 'new') AND x."startedAt" < now() - interval '10 minutes'),
        'ultimos_errores', coalesce((
            SELECT jsonb_agg(jsonb_build_object('workflow', t.name, 'cuando', t.cuando, 'modo', t.mode) ORDER BY t.cuando DESC)
              FROM (SELECT left(w.name, 80) AS name, coalesce(x."stoppedAt", x."startedAt") AS cuando, x.mode
                      FROM public.execution_entity x
                      LEFT JOIN public.workflow_entity w ON w.id = x."workflowId"
                     WHERE x.status IN ('error', 'crashed') AND x."startedAt" > now() - interval '24 hours'
                     ORDER BY x."startedAt" DESC LIMIT 5) t), '[]'::jsonb))
      INTO v;
    RETURN v;
EXCEPTION WHEN undefined_table OR undefined_column THEN
    RETURN jsonb_build_object('error', 'esquema de n8n no reconocido');
END;
$$;

CREATE OR REPLACE FUNCTION panel.estado() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_cap      int := mail.gmail_labels_daily_cap();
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
                   'tope_24h', v_cap) END,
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

CREATE OR REPLACE FUNCTION panel.etiquetas() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
        'etiquetas', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'nombre', m.name, 'categoria', left(m.name, 2), 'subetiqueta', position('/' IN m.name) > 0,
                       'bg', coalesce(m.bg, c.bg), 'fg', coalesce(m.fg, c.fg), 'auto', m.auto) ORDER BY m.orden)
              FROM mail.gmail_managed_labels m
              LEFT JOIN mail.gmail_managed_labels c ON c.name = split_part(m.name, '/', 1)
             WHERE m.kind = 'taxonomia'), '[]'::jsonb),
        'cuentas', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', a.id, 'proveedor', a.provider, 'direccion', panel.enmascarar(a.address),
                       'correos', (SELECT count(*) FROM mail.emails e WHERE e.provider = a.provider AND e.account = a.address),
                       'por_etiqueta', coalesce((
                           SELECT jsonb_object_agg(t.name, t.n)
                             FROM (SELECT g.name, count(*) AS n
                                     FROM mail.gmail_label_applied g JOIN mail.emails e ON e.id = g.email_id
                                    WHERE e.provider = a.provider AND e.account = a.address
                                    GROUP BY g.name) t), '{}'::jsonb),
                       'por_categoria', coalesce((
                           SELECT jsonb_object_agg(t.cat, t.n)
                             FROM (SELECT left(g.name, 2) AS cat, count(DISTINCT g.email_id) AS n
                                     FROM mail.gmail_label_applied g JOIN mail.emails e ON e.id = g.email_id
                                    WHERE e.provider = a.provider AND e.account = a.address AND g.name ~ '^[0-9]{2} '
                                    GROUP BY 1) t), '{}'::jsonb)) ORDER BY a.id)
              FROM mail.accounts a WHERE a.provider = 'gmail'), '[]'::jsonb));
$$;

-- p: {cuenta (id), etiqueta (nombre administrado; incluye sus subetiquetas), desde, hasta (AAAA-MM-DD), q (texto),
--     limite (1-50, 25), desde_fila (0-10000)}. Devuelve una fila de más para saber si hay otra página.
CREATE OR REPLACE FUNCTION panel.buscar_correos(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_cuenta   int;
    v_etiqueta text := nullif(btrim(coalesce(p->>'etiqueta', '')), '');
    v_desde    date;
    v_hasta    date;
    v_q        text := nullif(btrim(coalesce(p->>'q', '')), '');
    v_like     text;
    v_limite   int := 25;
    v_fila     int := 0;
    v_filas    jsonb;
BEGIN
    IF nullif(p->>'cuenta', '') IS NOT NULL THEN
        IF p->>'cuenta' !~ '^[0-9]{1,9}$' THEN RAISE EXCEPTION 'panel: cuenta no valida' USING ERRCODE = '22023'; END IF;
        v_cuenta := (p->>'cuenta')::int;
    END IF;
    IF nullif(p->>'desde', '') IS NOT NULL THEN
        IF p->>'desde' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RAISE EXCEPTION 'panel: fecha no valida' USING ERRCODE = '22023'; END IF;
        v_desde := (p->>'desde')::date;
    END IF;
    IF nullif(p->>'hasta', '') IS NOT NULL THEN
        IF p->>'hasta' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RAISE EXCEPTION 'panel: fecha no valida' USING ERRCODE = '22023'; END IF;
        v_hasta := (p->>'hasta')::date;
    END IF;
    IF p->>'limite' ~ '^[0-9]{1,3}$' THEN v_limite := least(greatest((p->>'limite')::int, 1), 50); END IF;
    IF p->>'desde_fila' ~ '^[0-9]{1,5}$' THEN v_fila := least((p->>'desde_fila')::int, 10000); END IF;
    IF length(v_q) > 200 OR length(v_etiqueta) > 120 THEN
        RAISE EXCEPTION 'panel: filtro demasiado largo' USING ERRCODE = '22023';
    END IF;
    IF v_q IS NOT NULL THEN
        v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', t.id, 'cuenta_id', t.cuenta_id, 'recibido', t.received_at, 'de_nombre', t.from_name,
               'de', t.from_addr, 'asunto', t.subject, 'extracto', left(t.snippet, 200), 'adjuntos', t.has_attachments,
               'leido', t.is_read, 'borrado_en_gmail', t.borrado,
               'etiquetas', t.etiquetas) ORDER BY t.received_at DESC, t.id DESC), '[]'::jsonb)
      INTO v_filas
      FROM (
        SELECT e.id, a.id AS cuenta_id, e.received_at, e.from_name, e.from_addr, e.subject, e.snippet,
               e.has_attachments, e.is_read,
               EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id) AS borrado,
               coalesce((SELECT jsonb_agg(g.name ORDER BY g.name) FROM mail.gmail_label_applied g WHERE g.email_id = e.id),
                        '[]'::jsonb) AS etiquetas
          FROM mail.emails e
          JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
         WHERE (v_cuenta IS NULL OR a.id = v_cuenta)
           AND (v_desde IS NULL OR e.received_at >= v_desde::timestamptz)
           AND (v_hasta IS NULL OR e.received_at < (v_hasta + 1)::timestamptz)
           AND (v_etiqueta IS NULL OR EXISTS (
                    SELECT 1 FROM mail.gmail_label_applied g
                     WHERE g.email_id = e.id AND (g.name = v_etiqueta OR left(g.name, length(v_etiqueta) + 1) = v_etiqueta || '/')))
           AND (v_q IS NULL OR e.search @@ websearch_to_tsquery('simple', v_q)
                OR e.subject ILIKE v_like OR e.from_addr ILIKE v_like OR e.from_name ILIKE v_like)
         ORDER BY e.received_at DESC, e.id DESC
         LIMIT v_limite + 1 OFFSET v_fila) t;

    RETURN jsonb_build_object('filas', CASE WHEN jsonb_array_length(v_filas) > v_limite THEN v_filas - v_limite ELSE v_filas END,
                              'hay_mas', jsonb_array_length(v_filas) > v_limite, 'desde_fila', v_fila, 'limite', v_limite);
END;
$$;

CREATE OR REPLACE FUNCTION panel.correo(p_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
               'id', e.id, 'cuenta_id', a.id, 'cuenta', e.account, 'proveedor', e.provider, 'recibido', e.received_at,
               'de_nombre', e.from_name, 'de', e.from_addr, 'para', to_jsonb(e.to_addrs), 'cc', to_jsonb(e.cc_addrs),
               'asunto', e.subject, 'cuerpo', left(coalesce(e.body_text, e.snippet, ''), 200000),
               'cuerpo_cortado', length(coalesce(e.body_text, e.snippet, '')) > 200000,
               'adjuntos', e.has_attachments, 'leido', e.is_read, 'etiquetas_locales', to_jsonb(e.tags),
               'borrado_en_gmail', EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id),
               'etiquetas', coalesce((SELECT jsonb_agg(g.name ORDER BY g.name) FROM mail.gmail_label_applied g
                                       WHERE g.email_id = e.id), '[]'::jsonb),
               'archivos', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                                'nombre', x.filename, 'tipo', coalesce(x.detected_mime, x.declared_mime),
                                                'bytes', x.size_bytes, 'estado', x.status, 'en_linea', x.is_inline)
                                            ORDER BY x.part_index)
                                       FROM mail.attachments x WHERE x.email_id = e.id), '[]'::jsonb))
      FROM mail.emails e
      JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
     WHERE e.id = p_id;
$$;

-- Como scripts\reglas-modo.ps1: -Pausar pone rules_mode = 'pausado'; -Activar, 'activo' salvo que ya lo esté.
CREATE OR REPLACE FUNCTION panel.reglas_cambiar(p_modo text, p_ip text, p_navegador text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_antes  text := mail.rules_mode();
    v_cambio boolean;
BEGIN
    IF p_modo IS NULL OR p_modo NOT IN ('pausado', 'activo') THEN
        RAISE EXCEPTION 'panel: modo no valido' USING ERRCODE = '22023';
    END IF;
    v_cambio := v_antes <> p_modo;
    IF v_cambio THEN
        INSERT INTO mail.settings (key, value) VALUES ('rules_mode', p_modo)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
    END IF;
    INSERT INTO panel.auditoria (accion, antes, despues, cambio, ip, navegador)
    VALUES (CASE p_modo WHEN 'pausado' THEN 'reglas_pausar' ELSE 'reglas_activar' END, v_antes, mail.rules_mode(),
            v_cambio, left(p_ip, 64), left(p_navegador, 200));
    RETURN jsonb_build_object('antes', v_antes, 'ahora', mail.rules_mode(), 'cambio', v_cambio);
END;
$$;

-- Como scripts\candidato-papelera.ps1 -Cuenta <id> -Activar | -Desactivar (solo cuentas Gmail).
CREATE OR REPLACE FUNCTION panel.papelera_cambiar(p_cuenta int, p_activar boolean, p_ip text, p_navegador text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_antes boolean;
BEGIN
    IF p_activar IS NULL THEN RAISE EXCEPTION 'panel: falta el valor' USING ERRCODE = '22023'; END IF;
    SELECT a.gmail_trash_candidates INTO v_antes FROM mail.accounts a WHERE a.provider = 'gmail' AND a.id = p_cuenta FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'panel: no hay ninguna cuenta Gmail con ese id' USING ERRCODE = 'P0002';
    END IF;
    UPDATE mail.accounts SET gmail_trash_candidates = p_activar WHERE provider = 'gmail' AND id = p_cuenta;
    INSERT INTO panel.auditoria (accion, cuenta_id, antes, despues, cambio, ip, navegador)
    VALUES (CASE WHEN p_activar THEN 'papelera_activar' ELSE 'papelera_desactivar' END, p_cuenta,
            CASE WHEN v_antes THEN 'activado' ELSE 'desactivado' END, CASE WHEN p_activar THEN 'activado' ELSE 'desactivado' END,
            v_antes IS DISTINCT FROM p_activar, left(p_ip, 64), left(p_navegador, 200));
    RETURN jsonb_build_object('cuenta_id', p_cuenta, 'antes', v_antes, 'ahora', p_activar, 'cambio', v_antes IS DISTINCT FROM p_activar);
END;
$$;

-- Reset del backoff de mail.history_failed: el histórico vuelve a intentarlo en la siguiente vuelta del 00. No toca el
-- cursor, los ids ni el freno (history_step sigue esperando por reglas, cuenta desactivada o tope de 24 h).
CREATE OR REPLACE FUNCTION panel.historico_reintentar(p_cuenta int, p_ip text, p_navegador text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_provider text;
    v_account  text;
    v_errores  int;
    v_retry    timestamptz;
BEGIN
    SELECT a.provider, a.address INTO v_provider, v_account FROM mail.accounts a WHERE a.id = p_cuenta;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'panel: no hay ninguna cuenta con ese id' USING ERRCODE = 'P0002';
    END IF;
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    SELECT h.errors_in_row, h.retry_after INTO v_errores, v_retry
      FROM mail.history_import h WHERE h.provider = v_provider AND h.account = v_account FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'panel: esa cuenta no tiene importacion de historico' USING ERRCODE = 'P0002';
    END IF;
    UPDATE mail.history_import SET errors_in_row = 0, retry_after = NULL, updated_at = now()
     WHERE provider = v_provider AND account = v_account;
    INSERT INTO panel.auditoria (accion, cuenta_id, antes, despues, cambio, ip, navegador)
    VALUES ('historico_reintentar', p_cuenta,
            format('errores seguidos %s, reintento %s', v_errores, coalesce(to_char(v_retry, 'YYYY-MM-DD HH24:MI'), 'ninguno')),
            'errores seguidos 0, reintento ninguno', v_errores > 0 OR v_retry IS NOT NULL, left(p_ip, 64), left(p_navegador, 200));
    RETURN jsonb_build_object('cuenta_id', p_cuenta, 'errores_antes', v_errores, 'reintento_antes', v_retry,
                              'cambio', v_errores > 0 OR v_retry IS NOT NULL);
END;
$$;

REVOKE ALL ON FUNCTION panel.enmascarar(text), panel.redactar(text), panel.n8n_estado(), panel.estado(), panel.etiquetas(),
    panel.buscar_correos(jsonb), panel.correo(bigint), panel.reglas_cambiar(text, text, text),
    panel.papelera_cambiar(int, boolean, text, text), panel.historico_reintentar(int, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel.estado(), panel.etiquetas(), panel.buscar_correos(jsonb), panel.correo(bigint),
    panel.reglas_cambiar(text, text, text), panel.papelera_cambiar(int, boolean, text, text),
    panel.historico_reintentar(int, text, text) TO mail_panel;
