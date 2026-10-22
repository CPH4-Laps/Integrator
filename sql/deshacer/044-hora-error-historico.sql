-- Deshace sql/migrations/044-hora-error-historico.sql (#861). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve a mail.history_failed de 026 y panel.estado() de 042: vuelve a aplicar sus definiciones con
-- psql -f sql/migrations/026-historico-gmail.sql y 042-tope-etiquetas-temporal.sql (son idempotentes) después de esto.
-- La hora del último error vuelve al principio de last_error, en UTC como la escribía la 026.
BEGIN;
UPDATE mail.history_import
   SET last_error = to_char(last_error_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' ' || last_error
 WHERE last_error_at IS NOT NULL AND last_error IS NOT NULL;
ALTER TABLE mail.history_import DROP COLUMN IF EXISTS last_error_at;
DELETE FROM mail.schema_migrations WHERE version = '044-hora-error-historico';
COMMIT;
