-- Configuracion del workflow 00 Mailhub Gmail completo (#755) tal como esta importado en n8n (tablas de n8n de la misma
-- base): si los nodos "Gmail", "04 . HTTP: Gmail" y los dos del historico (#759) tienen credencial, si _account de "Cuenta: Gmail" sigue siendo de
-- ejemplo (dominio reservado: .test, .example, .invalid, .localhost, example.com/.net/.org) y si coincide con la salida
-- de "04 . Por cuenta". Lo ejecuta scripts/diagnostico.ps1 a continuacion de sql/diagnostico.sql, con el usuario de psql
-- (mail_reader no lee las tablas de n8n), en una transaccion READ ONLY. Nunca devuelve la direccion, ni el nombre o el id
-- de la credencial: solo si o no. Solo ASCII: el script lo pasa por stdin (el punto medio de los nombres es chr(183)).
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '5s';
SELECT to_regclass('public.workflow_entity') IS NOT NULL AS hay_n8n
\gset
\if :hay_n8n
SELECT EXISTS (SELECT 1 FROM public.workflow_entity WHERE id = 'mhGmailCompleto0') AS hay_00
\gset
\if :hay_00
WITH nodos AS (
    SELECT x ->> 'name' AS nombre, x -> 'credentials' AS cred, x -> 'parameters' AS p
      FROM public.workflow_entity w, json_array_elements(w.nodes) x
     WHERE w.id = 'mhGmailCompleto0'
), cred AS (
    SELECT n.nombre, EXISTS (SELECT 1 FROM json_each(CASE WHEN json_typeof(n.cred) = 'object' THEN n.cred ELSE '{}'::json END) c
                              WHERE coalesce(c.value ->> 'id', '') <> '') AS tiene
      FROM nodos n
), esperados AS (
    -- Los dos nodos del historico (#759) solo si estan: un 00 importado antes de #759 no los tiene.
    SELECT * FROM (VALUES (1, 'Gmail', 'Gmail', true), (2, '04 ' || chr(183) || ' HTTP: Gmail', '04 HTTP Gmail', true),
                          (3, 'Hist' || chr(243) || 'rico ' || chr(183) || ' Listar p' || chr(225) || 'gina', 'Historico Listar pagina', false),
                          (4, 'Hist' || chr(243) || 'rico ' || chr(183) || ' Obtener mensaje', 'Historico Obtener mensaje', false))
           AS e (orden, nodo, nombre, siempre)
), faltan AS (
    SELECT string_agg(e.nombre, ', ' ORDER BY e.orden) AS lista
      FROM esperados e
      LEFT JOIN cred c ON c.nombre = e.nodo
     WHERE NOT coalesce(c.tiene, false) AND (e.siempre OR EXISTS (SELECT 1 FROM nodos n WHERE n.nombre = e.nodo))
), cuenta AS (
    SELECT lower(btrim(a ->> 'value')) AS valor
      FROM nodos n, json_array_elements(n.p -> 'assignments' -> 'assignments') a
     WHERE n.nombre = 'Cuenta: Gmail' AND a ->> 'name' = '_account'
     LIMIT 1
), salida AS (
    SELECT lower(btrim(v ->> 'outputKey')) AS clave
      FROM nodos n, json_array_elements(n.p -> 'rules' -> 'values') v
     WHERE n.nombre = '04 ' || chr(183) || ' Por cuenta'
)
SELECT 'n8n', '00 Gmail completo: publicado',
       CASE WHEN w.active AND w."activeVersionId" IS NOT NULL THEN 'publicado' ELSE 'importado, sin publicar' END,
       'INFO', 'guia, seccion 0: modo todo en uno'
  FROM public.workflow_entity w WHERE w.id = 'mhGmailCompleto0'
UNION ALL
SELECT 'n8n', '00 Gmail completo: credencial de Gmail en sus nodos',
       coalesce('sin credencial en: ' || f.lista, 'todas con credencial'),
       CASE WHEN f.lista IS NULL THEN 'OK' ELSE 'AVISO' END, 'guia, seccion 0: modo todo en uno, paso 2'
  FROM faltan f
UNION ALL
SELECT 'n8n', '00 Gmail completo: _account de Cuenta: Gmail',
       CASE WHEN c.valor IS NULL OR c.valor = '' THEN 'sin direccion'
            WHEN c.valor LIKE '=%' THEN 'es una expresion: no se comprueba'
            WHEN c.valor !~ '^[^@[:space:]]+@[^@[:space:]]+$' THEN 'no es una direccion'
            WHEN c.valor IN ('tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com')
              OR split_part(c.valor, '@', 2) ~ '(^|\.)(test|example|invalid|localhost)$'
              OR split_part(c.valor, '@', 2) ~ '(^|\.)example\.(com|net|org)$' THEN 'de ejemplo (@' || split_part(c.valor, '@', 2) || '): Comprobar cuenta parara la ingesta'
            WHEN NOT EXISTS (SELECT 1 FROM salida s WHERE s.clave = c.valor) THEN 'configurada, pero 04 Por cuenta no tiene una salida con esa direccion'
            ELSE 'configurada y con su salida en 04 Por cuenta' END,
       CASE WHEN c.valor LIKE '=%' THEN 'INFO'
            WHEN c.valor ~ '^[^@[:space:]]+@[^@[:space:]]+$'
             AND c.valor NOT IN ('tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com')
             AND split_part(c.valor, '@', 2) !~ '(^|\.)(test|example|invalid|localhost)$'
             AND split_part(c.valor, '@', 2) !~ '(^|\.)example\.(com|net|org)$'
             AND EXISTS (SELECT 1 FROM salida s WHERE s.clave = c.valor) THEN 'OK'
            ELSE 'AVISO' END,
       'guia, seccion 0: modo todo en uno, paso 3'
  FROM (SELECT (SELECT valor FROM cuenta) AS valor) c;
\else
SELECT 'n8n', '00 Gmail completo', 'no importado', 'INFO', 'guia, seccion 0: modo todo en uno';
\endif
\else
SELECT 'n8n', '00 Gmail completo', 'sin tablas de n8n en esta base', 'INFO', 'guia, seccion 0: modo todo en uno';
\endif
ROLLBACK;
