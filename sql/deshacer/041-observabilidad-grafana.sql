-- Deshace sql/migrations/041-observabilidad-grafana.sql. No lo aplica migrate.ps1: se ejecuta a mano, como superusuario.
-- ANTES para Grafana (scripts\observabilidad.ps1 -Parar): sin el rol, la fuente de datos «mailhub Postgres» falla y los
-- paneles y alertas de colas e invariantes se quedan sin datos (los de logs siguen).
BEGIN;
DROP FUNCTION obs.invariantes();
DROP FUNCTION obs.n8n();
DROP FUNCTION obs.ia();
DROP FUNCTION obs.adjuntos();
DROP FUNCTION obs.cuentas();
DROP SCHEMA obs;
DROP ROLE mail_grafana;
DELETE FROM mail.schema_migrations WHERE version = '041-observabilidad-grafana';
COMMIT;
