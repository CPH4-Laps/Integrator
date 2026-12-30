-- Deshace sql/migrations/069-brain-api.sql. No lo aplica migrate.ps1: se ejecuta a mano, como superusuario.
-- ANTES para el servicio (scripts\brain.ps1 -Parar).
BEGIN;
DROP SCHEMA IF EXISTS brain CASCADE;
DROP ROLE IF EXISTS mail_brain;
DELETE FROM mail.schema_migrations WHERE version = '069-brain-api';
COMMIT;
