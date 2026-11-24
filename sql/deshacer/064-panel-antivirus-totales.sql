-- Deshace sql/migrations/064-panel-antivirus-totales.sql (#980). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Sin las funciones, las tarjetas del antivirus y de los totales del panel dicen «no disponible» y el resto
-- del estado sigue igual.
\set ON_ERROR_STOP on
BEGIN;
DROP FUNCTION IF EXISTS panel.antivirus();
DROP FUNCTION IF EXISTS panel.totales();
DELETE FROM mail.schema_migrations WHERE version = '064-panel-antivirus-totales';
COMMIT;
