-- Deshace sql/migrations/003-trozos-pgvector.sql (#84). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario, solo para volver a postgres:17-alpine (docs/postgres-pgvector.md, "Deshacer la 003").
-- Borra mail.chunks entero: los trozos y sus embeddings se regeneran desde los correos y adjuntos.
-- unaccent se queda: es de contrib y existe en las dos imagenes.
BEGIN;
-- La 014 (#85) solo sirve con mail.chunks, así que se va con ella (sus marcas se regeneran al volver a vectorizar).
DROP FUNCTION IF EXISTS mail.save_chunks(jsonb);
DROP FUNCTION IF EXISTS mail.embedding_pending(text);
DROP FUNCTION IF EXISTS mail.has_visible_text(text);
DROP TABLE IF EXISTS mail.embedding_skips;
DELETE FROM mail.schema_migrations WHERE version = '014-embeddings-pendientes';
-- La 020 (#86) busca en mail.chunks desde PL/pgSQL, sin dependencia que Postgres vea: sin quitarla, quedaría rota.
DROP FUNCTION IF EXISTS mail.search_hybrid(jsonb);
DELETE FROM mail.schema_migrations WHERE version = '020-busqueda-hibrida';
DROP TABLE mail.chunks;
DROP FUNCTION mail.chunks_fill();
DROP TEXT SEARCH CONFIGURATION mail.es_unaccent;
DROP EXTENSION vector;
DELETE FROM mail.schema_migrations WHERE version = '003-trozos-pgvector';
COMMIT;
