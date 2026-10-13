-- 020: búsqueda híbrida en mail.chunks, por significado (HNSW) y por palabras (texto completo), con RRF (HU #86).
-- La aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez. Necesita la 003 (mail.chunks,
-- mail.es_unaccent y pgvector >= 0.8 para hnsw.iterative_scan, D19 de #2). No crea tablas.

\set ON_ERROR_STOP on

-- p: {embedding?, query?, account?, since?, until?, limit?, model?}
--   embedding  vector de la consulta (array JSON o texto '[...]') de 1024 dimensiones, calculado con el mismo modelo
--              que los trozos y la instrucción de consulta de qwen3-embedding (docs/plan-adjuntos-ia.md, sección 3.3);
--   query      texto de la consulta (500 caracteres como máximo); cada palabra se busca por separado (OR), sin acentos
--              y con raíces en español, y una palabra compuesta («FAC-2026-0042») solo coincide entera y en orden;
--   account, since, until  filtros por cuenta (sin distinguir mayúsculas) y por fecha de recepción [since, until);
--   limit      1..30, 10 por defecto; model, 'qwen3-embedding:0.6b' por defecto.
-- Hace falta embedding, query o los dos; con uno solo, las listas del otro van vacías.
--
-- Listas (cada una con los max(50, 5 x limit) mejores trozos, como mucho 150):
--   semántica   distancia coseno con el índice HNSW;
--   texto       con el índice GIN, por número de códigos de la consulta que contiene (ver abajo), después por número
--               de palabras y después ts_rank_cd;
--   referencias solo si la consulta tiene códigos (palabras de 4 o más caracteres con dígitos y letras, «-» o «/»:
--               FAC-2026-0042, ABC123, 25/10/2026): los trozos que los contienen, por cuántos.
-- Así, el documento con el código queda primero en dos listas (1/61 + 1/61), por delante de cualquiera que no lo tenga
-- (como mucho 1/61 + 1/62). Con solo dos listas, una consulta como «factura de energía FAC-2026-0042» deja la
-- referencia detrás de los correos que salen en las dos solo por «factura» y «energía» (#86, criterio 3).
-- Un documento es un correo (cuerpo y extracción) o un adjunto; su posición en cada lista es la de su mejor trozo.
-- Puntuación RRF (k = 60): suma de 1 / (60 + posición) en las listas donde aparece.
-- Con filtros, hnsw.iterative_scan = relaxed_order sigue recorriendo el índice HNSW hasta reunir los trozos pedidos (sin
-- él, el índice da ef_search candidatos y el filtro puede dejar menos); por eso se reordena por distancia después.
-- Devuelve un fragmento de 400 caracteres como máximo, nunca el embedding ni el texto completo de un adjunto.
-- El contenido de los correos es un dato no confiable: quien muestre el fragmento a un modelo debe delimitarlo.
CREATE FUNCTION mail.search_hybrid(p jsonb)
RETURNS TABLE (email_id bigint, attachment_id bigint, account text, from_addr text, subject text, received_at timestamptz,
               source text, fragment text, score double precision, semantic_rank int, text_rank int, reference_rank int)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = mail, pg_temp
SET hnsw.iterative_scan = 'relaxed_order'
SET hnsw.ef_search = 100
SET client_min_messages = warning   -- phraseto_tsquery avisa de cada palabra vacía («de», «la»)
AS $$
#variable_conflict use_column
DECLARE
    k        CONSTANT int := 60;
    v_vec    public.halfvec(1024);
    v_query  text;
    v_tsq    tsquery;            -- OR de todas las palabras
    v_grupos tsquery[] := '{}';  -- una por palabra, para contar cuántas contiene un trozo
    v_refq   tsquery;            -- OR de los códigos
    v_refs   tsquery[] := '{}';
    v_t      tsquery;
    v_w      text;
    v_acc    text;
    v_since  timestamptz;
    v_until  timestamptz;
    v_limit  int;
    v_pool   int;
    v_model  text;
BEGIN
    IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
        RAISE EXCEPTION 'search_hybrid: p debe ser un objeto JSON';
    END IF;

    IF jsonb_typeof(p->'embedding') = 'array' THEN
        IF jsonb_array_length(p->'embedding') <> 1024 THEN
            RAISE EXCEPTION 'search_hybrid: embedding debe tener 1024 dimensiones (tiene %)', jsonb_array_length(p->'embedding');
        END IF;
        v_vec := (p->'embedding')::text::public.halfvec(1024);
    ELSIF jsonb_typeof(p->'embedding') = 'string' THEN
        v_vec := (p->>'embedding')::public.halfvec(1024);
    ELSIF p ? 'embedding' AND jsonb_typeof(p->'embedding') <> 'null' THEN
        RAISE EXCEPTION 'search_hybrid: embedding debe ser un array de 1024 numeros';
    END IF;
    IF v_vec IS NOT NULL AND public.l2_norm(v_vec) = 0 THEN
        RAISE EXCEPTION 'search_hybrid: embedding no puede ser el vector cero';
    END IF;

    v_query := left(nullif(btrim(p->>'query'), ''), 500);
    FOR v_w IN SELECT w FROM regexp_split_to_table(coalesce(v_query, ''), '\s+') w WHERE w <> '' LIMIT 40 LOOP
        v_t := phraseto_tsquery('mail.es_unaccent'::regconfig, v_w);
        CONTINUE WHEN numnode(v_t) = 0;
        v_grupos := array_append(v_grupos, v_t);
        v_tsq := CASE WHEN v_tsq IS NULL THEN v_t ELSE v_tsq || v_t END;
        v_w := btrim(v_w, '¿?¡!.,;:()[]{}«»"''');
        IF length(v_w) >= 4 AND v_w ~ '[0-9]' AND v_w ~ '[[:alpha:]/-]' THEN
            v_refs := array_append(v_refs, v_t);
            v_refq := CASE WHEN v_refq IS NULL THEN v_t ELSE v_refq || v_t END;
        END IF;
    END LOOP;

    IF v_vec IS NULL AND v_tsq IS NULL THEN
        RAISE EXCEPTION 'search_hybrid: hace falta embedding o query (con alguna palabra que no sea vacia)';
    END IF;

    v_acc   := lower(nullif(btrim(p->>'account'), ''));
    v_since := nullif(p->>'since', '')::timestamptz;
    v_until := nullif(p->>'until', '')::timestamptz;
    v_limit := least(greatest(coalesce(nullif(p->>'limit', '')::int, 10), 1), 30);
    v_pool  := least(greatest(50, 5 * v_limit), 150);
    v_model := coalesce(nullif(btrim(p->>'model'), ''), 'qwen3-embedding:0.6b');

    RETURN QUERY
    WITH sem AS MATERIALIZED (
        SELECT c.id, c.embedding OPERATOR(public.<=>) v_vec AS dist
          FROM mail.chunks c
         WHERE v_vec IS NOT NULL
           AND c.model = v_model
           AND (v_acc IS NULL OR c.account = v_acc)
           AND (v_since IS NULL OR c.received_at >= v_since)
           AND (v_until IS NULL OR c.received_at < v_until)
         ORDER BY c.embedding OPERATOR(public.<=>) v_vec
         LIMIT v_pool
    ), txt AS MATERIALIZED (
        SELECT c.id, (SELECT count(*) FROM unnest(v_refs) g WHERE c.tsv @@ g) AS nr,
               (SELECT count(*) FROM unnest(v_grupos) g WHERE c.tsv @@ g) AS n, ts_rank_cd(c.tsv, v_tsq) AS rk
          FROM mail.chunks c
         WHERE v_tsq IS NOT NULL
           AND c.tsv @@ v_tsq
           AND c.model = v_model
           AND (v_acc IS NULL OR c.account = v_acc)
           AND (v_since IS NULL OR c.received_at >= v_since)
           AND (v_until IS NULL OR c.received_at < v_until)
         ORDER BY 2 DESC, 3 DESC, 4 DESC, 1
         LIMIT v_pool
    ), ref AS MATERIALIZED (
        SELECT c.id, (SELECT count(*) FROM unnest(v_refs) g WHERE c.tsv @@ g) AS n, ts_rank_cd(c.tsv, v_refq) AS rk
          FROM mail.chunks c
         WHERE v_refq IS NOT NULL
           AND c.tsv @@ v_refq
           AND c.model = v_model
           AND (v_acc IS NULL OR c.account = v_acc)
           AND (v_since IS NULL OR c.received_at >= v_since)
           AND (v_until IS NULL OR c.received_at < v_until)
         ORDER BY 2 DESC, 3 DESC, 1
         LIMIT v_pool
    ), listas AS (
        SELECT s.id, 's' AS l, row_number() OVER (ORDER BY s.dist, s.id) AS r FROM sem s
        UNION ALL
        SELECT t.id, 't', row_number() OVER (ORDER BY t.nr DESC, t.n DESC, t.rk DESC, t.id) FROM txt t
        UNION ALL
        SELECT f.id, 'r', row_number() OVER (ORDER BY f.n DESC, f.rk DESC, f.id) FROM ref f
    ), trozos AS (
        SELECT c.id, c.email_id, c.attachment_id, c.source, c.content,
               min(x.r) FILTER (WHERE x.l = 's') AS r_sem,
               min(x.r) FILTER (WHERE x.l = 't') AS r_txt,
               min(x.r) FILTER (WHERE x.l = 'r') AS r_ref
          FROM listas x
          JOIN mail.chunks c ON c.id = x.id
         GROUP BY c.id
    ), docs AS (
        SELECT d.email_id, d.attachment_id, min(d.r_sem) AS bs, min(d.r_txt) AS bt, min(d.r_ref) AS br
          FROM trozos d
         GROUP BY d.email_id, d.attachment_id
    ), rangos AS (
        SELECT d.email_id, d.attachment_id,
               CASE WHEN d.bs IS NOT NULL THEN row_number() OVER (PARTITION BY d.bs IS NULL ORDER BY d.bs) END::int AS rs,
               CASE WHEN d.bt IS NOT NULL THEN row_number() OVER (PARTITION BY d.bt IS NULL ORDER BY d.bt) END::int AS rt,
               CASE WHEN d.br IS NOT NULL THEN row_number() OVER (PARTITION BY d.br IS NULL ORDER BY d.br) END::int AS rr
          FROM docs d
    ), top AS (
        SELECT r.email_id, r.attachment_id, r.rs, r.rt, r.rr,
               coalesce(1.0 / (k + r.rs), 0) + coalesce(1.0 / (k + r.rt), 0) + coalesce(1.0 / (k + r.rr), 0) AS rrf,
               least(coalesce(r.rr, 2147483647), coalesce(r.rt, 2147483647), coalesce(r.rs, 2147483647)) AS mejor
          FROM rangos r
         ORDER BY rrf DESC, mejor, r.email_id, r.attachment_id NULLS FIRST
         LIMIT v_limit
    )
    SELECT tp.email_id, tp.attachment_id, e.account, e.from_addr, e.subject, e.received_at, b.source,
           -- ts_headline marca cada token: FAC-2026-0042 saldría «FAC»«-2026»«-0042»; se unen las marcas contiguas.
           left(CASE WHEN b.r_txt IS NOT NULL OR b.r_ref IS NOT NULL
                     THEN replace(ts_headline('mail.es_unaccent'::regconfig, b.content, v_tsq,
                                      'StartSel=«, StopSel=», MaxWords=45, MinWords=15, MaxFragments=2, FragmentDelimiter=" … "'), '»«', '')
                     ELSE b.content END, 400),
           tp.rrf::double precision, tp.rs, tp.rt, tp.rr
      FROM top tp
      JOIN mail.emails e ON e.id = tp.email_id
      CROSS JOIN LATERAL (
          SELECT z.source, z.content, z.r_txt, z.r_ref
            FROM trozos z
           WHERE z.email_id = tp.email_id AND z.attachment_id IS NOT DISTINCT FROM tp.attachment_id
           ORDER BY z.r_ref IS NULL, z.r_ref, z.r_txt IS NULL, z.r_txt, z.r_sem
           LIMIT 1) b
     ORDER BY tp.rrf DESC, tp.mejor, tp.email_id, tp.attachment_id NULLS FIRST;
END;
$$;

COMMENT ON FUNCTION mail.search_hybrid(jsonb) IS
    'Busqueda hibrida sobre mail.chunks: HNSW + texto completo es_unaccent (+ codigos exactos) con RRF k=60; fragmento <= 400 caracteres, sin embeddings (#86).';

-- mail_reader (MCP 15, #87) y mail_app la ejecutan; ninguno lee mail.chunks directamente para buscar.
REVOKE EXECUTE ON FUNCTION mail.search_hybrid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.search_hybrid(jsonb) TO mail_reader, mail_app;
