-- Deshace sql/migrations/042-registro-errores-robusto.sql (#853). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve a mail.log_n8n_error y obs.invariantes() de 040 y 041: vuelve a aplicar sus definiciones con
-- psql -f sql/migrations/040-observabilidad.sql y 041-observabilidad-grafana.sql (son idempotentes) después de esto.
BEGIN;
DROP INDEX IF EXISTS mail.n8n_errors_execution_uidx;
DROP FUNCTION IF EXISTS mail.n8n_error_id(jsonb, text);
DELETE FROM mail.schema_migrations WHERE version = '042-registro-errores-robusto';
COMMIT;
