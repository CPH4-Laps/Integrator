-- 063: clasificador clásico entrenable en sombra y guía por párrafos en Python (#976). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada. Solo añade un rol, tablas
-- y funciones: no cambia etiquetas, categorías, temas, workflows, topes, freno ni reglas de producción.
--
--   * Rol mail_ml: el del servicio ml de docker compose (perfil ml). Se crea sin LOGIN; scripts\ml.ps1 -Preparar le
--     pone la clave ML_DB_PASSWORD de .env y el LOGIN. Lee solo las columnas que necesita (texto, dominio del
--     remitente, etiquetas del proveedor, embeddings de los trozos y las etiquetas del LLM, de las reglas y del usuario)
--     y escribe solo en sus tablas. Las reglas por remitente y las cabeceras se leen con funciones que devuelven solo
--     el id del correo y el resultado (nunca la dirección del remitente ni el JSON crudo).
--   * mail.ml_modelos: una fila por versión entrenada (fecha, padre si es incremental, artefacto y su sha256, datos
--     usados por fuente, parámetros y métricas). Como mucho una activa por tarea (mail.ml_activar).
--   * mail.ml_predicciones: predicciones en sombra (clase, probabilidad calibrada, margen y si supera el umbral de
--     confianza alta), por correo, tarea y versión, con la etiqueta vigente al predecir para medir el acuerdo.
--   * mail.ml_correcciones: etiquetas del usuario para entrenar (categoría 01-10, educativo o tema), desde el panel o
--     un CSV (scripts\ml.ps1 importar-etiquetas). Una por correo y tarea; volver a corregir la sustituye.
--   * panel.ml_clasificacion(p) y panel.ml_corregir(...): la parte «Categoría y educativo» de la pestaña Clasificación
--     del panel, solo en local (el servidor responde 403 en el acceso remoto). La que escribe deja una fila en
--     panel.auditoria (ml_corregir o ml_quitar) con IP y navegador.

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_ml') THEN
        CREATE ROLE mail_ml NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
    END IF;
END $$;
ALTER ROLE mail_ml SET statement_timeout = '15min';
ALTER ROLE mail_ml SET lock_timeout = '5s';
ALTER ROLE mail_ml SET idle_in_transaction_session_timeout = '120s';
GRANT USAGE ON SCHEMA mail TO mail_ml;

-- ---------------------------------------------------------------------------------------------------------------
-- Tablas propias
CREATE TABLE IF NOT EXISTS mail.ml_modelos (
    version         text PRIMARY KEY CHECK (version ~ '^[a-z0-9][a-z0-9._-]{0,59}$'),
    tarea           text NOT NULL CHECK (tarea IN ('tax17', 'educativo', 'tema')),
    familia         text NOT NULL CHECK (familia ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    creado          timestamptz NOT NULL DEFAULT now(),
    activo          boolean NOT NULL DEFAULT false,
    padre           text REFERENCES mail.ml_modelos (version) ON DELETE SET NULL,
    artefacto       text NOT NULL CHECK (artefacto ~ '^[a-z0-9][a-z0-9._-]{0,80}\.joblib$'),
    sha256          text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    bytes           bigint NOT NULL CHECK (bytes >= 0),
    n_entrenamiento int NOT NULL CHECK (n_entrenamiento >= 0),
    n_calibracion   int NOT NULL CHECK (n_calibracion >= 0),
    n_validacion    int NOT NULL CHECK (n_validacion >= 0),
    fuentes         jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(fuentes) = 'object'),
    datos_hasta     timestamptz,
    parametros      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(parametros) = 'object'),
    metricas        jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metricas) = 'object')
);
CREATE UNIQUE INDEX IF NOT EXISTS ml_modelos_activo_idx ON mail.ml_modelos (tarea) WHERE activo;
CREATE INDEX IF NOT EXISTS ml_modelos_tarea_idx ON mail.ml_modelos (tarea, creado DESC);

CREATE TABLE IF NOT EXISTS mail.ml_predicciones (
    email_id        bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    tarea           text NOT NULL CHECK (tarea IN ('tax17', 'educativo', 'tema')),
    modelo_version  text NOT NULL REFERENCES mail.ml_modelos (version) ON DELETE CASCADE,
    clase           text NOT NULL CHECK (clase ~ '^[a-z0-9-]{2,40}$'),
    p               real NOT NULL CHECK (p BETWEEN 0 AND 1),
    margen          real NOT NULL CHECK (margen BETWEEN 0 AND 1),
    confianza_alta  boolean NOT NULL,
    etiqueta_actual text CHECK (etiqueta_actual ~ '^[a-z0-9-]{2,40}$'),
    fuente_actual   text CHECK (fuente_actual IN ('usuario', 'regla', 'llm')),
    creado          timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (email_id, tarea, modelo_version)
);
CREATE INDEX IF NOT EXISTS ml_predicciones_dudosos_idx ON mail.ml_predicciones (tarea, modelo_version, p, margen);

CREATE TABLE IF NOT EXISTS mail.ml_correcciones (
    email_id    bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    tarea       text NOT NULL CHECK (tarea IN ('tax17', 'educativo', 'tema')),
    etiqueta    text NOT NULL,
    origen      text NOT NULL CHECK (origen IN ('panel', 'csv')),
    creado      timestamptz NOT NULL DEFAULT now(),
    actualizado timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (email_id, tarea),
    CHECK ((tarea = 'tax17' AND etiqueta ~ '^(0[1-9]|10)$') OR (tarea = 'educativo' AND etiqueta IN ('si', 'no'))
           OR (tarea = 'tema' AND etiqueta ~ '^[a-z0-9-]{2,40}$'))
);

REVOKE ALL ON mail.ml_modelos, mail.ml_predicciones, mail.ml_correcciones FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_reader') THEN
        REVOKE ALL ON mail.ml_modelos, mail.ml_predicciones, mail.ml_correcciones FROM mail_reader;
    END IF;
END $$;
GRANT SELECT, INSERT, UPDATE ON mail.ml_modelos TO mail_ml;
GRANT SELECT, INSERT, UPDATE, DELETE ON mail.ml_predicciones TO mail_ml;
GRANT SELECT, INSERT, UPDATE ON mail.ml_correcciones TO mail_ml;

-- Una sola versión activa por tarea.
CREATE OR REPLACE FUNCTION mail.ml_activar(p_version text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_tarea text;
BEGIN
    SELECT tarea INTO v_tarea FROM mail.ml_modelos WHERE version = p_version;
    IF v_tarea IS NULL THEN RAISE EXCEPTION 'ml: no existe la version' USING ERRCODE = 'P0002'; END IF;
    UPDATE mail.ml_modelos SET activo = false WHERE tarea = v_tarea AND activo AND version <> p_version;
    UPDATE mail.ml_modelos SET activo = true WHERE version = p_version;
END;
$$;
REVOKE ALL ON FUNCTION mail.ml_activar(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.ml_activar(text) TO mail_ml;

-- ---------------------------------------------------------------------------------------------------------------
-- Lectura (solo columnas necesarias)
GRANT SELECT (id, provider, account, message_id, from_addr, subject, snippet, body_text, labels, received_at) ON mail.emails TO mail_ml;
GRANT SELECT (id, provider, address) ON mail.accounts TO mail_ml;
GRANT SELECT (email_id, source, embedding) ON mail.chunks TO mail_ml;
GRANT SELECT (email_id, prompt_version, status, labels, updated_at) ON mail.taxonomy_results TO mail_ml;
GRANT SELECT (email_id, prompt_version, status, es_educativo, injection, attempts, duration_ms, updated_at) ON mail.study_extractions TO mail_ml;
GRANT SELECT (email_id, status, tipo_contenido, utilidad, duration_ms, updated_at) ON mail.sender_analyses TO mail_ml;
GRANT SELECT ON mail.tema_catalogo, mail.tema_asignaciones, mail.tema_correcciones, mail.promo_patterns TO mail_ml;
GRANT SELECT (name, lease_until) ON mail.batch_runs TO mail_ml;

-- Correos con regla por remitente (058): solo id, tema y categoría 01-10 de la etiqueta, nunca la dirección.
CREATE OR REPLACE FUNCTION mail.ml_reglas_correos()
RETURNS TABLE (email_id bigint, tema_id text, categoria text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT c.email_id, c.tema_id, CASE WHEN c.label ~ '^(0[1-9]|10) ' THEN left(c.label, 2) END
      FROM mail.sender_topic_correos() c;
$$;

-- Cabeceras de lista de unos correos (como mail.taxonomy_labels): solo dos booleanos por correo.
CREATE OR REPLACE FUNCTION mail.ml_senales(p_ids bigint[])
RETURNS TABLE (email_id bigint, lista boolean, masivo boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT e.id,
           coalesce(e.raw->'headers'->>'list-unsubscribe', '') <> '' OR coalesce(e.raw->'headers'->>'list-id', '') <> '',
           lower(coalesce(e.raw->'headers'->>'precedence', '')) ~ '(bulk|list|junk)'
      FROM mail.emails e
     WHERE e.id = ANY (p_ids[1:5000]);
$$;
REVOKE ALL ON FUNCTION mail.ml_reglas_correos(), mail.ml_senales(bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.ml_reglas_correos(), mail.ml_senales(bigint[]) TO mail_ml;

-- ---------------------------------------------------------------------------------------------------------------
-- Panel: corregir categoría y educativo, y ver los dudosos del modelo activo (solo local).
-- Las acciones que ya acepta la restricción (sea cual sea la migración que la definió por última vez) más las dos nuevas.
DO $$
DECLARE
    v_nombre text;
    v_def    text;
    v_lista  text[];
BEGIN
    SELECT c.conname, pg_get_constraintdef(c.oid) INTO v_nombre, v_def FROM pg_constraint c
     WHERE c.conrelid = 'panel.auditoria'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%accion%';
    SELECT array_agg(DISTINCT x) INTO v_lista FROM (
        SELECT m[1] AS x FROM regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') m
        UNION SELECT unnest(string_to_array(m[1], ',')) FROM regexp_matches(coalesce(v_def, ''), '''\{([a-z_,]+)\}''', 'g') m) s;
    IF v_nombre IS NOT NULL AND coalesce(cardinality(v_lista), 0) = 0 THEN
        RAISE EXCEPTION '063: no se pudo leer la restriccion de panel.auditoria';
    END IF;
    v_lista := ARRAY(SELECT DISTINCT x FROM unnest(coalesce(v_lista, '{}') || ARRAY['ml_corregir', 'ml_quitar']) x ORDER BY x);
    IF v_nombre IS NOT NULL THEN
        EXECUTE format('ALTER TABLE panel.auditoria DROP CONSTRAINT %I', v_nombre);
    END IF;
    EXECUTE format('ALTER TABLE panel.auditoria ADD CONSTRAINT auditoria_accion_check CHECK (accion = ANY (ARRAY[%s]))',
                   (SELECT string_agg(quote_literal(x), ', ' ORDER BY x) FROM unnest(v_lista) x));
END $$;

-- p: {tarea: 'tax17' | 'educativo', vista: 'dudosos' | 'corregidos' | 'todos', cuenta, desde_fila}. De 25 en 25.
CREATE OR REPLACE FUNCTION panel.ml_clasificacion(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_tarea   text := coalesce(nullif(p->>'tarea', ''), 'tax17');
    v_vista   text := coalesce(nullif(p->>'vista', ''), 'dudosos');
    v_cuenta  int;
    v_fila    int := 0;
    v_modelo  mail.ml_modelos;
    v_total   int;
    v_filas   jsonb;
BEGIN
    IF v_tarea NOT IN ('tax17', 'educativo') THEN RAISE EXCEPTION 'panel: tarea no valida' USING ERRCODE = '22023'; END IF;
    IF v_vista NOT IN ('dudosos', 'corregidos', 'todos') THEN RAISE EXCEPTION 'panel: vista no valida' USING ERRCODE = '22023'; END IF;
    IF nullif(p->>'cuenta', '') IS NOT NULL THEN
        IF p->>'cuenta' !~ '^[0-9]{1,9}$' THEN RAISE EXCEPTION 'panel: cuenta no valida' USING ERRCODE = '22023'; END IF;
        v_cuenta := (p->>'cuenta')::int;
    END IF;
    IF p->>'desde_fila' ~ '^[0-9]{1,5}$' THEN v_fila := least((p->>'desde_fila')::int, 10000); END IF;
    SELECT * INTO v_modelo FROM mail.ml_modelos m WHERE m.tarea = v_tarea AND m.activo;

    WITH base AS (
        SELECT e.id, a.id AS cuenta_id, e.received_at, e.subject, q.clase, q.p, q.etiqueta_actual, q.fuente_actual,
               c.etiqueta AS corr, c.actualizado AS corr_fecha
          FROM mail.emails e
          JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
          LEFT JOIN mail.ml_predicciones q ON q.email_id = e.id AND q.tarea = v_tarea AND q.modelo_version = v_modelo.version
          LEFT JOIN mail.ml_correcciones c ON c.email_id = e.id AND c.tarea = v_tarea
         WHERE (v_cuenta IS NULL OR a.id = v_cuenta)
           AND CASE v_vista WHEN 'corregidos' THEN c.email_id IS NOT NULL
                            WHEN 'dudosos' THEN q.email_id IS NOT NULL AND c.email_id IS NULL
                            ELSE q.email_id IS NOT NULL END
    )
    SELECT count(*)::int,
           coalesce((SELECT jsonb_agg(jsonb_build_object(
               'id', b.id, 'cuenta_id', b.cuenta_id, 'recibido', b.received_at, 'asunto', left(b.subject, 200),
               'prediccion', CASE WHEN b.clase IS NULL THEN NULL ELSE jsonb_build_object('clase', b.clase, 'p', round(b.p::numeric, 3)) END,
               'vigente', CASE WHEN b.etiqueta_actual IS NULL THEN NULL ELSE jsonb_build_object('etiqueta', b.etiqueta_actual, 'fuente', b.fuente_actual) END,
               'correccion', CASE WHEN b.corr IS NULL THEN NULL ELSE jsonb_build_object('etiqueta', b.corr, 'fecha', b.corr_fecha) END)
               ORDER BY CASE WHEN v_vista = 'dudosos' THEN b.p END ASC NULLS LAST, b.received_at DESC, b.id DESC)
              FROM (SELECT * FROM base
                     ORDER BY CASE WHEN v_vista = 'dudosos' THEN base.p END ASC NULLS LAST, base.received_at DESC, base.id DESC
                    OFFSET v_fila LIMIT 25) b), '[]'::jsonb)
      INTO v_total, v_filas
      FROM base;

    RETURN jsonb_build_object(
        'tarea', v_tarea, 'vista', v_vista,
        'modelo', CASE WHEN v_modelo.version IS NULL THEN NULL ELSE jsonb_build_object(
            'version', v_modelo.version, 'creado', v_modelo.creado, 'umbral', v_modelo.parametros->'umbral',
            'acuerdo_pct', v_modelo.metricas->'validacion'->'acuerdo_pct',
            'cobertura_pct', v_modelo.metricas->'validacion'->'confianza_alta_cobertura_pct') END,
        'correcciones', (SELECT count(*) FROM mail.ml_correcciones c WHERE c.tarea = v_tarea),
        'total', v_total, 'desde_fila', v_fila, 'correos', v_filas);
END;
$$;

-- Guarda la categoría (01-10) o si es educativo ('si' | 'no') de un correo según el usuario, o la quita con NULL o ''.
CREATE OR REPLACE FUNCTION panel.ml_corregir(p_email bigint, p_tarea text, p_etiqueta text, p_ip text, p_navegador text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_etq    text := nullif(btrim(coalesce(p_etiqueta, '')), '');
    v_cuenta int;
    v_antes  text;
    v_accion text;
BEGIN
    IF p_email IS NULL THEN RAISE EXCEPTION 'panel: falta el correo' USING ERRCODE = '22023'; END IF;
    IF p_tarea NOT IN ('tax17', 'educativo') THEN RAISE EXCEPTION 'panel: tarea no valida' USING ERRCODE = '22023'; END IF;
    IF v_etq IS NOT NULL AND NOT ((p_tarea = 'tax17' AND v_etq ~ '^(0[1-9]|10)$') OR (p_tarea = 'educativo' AND v_etq IN ('si', 'no'))) THEN
        RAISE EXCEPTION 'panel: etiqueta no valida' USING ERRCODE = '22023';
    END IF;
    SELECT a.id INTO v_cuenta FROM mail.emails e JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account WHERE e.id = p_email;
    IF NOT FOUND THEN RAISE EXCEPTION 'panel: no existe el correo' USING ERRCODE = 'P0002'; END IF;
    SELECT c.etiqueta INTO v_antes FROM mail.ml_correcciones c WHERE c.email_id = p_email AND c.tarea = p_tarea FOR UPDATE;
    IF v_etq IS NULL THEN
        DELETE FROM mail.ml_correcciones WHERE email_id = p_email AND tarea = p_tarea;
        v_accion := 'ml_quitar';
    ELSE
        INSERT INTO mail.ml_correcciones (email_id, tarea, etiqueta, origen) VALUES (p_email, p_tarea, v_etq, 'panel')
        ON CONFLICT (email_id, tarea) DO UPDATE SET etiqueta = EXCLUDED.etiqueta, origen = 'panel', actualizado = now();
        v_accion := 'ml_corregir';
    END IF;
    INSERT INTO panel.auditoria (accion, cuenta_id, antes, despues, cambio, ip, navegador)
    VALUES (v_accion, v_cuenta, left(format('correo %s %s: %s', p_email, p_tarea, coalesce(v_antes, 'sin correccion')), 200),
            left(coalesce(v_etq, 'sin correccion'), 200), v_antes IS DISTINCT FROM v_etq, left(p_ip, 64), left(p_navegador, 200));
    RETURN jsonb_build_object('email_id', p_email, 'tarea', p_tarea, 'antes', v_antes, 'ahora', v_etq, 'accion', v_accion);
END;
$$;

REVOKE ALL ON FUNCTION panel.ml_clasificacion(jsonb), panel.ml_corregir(bigint, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel.ml_clasificacion(jsonb), panel.ml_corregir(bigint, text, text, text, text) TO mail_panel;
