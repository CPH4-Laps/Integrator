-- 002: extracciones estructuradas de la IA (HU #73, workflow 11). La aplica scripts/migrate.ps1 como superusuario,
-- en una transacción y una sola vez; puede aplicarse después de 004, que ya existía.
-- Diseño: docs/plan-adjuntos-ia.md, secciones 3.2, 6 y 9.1.

\set ON_ERROR_STOP on

-- Una fila por correo, versión de prompt y entrada exacta. Es un registro de auditoría: mail_app inserta y lee,
-- pero no actualiza ni borra (las filas se van con el correo). Reprocesar con la misma entrada no duplica:
-- INSERT ... ON CONFLICT (email_id, prompt_version, input_sha256) DO NOTHING.
CREATE TABLE mail.extractions (
    id                bigserial PRIMARY KEY,
    email_id          bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    categoria         text NOT NULL CHECK (length(categoria) BETWEEN 1 AND 40),
    prioridad         text NOT NULL CHECK (prioridad IN ('alta', 'media', 'baja')),
    requiere_accion   boolean NOT NULL,
    resumen           text NOT NULL CHECK (length(resumen) <= 600),
    data              jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),   -- JSON ya validado (sección 6.2)
    raw_output        jsonb,                                                   -- salida cruda del modelo, para auditoría
    model             text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),   -- p. ej. 'qwen3.5:4b'
    prompt_version    text NOT NULL CHECK (prompt_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),   -- p. ej. 'ext-v2'
    input_sha256      text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),  -- hash de la entrada exacta enviada al modelo
    confidence        numeric(3, 2) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
    validation_status text NOT NULL CHECK (validation_status IN ('valid', 'partial', 'rejected')),
    validation_errors jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(validation_errors) = 'array'),
    duration_ms       int CHECK (duration_ms >= 0),
    created_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (email_id, prompt_version, input_sha256)
);

CREATE INDEX extractions_email_idx ON mail.extractions (email_id, created_at DESC);
CREATE INDEX extractions_cat_idx   ON mail.extractions (categoria, prioridad) WHERE validation_status <> 'rejected';
CREATE INDEX extractions_data_idx  ON mail.extractions USING gin (data jsonb_path_ops);

-- Montos de la última extracción valid o partial de cada correo (las rejected nunca salen), para consultas como
-- «¿cuánto debo pagar este mes?». Un monto con valor no numérico sale con valor NULL en lugar de romper la vista.
CREATE VIEW mail.v_montos AS
WITH ultima AS (
    SELECT DISTINCT ON (x.email_id) x.*
      FROM mail.extractions x
     WHERE x.validation_status IN ('valid', 'partial')
     ORDER BY x.email_id, x.created_at DESC, x.id DESC
)
SELECT u.id AS extraction_id, u.email_id, e.account, e.from_addr, e.subject, e.received_at,
       CASE WHEN jsonb_typeof(m->'valor') = 'number' THEN (m->>'valor')::numeric END AS valor,
       m->>'moneda' AS moneda, m->>'tipo' AS tipo, m->>'concepto' AS concepto,
       m->>'evidence_quote' AS evidencia, m->>'origen_tipo' AS origen_tipo,
       CASE WHEN jsonb_typeof(m->'origen_adjunto_id') = 'number' THEN (m->>'origen_adjunto_id')::bigint END AS origen_adjunto_id,
       u.validation_status, u.prompt_version, u.created_at
  FROM ultima u
  JOIN mail.emails e ON e.id = u.email_id
 CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(u.data->'montos') = 'array'
                                              THEN u.data->'montos' ELSE '[]'::jsonb END) m;

-- Única escritura de la IA sobre el correo: etiquetas ia:<nombre> y alertas con regla ia o ia:<nombre>.
-- Nunca acciones: lo que venga en p->'actions' se ignora y se devuelve como actions_ignored.
-- p: {email_id, tags[], notifications[{rule?, message}]}
CREATE FUNCTION mail.apply_ai_result(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_tags          jsonb := coalesce(p->'tags', '[]');
    v_notifications jsonb := coalesce(p->'notifications', '[]');
    v_result        jsonb;
BEGIN
    IF jsonb_typeof(v_tags) <> 'array' OR jsonb_typeof(v_notifications) <> 'array' THEN
        RAISE EXCEPTION 'apply_ai_result: tags y notifications deben ser listas';
    END IF;
    IF jsonb_array_length(v_tags) > 10 OR jsonb_array_length(v_notifications) > 10 THEN
        RAISE EXCEPTION 'apply_ai_result: como mucho 10 etiquetas y 10 alertas';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_tags) t
                WHERE jsonb_typeof(t) <> 'string' OR t #>> '{}' !~ '^ia:[a-z0-9_-]{1,40}$') THEN
        RAISE EXCEPTION 'solo se permiten etiquetas ia:<nombre>';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_notifications) n
                WHERE jsonb_typeof(n) <> 'object'
                   OR coalesce(n->>'rule', 'ia') !~ '^ia(:[a-z0-9_-]{1,40})?$'
                   OR length(coalesce(n->>'message', '')) NOT BETWEEN 1 AND 500) THEN
        RAISE EXCEPTION 'solo se permiten alertas con regla ia o ia:<nombre> y mensaje de 1 a 500 caracteres';
    END IF;

    v_result := mail.apply_rule_result(jsonb_build_object(
        'email_id', p->'email_id',
        'tags', v_tags,
        'notifications', (SELECT coalesce(jsonb_agg(jsonb_build_object('rule', coalesce(n->>'rule', 'ia'), 'message', n->>'message')), '[]')
                            FROM jsonb_array_elements(v_notifications) n),
        'actions', '[]'::jsonb));
    RETURN v_result || jsonb_build_object('actions_ignored',
        CASE WHEN jsonb_typeof(p->'actions') = 'array' THEN jsonb_array_length(p->'actions') ELSE 0 END);
END;
$$;

REVOKE EXECUTE ON FUNCTION mail.apply_ai_result(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.apply_ai_result(jsonb) TO mail_app;
GRANT SELECT, INSERT ON mail.extractions TO mail_app;
GRANT USAGE ON SEQUENCE mail.extractions_id_seq TO mail_app;
-- mail_reader (MCP, 06, 15) no lee raw_output: es salida del modelo sin validar.
GRANT SELECT (id, email_id, categoria, prioridad, requiere_accion, resumen, data, model, prompt_version, input_sha256,
              confidence, validation_status, validation_errors, duration_ms, created_at) ON mail.extractions TO mail_reader;
GRANT SELECT ON mail.v_montos TO mail_reader;
