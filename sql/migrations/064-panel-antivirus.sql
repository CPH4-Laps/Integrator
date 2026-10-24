-- 064: antivirus de adjuntos en la pestaña Estado del panel (#980, petición del usuario del 24-oct, 14:09: «cuántos
-- bloqueados, con virus»). La aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a
-- ejecutarla no cambia nada. Solo añade una función: no redefine panel.estado() ni toca adjuntos, topes ni reglas.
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
-- Deshacer: sql/deshacer/064-panel-antivirus.sql.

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
