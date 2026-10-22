-- Deshace sql/migrations/038-concurrencia-carga.sql (#818). No lo aplica migrate.ps1: se ejecuta a mano, como superusuario.
-- ANTES vuelve a importar un 00 sin mail.try_lease_exclusivo en 16 y 17 (los de antes de #818): si no, esos tramos
-- fallan en «Tomar lease». El panel deja de mostrar «Concurrencia y carga» (el resto del estado sigue).
BEGIN;
DROP FUNCTION panel.concurrencia();
DROP FUNCTION mail.try_lease_exclusivo(text, int, text[]);
DELETE FROM mail.schema_migrations WHERE version = '038-concurrencia-carga';
COMMIT;
