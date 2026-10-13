-- Spike #90: grafo de entidades con tablas relacionales y CTE recursivas en Postgres 17.
-- Solo datos fake (example.test), sin modelos. Se ejecuta en un Postgres efímero, nunca en el stack real:
--   psql -v n_emails=30000 -f 90-grafo-entidades-poc.sql
-- Modelo de #91 simplificado: mail.entities + mail.entity_mentions, aristas derivadas por co-mención en un correo.

\set ON_ERROR_STOP on
\pset pager off
SELECT setseed(0.42);
SELECT (:n_emails / 5)::int AS n_orgs, (:n_emails / 4)::int AS n_pers, (:n_emails * 4 / 10)::int AS n_refs,
       greatest(200, :n_emails / 100) AS hub \gset

CREATE SCHEMA mail;

-- Esquema mínimo de lo existente (emails, extractions y v_montos como en init.sql y 002).
CREATE TABLE mail.emails (
    id          bigint PRIMARY KEY,
    account     text NOT NULL,
    from_addr   text,
    subject     text,
    received_at timestamptz NOT NULL
);

CREATE TABLE mail.extractions (
    id                bigserial PRIMARY KEY,
    email_id          bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    categoria         text NOT NULL,
    prioridad         text NOT NULL,
    requiere_accion   boolean NOT NULL,
    resumen           text NOT NULL,
    data              jsonb NOT NULL,
    model             text NOT NULL,
    prompt_version    text NOT NULL,
    input_sha256      text NOT NULL,
    confidence        numeric(3, 2) NOT NULL,
    validation_status text NOT NULL CHECK (validation_status IN ('valid', 'partial', 'rejected')),
    created_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (email_id, prompt_version, input_sha256)
);
CREATE INDEX extractions_email_idx ON mail.extractions (email_id, created_at DESC);

CREATE VIEW mail.v_montos AS
WITH ultima AS (
    SELECT DISTINCT ON (x.email_id) x.*
      FROM mail.extractions x
     WHERE x.validation_status IN ('valid', 'partial')
     ORDER BY x.email_id, x.created_at DESC, x.id DESC
)
SELECT u.id AS extraction_id, u.email_id, e.account, e.from_addr, e.subject, e.received_at,
       CASE WHEN jsonb_typeof(m->'valor') = 'number' THEN (m->>'valor')::numeric END AS valor,
       m->>'moneda' AS moneda, m->>'tipo' AS tipo
  FROM ultima u
  JOIN mail.emails e ON e.id = u.email_id
 CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(u.data->'montos') = 'array'
                                              THEN u.data->'montos' ELSE '[]'::jsonb END) m;

-- Propuesta para #91 (borrador del spike, no es la migración).
CREATE FUNCTION mail.normalizar_entidad(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT nullif(btrim(regexp_replace(regexp_replace(
               translate(lower(normalize(p, NFKC)), 'áàäâãéèëêíìïîóòöôõúùüûñç', 'aaaaaeeeeiiiiooooouuuunc'),
               '[.,]', '', 'g'), '[^a-z0-9&@-]+', ' ', 'g')), '')
$$;

CREATE TABLE mail.entities (
    id     bigserial PRIMARY KEY,
    tipo   text NOT NULL CHECK (tipo IN ('organizacion', 'persona', 'referencia', 'remitente')),
    clave  text NOT NULL CHECK (length(clave) BETWEEN 1 AND 120),
    nombre text NOT NULL,
    UNIQUE (tipo, clave)
);

CREATE TABLE mail.entity_mentions (
    entity_id     bigint NOT NULL REFERENCES mail.entities (id) ON DELETE CASCADE,
    email_id      bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    extraction_id bigint REFERENCES mail.extractions (id) ON DELETE CASCADE,
    origen        text NOT NULL CHECK (origen IN ('extraccion', 'cabecera')),
    cita          text,
    PRIMARY KEY (entity_id, email_id, origen)
);
CREATE INDEX entity_mentions_email_idx ON mail.entity_mentions (email_id, entity_id);

-- ---------------------------------------------------------------------------
-- Datos fake: distribución de Zipf (pocas empresas muy frecuentes, muchas raras), nombres con variantes.
-- ---------------------------------------------------------------------------
\timing on
CREATE TEMP TABLE g AS
SELECT i,
       1 + floor(:n_orgs * power(random(), 3))::int AS org,
       CASE WHEN random() < 0.5 THEN 1 + floor(:n_orgs * power(random(), 2))::int END AS org2,
       CASE WHEN random() < 0.4 THEN 1 + floor(:n_pers * power(random(), 2))::int END AS per,
       CASE WHEN random() < 0.5 THEN 1 + floor(:n_refs * random())::int END AS ref,
       random() < 0.35 AS es_factura,
       random() < 0.5 AS mayus,
       round((50000 + random() * 5000000)::numeric) AS valor,
       timestamptz '2023-11-01' + random() * interval '1095 days' AS fecha,
       random() AS r_estado
  FROM generate_series(1, :n_emails) i;

INSERT INTO mail.emails
SELECT i, CASE WHEN i % 3 = 0 THEN 'fake.outlook@example.test' ELSE 'fake.gmail@example.test' END,
       format('facturacion@empresa%s.example.test', org), format('Correo fake %s', i), fecha
  FROM g;

INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, model, prompt_version,
                              input_sha256, confidence, validation_status, created_at)
SELECT i, CASE WHEN es_factura THEN 'factura' ELSE 'otro' END, 'media', false, 'Resumen fake',
       jsonb_build_object(
         'montos', CASE WHEN es_factura THEN jsonb_build_array(jsonb_build_object('valor', valor, 'moneda', 'COP',
                        'tipo', 'total', 'evidence_quote', 'Total ' || valor)) ELSE '[]'::jsonb END,
         'entidades', jsonb_build_object(
           'organizaciones', jsonb_build_array(CASE WHEN mayus THEN format('EMPRESA FAKE %s SAS', lpad(org::text, 5, '0'))
                                                    ELSE format('Empresa Fake %s S.A.S.', lpad(org::text, 5, '0')) END)
                             || CASE WHEN org2 IS NOT NULL AND org2 <> org
                                     THEN jsonb_build_array(format('Empresa Fake %s S.A.S.', lpad(org2::text, 5, '0')))
                                     ELSE '[]'::jsonb END,
           'personas', CASE WHEN per IS NOT NULL THEN jsonb_build_array(format('Persona Fake %s', per)) ELSE '[]'::jsonb END,
           'referencias', CASE WHEN ref IS NOT NULL THEN jsonb_build_array(jsonb_build_object('tipo', 'factura',
                               'valor', format('FE-%s', lpad(ref::text, 6, '0')),
                               'evidence_quote', format('Factura FE-%s', lpad(ref::text, 6, '0')))) ELSE '[]'::jsonb END)),
       'qwen3.5:4b', 'ext-v2', md5(i::text) || md5((-i)::text), 0.90,
       CASE WHEN r_estado < 0.03 THEN 'rejected' WHEN r_estado < 0.18 THEN 'partial' ELSE 'valid' END,
       fecha + interval '10 minutes'
  FROM g;

-- Verdad conocida: 24 facturas mensuales de «Proveedor Ficticio S.A.S.» (1 000 000 + 10 000·m COP),
-- 24 recordatorios con la misma referencia y sin monto, una extracción antigua reprocesada con un monto erróneo,
-- una extracción rejected que no debe contar y una cadena de 3 saltos hasta «Transportes Aislados S.A.».
INSERT INTO mail.emails
SELECT 10000000 + m, 'fake.gmail@example.test', 'facturacion@proveedor-ficticio.example.test',
       format('Factura FE-PF-%s', m), timestamptz '2024-11-05 10:00-05' + m * interval '1 month'
  FROM generate_series(0, 23) m
UNION ALL
SELECT 10000100 + m, 'fake.gmail@example.test', 'cartera@proveedor-ficticio.example.test',
       format('Recordatorio FE-PF-%s', m), timestamptz '2024-11-15 10:00-05' + m * interval '1 month'
  FROM generate_series(0, 23) m
UNION ALL SELECT 10000200, 'fake.gmail@example.test', 'facturacion@proveedor-ficticio.example.test', 'Rechazada', '2025-03-20 10:00-05'
UNION ALL SELECT 10000300, 'fake.gmail@example.test', 'contabilidad@proveedor-ficticio.example.test', 'Cadena 1', '2025-06-01 10:00-05'
UNION ALL SELECT 10000301, 'fake.gmail@example.test', 'contadora@estudio-ficticio.example.test', 'Cadena 2', '2025-06-02 10:00-05'
UNION ALL SELECT 10000302, 'fake.gmail@example.test', 'logistica@cliente-ficticio.example.test', 'Cadena 3', '2025-06-03 10:00-05';

INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, model, prompt_version,
                              input_sha256, confidence, validation_status, created_at)
SELECT e.id, v.categoria, 'media', false, 'Resumen fake', v.data, 'qwen3.5:4b', v.pv, md5(e.id::text || v.pv) || md5(v.pv), 0.9,
       v.estado, e.received_at + v.retraso
  FROM mail.emails e
 CROSS JOIN LATERAL (
     SELECT 'factura' AS categoria, 'ext-v2' AS pv, 'valid' AS estado, interval '10 minutes' AS retraso,
            jsonb_build_object('montos', jsonb_build_array(jsonb_build_object('valor', 1000000 + 10000 * (e.id - 10000000),
                                 'moneda', 'COP', 'tipo', 'total', 'evidence_quote', 'Total')),
                               'entidades', jsonb_build_object('organizaciones', '["Proveedor Ficticio S.A.S."]'::jsonb,
                                 'personas', '[]'::jsonb,
                                 'referencias', jsonb_build_array(jsonb_build_object('tipo', 'factura',
                                   'valor', format('FE-PF-%s', e.id - 10000000), 'evidence_quote', 'FE')))) AS data
      WHERE e.id BETWEEN 10000000 AND 10000023
     UNION ALL
     SELECT 'factura', 'ext-v1', 'valid', interval '1 minute',
            '{"montos":[{"valor":5,"moneda":"COP","tipo":"total"}],"entidades":{"organizaciones":["Proveedor Ficticio S.A.S."],"personas":[],"referencias":[]}}'
      WHERE e.id = 10000000
     UNION ALL
     SELECT 'pago_o_cobro', 'ext-v2', 'partial', interval '10 minutes',
            jsonb_build_object('montos', '[]'::jsonb,
                               'entidades', jsonb_build_object('organizaciones', '["PROVEEDOR FICTICIO SAS"]'::jsonb,
                                 'personas', '[]'::jsonb,
                                 'referencias', jsonb_build_array(jsonb_build_object('tipo', 'factura',
                                   'valor', format('fe-pf-%s', e.id - 10000100), 'evidence_quote', 'FE'))))
      WHERE e.id BETWEEN 10000100 AND 10000123
     UNION ALL
     SELECT 'factura', 'ext-v2', 'rejected', interval '10 minutes',
            '{"montos":[{"valor":999999999,"moneda":"COP","tipo":"total"}],"entidades":{"organizaciones":["Proveedor Ficticio S.A.S."],"personas":["Intrusa Ficticia"],"referencias":[]}}'
      WHERE e.id = 10000200
     UNION ALL
     SELECT 'otro', 'ext-v2', 'valid', interval '10 minutes',
            '{"montos":[],"entidades":{"organizaciones":["Proveedor Ficticio S.A.S."],"personas":["Contadora Ficticia"],"referencias":[]}}'
      WHERE e.id = 10000300
     UNION ALL
     SELECT 'otro', 'ext-v2', 'valid', interval '10 minutes',
            '{"montos":[],"entidades":{"organizaciones":["Cliente Ficticio Ltda."],"personas":["Contadora Ficticia"],"referencias":[]}}'
      WHERE e.id = 10000301
     UNION ALL
     SELECT 'otro', 'ext-v2', 'valid', interval '10 minutes',
            '{"montos":[],"entidades":{"organizaciones":["Cliente Ficticio Ltda.","Transportes Aislados S.A."],"personas":[],"referencias":[]}}'
      WHERE e.id = 10000302
 ) v;

-- ---------------------------------------------------------------------------
-- Derivación (lo que haría #91): última extracción valid/partial de cada correo + remitente de la cabecera.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE crudo AS
WITH ultima AS (
    SELECT DISTINCT ON (x.email_id) x.id, x.email_id, x.data
      FROM mail.extractions x
     WHERE x.validation_status IN ('valid', 'partial')
     ORDER BY x.email_id, x.created_at DESC, x.id DESC
)
SELECT u.id AS extraction_id, u.email_id, 'organizacion' AS tipo, o #>> '{}' AS nombre,
       mail.normalizar_entidad(o #>> '{}') AS clave, NULL::text AS cita, 'extraccion' AS origen
  FROM ultima u, jsonb_array_elements(u.data->'entidades'->'organizaciones') o
UNION ALL
SELECT u.id, u.email_id, 'persona', p #>> '{}', mail.normalizar_entidad(p #>> '{}'), NULL, 'extraccion'
  FROM ultima u, jsonb_array_elements(u.data->'entidades'->'personas') p
UNION ALL
SELECT u.id, u.email_id, 'referencia', r->>'valor', lower(r->>'tipo') || ':' || mail.normalizar_entidad(r->>'valor'),
       r->>'evidence_quote', 'extraccion'
  FROM ultima u, jsonb_array_elements(u.data->'entidades'->'referencias') r
UNION ALL
SELECT NULL, e.id, 'remitente', lower(e.from_addr), lower(btrim(e.from_addr)), NULL, 'cabecera'
  FROM ultima u JOIN mail.emails e ON e.id = u.email_id
 WHERE e.from_addr IS NOT NULL;

INSERT INTO mail.entities (tipo, clave, nombre)
SELECT DISTINCT ON (tipo, clave) tipo, clave, nombre
  FROM crudo WHERE clave IS NOT NULL
 ORDER BY tipo, clave, nombre
ON CONFLICT (tipo, clave) DO NOTHING;

INSERT INTO mail.entity_mentions (entity_id, email_id, extraction_id, origen, cita)
SELECT DISTINCT ON (en.id, c.email_id, c.origen) en.id, c.email_id, c.extraction_id, c.origen, c.cita
  FROM crudo c JOIN mail.entities en ON en.tipo = c.tipo AND en.clave = c.clave
ON CONFLICT DO NOTHING;

-- Aristas entidad–entidad por co-mención (vista materializada) y grado de cada entidad.
CREATE MATERIALIZED VIEW mail.entity_edges AS
SELECT a.entity_id AS src, b.entity_id AS dst, count(*) AS peso
  FROM mail.entity_mentions a
  JOIN mail.entity_mentions b ON b.email_id = a.email_id AND b.entity_id <> a.entity_id
 GROUP BY 1, 2;
CREATE UNIQUE INDEX entity_edges_pk ON mail.entity_edges (src, dst);

CREATE MATERIALIZED VIEW mail.entity_degree AS
SELECT entity_id, count(DISTINCT email_id) AS correos FROM mail.entity_mentions GROUP BY 1;
CREATE UNIQUE INDEX entity_degree_pk ON mail.entity_degree (entity_id);

ANALYZE;
REFRESH MATERIALIZED VIEW CONCURRENTLY mail.entity_edges;
\timing off

\echo '=== VOLUMEN'
SELECT (SELECT count(*) FROM mail.emails) AS correos, (SELECT count(*) FROM mail.extractions) AS extracciones,
       (SELECT count(*) FROM mail.entities) AS entidades, (SELECT count(*) FROM mail.entity_mentions) AS menciones,
       (SELECT count(*) FROM mail.entity_edges) AS aristas, :hub AS umbral_hub,
       (SELECT count(*) FROM mail.entity_degree WHERE correos > :hub) AS hubs,
       (SELECT max(correos) FROM mail.entity_degree) AS grado_max;
SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) AS tamano
  FROM pg_class
 WHERE relnamespace = 'mail'::regnamespace AND relkind IN ('r', 'm')
 ORDER BY pg_total_relation_size(oid) DESC;
SELECT pg_size_pretty(pg_database_size(current_database())) AS base_total;

-- ---------------------------------------------------------------------------
-- Comprobaciones contra la verdad conocida
-- ---------------------------------------------------------------------------
\echo '=== VERDAD CONOCIDA'
SELECT 'normalizacion ACME' AS caso,
       CASE WHEN mail.normalizar_entidad('ACME S.A.S.') = mail.normalizar_entidad('Acme SAS') THEN 'PASS' ELSE 'FAIL' END AS r
UNION ALL
SELECT 'proveedor una sola entidad',
       CASE WHEN (SELECT count(*) FROM mail.entities WHERE tipo = 'organizacion' AND clave LIKE 'proveedor ficticio%') = 1 THEN 'PASS' ELSE 'FAIL' END
UNION ALL
SELECT 'rejected sin entidades',
       CASE WHEN NOT EXISTS (SELECT 1 FROM mail.entities WHERE clave = 'intrusa ficticia')
             AND NOT EXISTS (SELECT 1 FROM mail.entity_mentions WHERE email_id = 10000200) THEN 'PASS' ELSE 'FAIL' END
UNION ALL
SELECT 'facturas proveedor = 26 760 000 COP en 24 meses',
       CASE WHEN (SELECT sum(v.valor) FROM mail.entities en JOIN mail.entity_mentions m ON m.entity_id = en.id
                    JOIN mail.v_montos v ON v.email_id = m.email_id
                   WHERE en.tipo = 'organizacion' AND en.clave = mail.normalizar_entidad('Proveedor Ficticio S.A.S.')
                     AND v.tipo = 'total') = 26760000 THEN 'PASS' ELSE 'FAIL' END;

-- ---------------------------------------------------------------------------
-- Las 5 consultas del spike. Cada una se ejecuta una vez para calentar caché y luego con EXPLAIN ANALYZE.
-- ---------------------------------------------------------------------------
\set prov 'Proveedor Ficticio S.A.S.'
\set media 'Empresa Fake 00020 S.A.S.'
\set hubname 'Empresa Fake 00001 S.A.S.'

\echo '=== Q1 facturas de la empresa X y montos por mes (resultado)'
SELECT to_char(date_trunc('month', v.received_at AT TIME ZONE 'America/Bogota'), 'YYYY-MM') AS mes, v.moneda,
       count(DISTINCT v.email_id) AS facturas, sum(v.valor) AS total
  FROM mail.entities en
  JOIN mail.entity_mentions m ON m.entity_id = en.id
  JOIN mail.v_montos v ON v.email_id = m.email_id
 WHERE en.tipo = 'organizacion' AND en.clave = mail.normalizar_entidad(:'prov') AND v.tipo = 'total'
 GROUP BY 1, 2 ORDER BY 1 LIMIT 3;

\echo '=== Q1a JOIN con v_montos, empresa media'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT date_trunc('month', v.received_at) AS mes, v.moneda, count(DISTINCT v.email_id), sum(v.valor)
  FROM mail.entities en
  JOIN mail.entity_mentions m ON m.entity_id = en.id
  JOIN mail.v_montos v ON v.email_id = m.email_id
 WHERE en.tipo = 'organizacion' AND en.clave = mail.normalizar_entidad(:'media') AND v.tipo = 'total'
 GROUP BY 1, 2 ORDER BY 1;

\echo '=== Q1b LATERAL sobre v_montos, empresa media'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT date_trunc('month', v.received_at) AS mes, v.moneda, count(DISTINCT v.email_id), sum(v.valor)
  FROM mail.entities en
  JOIN mail.entity_mentions m ON m.entity_id = en.id
 CROSS JOIN LATERAL (SELECT * FROM mail.v_montos v WHERE v.email_id = m.email_id AND v.tipo = 'total') v
 WHERE en.tipo = 'organizacion' AND en.clave = mail.normalizar_entidad(:'media')
 GROUP BY 1, 2 ORDER BY 1;

\echo '=== Q1c LATERAL, empresa hub'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT date_trunc('month', v.received_at) AS mes, v.moneda, count(DISTINCT v.email_id), sum(v.valor)
  FROM mail.entities en
  JOIN mail.entity_mentions m ON m.entity_id = en.id
 CROSS JOIN LATERAL (SELECT * FROM mail.v_montos v WHERE v.email_id = m.email_id AND v.tipo = 'total') v
 WHERE en.tipo = 'organizacion' AND en.clave = mail.normalizar_entidad(:'hubname')
 GROUP BY 1, 2 ORDER BY 1;

\echo '=== Q1d por extraction_id de la mención (sin v_montos), empresa hub'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT date_trunc('month', em.received_at) AS mes, mo->>'moneda' AS moneda, count(DISTINCT em.id), sum((mo->>'valor')::numeric)
  FROM mail.entities en
  JOIN mail.entity_mentions m ON m.entity_id = en.id AND m.origen = 'extraccion'
  JOIN mail.extractions x ON x.id = m.extraction_id
  JOIN mail.emails em ON em.id = m.email_id
 CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(x.data->'montos') = 'array' THEN x.data->'montos' ELSE '[]' END) mo
 WHERE en.tipo = 'organizacion' AND en.clave = mail.normalizar_entidad(:'hubname')
   AND mo->>'tipo' = 'total' AND jsonb_typeof(mo->'valor') = 'number'
 GROUP BY 1, 2 ORDER BY 1;

SELECT 'Q1d proveedor = 26 760 000' AS caso,
       CASE WHEN (SELECT sum((mo->>'valor')::numeric)
                    FROM mail.entities en
                    JOIN mail.entity_mentions m ON m.entity_id = en.id AND m.origen = 'extraccion'
                    JOIN mail.extractions x ON x.id = m.extraction_id
                   CROSS JOIN LATERAL jsonb_array_elements(x.data->'montos') mo
                   WHERE en.tipo = 'organizacion' AND en.clave = mail.normalizar_entidad(:'prov')
                     AND mo->>'tipo' = 'total') = 26760000 THEN 'PASS' ELSE 'FAIL' END AS r;

\echo '=== Q2 entidades relacionadas hasta 2 saltos (CTE recursiva sobre entity_edges, hubs no se atraviesan)'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
WITH RECURSIVE
inicio AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad(:'media')),
r (entity_id, salto, camino) AS (
    SELECT id, 0, ARRAY[id] FROM inicio
    UNION ALL
    SELECT ed.dst, r.salto + 1, r.camino || ed.dst
      FROM r JOIN mail.entity_edges ed ON ed.src = r.entity_id
     WHERE r.salto < 2 AND ed.dst <> ALL (r.camino)
       AND (r.salto = 0 OR r.entity_id NOT IN (SELECT entity_id FROM mail.entity_degree WHERE correos > :hub))
)
SELECT e.tipo, e.nombre, min(r.salto) AS salto, count(*) AS caminos
  FROM r JOIN mail.entities e ON e.id = r.entity_id
 WHERE r.salto > 0
 GROUP BY e.id, e.tipo, e.nombre
 ORDER BY salto, caminos DESC LIMIT 25;

\echo '=== Q2b igual, sin vista materializada (recorre entity_mentions)'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
WITH RECURSIVE
inicio AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad(:'media')),
hubs AS MATERIALIZED (SELECT entity_id FROM mail.entity_mentions GROUP BY 1 HAVING count(*) > :hub),
r (entity_id, salto, camino) AS (
    SELECT id, 0, ARRAY[id] FROM inicio
    UNION ALL
    SELECT m2.entity_id, r.salto + 1, r.camino || m2.entity_id
      FROM r
      JOIN mail.entity_mentions m1 ON m1.entity_id = r.entity_id
      JOIN mail.entity_mentions m2 ON m2.email_id = m1.email_id AND m2.entity_id <> ALL (r.camino)
     WHERE r.salto < 2 AND (r.salto = 0 OR r.entity_id NOT IN (SELECT entity_id FROM hubs))
)
SELECT e.tipo, e.nombre, min(r.salto) AS salto, count(*) AS caminos
  FROM r JOIN mail.entities e ON e.id = r.entity_id
 WHERE r.salto > 0
 GROUP BY e.id, e.tipo, e.nombre
 ORDER BY salto, caminos DESC LIMIT 25;

\echo '=== Q2c sin excluir hubs (peor caso)'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
WITH RECURSIVE
inicio AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad(:'media')),
r (entity_id, salto, camino) AS (
    SELECT id, 0, ARRAY[id] FROM inicio
    UNION ALL
    SELECT ed.dst, r.salto + 1, r.camino || ed.dst
      FROM r JOIN mail.entity_edges ed ON ed.src = r.entity_id
     WHERE r.salto < 2 AND ed.dst <> ALL (r.camino)
)
SELECT count(*) AS filas, count(DISTINCT entity_id) AS entidades FROM r;

\echo '=== Q3 camino más corto Proveedor -> Transportes (hasta 3 saltos, resultado)'
WITH RECURSIVE
a AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad(:'prov')),
b AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad('Transportes Aislados S.A.')),
r (entity_id, salto, camino) AS (
    SELECT id, 0, ARRAY[id] FROM a
    UNION ALL
    SELECT ed.dst, r.salto + 1, r.camino || ed.dst
      FROM r JOIN mail.entity_edges ed ON ed.src = r.entity_id
     WHERE r.salto < 3 AND ed.dst <> ALL (r.camino)
       AND (r.salto = 0 OR r.entity_id NOT IN (SELECT entity_id FROM mail.entity_degree WHERE correos > :hub))
)
SELECT r.salto, (SELECT string_agg(e.nombre, ' -> ' ORDER BY u.n) FROM unnest(r.camino) WITH ORDINALITY u (id, n)
                   JOIN mail.entities e ON e.id = u.id) AS camino
  FROM r WHERE r.entity_id = (SELECT id FROM b) LIMIT 1;

\echo '=== Q3 plan (LIMIT 1 sin ORDER BY corta la recursión al primer camino, que es el más corto)'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
WITH RECURSIVE
a AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad(:'prov')),
b AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad('Transportes Aislados S.A.')),
r (entity_id, salto, camino) AS (
    SELECT id, 0, ARRAY[id] FROM a
    UNION ALL
    SELECT ed.dst, r.salto + 1, r.camino || ed.dst
      FROM r JOIN mail.entity_edges ed ON ed.src = r.entity_id
     WHERE r.salto < 3 AND ed.dst <> ALL (r.camino)
       AND (r.salto = 0 OR r.entity_id NOT IN (SELECT entity_id FROM mail.entity_degree WHERE correos > :hub))
)
SELECT r.salto, r.camino FROM r WHERE r.entity_id = (SELECT id FROM b) LIMIT 1;

\echo '=== Q3b camino entre dos empresas fake al azar (00020 -> 03000), hasta 3 saltos'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
WITH RECURSIVE
a AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad(:'media')),
b AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad('Empresa Fake 03000 S.A.S.')),
r (entity_id, salto, camino) AS (
    SELECT id, 0, ARRAY[id] FROM a
    UNION ALL
    SELECT ed.dst, r.salto + 1, r.camino || ed.dst
      FROM r JOIN mail.entity_edges ed ON ed.src = r.entity_id
     WHERE r.salto < 3 AND ed.dst <> ALL (r.camino)
       AND (r.salto = 0 OR r.entity_id NOT IN (SELECT entity_id FROM mail.entity_degree WHERE correos > :hub))
)
SELECT r.salto, r.camino FROM r WHERE r.entity_id = (SELECT id FROM b) LIMIT 1;

\echo '=== Q4 3 saltos heterogéneos: empresa -> remitentes -> sus correos -> otras empresas con montos'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
WITH x AS (SELECT id FROM mail.entities WHERE tipo = 'organizacion' AND clave = mail.normalizar_entidad(:'media')),
remitentes AS (
    SELECT DISTINCT m2.entity_id
      FROM mail.entity_mentions m1
      JOIN mail.entity_mentions m2 ON m2.email_id = m1.email_id AND m2.origen = 'cabecera'
     WHERE m1.entity_id = (SELECT id FROM x)),
correos_r AS (SELECT DISTINCT email_id FROM mail.entity_mentions WHERE entity_id IN (SELECT entity_id FROM remitentes))
SELECT e.nombre, count(DISTINCT m.email_id) AS correos, sum(v.valor) AS total_facturado
  FROM mail.entity_mentions m
  JOIN mail.entities e ON e.id = m.entity_id AND e.tipo = 'organizacion'
  LEFT JOIN LATERAL (SELECT valor FROM mail.v_montos v WHERE v.email_id = m.email_id AND v.tipo = 'total') v ON true
 WHERE m.email_id IN (SELECT email_id FROM correos_r) AND m.entity_id <> (SELECT id FROM x)
 GROUP BY e.nombre ORDER BY correos DESC LIMIT 10;

\echo '=== Q5 hilo de una referencia (resultado)'
SELECT em.id, em.subject, array_agg(DISTINCT en.tipo || ':' || en.nombre ORDER BY en.tipo || ':' || en.nombre) AS entidades,
       (SELECT sum(valor) FROM mail.v_montos v WHERE v.email_id = em.id AND v.tipo = 'total') AS total
  FROM mail.entity_mentions r
  JOIN mail.emails em ON em.id = r.email_id
  JOIN mail.entity_mentions m ON m.email_id = em.id
  JOIN mail.entities en ON en.id = m.entity_id
 WHERE r.entity_id = (SELECT id FROM mail.entities WHERE tipo = 'referencia' AND clave = 'factura:' || mail.normalizar_entidad('FE-PF-5'))
 GROUP BY em.id, em.subject ORDER BY em.id;

\echo '=== Q5 plan'
EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
SELECT em.id, em.subject, array_agg(DISTINCT en.tipo || ':' || en.nombre) AS entidades,
       (SELECT sum(valor) FROM mail.v_montos v WHERE v.email_id = em.id AND v.tipo = 'total') AS total
  FROM mail.entity_mentions r
  JOIN mail.emails em ON em.id = r.email_id
  JOIN mail.entity_mentions m ON m.email_id = em.id
  JOIN mail.entities en ON en.id = m.entity_id
 WHERE r.entity_id = (SELECT id FROM mail.entities WHERE tipo = 'referencia' AND clave = 'factura:' || mail.normalizar_entidad('FE-PF-5'))
 GROUP BY em.id, em.subject ORDER BY em.id;

\echo '=== Borrado en cascada y refresco de aristas'
\timing on
DELETE FROM mail.emails WHERE id = 10000005;
REFRESH MATERIALIZED VIEW CONCURRENTLY mail.entity_edges;
REFRESH MATERIALIZED VIEW CONCURRENTLY mail.entity_degree;
\timing off
SELECT 'cascada menciones' AS caso,
       CASE WHEN NOT EXISTS (SELECT 1 FROM mail.entity_mentions WHERE email_id = 10000005) THEN 'PASS' ELSE 'FAIL' END AS r;
