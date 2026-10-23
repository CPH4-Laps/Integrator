-- 054: corrección de temas del informe por temas desde el panel (#925). La aplica scripts/migrate.ps1 como superusuario,
-- en una transacción y una sola vez; volver a ejecutarla no cambia nada. Solo añade tablas y funciones.
--
--   * mail.tema_catalogo: temas de la taxonomía vigente (prompts/tema-asig-v3) más «otros». Lo rellena
--     scripts/informe-temas.js en cada ejecución.
--   * mail.tema_asignaciones: la asignación final de cada recurso del último informe (tema, posición, método, confianza
--     y similitud). La sustituye scripts/informe-temas.js para los correos de cada informe.
--   * mail.tema_correcciones: el tema correcto de un recurso según el usuario (uno por correo; volver a corregir lo
--     sustituye). informe-temas.js la usa como verdad (manda sobre la asignación del recurso), como ejemplos para los
--     recursos parecidos (few-shot por similitud) y para medir la precisión por tema con -Metricas.
--   * panel.clasificacion(p) y panel.tema_corregir(...): la vista Clasificación del panel, solo en local (el servidor
--     responde 403 en el acceso remoto). La que escribe deja una fila en panel.auditoria (tema_corregir,
--     tema_confirmar o tema_quitar) con IP y navegador, como el resto de controles del panel.

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS mail.tema_catalogo (
    tema_id     text PRIMARY KEY CHECK (tema_id ~ '^[a-z0-9-]{2,40}$'),
    nombre      text NOT NULL CHECK (length(nombre) BETWEEN 1 AND 80),
    version     text NOT NULL CHECK (length(version) <= 40),
    actualizado timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mail.tema_asignaciones (
    email_id  bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    tema_id   text NOT NULL REFERENCES mail.tema_catalogo (tema_id),
    posicion  smallint NOT NULL CHECK (posicion BETWEEN 1 AND 3),
    metodo    text NOT NULL CHECK (length(metodo) <= 40),
    confianza text CHECK (confianza IN ('alta', 'media', 'baja')),
    similitud real,
    version   text NOT NULL CHECK (length(version) <= 40),
    generado  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (email_id, tema_id)
);
CREATE INDEX IF NOT EXISTS tema_asignaciones_tema_idx ON mail.tema_asignaciones (tema_id, posicion);

CREATE TABLE IF NOT EXISTS mail.tema_correcciones (
    email_id      bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    tema_asignado text NOT NULL CHECK (length(tema_asignado) <= 200),
    tema_correcto text NOT NULL REFERENCES mail.tema_catalogo (tema_id),
    version       text CHECK (length(version) <= 40),
    creado        timestamptz NOT NULL DEFAULT now(),
    actualizado   timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON mail.tema_catalogo, mail.tema_asignaciones, mail.tema_correcciones FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_reader') THEN
        REVOKE ALL ON mail.tema_catalogo, mail.tema_asignaciones, mail.tema_correcciones FROM mail_reader;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_app') THEN
        GRANT SELECT, INSERT, UPDATE ON mail.tema_catalogo TO mail_app;
        GRANT SELECT, INSERT, UPDATE, DELETE ON mail.tema_asignaciones TO mail_app;
        GRANT SELECT ON mail.tema_correcciones TO mail_app;
    END IF;
END $$;

-- Nuevas acciones auditadas.
DO $$
DECLARE
    v_nombre text;
BEGIN
    SELECT c.conname INTO v_nombre FROM pg_constraint c
     WHERE c.conrelid = 'panel.auditoria'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) LIKE '%accion%';
    IF v_nombre IS NOT NULL THEN
        EXECUTE format('ALTER TABLE panel.auditoria DROP CONSTRAINT %I', v_nombre);
    END IF;
END $$;
ALTER TABLE panel.auditoria ADD CONSTRAINT auditoria_accion_check
    CHECK (accion IN ('reglas_pausar', 'reglas_activar', 'papelera_activar', 'papelera_desactivar', 'historico_reintentar',
                      'tema_corregir', 'tema_confirmar', 'tema_quitar'));

-- Recursos del último informe por temas con su asignación y la corrección del usuario, de 25 en 25.
-- p: {tema, cuenta, revision: 'todos' | 'sin_revisar' | 'revisados', desde_fila}.
CREATE OR REPLACE FUNCTION panel.clasificacion(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_tema     text := nullif(btrim(coalesce(p->>'tema', '')), '');
    v_cuenta   int;
    v_revision text := coalesce(nullif(p->>'revision', ''), 'todos');
    v_fila     int := 0;
    v_total    int;
    v_filas    jsonb;
BEGIN
    IF v_tema IS NOT NULL AND v_tema !~ '^[a-z0-9-]{2,40}$' THEN RAISE EXCEPTION 'panel: tema no valido' USING ERRCODE = '22023'; END IF;
    IF nullif(p->>'cuenta', '') IS NOT NULL THEN
        IF p->>'cuenta' !~ '^[0-9]{1,9}$' THEN RAISE EXCEPTION 'panel: cuenta no valida' USING ERRCODE = '22023'; END IF;
        v_cuenta := (p->>'cuenta')::int;
    END IF;
    IF v_revision NOT IN ('todos', 'sin_revisar', 'revisados') THEN RAISE EXCEPTION 'panel: filtro no valido' USING ERRCODE = '22023'; END IF;
    IF p->>'desde_fila' ~ '^[0-9]{1,5}$' THEN v_fila := least((p->>'desde_fila')::int, 10000); END IF;

    WITH base AS (
        SELECT e.id, a.id AS cuenta_id, e.received_at, e.subject, s.result->>'tema' AS tema_est,
               c.tema_correcto, c.tema_asignado AS corr_asignado, c.actualizado AS corr_fecha
          FROM mail.emails e
          JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
          LEFT JOIN mail.study_extractions s ON s.email_id = e.id
          LEFT JOIN mail.tema_correcciones c ON c.email_id = e.id
         WHERE EXISTS (SELECT 1 FROM mail.tema_asignaciones x WHERE x.email_id = e.id
                        AND (v_tema IS NULL OR x.tema_id = v_tema))
           AND (v_cuenta IS NULL OR a.id = v_cuenta)
           AND (v_revision = 'todos' OR (v_revision = 'revisados') = (c.email_id IS NOT NULL))
    )
    SELECT count(*)::int,
           coalesce((SELECT jsonb_agg(jsonb_build_object(
               'id', b.id, 'cuenta_id', b.cuenta_id, 'recibido', b.received_at, 'asunto', left(b.subject, 200),
               'tema_est', left(b.tema_est, 80),
               'asignados', coalesce((SELECT jsonb_agg(jsonb_build_object('tema', x.tema_id, 'metodo', x.metodo, 'confianza', x.confianza)
                                       ORDER BY x.posicion) FROM mail.tema_asignaciones x WHERE x.email_id = b.id), '[]'::jsonb),
               'correccion', CASE WHEN b.tema_correcto IS NULL THEN NULL
                                  ELSE jsonb_build_object('tema', b.tema_correcto, 'antes', b.corr_asignado, 'fecha', b.corr_fecha) END)
               ORDER BY b.received_at DESC, b.id DESC)
              FROM (SELECT * FROM base ORDER BY received_at DESC, id DESC OFFSET v_fila LIMIT 25) b), '[]'::jsonb)
      INTO v_total, v_filas
      FROM base;

    RETURN jsonb_build_object(
        'temas', coalesce((SELECT jsonb_agg(jsonb_build_object('id', t.tema_id, 'nombre', t.nombre) ORDER BY (t.tema_id = 'otros'), t.nombre)
                             FROM mail.tema_catalogo t), '[]'::jsonb),
        'version', (SELECT max(x.version) FROM mail.tema_asignaciones x),
        'generado', (SELECT max(x.generado) FROM mail.tema_asignaciones x),
        'correcciones', (SELECT count(*) FROM mail.tema_correcciones),
        'total', v_total, 'desde_fila', v_fila, 'recursos', v_filas);
END;
$$;

-- Guarda el tema correcto de un recurso del informe (o lo quita con p_tema NULL o ''). Si coincide con el tema principal
-- asignado queda como confirmación (también es verdad para medir la precisión).
CREATE OR REPLACE FUNCTION panel.tema_corregir(p_email bigint, p_tema text, p_ip text, p_navegador text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_tema      text := nullif(btrim(coalesce(p_tema, '')), '');
    v_asignados text;
    v_principal text;
    v_version   text;
    v_cuenta    int;
    v_antes     text;
    v_accion    text;
BEGIN
    IF p_email IS NULL THEN RAISE EXCEPTION 'panel: falta el correo' USING ERRCODE = '22023'; END IF;
    SELECT string_agg(x.tema_id, ',' ORDER BY x.posicion), (array_agg(x.tema_id ORDER BY x.posicion))[1], max(x.version)
      INTO v_asignados, v_principal, v_version
      FROM mail.tema_asignaciones x WHERE x.email_id = p_email;
    IF v_asignados IS NULL THEN
        RAISE EXCEPTION 'panel: ese correo no esta en el informe por temas' USING ERRCODE = 'P0002';
    END IF;
    IF v_tema IS NOT NULL AND NOT EXISTS (SELECT 1 FROM mail.tema_catalogo t WHERE t.tema_id = v_tema) THEN
        RAISE EXCEPTION 'panel: tema no valido' USING ERRCODE = '22023';
    END IF;
    SELECT a.id INTO v_cuenta FROM mail.emails e JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account WHERE e.id = p_email;
    SELECT c.tema_correcto INTO v_antes FROM mail.tema_correcciones c WHERE c.email_id = p_email FOR UPDATE;

    IF v_tema IS NULL THEN
        DELETE FROM mail.tema_correcciones WHERE email_id = p_email;
        v_accion := 'tema_quitar';
    ELSE
        INSERT INTO mail.tema_correcciones (email_id, tema_asignado, tema_correcto, version)
        VALUES (p_email, v_asignados, v_tema, v_version)
        ON CONFLICT (email_id) DO UPDATE SET tema_asignado = EXCLUDED.tema_asignado, tema_correcto = EXCLUDED.tema_correcto,
                                             version = EXCLUDED.version, actualizado = now();
        v_accion := CASE WHEN v_tema = v_principal THEN 'tema_confirmar' ELSE 'tema_corregir' END;
    END IF;
    INSERT INTO panel.auditoria (accion, cuenta_id, antes, despues, cambio, ip, navegador)
    VALUES (v_accion, v_cuenta, left(format('correo %s: asignado %s; correccion %s', p_email, v_asignados, coalesce(v_antes, 'ninguna')), 200),
            left(coalesce(v_tema, 'sin correccion'), 200), v_antes IS DISTINCT FROM v_tema, left(p_ip, 64), left(p_navegador, 200));
    RETURN jsonb_build_object('email_id', p_email, 'asignado', v_asignados, 'antes', v_antes, 'ahora', v_tema, 'accion', v_accion);
END;
$$;

REVOKE ALL ON FUNCTION panel.clasificacion(jsonb), panel.tema_corregir(bigint, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel.clasificacion(jsonb), panel.tema_corregir(bigint, text, text, text) TO mail_panel;
