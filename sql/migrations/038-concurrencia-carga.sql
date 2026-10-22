-- 038: concurrencia y carga de los 00 (#818, petición del usuario del 21-oct, 18:59). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.try_lease_exclusivo(nombre, minutos, excluir): como mail.try_lease (001), pero solo si ninguno de los leases
--     de «excluir» está vigente, y de forma atómica (bloqueo consultivo entre la comprobación y la toma). Los tramos 16 y
--     17 la usan para no mandar a Ollama sus lotes a la vez: antes, 16 no miraba el lease de 17 y Ollama (un modelo
--     cargado y una petición a la vez) llegaba a tener 16 peticiones en cola. 13 sigue teniendo prioridad: 16 y 17 no
--     empiezan mientras 13 tenga el suyo.
--   * panel.concurrencia(): solo agregados para el panel (sección «Concurrencia y carga»). Por workflow publicado y por
--     disparador, desde las tablas de n8n (esquema public): ejecuciones en curso, en la última hora, solapes (una
--     ejecución que empieza mientras la anterior del mismo disparador sigue), duración media y p95 y concurrencia
--     máxima. El disparador sale del nombre de su nodo en los primeros 8000 caracteres de execution_data: solo se
--     buscan los nombres de los nodos disparadores del workflow, nunca se devuelve nada más de ese texto. La cuenta es
--     el #id de mail.accounts (nunca la dirección). Carga de Ollama por los leases de sus consumidores (13, 16, 17) y
--     lo reservado; reintentos y errores de IA en 1 h; reservas dobles del mismo correo; y un semáforo con sus motivos.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.try_lease_exclusivo(p_name text, p_minutes int, p_excluir text[])
RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
    -- Dos consumidores a la vez: el segundo espera aquí y ya ve el lease del primero.
    PERFORM pg_advisory_xact_lock(818038);
    IF EXISTS (SELECT 1 FROM mail.batch_runs b
                WHERE b.name = ANY (coalesce(p_excluir, '{}'::text[])) AND b.name <> p_name AND b.lease_until > now()) THEN
        RETURN false;
    END IF;
    RETURN mail.try_lease(p_name, p_minutes);
END;
$$;

-- Umbrales del semáforo (docs/panel.md, «Concurrencia y carga»). Rojo: un mismo correo con dos acciones iguales en curso
-- a la vez, 3 o más solapes del mismo disparador en 1 h, 10 o más reintentos o errores de IA en 1 h o una ejecución en
-- curso hace más de 30 min. Ámbar: 1 o 2 solapes en 1 h, dos consumidores de Ollama a la vez, de 3 a 9 reintentos o
-- errores de IA en 1 h, una reserva caducada (otra ejecución podría repetir ese trabajo) o una ejecución en curso hace
-- más de 15 min. Verde: nada de lo anterior.
CREATE OR REPLACE FUNCTION panel.concurrencia() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_n8n      jsonb;
    v_ollama   jsonb;
    v_dobles   jsonb;
    v_motivos  text[] := '{}';
    v_color    text := 'verde';
    v_solapes  int := 0;
    v_lentas15 int := 0;
    v_lentas30 int := 0;
    v_a_la_vez int;
    v_reint    int;
BEGIN
    BEGIN
        WITH t AS (
            -- Nombres de los nodos disparadores de cada workflow publicado.
            SELECT w.id AS wf, left(w.name, 80) AS nombre, array_agg(n->>'name') AS nombres,
                   (SELECT a.id
                      FROM jsonb_array_elements(w.nodes::jsonb) c,
                           jsonb_array_elements(coalesce(c->'parameters'->'assignments'->'assignments', '[]'::jsonb)) s,
                           mail.accounts a
                     WHERE c->>'name' = 'Cuenta: Gmail' AND s->>'name' = '_account'
                       AND a.address = lower(btrim(s->>'value')) LIMIT 1) AS cuenta_id
              FROM public.workflow_entity w, jsonb_array_elements(w.nodes::jsonb) n
             WHERE w.active AND n->>'type' ~ 'Trigger$|trigger$'
             GROUP BY w.id
        ), x AS MATERIALIZED (
            SELECT e.id, e."workflowId" AS wf, e.status, e."startedAt" AS ini,
                   coalesce(e."stoppedAt", CASE WHEN e.status IN ('new', 'running', 'waiting') THEN now() END) AS fin,
                   e.status IN ('new', 'running', 'waiting') AND e."stoppedAt" IS NULL AS en_curso,
                   -- El primero que aparece: la primera clave de runData (o el nodo de la pila si sigue en curso).
                   coalesce((SELECT tn FROM unnest(t.nombres) tn WHERE strpos(p.inicio, '"' || tn || '"') > 0
                              ORDER BY strpos(p.inicio, '"' || tn || '"') LIMIT 1), '?') AS disparador
              FROM public.execution_entity e
              JOIN t ON t.wf = e."workflowId"
              LEFT JOIN public.execution_data d ON d."executionId" = e.id
              CROSS JOIN LATERAL (SELECT left(d.data, 8000) AS inicio) p
             WHERE e."deletedAt" IS NULL
               AND (e."startedAt" > now() - interval '1 hour'
                    OR (e.status IN ('new', 'running', 'waiting') AND e."stoppedAt" IS NULL AND e."startedAt" > now() - interval '24 hours'))
        ), s AS (
            SELECT x.*, EXISTS (SELECT 1 FROM x y
                                 WHERE y.wf = x.wf AND y.disparador = x.disparador AND y.id <> x.id
                                   AND y.ini < x.ini AND y.fin > x.ini) AS solapa
              FROM x
        ), d AS (
            SELECT s.wf, s.disparador,
                   count(*) FILTER (WHERE s.en_curso) AS en_curso,
                   count(*) FILTER (WHERE s.ini > now() - interval '1 hour') AS ejecuciones_1h,
                   count(*) FILTER (WHERE s.solapa AND s.ini > now() - interval '1 hour') AS solapes_1h,
                   round(avg(extract(epoch FROM s.fin - s.ini)) FILTER (WHERE NOT s.en_curso)::numeric, 1) AS media_s,
                   round((percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM s.fin - s.ini))
                          FILTER (WHERE NOT s.en_curso))::numeric, 1) AS p95_s,
                   count(*) FILTER (WHERE s.status IN ('error', 'crashed')) AS errores_1h,
                   max(s.ini) AS ultima,
                   round(max(extract(epoch FROM now() - s.ini)) FILTER (WHERE s.en_curso)::numeric) AS en_curso_desde_s
              FROM s GROUP BY s.wf, s.disparador
        ), ev AS (
            SELECT x.wf, x.ini AS t, 1 AS paso FROM x
            UNION ALL SELECT x.wf, x.fin, -1 FROM x WHERE x.fin IS NOT NULL
        ), c AS (
            SELECT ev.wf, sum(ev.paso) OVER (ORDER BY ev.t, ev.paso ROWS UNBOUNDED PRECEDING) AS total,
                   sum(ev.paso) OVER (PARTITION BY ev.wf ORDER BY ev.t, ev.paso ROWS UNBOUNDED PRECEDING) AS por_wf
              FROM ev
        )
        SELECT jsonb_build_object(
                   'en_curso', (SELECT count(*) FROM x WHERE x.en_curso),
                   'ejecuciones_1h', (SELECT count(*) FROM x WHERE x.ini > now() - interval '1 hour'),
                   'solapes_1h', (SELECT coalesce(sum(d.solapes_1h), 0) FROM d),
                   'concurrencia_max_1h', (SELECT coalesce(max(c.total), 0) FROM c),
                   'workflows', coalesce((
                       SELECT jsonb_agg(jsonb_build_object(
                                  'id', t.wf, 'nombre', t.nombre, 'cuenta_id', t.cuenta_id,
                                  'concurrencia_max_1h', (SELECT coalesce(max(c.por_wf), 0) FROM c WHERE c.wf = t.wf),
                                  'disparadores', coalesce((
                                      SELECT jsonb_agg(jsonb_build_object(
                                                 'nombre', d.disparador, 'en_curso', d.en_curso,
                                                 'ejecuciones_1h', d.ejecuciones_1h, 'solapes_1h', d.solapes_1h,
                                                 'media_s', d.media_s, 'p95_s', d.p95_s, 'errores_1h', d.errores_1h,
                                                 'ultima', d.ultima, 'en_curso_desde_s', d.en_curso_desde_s)
                                             ORDER BY d.ejecuciones_1h DESC, d.disparador)
                                        FROM d WHERE d.wf = t.wf), '[]'::jsonb))
                              ORDER BY t.cuenta_id NULLS LAST, t.wf)
                         FROM t), '[]'::jsonb)),
               coalesce((SELECT sum(d.solapes_1h) FROM d), 0),
               (SELECT count(*) FROM x WHERE x.en_curso AND x.ini < now() - interval '15 minutes'),
               (SELECT count(*) FROM x WHERE x.en_curso AND x.ini < now() - interval '30 minutes')
          INTO v_n8n, v_solapes, v_lentas15, v_lentas30;
    EXCEPTION WHEN undefined_table OR undefined_column OR invalid_text_representation THEN
        v_n8n := jsonb_build_object('error', 'esquema de n8n no reconocido');
    END;

    WITH l AS (
        SELECT v.nombre, v.lease, v.tramo, b.lease_until > now() AS activo,
               CASE WHEN b.lease_until > now() THEN b.last_started END AS desde
          FROM (VALUES ('Taxonomía (17)', 'taxonomia', 17), ('Intereses (16)', 'interesantes', 16),
                       ('Lote 13 (OCR, visión, embeddings)', 'orquestador_lotes', 13)) v (nombre, lease, tramo)
          LEFT JOIN mail.batch_runs b ON b.name = v.lease
    ), r AS (
        SELECT l.*,
               CASE l.tramo
                   WHEN 17 THEN (SELECT count(*) FROM mail.taxonomy_results x WHERE x.status = 'en_curso' AND x.updated_at > now() - interval '15 minutes')
                   WHEN 16 THEN (SELECT count(*) FROM mail.interest_results x WHERE x.status = 'en_curso' AND x.updated_at > now() - interval '15 minutes')
                   ELSE (SELECT count(*) FROM mail.attachments x WHERE x.status = 'extracting'
                            AND x.status_reason IN ('ocr_en_curso', 'vision_en_curso') AND x.updated_at > now() - interval '30 minutes')
               END AS reservados
          FROM l
    ), ia AS (
        SELECT count(*) FILTER (WHERE x.status = 'error') AS errores,
               count(*) FILTER (WHERE x.status = 'error' OR x.attempts > 1) AS reintentos,
               count(*) FILTER (WHERE x.status IN ('clasificado', 'error')) AS hechos
          FROM (SELECT status, attempts FROM mail.taxonomy_results WHERE updated_at > now() - interval '1 hour'
                UNION ALL
                SELECT status, attempts FROM mail.interest_results WHERE updated_at > now() - interval '1 hour') x
    )
    SELECT jsonb_build_object(
               'consumidores', (SELECT jsonb_agg(jsonb_build_object('nombre', r.nombre, 'activo', coalesce(r.activo, false),
                                                                    'desde', r.desde, 'reservados', r.reservados) ORDER BY r.tramo DESC) FROM r),
               'a_la_vez', (SELECT count(*) FROM r WHERE r.activo),
               'en_cola', (SELECT coalesce(sum(r.reservados), 0) FROM r WHERE r.activo),
               'errores_1h', ia.errores, 'reintentos_1h', ia.reintentos, 'hechos_1h', ia.hechos),
           (SELECT count(*) FROM r WHERE r.activo), ia.reintentos
      INTO v_ollama, v_a_la_vez, v_reint
      FROM ia;

    SELECT jsonb_build_object(
               'acciones', (SELECT count(*) FROM (SELECT 1 FROM mail.actions a WHERE a.status = 'running'
                                                    GROUP BY a.email_id, a.action, a.rule HAVING count(*) > 1) t),
               'ia_caducadas', (SELECT count(*) FROM mail.taxonomy_results x WHERE x.status = 'en_curso' AND x.updated_at < now() - interval '15 minutes')
                             + (SELECT count(*) FROM mail.interest_results x WHERE x.status = 'en_curso' AND x.updated_at < now() - interval '15 minutes'),
               'adjuntos_caducados', (SELECT count(*) FROM mail.attachments x WHERE x.status IN ('scanning', 'extracting')
                                         AND x.updated_at < now() - interval '30 minutes'),
               'mismo_correo_16_y_17', (SELECT count(*) FROM mail.taxonomy_results t JOIN mail.interest_results i USING (email_id)
                                         WHERE t.status = 'en_curso' AND i.status = 'en_curso'))
      INTO v_dobles;

    IF (v_dobles->>'acciones')::int > 0 THEN v_motivos := v_motivos || 'un mismo correo tiene dos acciones iguales en curso a la vez'; v_color := 'rojo'; END IF;
    IF v_solapes >= 3 THEN v_motivos := v_motivos || format('%s solapes del mismo disparador en 1 h', v_solapes); v_color := 'rojo'; END IF;
    IF v_reint >= 10 THEN v_motivos := v_motivos || format('%s reintentos o errores de IA en 1 h', v_reint); v_color := 'rojo'; END IF;
    IF v_lentas30 > 0 THEN v_motivos := v_motivos || format('%s ejecuciones en curso hace más de 30 min', v_lentas30); v_color := 'rojo'; END IF;
    IF v_color <> 'rojo' THEN
        IF v_solapes BETWEEN 1 AND 2 THEN v_motivos := v_motivos || format('%s solapes del mismo disparador en 1 h', v_solapes); v_color := 'ambar'; END IF;
        IF v_a_la_vez >= 2 THEN v_motivos := v_motivos || format('%s consumidores de Ollama a la vez', v_a_la_vez); v_color := 'ambar'; END IF;
        IF v_reint BETWEEN 3 AND 9 THEN v_motivos := v_motivos || format('%s reintentos o errores de IA en 1 h', v_reint); v_color := 'ambar'; END IF;
        IF (v_dobles->>'ia_caducadas')::int + (v_dobles->>'adjuntos_caducados')::int > 0 THEN
            v_motivos := v_motivos || 'hay reservas caducadas: otra ejecución podría repetir ese trabajo'; v_color := 'ambar';
        END IF;
        IF v_lentas15 > 0 THEN v_motivos := v_motivos || format('%s ejecuciones en curso hace más de 15 min', v_lentas15); v_color := 'ambar'; END IF;
    END IF;

    RETURN jsonb_build_object('generado', now(), 'n8n', v_n8n, 'ollama', v_ollama, 'dobles', v_dobles,
                              'semaforo', jsonb_build_object('color', v_color, 'motivos', to_jsonb(v_motivos)));
END;
$$;

REVOKE ALL ON FUNCTION mail.try_lease_exclusivo(text, int, text[]), panel.concurrencia() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.try_lease_exclusivo(text, int, text[]) TO mail_app;
GRANT EXECUTE ON FUNCTION panel.concurrencia() TO mail_panel;
