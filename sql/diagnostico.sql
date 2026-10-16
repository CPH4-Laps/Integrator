-- Diagnostico de solo lectura del estado de mailhub (#626): una fila por comprobacion, separada por |:
--   seccion | comprobacion | valor | estado (OK, AVISO, FALLO, NO INSTALADO, INFO) | consulta de docs/guia-prueba-real.md
-- Lo ejecuta scripts/diagnostico.ps1 (psql -v horas=N -f -). Corre en una transaccion READ ONLY con el rol mail_reader:
-- no escribe nada, no crea objetos y no necesita permisos nuevos (solo el ajuste de reenvios se lee antes con el usuario
-- de psql, tambien en una transaccion READ ONLY). Nunca devuelve asuntos, cuerpos, remitentes, nombres
-- de archivo, texto de alertas ni la parte local de las direcciones: solo conteos, estados, tiempos, nombres de regla o
-- etiqueta, identificadores de cuenta (#id, proveedor, tipo y dominio) y motivos fijos del esquema.
-- Lo que falta en el esquema (una migracion sin aplicar o un permiso que mail_reader no tiene) sale NO INSTALADO.
-- Solo ASCII: el script lo pasa por stdin.
\set ON_ERROR_STOP 1
\pset format unaligned
\pset tuples_only on
\pset fieldsep '|'
\pset footer off
\if :{?horas}
\else
\set horas 24
\endif
-- Edad legible de m (minutos): se expande dentro de cada consulta que define m.
\set edad '(CASE WHEN m IS NULL THEN ''nunca'' WHEN m < 120 THEN ''hace '' || round(m)::int || '' min'' WHEN m < 2880 THEN ''hace '' || round(m / 60)::int || '' h'' ELSE ''hace '' || round(m / 1440)::int || '' d'' END)'

-- El ajuste forwards_enabled (023) no lo lee mail_reader: se lee antes, en su propia transaccion READ ONLY y con el
-- usuario con el que corre psql (el del contenedor, desde diagnostico.ps1). Solo esa fila de mail.settings.
BEGIN TRANSACTION READ ONLY;
SELECT to_regprocedure('mail.forwards_disabled_reason()') IS NOT NULL AS hay_023,
       coalesce(has_table_privilege(to_regclass('mail.settings'), 'SELECT'), false) AS lee_ajuste
\gset
\if :hay_023
\if :lee_ajuste
SELECT coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false) AS reenvios_on
\gset
\endif
\endif
ROLLBACK;

BEGIN TRANSACTION READ ONLY;
SET LOCAL ROLE mail_reader;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';

-- Que hay instalado, solo con el catalogo (to_regclass y has_*_privilege no leen datos).
SELECT coalesce(has_table_privilege(to_regclass('mail.accounts'), 'SELECT'), false)
       AND coalesce(has_table_privilege(to_regclass('mail.emails'), 'SELECT'), false)
       AND coalesce(has_table_privilege(to_regclass('mail.actions'), 'SELECT'), false)
       AND coalesce(has_table_privilege(to_regclass('mail.notifications'), 'SELECT'), false) AS hay_base,
       coalesce(has_column_privilege(to_regclass('mail.attachments'), 'status', 'SELECT'), false)
       AND coalesce(has_column_privilege(to_regclass('mail.attachments'), 'status_reason', 'SELECT'), false)
       AND coalesce(has_column_privilege(to_regclass('mail.attachments'), 'created_at', 'SELECT'), false)
       AND coalesce(has_column_privilege(to_regclass('mail.attachments'), 'email_id', 'SELECT'), false) AS hay_adjuntos,
       coalesce(has_table_privilege(to_regclass('mail.batch_runs'), 'SELECT'), false) AS hay_lotes,
       to_regclass('mail.batch_runs') IS NOT NULL AS existe_lotes,
       to_regprocedure('mail.cancel_m365_forwards(text,text,text)') IS NOT NULL AS hay_009,
       to_regclass('mail.held_forward_alerts') IS NOT NULL AS hay_010,
       to_regclass('mail.settings') IS NOT NULL AS hay_005
\gset

SELECT 'Esquema', 'objetos que usa el diagnostico (rol ' || current_user || ')',
       concat_ws(', ', 'correo y acciones (init.sql): ' || CASE WHEN :'hay_base'::boolean THEN 'si' ELSE 'no' END,
                 'adjuntos (001): ' || CASE WHEN :'hay_adjuntos'::boolean THEN 'si' ELSE 'no' END,
                 'modo estricto (005): ' || CASE WHEN :'hay_005'::boolean THEN 'si' ELSE 'no' END,
                 'politica M365 (009): ' || CASE WHEN :'hay_009'::boolean THEN 'si' ELSE 'no' END,
                 'aviso de retenidos (010): ' || CASE WHEN :'hay_010'::boolean THEN 'si' ELSE 'no' END,
                 'lotes del 13 legibles (012): ' || CASE WHEN :'hay_lotes'::boolean THEN 'si' ELSE 'no' END),
       CASE WHEN :'hay_base'::boolean THEN 'INFO' ELSE 'FALLO' END,
       'scripts/migrate.ps1';

\if :hay_base

-- ---------------------------------------------------------------------------------------------------------------
-- Ingesta (I-1, I-2, I-3)
-- ---------------------------------------------------------------------------------------------------------------
SELECT 'Ingesta',
       format('cuenta #%s %s/%s @%s%s', c.id, c.provider, c.kind, split_part(c.address, '@', 2),
              CASE WHEN c.enabled THEN '' ELSE ' (desactivada)' END),
       format('%s correos, %s ingeridos en %s h, ultimo ingerido %s', e.total, e.ventana, :horas, :edad),
       CASE
         WHEN c.address IN ('tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com')
           OR split_part(c.address, '@', 2) ~ '(^|\.)(test|example|invalid|localhost)$'
           OR split_part(c.address, '@', 2) ~ '(^|\.)example\.(com|net|org)$' THEN 'FALLO'
         WHEN NOT c.enabled THEN 'INFO'
         WHEN e.ventana = 0 THEN 'AVISO'
         ELSE 'OK'
       END,
       'I-1, I-3'
  FROM mail.accounts c
  CROSS JOIN LATERAL (
        SELECT count(*) AS total,
               count(*) FILTER (WHERE x.ingested_at > now() - make_interval(hours => :horas)) AS ventana,
               extract(epoch FROM now() - max(x.ingested_at)) / 60 AS m
          FROM mail.emails x WHERE x.provider = c.provider AND x.account = c.address) e
 ORDER BY c.id;

SELECT 'Ingesta', 'cuentas', 'ninguna: se crean con el primer correo que ingiere 01', 'AVISO', 'I-1'
 WHERE NOT EXISTS (SELECT 1 FROM mail.accounts);

SELECT 'Ingesta', 'cuentas plantilla o dominio reservado', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FALLO' END, 'I-1'
  FROM mail.accounts c
 WHERE c.address IN ('tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com')
    OR split_part(c.address, '@', 2) ~ '(^|\.)(test|example|invalid|localhost)$'
    OR split_part(c.address, '@', 2) ~ '(^|\.)example\.(com|net|org)$';

SELECT 'Ingesta', 'duplicados por proveedor, cuenta y message_id', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FALLO' END, 'I-2'
  FROM (SELECT 1 FROM mail.emails GROUP BY provider, account, message_id HAVING count(*) > 1) d;

SELECT 'Ingesta', 'duplicados por cuenta e internet_message_id', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FALLO' END, 'I-2'
  FROM (SELECT 1 FROM mail.emails WHERE internet_message_id IS NOT NULL
         GROUP BY account, internet_message_id HAVING count(*) > 1) d;

SELECT 'Ingesta', 'mismo message_id en varias cuentas del mismo proveedor', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'AVISO' END, 'I-2'
  FROM (SELECT 1 FROM mail.emails GROUP BY provider, message_id HAVING count(DISTINCT account) > 1) d;

-- ---------------------------------------------------------------------------------------------------------------
-- Reglas (R-1)
-- ---------------------------------------------------------------------------------------------------------------
SELECT 'Reglas', format('correos ingeridos en %s h y etiquetas puestas por 03', :horas),
       format('%s correos, %s con etiqueta%s', n.total, n.etiquetados,
              coalesce(': ' || (SELECT string_agg(translate(t.tag, '|', '/') || '=' || t.n, ', ' ORDER BY t.n DESC, t.tag)
                                   FROM (SELECT tag, count(*) AS n FROM mail.emails, unnest(tags) AS tag
                                          WHERE ingested_at > now() - make_interval(hours => :horas) GROUP BY tag) t), '')),
       'INFO', 'R-1'
  FROM (SELECT count(*) AS total, count(*) FILTER (WHERE tags <> '{}') AS etiquetados
          FROM mail.emails WHERE ingested_at > now() - make_interval(hours => :horas)) n;

-- ---------------------------------------------------------------------------------------------------------------
-- Acciones de 04 en cuentas activas (R-3, R-4). Las de cuentas desactivadas (demo de 90, fake de 92) no se ejecutan
-- nunca y no cuentan. Los reenvios van en su propia seccion.
-- ---------------------------------------------------------------------------------------------------------------
SELECT 'Acciones', format('hechas en %s h', :horas),
       coalesce(string_agg(a.action || '=' || a.n, ', ' ORDER BY a.action), 'ninguna'), 'INFO', 'R-3'
  FROM (SELECT x.action, count(*) AS n
          FROM mail.actions x JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account AND c.enabled
         WHERE x.status = 'done' AND x.updated_at > now() - make_interval(hours => :horas)
         GROUP BY x.action) a;

SELECT 'Acciones', 'pendientes de mas de 15 min (sin reenvios)',
       coalesce(sum(a.n)::text || ' (' || string_agg(a.action || '=' || a.n, ', ' ORDER BY a.action) || ')', '0'),
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'AVISO' END, 'R-3: 04 publicado?'
  FROM (SELECT x.action, count(*) AS n
          FROM mail.actions x JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account AND c.enabled
         WHERE x.status = 'pending' AND x.action <> 'forward' AND x.created_at < now() - interval '15 minutes'
         GROUP BY x.action) a;

SELECT 'Acciones', 'en curso (running) desde hace mas de 15 min', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'AVISO' END, 'R-3'
  FROM mail.actions x JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account AND c.enabled
 WHERE x.status = 'running' AND x.updated_at < now() - interval '15 minutes';

SELECT 'Acciones', 'con error (sin reenvios)',
       coalesce(sum(a.n)::text || ' (' || string_agg(a.action || '=' || a.n, ', ' ORDER BY a.action) || ')', '0'),
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'AVISO' END, 'R-4'
  FROM (SELECT x.action, count(*) AS n
          FROM mail.actions x JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account AND c.enabled
         WHERE x.status = 'error' AND x.action <> 'forward'
         GROUP BY x.action) a;

-- ---------------------------------------------------------------------------------------------------------------
-- Reenvios (F-1, F-2, F-3). Los bloqueos se reconocen por los textos fijos de last_error de las migraciones
-- (001/004/007, 005, 007, 021, 009 y 023); last_error nunca se muestra.
-- ---------------------------------------------------------------------------------------------------------------
\if :hay_adjuntos
SELECT 'Reenvios', 'pendientes de mas de 60 min (retenidos)',
       format('%s (%s esperan un veredicto limpio de sus adjuntos)', count(*),
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM mail.attachments t WHERE t.email_id = x.email_id
                                                AND t.status IN ('pending', 'scanning', 'infected', 'unscannable', 'blocked', 'error')))),
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'AVISO' END, 'F-1'
  FROM mail.actions x JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account AND c.enabled
 WHERE x.action = 'forward' AND x.status = 'pending' AND x.created_at < now() - interval '60 minutes';
\else
SELECT 'Reenvios', 'pendientes de mas de 60 min (retenidos)', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'AVISO' END, 'F-1'
  FROM mail.actions x JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account AND c.enabled
 WHERE x.action = 'forward' AND x.status = 'pending' AND x.created_at < now() - interval '60 minutes';
\endif

SELECT 'Reenvios', 'bloqueados: ' || b.motivo,
       format('%s, %s en %s h', coalesce(r.total, 0), coalesce(r.ventana, 0), :horas),
       CASE WHEN coalesce(r.ventana, 0) > 0 THEN 'AVISO' ELSE 'OK' END, b.ver
  FROM (VALUES (1, 'antivirus', 'F-1, A-3'),
               (2, 'adjuntos sin procesar (modo estricto)', 'F-1, A-3'),
               (3, 'imagenes inline sin escanear', 'F-1, A-2'),
               (4, 'imagenes inline sin obtener de Outlook', 'F-1, A-3'),
               (5, 'politica M365 (cancelados)', 'F-2'),
               (6, 'reenvios desactivados (D35)', 'F-4'),
               (7, 'otro error de 04', 'R-4')) AS b (orden, motivo, ver)
  LEFT JOIN (
        SELECT CASE WHEN x.last_error = 'bloqueado por antivirus' THEN 'antivirus'
                    WHEN x.last_error LIKE 'bloqueado: adjuntos sin procesar%' THEN 'adjuntos sin procesar (modo estricto)'
                    WHEN x.last_error LIKE 'bloqueado: adjuntos inline sin escanear%' THEN 'imagenes inline sin escanear'
                    WHEN x.last_error LIKE 'bloqueado: im_genes inline sin obtener%' THEN 'imagenes inline sin obtener de Outlook'
                    WHEN x.last_error LIKE 'bloqueado: pol_tica M365%' THEN 'politica M365 (cancelados)'
                    WHEN x.last_error LIKE 'bloqueado: reenv_os desactivados (D35)' THEN 'reenvios desactivados (D35)'
                    ELSE 'otro error de 04' END AS motivo,
               count(*) AS total,
               count(*) FILTER (WHERE x.updated_at > now() - make_interval(hours => :horas)) AS ventana
          FROM mail.actions x WHERE x.action = 'forward' AND x.status = 'error'
         GROUP BY 1) r ON r.motivo = b.motivo
 ORDER BY b.orden;

SELECT 'Reenvios', 'de cuentas m365 pendientes, en curso o hechos (nunca deben existir)', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FALLO' END, 'F-2'
  FROM mail.actions x JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account
 WHERE c.kind = 'm365' AND x.action = 'forward' AND x.status IN ('pending', 'running', 'done');

\if :hay_adjuntos
SELECT 'Reenvios', 'hechos con adjuntos sin veredicto limpio (nunca deben existir)', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'FALLO' END, 'F-3'
  FROM mail.actions x
 WHERE x.action = 'forward' AND x.status = 'done'
   AND EXISTS (SELECT 1 FROM mail.attachments t WHERE t.email_id = x.email_id
                  AND t.status IN ('pending', 'scanning', 'infected', 'unscannable', 'blocked'));
\else
SELECT 'Reenvios', 'hechos con adjuntos sin veredicto limpio', '-', 'NO INSTALADO', 'falta la migracion 001';
\endif

-- ---------------------------------------------------------------------------------------------------------------
-- Adjuntos (A-1, A-2). Solo columnas que mail_reader puede leer (001): nunca filename.
-- ---------------------------------------------------------------------------------------------------------------
\if :hay_adjuntos
SELECT 'Adjuntos', 'estado ' || s.status,
       s.n || coalesce(' (' || s.motivos || ')', ''),
       CASE WHEN s.status IN ('infected', 'error') THEN 'AVISO' ELSE 'OK' END, 'A-1'
  FROM (SELECT t.status, sum(t.n) AS n,
               string_agg(coalesce(t.status_reason, 'sin motivo') || '=' || t.n, ', ' ORDER BY t.n DESC, t.status_reason) AS motivos
          FROM (SELECT status, status_reason, count(*) AS n FROM mail.attachments GROUP BY 1, 2) t
         GROUP BY t.status) s
 ORDER BY s.status;

SELECT 'Adjuntos', 'registrados', '0', 'OK', 'A-1'
 WHERE NOT EXISTS (SELECT 1 FROM mail.attachments);

SELECT 'Adjuntos', 'pending o scanning desde hace mas de 30 min', count(*)::text,
       CASE WHEN count(*) = 0 THEN 'OK' ELSE 'AVISO' END, 'A-2, B-1: 13 y 09 publicados?'
  FROM mail.attachments
 WHERE status IN ('pending', 'scanning') AND created_at < now() - interval '30 minutes';
\else
SELECT 'Adjuntos', 'estado de los adjuntos', '-', 'NO INSTALADO', 'falta la migracion 001';
\endif

-- ---------------------------------------------------------------------------------------------------------------
-- Alertas recientes (R-2, A-3): cuantas por regla, nunca su texto. Las del sistema avisan; las de 03 son informativas.
-- ---------------------------------------------------------------------------------------------------------------
SELECT 'Alertas', translate(a.rule, '|', '/'),
       format('%s en %s h, ultima %s', a.n, :horas, :edad),
       CASE WHEN a.rule IN ('antivirus', 'antivirus_no_disponible', 'antivirus_firmas_desactualizadas', 'adjuntos_sin_procesar',
                            'inline_sin_obtener', 'inline_bloqueado', 'politica_m365', 'reenvios_retenidos',
                            'reenvios_desactivados', 'reenvios_cancelados',
                            'tika_no_disponible', 'ocr_no_disponible', 'vision_no_disponible', 'adjunto_formato_bloqueado') THEN 'AVISO' ELSE 'INFO' END,
       'R-2, A-3'
  FROM (SELECT rule, count(*) AS n, extract(epoch FROM now() - max(created_at)) / 60 AS m
          FROM mail.notifications WHERE created_at > now() - make_interval(hours => :horas) GROUP BY rule) a
 ORDER BY a.n DESC, a.rule;

SELECT 'Alertas', format('en %s h', :horas), 'ninguna', 'OK', 'R-2'
 WHERE NOT EXISTS (SELECT 1 FROM mail.notifications WHERE created_at > now() - make_interval(hours => :horas));

-- ---------------------------------------------------------------------------------------------------------------
-- Ultimo lote del orquestador 13 (B-1): tiempos y, por fase, el motivo de parada y lo pendiente.
-- ---------------------------------------------------------------------------------------------------------------
\if :hay_lotes
SELECT 'Lotes', 'ultimo lote de 13',
       CASE WHEN b.name IS NULL THEN 'ninguno: 13 no ha corrido'
            ELSE format('empezo %s, termino %s%s', (SELECT :edad FROM (SELECT extract(epoch FROM now() - b.last_started) / 60 AS m) q),
                        (SELECT :edad FROM (SELECT extract(epoch FROM now() - b.last_finished) / 60 AS m) q),
                        coalesce(', duro ' || (b.last_stats ->> 'duracion_s') || ' s', '')) END,
       CASE WHEN b.name IS NULL THEN 'AVISO'
            WHEN b.last_finished IS NULL OR b.last_finished < b.last_started THEN
                 CASE WHEN b.last_started > now() - interval '30 minutes' THEN 'OK' ELSE 'AVISO' END
            WHEN b.last_finished < now() - interval '30 minutes' THEN 'AVISO' ELSE 'OK' END,
       'B-1: 13 publicado?'
  FROM (SELECT 1) uno
  LEFT JOIN mail.batch_runs b ON b.name = 'orquestador_lotes';

SELECT 'Lotes', 'fase ' || f.key,
       concat_ws(', ', coalesce(f.value ->> 'motivo', 'sin motivo'), 'pendientes ' || (f.value ->> 'pendientes'),
                 'rondas ' || (f.value ->> 'rondas')),
       CASE WHEN f.value ->> 'motivo' IN ('sin_avance', 'antivirus_en_espera', 'tika_no_disponible', 'ocr_no_disponible',
                                           'vision_no_disponible') THEN 'AVISO'
            WHEN f.value ->> 'motivo' = 'no_instalado' THEN 'INFO' ELSE 'OK' END,
       'B-1'
  FROM mail.batch_runs b, jsonb_each(CASE WHEN jsonb_typeof(b.last_stats -> 'fases') = 'object' THEN b.last_stats -> 'fases' ELSE '{}' END) f
 WHERE b.name = 'orquestador_lotes'
 ORDER BY f.key;
\elif :existe_lotes
SELECT 'Lotes', 'ultimo lote de 13', '-', 'NO INSTALADO', 'falta la migracion 012 (mail_reader no lee mail.batch_runs)';
\else
SELECT 'Lotes', 'ultimo lote de 13', '-', 'NO INSTALADO', 'falta la migracion 001';
\endif

\if :hay_023
\if :lee_ajuste
SELECT 'Ajustes', 'Reenvios automaticos',
       CASE WHEN :'reenvios_on'::boolean THEN 'activados por el usuario: las reglas con forward_to reenvian'
            ELSE 'desactivados (D35): ninguna regla reenvia' END,
       CASE WHEN :'reenvios_on'::boolean THEN 'AVISO' ELSE 'OK' END, '.\scripts\reenvios.ps1';
\else
SELECT 'Ajustes', 'Reenvios automaticos', 'el usuario de psql no puede leer mail.settings', 'INFO', '.\scripts\reenvios.ps1';
\endif
\else
SELECT 'Ajustes', 'Reenvios automaticos', 'sin la migracion 023: las reglas con forward_to reenvian', 'AVISO', 'scripts/migrate.ps1';
\endif

SELECT 'Ajustes', 'modo estricto de reenvio',
       CASE WHEN :'hay_005'::boolean THEN 'mail_reader no lo puede leer' ELSE 'sin la migracion 005' END,
       'INFO', '.\scripts\modo-estricto.ps1';

\else
SELECT 'Esquema', 'tablas de correo', 'mail_reader no puede leer mail.accounts, mail.emails, mail.actions o mail.notifications',
       'FALLO', 'sql/init.sql y scripts/migrate.ps1';
\endif

ROLLBACK;
