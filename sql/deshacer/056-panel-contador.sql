-- Deshace sql/migrations/056-panel-contador.sql (#955). No lo aplica migrate.ps1: se ejecuta a mano, como superusuario.
-- El panel sigue funcionando sin la función: la tarjeta del contador muestra el aviso.
BEGIN;
DROP FUNCTION IF EXISTS panel.contador();
DELETE FROM mail.schema_migrations WHERE version = '056-panel-contador';
COMMIT;
