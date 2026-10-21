-- Deshace sql/migrations/034-analisis-remitente.sql (#795). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Borra la caché de análisis por remitente y de síntesis; los informes ya escritos no se tocan.
BEGIN;
DROP TABLE IF EXISTS mail.sender_syntheses;
DROP TABLE IF EXISTS mail.sender_analyses;
DELETE FROM mail.schema_migrations WHERE version = '034-analisis-remitente';
COMMIT;
