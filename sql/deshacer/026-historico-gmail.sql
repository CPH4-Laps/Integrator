-- Deshace sql/migrations/026-historico-gmail.sql (#759). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. ANTES despublica el 00 o importa uno sin los nodos «Histórico · ...»: sin estas funciones,
-- «Histórico · Siguiente paso» falla cada 2 minutos. Se pierde el cursor: el histórico volvería a empezar.
-- Los correos ya importados se quedan en la bandeja.
BEGIN;
DROP FUNCTION mail.history_listed(jsonb);
DROP FUNCTION mail.history_failed(jsonb);
DROP FUNCTION mail.history_step(jsonb);
DROP TABLE mail.history_import_ids;
DROP TABLE mail.history_import;
DELETE FROM mail.schema_migrations WHERE version = '026-historico-gmail';
COMMIT;
