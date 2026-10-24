-- Deshace sql/migrations/064-panel-antivirus.sql (#980). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Sin la función, la tarjeta del antivirus del panel dice «no disponible» y el resto del estado sigue igual.
\set ON_ERROR_STOP on
BEGIN;
DROP FUNCTION IF EXISTS panel.antivirus();
DELETE FROM mail.schema_migrations WHERE version = '064-panel-antivirus';
COMMIT;
