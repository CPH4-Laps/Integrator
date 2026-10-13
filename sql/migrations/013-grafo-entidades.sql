-- 013: grafo de entidades derivado de las extracciones (HU #91, ADR 001). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez.
-- Diseño: docs/adr/001-grafo-entidades-en-postgres.md y la prueba de concepto docs/spikes/90-grafo-entidades-poc.sql.
-- Sin extensiones ni servicios nuevos: tablas, dos vistas materializadas y CTE recursivas en las consultas (#92).

\set ON_ERROR_STOP on

-- Clave de comparación: «ACME S.A.S.» y «Acme SAS» dan «acme sas». Minúsculas, sin tildes ni diacríticos, sin puntos
-- ni comas y con el resto de signos como un espacio. No resuelve alias («Acme» frente a «Acme Colombia»).
CREATE FUNCTION mail.normalizar_entidad(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT nullif(btrim(regexp_replace(regexp_replace(
               regexp_replace(normalize(lower(normalize(p, NFKC)), NFD), '[\u0300-\u036f]', '', 'g'),
               '[.,]', '', 'g'), '[^a-z0-9&@-]+', ' ', 'g')), '')
$$;

CREATE TABLE mail.entities (
    id     bigserial PRIMARY KEY,
    tipo   text NOT NULL CHECK (tipo IN ('organizacion', 'persona', 'referencia', 'remitente')),
    clave  text NOT NULL CHECK (length(clave) BETWEEN 1 AND 120),   -- normalizar_entidad(); en referencias, tipo:valor
    nombre text NOT NULL CHECK (length(nombre) BETWEEN 1 AND 200),  -- la primera forma vista, para mostrar
    UNIQUE (tipo, clave)
);

-- Una fila por entidad, correo y origen. extraction_id es la extracción de la que sale (también en el remitente):
-- los montos de una entidad se leen por ahí (#92), no uniendo con mail.v_montos.
CREATE TABLE mail.entity_mentions (
    entity_id     bigint NOT NULL REFERENCES mail.entities (id) ON DELETE CASCADE,
    email_id      bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    extraction_id bigint NOT NULL REFERENCES mail.extractions (id) ON DELETE CASCADE,
    origen        text NOT NULL CHECK (origen IN ('extraccion', 'cabecera')),
    cita          text CHECK (length(cita) <= 300),                 -- evidence_quote de la referencia (dato no confiable)
    PRIMARY KEY (entity_id, email_id, origen)
);
CREATE INDEX entity_mentions_email_idx      ON mail.entity_mentions (email_id, entity_id);
CREATE INDEX entity_mentions_extraction_idx ON mail.entity_mentions (extraction_id);

-- Qué extracción se derivó de cada correo: un correo está pendiente si su última extracción valid o partial es otra.
CREATE TABLE mail.entity_derivations (
    email_id      bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    extraction_id bigint NOT NULL REFERENCES mail.extractions (id) ON DELETE CASCADE,
    derived_at    timestamptz NOT NULL DEFAULT now()
);

-- Aristas por co-mención en un mismo correo (en los dos sentidos) y número de correos de cada entidad. Se refrescan
-- al final de cada lote de derivación que haya cambiado menciones (también por correos borrados).
CREATE MATERIALIZED VIEW mail.entity_edges AS
SELECT a.entity_id AS src, b.entity_id AS dst, count(DISTINCT a.email_id)::int AS peso
  FROM mail.entity_mentions a
  JOIN mail.entity_mentions b ON b.email_id = a.email_id AND b.entity_id <> a.entity_id
 GROUP BY 1, 2;
CREATE UNIQUE INDEX entity_edges_pk ON mail.entity_edges (src, dst);

CREATE MATERIALIZED VIEW mail.entity_degree AS
SELECT entity_id, count(DISTINCT email_id)::int AS correos
  FROM mail.entity_mentions
 GROUP BY 1;
CREATE UNIQUE INDEX entity_degree_pk ON mail.entity_degree (entity_id);

-- Cambios en las menciones pendientes de refrescar. Se inserta (sin bloquear a nadie) desde los disparadores; la
-- derivación borra lo que ve antes de refrescar, y lo que llegue a la vez queda para el lote siguiente.
CREATE TABLE mail.entity_graph_changes (
    id         bigserial PRIMARY KEY,
    changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION mail.entity_mentions_changed()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM cambiadas) THEN
        INSERT INTO mail.entity_graph_changes DEFAULT VALUES;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER entity_mentions_inserted AFTER INSERT ON mail.entity_mentions
    REFERENCING NEW TABLE AS cambiadas FOR EACH STATEMENT EXECUTE FUNCTION mail.entity_mentions_changed();
CREATE TRIGGER entity_mentions_deleted AFTER DELETE ON mail.entity_mentions
    REFERENCING OLD TABLE AS cambiadas FOR EACH STATEMENT EXECUTE FUNCTION mail.entity_mentions_changed();
CREATE TRIGGER entity_mentions_updated AFTER UPDATE ON mail.entity_mentions
    REFERENCING NEW TABLE AS cambiadas FOR EACH STATEMENT EXECUTE FUNCTION mail.entity_mentions_changed();

-- Candidatas de un lote de extracciones: organizaciones, personas y referencias de la extracción y el remitente de la
-- cabecera (determinista, sin IA). Lo que no tenga la forma esperada se ignora sin error.
CREATE FUNCTION mail.entity_candidates(p_extractions bigint[])
RETURNS TABLE (extraction_id bigint, email_id bigint, tipo text, clave text, nombre text, origen text, cita text)
LANGUAGE sql STABLE AS $$
    WITH x AS (
        SELECT x.id, x.email_id, x.data->'entidades' AS ent
          FROM mail.extractions x
         WHERE x.id = ANY (p_extractions)
    ),
    crudo AS (
        SELECT x.id, x.email_id, 'organizacion' AS tipo, mail.normalizar_entidad(o #>> '{}') AS clave,
               btrim(o #>> '{}') AS nombre, 'extraccion' AS origen, NULL::text AS cita
          FROM x CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(x.ent->'organizaciones') = 'array'
                                                              THEN x.ent->'organizaciones' ELSE '[]' END) o
         WHERE jsonb_typeof(o) = 'string'
        UNION ALL
        SELECT x.id, x.email_id, 'persona', mail.normalizar_entidad(p #>> '{}'), btrim(p #>> '{}'), 'extraccion', NULL
          FROM x CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(x.ent->'personas') = 'array'
                                                              THEN x.ent->'personas' ELSE '[]' END) p
         WHERE jsonb_typeof(p) = 'string'
        UNION ALL
        SELECT x.id, x.email_id, 'referencia', (r->>'tipo') || ':' || mail.normalizar_entidad(r->>'valor'),
               btrim(r->>'valor'), 'extraccion', left(r->>'evidence_quote', 300)
          FROM x CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(x.ent->'referencias') = 'array'
                                                              THEN x.ent->'referencias' ELSE '[]' END) r
         WHERE jsonb_typeof(r) = 'object' AND jsonb_typeof(r->'valor') = 'string'
           AND coalesce(r->>'tipo', '') ~ '^[a-z_]{1,30}$' AND mail.normalizar_entidad(r->>'valor') IS NOT NULL
        UNION ALL
        SELECT x.id, x.email_id, 'remitente', lower(btrim(e.from_addr)), lower(btrim(e.from_addr)), 'cabecera', NULL
          FROM x JOIN mail.emails e ON e.id = x.email_id
         WHERE btrim(e.from_addr) ~ '^[^@\s<>]+@[^@\s<>]+$'
    )
    SELECT c.id, c.email_id, c.tipo, c.clave, left(c.nombre, 200), c.origen, c.cita
      FROM crudo c
     WHERE c.clave IS NOT NULL AND length(c.clave) <= 120 AND length(c.nombre) > 0
$$;

-- Un lote de derivación (lo llama mail_app): toma hasta p_limit correos cuya última extracción valid o partial no se
-- ha derivado, sustituye sus menciones, borra las entidades que se quedan sin menciones y, si las menciones cambiaron
-- (también por correos borrados), refresca entity_edges y entity_degree. Las rejected nunca generan entidades.
CREATE FUNCTION mail.derive_entities(p_limit int DEFAULT 200)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = mail, pg_temp AS $$
DECLARE
    v_limit      int := least(greatest(coalesce(p_limit, 200), 1), 5000);
    v_ext        bigint[];
    v_emails     bigint[];
    v_entidades  int := 0;
    v_menciones  int := 0;
    v_purgadas   int := 0;
    v_cambio     bigint;
    v_inicio     timestamptz;
    v_refresco   int;
    v_pendientes int;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('mail.derive_entities'));

    WITH ultima AS (
        SELECT DISTINCT ON (x.email_id) x.id, x.email_id
          FROM mail.extractions x
         WHERE x.validation_status IN ('valid', 'partial')
         ORDER BY x.email_id, x.created_at DESC, x.id DESC
    )
    SELECT array_agg(l.id ORDER BY l.email_id), array_agg(l.email_id ORDER BY l.email_id)
      INTO v_ext, v_emails
      FROM (SELECT u.id, u.email_id
              FROM ultima u
              LEFT JOIN mail.entity_derivations d ON d.email_id = u.email_id
             WHERE d.extraction_id IS DISTINCT FROM u.id
             ORDER BY u.email_id
             LIMIT v_limit) l;

    IF v_emails IS NOT NULL THEN
        DELETE FROM mail.entity_mentions WHERE email_id = ANY (v_emails);

        INSERT INTO mail.entities (tipo, clave, nombre)
        SELECT DISTINCT ON (c.tipo, c.clave) c.tipo, c.clave, c.nombre
          FROM mail.entity_candidates(v_ext) c
         ORDER BY c.tipo, c.clave, c.extraction_id, c.nombre
        ON CONFLICT (tipo, clave) DO NOTHING;
        GET DIAGNOSTICS v_entidades = ROW_COUNT;

        INSERT INTO mail.entity_mentions (entity_id, email_id, extraction_id, origen, cita)
        SELECT DISTINCT ON (en.id, c.email_id, c.origen) en.id, c.email_id, c.extraction_id, c.origen, c.cita
          FROM mail.entity_candidates(v_ext) c
          JOIN mail.entities en ON en.tipo = c.tipo AND en.clave = c.clave
         ORDER BY en.id, c.email_id, c.origen, c.cita NULLS LAST;
        GET DIAGNOSTICS v_menciones = ROW_COUNT;

        INSERT INTO mail.entity_derivations (email_id, extraction_id)
        SELECT e, x FROM unnest(v_emails, v_ext) AS l (e, x)
        ON CONFLICT (email_id) DO UPDATE SET extraction_id = EXCLUDED.extraction_id, derived_at = now();
    END IF;

    DELETE FROM mail.entities en
     WHERE NOT EXISTS (SELECT 1 FROM mail.entity_mentions m WHERE m.entity_id = en.id);
    GET DIAGNOSTICS v_purgadas = ROW_COUNT;

    SELECT max(id) INTO v_cambio FROM mail.entity_graph_changes;
    IF v_cambio IS NOT NULL THEN
        v_inicio := clock_timestamp();
        REFRESH MATERIALIZED VIEW CONCURRENTLY mail.entity_edges;
        REFRESH MATERIALIZED VIEW CONCURRENTLY mail.entity_degree;
        DELETE FROM mail.entity_graph_changes WHERE id <= v_cambio;
        v_refresco := (extract(epoch FROM clock_timestamp() - v_inicio) * 1000)::int;
    END IF;

    SELECT count(*) INTO v_pendientes
      FROM (SELECT DISTINCT ON (x.email_id) x.id, x.email_id
              FROM mail.extractions x
             WHERE x.validation_status IN ('valid', 'partial')
             ORDER BY x.email_id, x.created_at DESC, x.id DESC) u
      LEFT JOIN mail.entity_derivations d ON d.email_id = u.email_id
     WHERE d.extraction_id IS DISTINCT FROM u.id;

    RETURN jsonb_build_object(
        'correos', coalesce(cardinality(v_emails), 0),
        'entidades_nuevas', v_entidades,
        'menciones', v_menciones,
        'entidades_purgadas', v_purgadas,
        'refrescado', v_cambio IS NOT NULL,
        'refresco_ms', v_refresco,
        'pendientes', v_pendientes);
END;
$$;

REVOKE EXECUTE ON FUNCTION mail.normalizar_entidad(text), mail.entity_candidates(bigint[]), mail.derive_entities(int),
    mail.entity_mentions_changed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.normalizar_entidad(text) TO mail_app, mail_reader;
GRANT EXECUTE ON FUNCTION mail.derive_entities(int) TO mail_app;
-- Las consultas por entidad (#92, herramienta MCP) leen con mail_reader; nadie más que la derivación escribe.
GRANT SELECT ON mail.entities, mail.entity_mentions, mail.entity_derivations, mail.entity_edges, mail.entity_degree
    TO mail_reader;
