-- Deshace 068 (#997). No lo aplica migrate.ps1: se ejecuta a mano, como superusuario.
\set ON_ERROR_STOP on

DROP FUNCTION IF EXISTS mail.delete_estado();
DROP FUNCTION IF EXISTS mail.delete_execute(bigint);
DROP FUNCTION IF EXISTS mail.delete_human_decide(bigint, text, text);
DROP FUNCTION IF EXISTS mail.delete_ai_review_stub();
DROP FUNCTION IF EXISTS mail.delete_propose(int, boolean);
DROP FUNCTION IF EXISTS mail.delete_candidates_preview(int);
DROP FUNCTION IF EXISTS mail.delete_protegido(bigint);
DROP FUNCTION IF EXISTS mail.delete_mode();
DROP FUNCTION IF EXISTS mail.delete_execution_locked();
DROP TRIGGER IF EXISTS delete_candidates_guard ON mail.delete_candidates;
DROP FUNCTION IF EXISTS mail.delete_candidates_guard();
DROP TABLE IF EXISTS mail.delete_candidates;
DROP TRIGGER IF EXISTS accounts_delete_enabled_guard ON mail.accounts;
DROP FUNCTION IF EXISTS mail.accounts_delete_enabled_guard();
ALTER TABLE mail.accounts DROP COLUMN IF EXISTS delete_enabled;
ALTER TABLE mail.settings DROP CONSTRAINT IF EXISTS settings_delete_mode_check;
ALTER TABLE mail.settings DROP CONSTRAINT IF EXISTS settings_delete_execution_lock_check;
DELETE FROM mail.settings WHERE key IN ('delete_mode', 'delete_execution_lock');
DELETE FROM mail.schema_migrations WHERE version = '068-borrado-desactivado';
