-- 033: guía de estudio local a partir del correo (#787, petición del usuario del 21-oct). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada. La usa
-- scripts/guia-estudio.js (con SET ROLE mail_app); ningún workflow publicado la llama.
--
--   * mail.study_extractions: una fila por correo evaluado. El prefiltro (pre-v1) la crea como 'descartado' (motivo
--     excluido o sin_senal: nunca va a Ollama) o 'pendiente' (motivo etiqueta, terminos o similitud). La extracción con
--     qwen3.5:4b (prompts/est-v1) la deja 'extraido' con el resultado ya validado (citas literales, enlaces elegidos de
--     la lista determinista del correo), la versión del prompt, el modelo y el sha256 de la entrada. Idempotente por
--     versión: un correo ya extraído con la versión pedida no se vuelve a mandar a Ollama.
--   * topic_embedding (halfvec(1024), qwen3-embedding:0.6b): vector del tema, subtemas y conceptos del recurso, para el
--     dedupe y la agrupación por temas; embedding_sha256 evita recalcularlo si el texto no cambia.
--   * mail.study_topic_cache: síntesis por tema (prompts/est-tema-v1) por conjunto de recursos y versión, para que
--     regenerar la guía no vuelva a llamar al modelo si los temas no cambian.
--   * Nada de esto toca mail.emails, sus etiquetas ni mail.actions: la salida del modelo es inerte.
--   * mail_reader no lee estas tablas (los resultados contienen citas del correo).

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS mail.study_extractions (
    email_id          bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    prompt_version    text NOT NULL CHECK (prompt_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    prefilter_version text NOT NULL CHECK (prefilter_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    status            text NOT NULL CHECK (status IN ('descartado', 'pendiente', 'en_curso', 'extraido', 'error')),
    motivo            text NOT NULL CHECK (motivo ~ '^[a-z_]{1,30}$'),
    model             text CHECK (length(model) <= 200),
    input_sha256      text CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
    result            jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    es_educativo      boolean,
    costo             text CHECK (costo IN ('gratis', 'pago', 'desconocido')),
    nivel             text CHECK (nivel IN ('basico', 'intermedio', 'avanzado')),
    tipo_recurso      text CHECK (tipo_recurso ~ '^[a-z_]{1,30}$'),
    main_url          text CHECK (main_url ~ '^https?://' AND length(main_url) <= 2000),
    injection         boolean NOT NULL DEFAULT false,
    topic_embedding   public.halfvec(1024),
    embedding_model   text CHECK (length(embedding_model) <= 200),
    embedding_sha256  text CHECK (embedding_sha256 ~ '^[0-9a-f]{64}$'),
    attempts          int NOT NULL DEFAULT 0,
    last_error        text CHECK (length(last_error) <= 500),
    duration_ms       int CHECK (duration_ms >= 0),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS study_extractions_status_idx ON mail.study_extractions (prompt_version, status);

CREATE TABLE IF NOT EXISTS mail.study_topic_cache (
    cache_key      text PRIMARY KEY CHECK (cache_key ~ '^[0-9a-f]{64}$'),
    prompt_version text NOT NULL CHECK (prompt_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    model          text NOT NULL CHECK (length(model) <= 200),
    result         jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    created_at     timestamptz NOT NULL DEFAULT now()
);

-- Términos técnicos distintos (es/en) en un texto: la señal barata del prefiltro.
CREATE OR REPLACE FUNCTION mail.study_tech_terms(p_text text) RETURNS int
LANGUAGE sql IMMUTABLE AS $$
    SELECT count(DISTINCT lower(m[1]))::int
      FROM regexp_matches(coalesce(p_text, ''),
        ('\m(ollama|llama\.cpp|llms?|gpt|transformers?|embeddings?|rag|pgvector|vector(ial|es)?|machine learning'
         '|aprendizaje autom[aá]tico|deep learning|inteligencia artificial|artificial intelligence|neural|redes? neuronal(es)?'
         '|python|javascript|typescript|rust|golang|kubernetes|k8s|docker|containers?|contenedores?|cloud native|cncf'
         '|kubecon|linux|devops|terraform|ansible|apis?|sdk|open source|c[oó]digo abierto|github|postgres(ql)?|sql'
         '|databases?|bases? de datos|observability|observabilidad|opentelemetry|prometheus|grafana|ciberseguridad'
         '|cybersecurity|tutorial(es)?|webgpu|webassembly|wasm|mlx|gemma|qwen|mistral|hugging ?face|pytorch|tensorflow'
         '|fine-?tuning|prompts?|agentes?|agents?|mcp|n8n|automatizaci[oó]n|automation|ocr|multimodal|inference|inferencia'
         '|gpu|cuda|data science|ciencia de datos|opensearch|elasticsearch|serverless|microservic[a-z]*|backend|frontend'
         '|react|node\.?js|programaci[oó]n|programming|developers?|desarrolladores?|software|algoritmos?|algorithms?)\M'),
        'gi') AS m;
$$;

-- p: {prompt_version, prefiltro, regenerar, desde (AAAA-MM-DD), semillas ([vector de 1024]...), umbral, min_terminos,
--     min_terminos_promo}. Evalúa los correos nuevos (o todos con regenerar, o los de otra versión) y los deja
--     'descartado' o 'pendiente'. Devuelve {evaluados, por_motivo}.
CREATE OR REPLACE FUNCTION mail.study_prefilter(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version  text := coalesce(nullif(p->>'prompt_version', ''), 'est-v1');
    v_pre      text := coalesce(nullif(p->>'prefiltro', ''), 'pre-v1');
    v_regen    boolean := coalesce((p->>'regenerar')::boolean, false);
    v_desde    timestamptz := CASE WHEN p->>'desde' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN (p->>'desde')::date::timestamptz END;
    v_umbral   float8 := CASE WHEN p->>'umbral' ~ '^(0(\.[0-9]+)?|1(\.0+)?)$' THEN (p->>'umbral')::float8 ELSE 0.55 END;
    v_min_b    int := CASE WHEN p->>'min_terminos' ~ '^[0-9]{1,2}$' THEN (p->>'min_terminos')::int ELSE 2 END;
    v_min_c    int := CASE WHEN p->>'min_terminos_promo' ~ '^[0-9]{1,2}$' THEN (p->>'min_terminos_promo')::int ELSE 4 END;
    v_semillas public.halfvec(1024)[];
    v_res      jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(787033);
    IF jsonb_typeof(p->'semillas') = 'array' AND jsonb_array_length(p->'semillas') > 0 THEN
        SELECT array_agg(x::text::public.halfvec(1024)) INTO v_semillas FROM jsonb_array_elements(p->'semillas') x;
    END IF;
    WITH base AS MATERIALIZED (
        SELECT e.id, e.tags, coalesce(e.subject, '') || ' ' || left(coalesce(e.body_text, e.snippet, ''), 20000) AS texto
          FROM mail.emails e
          LEFT JOIN mail.study_extractions x0 ON x0.email_id = e.id
         WHERE (v_desde IS NULL OR e.received_at >= v_desde)
           AND (x0.email_id IS NULL OR v_regen OR x0.prompt_version <> v_version OR x0.prefilter_version <> v_pre
                -- Un correo descartado que luego recibe etiquetas (16, 03) se vuelve a mirar.
                OR (x0.status = 'descartado' AND e.updated_at > x0.updated_at))
           AND (x0.status IS DISTINCT FROM 'en_curso' OR x0.updated_at < now() - interval '15 minutes')
    ), g AS (
        SELECT b.id, b.texto,
               CASE WHEN b.tags && ARRAY['banco', 'banco-posible', 'sospechoso-banco', 'factura', 'seguridad'] THEN 'excluido'
                    WHEN b.tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis', 'ia:webinar-grabado', 'ia:webinar-proximo'] THEN 'a'
                    WHEN b.tags && ARRAY['promocion', 'apps', 'redes', 'candidato-papelera'] THEN 'c'
                    ELSE 'b' END AS grupo
          FROM base b
    ), t AS (
        SELECT g.id, g.grupo, CASE WHEN g.grupo IN ('b', 'c') THEN mail.study_tech_terms(g.texto) ELSE 0 END AS terminos,
               CASE g.grupo WHEN 'b' THEN v_min_b ELSE v_min_c END AS minimo
          FROM g
    ), s AS (
        SELECT t.*,
               CASE WHEN t.grupo IN ('b', 'c') AND t.terminos < t.minimo AND v_semillas IS NOT NULL THEN
                    (SELECT max(1 - (ch.embedding <=> sd.v)) FROM mail.chunks ch CROSS JOIN unnest(v_semillas) sd(v)
                      WHERE ch.email_id = t.id AND ch.attachment_id IS NULL) END AS sim
          FROM t
    ), d AS (
        SELECT s.id, CASE WHEN s.grupo = 'excluido' THEN 'excluido'
                          WHEN s.grupo = 'a' THEN 'etiqueta'
                          WHEN s.terminos >= s.minimo THEN 'terminos'
                          WHEN s.sim >= v_umbral + CASE s.grupo WHEN 'c' THEN 0.05 ELSE 0 END THEN 'similitud'
                          ELSE 'sin_senal' END AS motivo
          FROM s
    ), u AS (
        INSERT INTO mail.study_extractions AS x (email_id, prompt_version, prefilter_version, status, motivo)
        SELECT d.id, v_version, v_pre, CASE WHEN d.motivo IN ('excluido', 'sin_senal') THEN 'descartado' ELSE 'pendiente' END, d.motivo
          FROM d
        ON CONFLICT (email_id) DO UPDATE
           SET prompt_version = EXCLUDED.prompt_version, prefilter_version = EXCLUDED.prefilter_version,
               status = EXCLUDED.status, motivo = EXCLUDED.motivo, attempts = 0, last_error = NULL, model = NULL,
               input_sha256 = NULL, result = NULL, es_educativo = NULL, costo = NULL, nivel = NULL, tipo_recurso = NULL,
               main_url = NULL, injection = false, topic_embedding = NULL, embedding_model = NULL, embedding_sha256 = NULL,
               duration_ms = NULL, updated_at = now()
        RETURNING x.motivo
    )
    SELECT jsonb_build_object('evaluados', coalesce(sum(n), 0), 'por_motivo', coalesce(jsonb_object_agg(motivo, n), '{}'::jsonb))
      INTO v_res
      FROM (SELECT motivo, count(*) AS n FROM u GROUP BY motivo) z;
    RETURN v_res;
END;
$$;

-- p: {prompt_version, lote (1-20)}. Reserva pendientes (y errores con menos de 3 intentos), de los más recientes a los
-- más antiguos. Devuelve {correos: [...], pendientes: n (los que quedan por reservar)}.
CREATE OR REPLACE FUNCTION mail.claim_study(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version text := coalesce(nullif(p->>'prompt_version', ''), 'est-v1');
    v_lote    int := CASE WHEN p->>'lote' ~ '^[0-9]{1,2}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 4 END;
    v_correos jsonb;
    v_quedan  int;
BEGIN
    PERFORM pg_advisory_xact_lock(787034);
    UPDATE mail.study_extractions SET status = 'error', updated_at = now(), last_error = coalesce(last_error, 'en_curso sin respuesta')
     WHERE status = 'en_curso' AND attempts >= 3 AND updated_at < now() - interval '15 minutes';
    WITH c AS (
        SELECT x.email_id
          FROM mail.study_extractions x JOIN mail.emails e ON e.id = x.email_id
         WHERE x.prompt_version = v_version
           AND (x.status = 'pendiente'
                OR (x.status = 'error' AND x.attempts < 3 AND x.updated_at < now() - interval '10 minutes')
                OR (x.status = 'en_curso' AND x.attempts < 3 AND x.updated_at < now() - interval '15 minutes'))
         ORDER BY e.received_at DESC, e.id DESC
         LIMIT v_lote
           FOR UPDATE OF x SKIP LOCKED
    ), u AS (
        UPDATE mail.study_extractions x SET status = 'en_curso', attempts = x.attempts + 1, updated_at = now()
          FROM c WHERE x.email_id = c.email_id
        RETURNING x.email_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'email_id', e.id, 'subject', e.subject, 'from_name', e.from_name, 'from_addr', e.from_addr,
               'received_at', e.received_at, 'body_text', left(coalesce(e.body_text, e.snippet, ''), 30000))
               ORDER BY e.received_at DESC), '[]'::jsonb)
      INTO v_correos
      FROM u JOIN mail.emails e ON e.id = u.email_id;
    SELECT count(*) INTO v_quedan FROM mail.study_extractions
     WHERE prompt_version = v_version AND (status = 'pendiente' OR (status = 'error' AND attempts < 3));
    RETURN jsonb_build_object('correos', v_correos, 'pendientes', v_quedan);
END;
$$;

-- p: {email_id, prompt_version, model, entrada (solo para su sha256, no se guarda), ok, error, result, es_educativo,
--     costo, nivel, tipo_recurso, main_url, injection, duration_ms}. Solo escribe en mail.study_extractions.
CREATE OR REPLACE FUNCTION mail.finish_study(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_id  bigint := (p->>'email_id')::bigint;
    v_ok  boolean := coalesce((p->>'ok')::boolean, false);
    v_dur int := CASE WHEN p->>'duration_ms' ~ '^[0-9]{1,9}$' THEN (p->>'duration_ms')::int END;
BEGIN
    IF NOT v_ok THEN
        UPDATE mail.study_extractions
           SET status = 'error', last_error = left(coalesce(p->>'error', 'sin detalle'), 500), duration_ms = v_dur, updated_at = now()
         WHERE email_id = v_id AND status = 'en_curso';
        RETURN jsonb_build_object('email_id', v_id, 'status', 'error');
    END IF;
    UPDATE mail.study_extractions
       SET status = 'extraido', prompt_version = coalesce(nullif(p->>'prompt_version', ''), prompt_version),
           model = left(p->>'model', 200),
           input_sha256 = CASE WHEN p ? 'entrada' THEN encode(sha256(convert_to(p->>'entrada', 'UTF8')), 'hex') END,
           result = CASE WHEN jsonb_typeof(p->'result') = 'object' THEN p->'result' END,
           es_educativo = coalesce((p->>'es_educativo')::boolean, false),
           costo = CASE WHEN p->>'costo' IN ('gratis', 'pago', 'desconocido') THEN p->>'costo' ELSE 'desconocido' END,
           nivel = CASE WHEN p->>'nivel' IN ('basico', 'intermedio', 'avanzado') THEN p->>'nivel' END,
           tipo_recurso = CASE WHEN p->>'tipo_recurso' ~ '^[a-z_]{1,30}$' THEN p->>'tipo_recurso' END,
           main_url = CASE WHEN p->>'main_url' ~ '^https?://' THEN left(p->>'main_url', 2000) END,
           injection = coalesce((p->>'injection')::boolean, false), last_error = NULL, duration_ms = v_dur,
           topic_embedding = NULL, embedding_model = NULL, embedding_sha256 = NULL, updated_at = now()
     WHERE email_id = v_id;
    RETURN jsonb_build_object('email_id', v_id, 'status', 'extraido');
END;
$$;

-- p: {model, items: [{email_id, sha256, embedding: [1024 números]}]}. Devuelve cuántos guardó.
CREATE OR REPLACE FUNCTION mail.study_set_embeddings(p jsonb) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    UPDATE mail.study_extractions x
       SET topic_embedding = (i->'embedding')::text::public.halfvec(1024), embedding_model = left(p->>'model', 200),
           embedding_sha256 = i->>'sha256', updated_at = now()
      FROM jsonb_array_elements(p->'items') i
     WHERE x.email_id = (i->>'email_id')::bigint AND x.status = 'extraido' AND i->>'sha256' ~ '^[0-9a-f]{64}$';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

REVOKE ALL ON mail.study_extractions, mail.study_topic_cache FROM PUBLIC, mail_reader;
REVOKE ALL ON FUNCTION mail.study_tech_terms(text), mail.study_prefilter(jsonb), mail.claim_study(jsonb),
    mail.finish_study(jsonb), mail.study_set_embeddings(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.study_tech_terms(text), mail.study_prefilter(jsonb), mail.claim_study(jsonb),
    mail.finish_study(jsonb), mail.study_set_embeddings(jsonb) TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.study_extractions, mail.study_topic_cache TO mail_app;
