-- 064: antivirus de adjuntos y totales de todos los tiempos en la pestaña Estado del panel (#980, peticiones del usuario
-- del 24-oct: 14:09 «cuántos bloqueados, con virus» y 14:17 «métricas de todos los tiempos, no solo de hace 24 h»). La
-- aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
-- Solo añade dos funciones: no redefine panel.estado() ni toca adjuntos, acciones, topes ni reglas.
--
--   * panel.antivirus(): adjuntos por resultado del antivirus, en total, de las últimas 24 h (por fecha de registro) y
--     por cuenta (#id y proveedor, sin dirección), los motivos de bloqueo (códigos como blocked_type o too_large), cuántos
--     quedan fuera de la copia diaria (infected, blocked y unscannable con binario: copia-diaria.ps1 no los copia) y la
--     disponibilidad del antivirus (mail.av_service). Solo números y códigos: nunca nombres de archivo, firmas, asuntos
--     ni direcciones. Es un recorrido de mail.attachments con su correo; el panel la llama dentro de la caché de 60 s de
--     /api/estado y, si falla, el resto del estado se sigue viendo.
--
-- Resultado de cada adjunto (un solo grupo por adjunto, el primero que encaja):
--   infectado     status infected (firma del antivirus).
--   bloqueado     status blocked: 08 lo bloquea por tipo peligroso o extensión engañosa, sin guardar el binario.
--   no_analizable status unscannable: demasiado grande, sin binario, sin poder guardarse o el antivirus no pudo abrirlo.
--   limpio        con veredicto del antivirus (av_scanned_at) y sin ninguno de los anteriores, aunque luego falle la
--                 extracción de texto.
--   pendiente     sin veredicto, en pending o scanning: 09 lo analizará.
--   en_error      sin veredicto, en error con menos de 3 intentos: 09 lo reintenta.
--   agotado       sin veredicto, en error con 3 intentos o más: 09 ya no lo reintenta.
--   omitido       sin veredicto en cualquier otro estado (por ejemplo, partes vacías o filtradas que no se analizan).
--
--   * panel.totales(): cada métrica con su total de todos los tiempos y el de las últimas 24 h, en total y por cuenta
--     (#id y proveedor): correos guardados, borrados en el buzón conservados en local, etiquetas o categorías puestas
--     (acciones mailhub-etiquetas hechas) y correos con etiqueta, acciones de las reglas (creadas y hechas), acciones con
--     error, IA de intereses (16) y de taxonomía (17) clasificados y con error, trozos con embedding (12), adjuntos con
--     texto extraído (13) y adjuntos analizados y con virus. «Todos los tiempos» es lo que queda en la base: mailhub no
--     purga estas tablas, pero borrar un correo borra en cascada sus acciones, resultados y trozos. Solo números. Un
--     recorrido agrupado por tabla, sin funciones por fila salvo mail.action_gone (una comparación de texto).
-- Deshacer: sql/deshacer/064-panel-antivirus-totales.sql.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION panel.antivirus() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    WITH adj AS (
        SELECT e.provider, e.account, a.created_at > now() - interval '24 hours' AS reciente,
               a.status IN ('infected', 'blocked', 'unscannable') AND a.storage_path IS NOT NULL AS fuera_copia,
               a.storage_path, a.av_scanned_at,
               CASE
                   WHEN a.status = 'infected' THEN 'infectado'
                   WHEN a.status = 'blocked' THEN 'bloqueado'
                   WHEN a.status = 'unscannable' THEN 'no_analizable'
                   WHEN a.av_scanned_at IS NOT NULL THEN 'limpio'
                   WHEN a.status IN ('pending', 'scanning') THEN 'pendiente'
                   WHEN a.status = 'error' AND a.attempts < 3 THEN 'en_error'
                   WHEN a.status = 'error' THEN 'agotado'
                   ELSE 'omitido'
               END AS grupo,
               CASE WHEN a.status IN ('blocked', 'unscannable')
                    THEN a.status || ':' || CASE WHEN a.status_reason ~ '^[a-z0-9_]{1,40}$' THEN a.status_reason ELSE 'otro' END
               END AS motivo
          FROM mail.attachments a
          JOIN mail.emails e ON e.id = a.email_id
    ), cuentas AS (
        SELECT a.id, a.provider, a.address FROM mail.accounts a
    )
    SELECT jsonb_build_object(
        'generado', now(),
        'total', (SELECT jsonb_build_object(
                      'adjuntos', count(*),
                      'limpio', count(*) FILTER (WHERE grupo = 'limpio'),
                      'infectado', count(*) FILTER (WHERE grupo = 'infectado'),
                      'bloqueado', count(*) FILTER (WHERE grupo = 'bloqueado'),
                      'no_analizable', count(*) FILTER (WHERE grupo = 'no_analizable'),
                      'pendiente', count(*) FILTER (WHERE grupo = 'pendiente'),
                      'en_error', count(*) FILTER (WHERE grupo = 'en_error'),
                      'agotado', count(*) FILTER (WHERE grupo = 'agotado'),
                      'omitido', count(*) FILTER (WHERE grupo = 'omitido'))
                    FROM adj),
        'ultimas_24h', (SELECT jsonb_build_object(
                            'adjuntos', count(*),
                            'limpio', count(*) FILTER (WHERE grupo = 'limpio'),
                            'infectado', count(*) FILTER (WHERE grupo = 'infectado'),
                            'bloqueado', count(*) FILTER (WHERE grupo = 'bloqueado'),
                            'no_analizable', count(*) FILTER (WHERE grupo = 'no_analizable'),
                            'pendiente', count(*) FILTER (WHERE grupo = 'pendiente'),
                            'en_error', count(*) FILTER (WHERE grupo = 'en_error'),
                            'agotado', count(*) FILTER (WHERE grupo = 'agotado'),
                            'omitido', count(*) FILTER (WHERE grupo = 'omitido'))
                          FROM adj WHERE reciente),
        'analizados_24h', (SELECT count(*) FROM adj WHERE av_scanned_at > now() - interval '24 hours'),
        'ultimo_analisis', (SELECT max(av_scanned_at) FROM adj),
        'fuera_de_copia', (SELECT jsonb_build_object('adjuntos', count(*), 'archivos', count(DISTINCT storage_path))
                             FROM adj WHERE fuera_copia),
        'motivos', coalesce((SELECT jsonb_object_agg(m.motivo, m.n ORDER BY m.motivo)
                               FROM (SELECT motivo, count(*) AS n FROM adj WHERE motivo IS NOT NULL GROUP BY motivo) m),
                            '{}'::jsonb),
        'por_cuenta', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                     'id', c.id, 'proveedor', c.provider,
                                     'adjuntos', coalesce(x.adjuntos, 0), 'limpio', coalesce(x.limpio, 0),
                                     'infectado', coalesce(x.infectado, 0), 'bloqueado', coalesce(x.bloqueado, 0),
                                     'no_analizable', coalesce(x.no_analizable, 0), 'pendiente', coalesce(x.pendiente, 0),
                                     'en_error', coalesce(x.en_error, 0), 'agotado', coalesce(x.agotado, 0),
                                     'omitido', coalesce(x.omitido, 0))
                                     ORDER BY c.id)
                                  FROM cuentas c
                                  LEFT JOIN (SELECT provider, account, count(*) AS adjuntos,
                                                    count(*) FILTER (WHERE grupo = 'limpio') AS limpio,
                                                    count(*) FILTER (WHERE grupo = 'infectado') AS infectado,
                                                    count(*) FILTER (WHERE grupo = 'bloqueado') AS bloqueado,
                                                    count(*) FILTER (WHERE grupo = 'no_analizable') AS no_analizable,
                                                    count(*) FILTER (WHERE grupo = 'pendiente') AS pendiente,
                                                    count(*) FILTER (WHERE grupo = 'en_error') AS en_error,
                                                    count(*) FILTER (WHERE grupo = 'agotado') AS agotado,
                                                    count(*) FILTER (WHERE grupo = 'omitido') AS omitido
                                               FROM adj GROUP BY provider, account) x
                                    ON x.provider = c.provider AND x.account = c.address), '[]'::jsonb),
        'servicio', (SELECT jsonb_build_object('disponible', s.down_since IS NULL, 'caido_desde', s.down_since,
                                               'fallos_seguidos', s.failures)
                       FROM mail.av_service s)
    );
$$;

REVOKE ALL ON FUNCTION panel.antivirus() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel.antivirus() TO mail_panel;

CREATE OR REPLACE FUNCTION panel.totales() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    WITH dia AS (SELECT now() - interval '24 hours' AS desde),
    correos AS (
        SELECT e.provider, e.account, count(*) AS t, count(*) FILTER (WHERE e.ingested_at > d.desde) AS d
          FROM mail.emails e, dia d GROUP BY e.provider, e.account
    ), borrados AS (
        SELECT e.provider, e.account, count(*) AS t, count(*) FILTER (WHERE g.detected_at > d.desde) AS d
          FROM mail.gmail_deleted g JOIN mail.emails e ON e.id = g.email_id, dia d GROUP BY e.provider, e.account
    ), acciones AS (
        SELECT x.provider, x.account,
               count(*) FILTER (WHERE x.rule = 'mailhub-etiquetas' AND x.status = 'done') AS etq_t,
               count(*) FILTER (WHERE x.rule = 'mailhub-etiquetas' AND x.status = 'done'
                                  AND coalesce(x.executed_at, x.updated_at) > d.desde) AS etq_d,
               count(*) FILTER (WHERE x.source = 'rule') AS reglas_t,
               count(*) FILTER (WHERE x.source = 'rule' AND x.created_at > d.desde) AS reglas_d,
               count(*) FILTER (WHERE x.source = 'rule' AND x.status = 'done') AS hechas_t,
               count(*) FILTER (WHERE x.source = 'rule' AND x.status = 'done'
                                  AND coalesce(x.executed_at, x.updated_at) > d.desde) AS hechas_d,
               count(*) FILTER (WHERE x.status = 'error' AND NOT mail.action_gone(x.last_error)) AS err_t,
               count(*) FILTER (WHERE x.status = 'error' AND NOT mail.action_gone(x.last_error) AND x.updated_at > d.desde) AS err_d
          FROM mail.actions x, dia d GROUP BY x.provider, x.account
    ), etiquetados AS (
        SELECT e.provider, e.account, count(DISTINCT g.email_id) AS t,
               count(DISTINCT g.email_id) FILTER (WHERE g.applied_at > d.desde) AS d
          FROM mail.gmail_label_applied g JOIN mail.emails e ON e.id = g.email_id, dia d GROUP BY e.provider, e.account
    ), cuentas AS (
        SELECT c.id, c.provider,
               jsonb_build_object(
                   'correos', jsonb_build_object('total', coalesce(k.t, 0), 'ultimas_24h', coalesce(k.d, 0)),
                   'borrados_en_buzon', jsonb_build_object('total', coalesce(b.t, 0), 'ultimas_24h', coalesce(b.d, 0)),
                   'etiquetas_puestas', jsonb_build_object('total', coalesce(x.etq_t, 0), 'ultimas_24h', coalesce(x.etq_d, 0)),
                   'correos_etiquetados', jsonb_build_object('total', coalesce(g.t, 0), 'ultimas_24h', coalesce(g.d, 0)),
                   'acciones_reglas', jsonb_build_object('total', coalesce(x.reglas_t, 0), 'ultimas_24h', coalesce(x.reglas_d, 0)),
                   'acciones_hechas', jsonb_build_object('total', coalesce(x.hechas_t, 0), 'ultimas_24h', coalesce(x.hechas_d, 0)),
                   'acciones_error', jsonb_build_object('total', coalesce(x.err_t, 0), 'ultimas_24h', coalesce(x.err_d, 0))) AS m
          FROM mail.accounts c
          LEFT JOIN correos k ON k.provider = c.provider AND k.account = c.address
          LEFT JOIN borrados b ON b.provider = c.provider AND b.account = c.address
          LEFT JOIN acciones x ON x.provider = c.provider AND x.account = c.address
          LEFT JOIN etiquetados g ON g.provider = c.provider AND g.account = c.address
    ), suma AS (
        SELECT (SELECT coalesce(sum(t), 0) FROM correos) AS correos_t, (SELECT coalesce(sum(d), 0) FROM correos) AS correos_d,
               (SELECT coalesce(sum(t), 0) FROM borrados) AS borr_t, (SELECT coalesce(sum(d), 0) FROM borrados) AS borr_d,
               (SELECT coalesce(sum(t), 0) FROM etiquetados) AS etdos_t, (SELECT coalesce(sum(d), 0) FROM etiquetados) AS etdos_d,
               a.*
          FROM (SELECT coalesce(sum(etq_t), 0) AS etq_t, coalesce(sum(etq_d), 0) AS etq_d,
                       coalesce(sum(reglas_t), 0) AS reglas_t, coalesce(sum(reglas_d), 0) AS reglas_d,
                       coalesce(sum(hechas_t), 0) AS hechas_t, coalesce(sum(hechas_d), 0) AS hechas_d,
                       coalesce(sum(err_t), 0) AS err_t, coalesce(sum(err_d), 0) AS err_d FROM acciones) a
    ), ia16 AS (
        SELECT count(*) FILTER (WHERE r.status = 'clasificado') AS t,
               count(*) FILTER (WHERE r.status = 'clasificado' AND r.updated_at > d.desde) AS d,
               count(*) FILTER (WHERE r.status = 'error') AS et,
               count(*) FILTER (WHERE r.status = 'error' AND r.updated_at > d.desde) AS ed
          FROM mail.interest_results r, dia d
    ), ia17 AS (
        SELECT count(*) FILTER (WHERE r.status = 'clasificado') AS t,
               count(*) FILTER (WHERE r.status = 'clasificado' AND r.updated_at > d.desde) AS d,
               count(*) FILTER (WHERE r.status = 'error') AS et,
               count(*) FILTER (WHERE r.status = 'error' AND r.updated_at > d.desde) AS ed
          FROM mail.taxonomy_results r, dia d
    ), trozos AS (
        SELECT count(*) AS t, count(*) FILTER (WHERE c.created_at > d.desde) AS d FROM mail.chunks c, dia d
    ), adjuntos AS (
        SELECT count(*) FILTER (WHERE a.status = 'extracted') AS ext_t,
               count(*) FILTER (WHERE a.status = 'extracted' AND a.updated_at > d.desde) AS ext_d,
               count(*) FILTER (WHERE a.av_scanned_at IS NOT NULL) AS av_t,
               count(*) FILTER (WHERE a.av_scanned_at > d.desde) AS av_d,
               count(*) FILTER (WHERE a.status = 'infected') AS vir_t,
               count(*) FILTER (WHERE a.status = 'infected' AND coalesce(a.av_scanned_at, a.created_at) > d.desde) AS vir_d
          FROM mail.attachments a, dia d
    )
    SELECT jsonb_build_object(
        'generado', now(),
        'metricas', (SELECT jsonb_build_object(
            'correos', jsonb_build_object('total', s.correos_t, 'ultimas_24h', s.correos_d),
            'borrados_en_buzon', jsonb_build_object('total', s.borr_t, 'ultimas_24h', s.borr_d),
            'etiquetas_puestas', jsonb_build_object('total', s.etq_t, 'ultimas_24h', s.etq_d),
            'correos_etiquetados', jsonb_build_object('total', s.etdos_t, 'ultimas_24h', s.etdos_d),
            'acciones_reglas', jsonb_build_object('total', s.reglas_t, 'ultimas_24h', s.reglas_d),
            'acciones_hechas', jsonb_build_object('total', s.hechas_t, 'ultimas_24h', s.hechas_d),
            'acciones_error', jsonb_build_object('total', s.err_t, 'ultimas_24h', s.err_d),
            'ia_intereses', jsonb_build_object('total', i16.t, 'ultimas_24h', i16.d),
            'ia_intereses_error', jsonb_build_object('total', i16.et, 'ultimas_24h', i16.ed),
            'ia_taxonomia', jsonb_build_object('total', i17.t, 'ultimas_24h', i17.d),
            'ia_taxonomia_error', jsonb_build_object('total', i17.et, 'ultimas_24h', i17.ed),
            'embeddings', jsonb_build_object('total', tr.t, 'ultimas_24h', tr.d),
            'adjuntos_extraidos', jsonb_build_object('total', ad.ext_t, 'ultimas_24h', ad.ext_d),
            'adjuntos_analizados', jsonb_build_object('total', ad.av_t, 'ultimas_24h', ad.av_d),
            'adjuntos_con_virus', jsonb_build_object('total', ad.vir_t, 'ultimas_24h', ad.vir_d))
          FROM suma s, ia16 i16, ia17 i17, trozos tr, adjuntos ad),
        'por_cuenta', coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'proveedor', c.provider) || c.m ORDER BY c.id)
                                  FROM cuentas c), '[]'::jsonb));
$$;

REVOKE ALL ON FUNCTION panel.totales() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel.totales() TO mail_panel;
