-- Deshace sql/migrations/025-simulacro-reglas.sql (#670). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. ANTES vuelve a poner mail.apply_rule_result en el nodo «Guardar resultado» de 03 y publícalo: sin la
-- función nueva, un 03 que la llama falla en cada correo. Se pierde el registro de mail.rule_log.
BEGIN;
DROP FUNCTION mail.apply_rules_guarded(jsonb);
DROP FUNCTION mail.pause_rules(bigint, text);
DROP FUNCTION mail.rules_mode();
DROP TABLE mail.rule_log;
DROP INDEX IF EXISTS mail.actions_rule_account_created_idx;
ALTER TABLE mail.settings DROP CONSTRAINT IF EXISTS settings_rules_mode_check;
ALTER TABLE mail.settings DROP CONSTRAINT IF EXISTS settings_rules_simulation_until_check;
DELETE FROM mail.settings WHERE key IN ('rules_mode', 'rules_simulation_until');
DELETE FROM mail.schema_migrations WHERE version = '025-simulacro-reglas';
COMMIT;
