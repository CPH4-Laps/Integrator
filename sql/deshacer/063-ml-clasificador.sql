-- Deshace sql/migrations/063-ml-clasificador.sql (#976). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Borra las tablas del clasificador clásico (versiones, predicciones en sombra y correcciones del usuario
-- de categoría, educativo o tema hechas con el panel o un CSV), sus funciones y el rol mail_ml. Las filas de
-- panel.auditoria con ml_corregir o ml_quitar también se borran para poder restaurar la restricción. Los artefactos de
-- C:\Code\Davi\ml-mailhub\modelos no se tocan (bórralos a mano si ya no los quieres). Nada de producción depende de esto.
BEGIN;
DROP FUNCTION IF EXISTS panel.ml_clasificacion(jsonb);
DROP FUNCTION IF EXISTS panel.ml_corregir(bigint, text, text, text, text);
DELETE FROM panel.auditoria WHERE accion IN ('ml_corregir', 'ml_quitar');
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
    v_lista := ARRAY(SELECT DISTINCT x FROM unnest(coalesce(v_lista, '{}')) x WHERE x NOT IN ('ml_corregir', 'ml_quitar') ORDER BY x);
    IF coalesce(cardinality(v_lista), 0) = 0 THEN
        RAISE EXCEPTION 'deshacer 063: no se pudo leer la restriccion de panel.auditoria';
    END IF;
    IF v_nombre IS NOT NULL THEN
        EXECUTE format('ALTER TABLE panel.auditoria DROP CONSTRAINT %I', v_nombre);
    END IF;
    EXECUTE format('ALTER TABLE panel.auditoria ADD CONSTRAINT auditoria_accion_check CHECK (accion = ANY (ARRAY[%s]))',
                   (SELECT string_agg(quote_literal(x), ', ' ORDER BY x) FROM unnest(v_lista) x));
END $$;
DROP FUNCTION IF EXISTS mail.ml_senales(bigint[]);
DROP FUNCTION IF EXISTS mail.ml_reglas_correos();
DROP FUNCTION IF EXISTS mail.ml_activar(text);
DROP TABLE IF EXISTS mail.ml_predicciones;
DROP TABLE IF EXISTS mail.ml_correcciones;
DROP TABLE IF EXISTS mail.ml_modelos;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_ml') THEN
        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA mail FROM mail_ml';
        EXECUTE 'REVOKE ALL ON SCHEMA mail FROM mail_ml';
        BEGIN
            EXECUTE 'DROP ROLE mail_ml';
        EXCEPTION WHEN dependent_objects_still_exist THEN
            -- Otra base del mismo servidor (entorno de pruebas compartido) aún le da permisos: el rol se queda.
            RAISE NOTICE 'mail_ml se conserva: tiene permisos en otra base';
        END;
    END IF;
END $$;
DELETE FROM mail.schema_migrations WHERE version = '063-ml-clasificador';
COMMIT;
