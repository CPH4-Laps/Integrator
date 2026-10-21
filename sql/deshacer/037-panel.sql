-- Deshace sql/migrations/037-panel.sql (#811). No lo aplica migrate.ps1: se ejecuta a mano, como superusuario.
-- ANTES para el panel (scripts\panel.ps1 -Parar). Se pierde el registro de auditoría del panel; los ajustes que
-- cambió (rules_mode, gmail_trash_candidates, history_import) se quedan como estén.
BEGIN;
DROP SCHEMA panel CASCADE;
DROP ROLE mail_panel;
DELETE FROM mail.schema_migrations WHERE version = '037-panel';
COMMIT;
