-- Deshace sql/migrations/003-trozos-pgvector.sql (#84). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario, solo para volver a postgres:17-alpine (docs/postgres-pgvector.md, "Deshacer la 003").
-- Borra mail.chunks entero: los trozos y sus embeddings se regeneran desde los correos y adjuntos.
-- unaccent se queda: es de contrib y existe en las dos imagenes.
BEGIN;
DROP TABLE mail.chunks;
DROP FUNCTION mail.chunks_fill();
DROP TEXT SEARCH CONFIGURATION mail.es_unaccent;
DROP EXTENSION vector;
DELETE FROM mail.schema_migrations WHERE version = '003-trozos-pgvector';
COMMIT;
