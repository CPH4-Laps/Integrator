-- Progreso de la importacion del historico de Gmail (#759, migracion 026), solo conteos. Lo ejecuta scripts/diagnostico.ps1
-- despues de sql/diagnostico-n8n.sql, con el usuario de psql (mail_reader no lee estas tablas y no se le dan permisos
-- nuevos), en una transaccion READ ONLY. Por cuenta: estado, ultima espera o error tecnico, total estimado, listados,
-- importados, pendientes, en curso y omitidos, y las acciones de reglas de la cuenta (24 h, pendientes, hechas, con
-- error). La cuenta sale como #id y proveedor: nunca la direccion, ni asuntos, remitentes o ids de mensaje.
-- Solo ASCII: el script lo pasa por stdin.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '5s';
SELECT to_regclass('mail.history_import') IS NOT NULL AS hay_026
\gset
\if :hay_026
WITH h AS (
    SELECT h.*, coalesce('#' || a.id::text, '(cuenta aun sin correo)') AS cuenta
      FROM mail.history_import h
      LEFT JOIN mail.accounts a ON a.provider = h.provider AND a.address = h.account
), c AS (
    SELECT i.provider, i.account,
           count(*) AS listados,
           count(*) FILTER (WHERE i.state = 'importado') AS importados,
           count(*) FILTER (WHERE i.state = 'pendiente') AS pendientes,
           count(*) FILTER (WHERE i.state = 'pedido') AS en_curso,
           count(*) FILTER (WHERE i.state = 'omitido') AS omitidos
      FROM mail.history_import_ids i
     GROUP BY 1, 2
), r AS (
    -- etiquetas: acciones de las etiquetas mailhub/... (028), con su propio tope desde la 029 (#773); el resto cuenta
    -- para el freno de 300.
    SELECT a.provider, a.account, coalesce(a.rule = 'mailhub-etiquetas', false) AS etiquetas,
           count(*) FILTER (WHERE a.created_at > now() - interval '24 hours') AS en_24h,
           count(*) FILTER (WHERE a.status IN ('pending', 'running')) AS pendientes,
           count(*) FILTER (WHERE a.status = 'done') AS hechas,
           count(*) FILTER (WHERE a.status = 'error') AS con_error
      FROM mail.actions a
     WHERE a.source = 'rule'
     GROUP BY 1, 2, 3
)
SELECT 'Historico', 'Gmail ' || h.cuenta || ': estado',
       h.state || CASE WHEN h.state = 'terminado' THEN ' el ' || to_char(h.finished_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD HH24:MI')
                       WHEN h.last_wait IS NOT NULL THEN ', esperando: ' || h.last_wait
                       ELSE '' END
               || coalesce(', ultimo paso hace ' || round(extract(epoch FROM now() - h.last_step_at) / 60)::int || ' min', ''),
       CASE WHEN h.state = 'terminado' THEN 'OK'
            WHEN h.last_wait IN ('reglas_simulacro', 'reglas_pausado', 'cuenta_desactivada', 'reintento') THEN 'AVISO'
            WHEN h.last_step_at < now() - interval '15 minutes' THEN 'AVISO'
            ELSE 'INFO' END,
       'guia, seccion 0: historico'
  FROM h
UNION ALL
SELECT 'Historico', 'Gmail ' || h.cuenta || ': progreso',
       format('importados %s de %s listados (estimado %s, paginas %s); pendientes %s; en curso %s; omitidos %s',
              coalesce(c.importados, 0), coalesce(c.listados, 0), coalesce(h.estimate::text, '?'), h.pages,
              coalesce(c.pendientes, 0), coalesce(c.en_curso, 0), coalesce(c.omitidos, 0)),
       CASE WHEN coalesce(c.omitidos, 0) > 0 THEN 'AVISO' ELSE 'INFO' END,
       'guia, seccion 0: historico'
  FROM h LEFT JOIN c ON c.provider = h.provider AND c.account = h.account
UNION ALL
SELECT 'Historico', 'Gmail ' || h.cuenta || ': ultimo error',
       -- last_error_at llega con la 044 (#861); antes, la hora iba al principio de last_error, en UTC.
       coalesce(to_char((to_jsonb(h)->>'last_error_at')::timestamptz AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD HH24:MI') || ' ', '')
       || replace(coalesce(h.last_error, 'ninguno'), '|', '/') || CASE WHEN h.retry_after > now()
           THEN ' (reintento en ' || ceil(extract(epoch FROM h.retry_after - now()) / 60)::int || ' min)' ELSE '' END,
       CASE WHEN h.retry_after > now() THEN 'AVISO' ELSE 'INFO' END,
       'guia, seccion 0: historico'
  FROM h
UNION ALL
SELECT 'Historico', 'Gmail ' || h.cuenta || ': acciones de reglas',
       format('en 24 h %s (tope del freno 300); pendientes %s; hechas %s; con error %s',
              coalesce(r.en_24h, 0), coalesce(r.pendientes, 0), coalesce(r.hechas, 0), coalesce(r.con_error, 0)),
       CASE WHEN coalesce(r.con_error, 0) > 0 THEN 'AVISO' ELSE 'INFO' END,
       'guia, seccion 0: historico'
  FROM h LEFT JOIN r ON r.provider = h.provider AND r.account = h.account AND NOT r.etiquetas
UNION ALL
SELECT 'Historico', 'Gmail ' || h.cuenta || ': etiquetas mailhub en Gmail',
       format('en 24 h %s (tope %s, aparte del freno); pendientes %s; hechas %s; con error %s',
              coalesce(r.en_24h, 0),
              coalesce((SELECT s.value FROM mail.settings s WHERE s.key = 'gmail_labels_daily_cap'), '260 (sin la 029)'),
              coalesce(r.pendientes, 0), coalesce(r.hechas, 0), coalesce(r.con_error, 0)),
       CASE WHEN coalesce(r.con_error, 0) > 0 THEN 'AVISO' ELSE 'INFO' END,
       'guia, seccion 0: historico'
  FROM h LEFT JOIN r ON r.provider = h.provider AND r.account = h.account AND r.etiquetas
UNION ALL
SELECT 'Historico', 'Gmail', 'sin importacion empezada', 'INFO', 'guia, seccion 0: historico'
 WHERE NOT EXISTS (SELECT 1 FROM mail.history_import);
\else
SELECT 'Historico', 'Gmail', 'falta la migracion 026', 'NO INSTALADO', 'guia, seccion 0: historico';
\endif
ROLLBACK;
