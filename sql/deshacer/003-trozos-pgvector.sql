-- Deshace sql/migrations/003-trozos-pgvector.sql (#84). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario, solo para volver a postgres:17-alpine (docs/postgres-pgvector.md, "Deshacer la 003").
-- Borra mail.chunks entero: los trozos y sus embeddings se regeneran desde los correos y adjuntos.
-- unaccent se queda: es de contrib y existe en las dos imagenes.
BEGIN;
-- La 014 (#85) solo usa mail.chunks desde una función: sin la tabla no sirve, así que se va con ella.
DROP FUNCTION IF EXISTS mail.embedding_pending(text);
DROP FUNCTION IF EXISTS mail.has_visible_text(text);
DELETE FROM mail.schema_migrations WHERE version = '014-embeddings-pendientes';
DROP TABLE mail.chunks;
DROP FUNCTION mail.chunks_fill();
DROP TEXT SEARCH CONFIGURATION mail.es_unaccent;
DROP EXTENSION vector;
DELETE FROM mail.schema_migrations WHERE version = '003-trozos-pgvector';
COMMIT;
