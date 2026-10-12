-- 003: trozos de texto con embeddings halfvec y texto completo en español (HU #84). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez. Diseño: docs/plan-adjuntos-ia.md, sección 3.3, y decisiones
-- D17 (halfvec + HNSW), D18 (spanish + unaccent) y D20 (account y received_at duplicados) de #2.
-- Necesita la imagen de Postgres con pgvector (#83, docs/postgres-pgvector.md).
-- Numeración: en una base nueva se aplica antes de la 004; en una que ya existía, después de la 004 en adelante. Solo
-- usa objetos de init.sql y de la 001 (mail.emails, mail.attachments), y ninguna otra migración usa los suyos.

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        RAISE EXCEPTION 'La migracion 003 necesita la imagen de Postgres con pgvector (#83). Ejecuta antes .\scripts\pasar-a-pgvector.ps1 (docs/postgres-pgvector.md).';
    END IF;
END
$$;

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- Texto completo de los trozos: spanish sin acentos («facturación» y «facturacion» dan el mismo lexema).
-- mail.emails.search sigue con 'simple'.
CREATE TEXT SEARCH CONFIGURATION mail.es_unaccent (COPY = pg_catalog.spanish);
ALTER TEXT SEARCH CONFIGURATION mail.es_unaccent
    ALTER MAPPING FOR hword, hword_part, word WITH public.unaccent, pg_catalog.spanish_stem;

-- Un trozo por correo (body), adjunto (attachment) o extracción (extraction), posición y modelo de embeddings.
-- Reprocesar no duplica: INSERT ... ON CONFLICT DO NOTHING contra la clave única. account y received_at son copia
-- de mail.emails (D20), para filtrar por cuenta y fecha antes de ordenar por distancia sin JOIN; content_sha256 es
-- el sha256 del contenido. Los tres los rellena el trigger, sea cual sea el valor que llegue.
CREATE TABLE mail.chunks (
    id             bigserial PRIMARY KEY,
    email_id       bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    attachment_id  bigint REFERENCES mail.attachments (id) ON DELETE CASCADE,
    account        text NOT NULL,
    received_at    timestamptz NOT NULL,
    source         text NOT NULL CHECK (source IN ('body', 'attachment', 'extraction')),
    chunk_index    int NOT NULL CHECK (chunk_index BETWEEN 0 AND 100000),
    content        text NOT NULL CHECK (length(content) BETWEEN 1 AND 8000),
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    embedding      halfvec(1024) NOT NULL,                                  -- qwen3-embedding:0.6b
    model          text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),   -- p. ej. 'qwen3-embedding:0.6b'
    tsv            tsvector GENERATED ALWAYS AS (to_tsvector('mail.es_unaccent'::regconfig, content)) STORED,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CHECK (source <> 'attachment' OR attachment_id IS NOT NULL),
    CHECK (source <> 'body' OR attachment_id IS NULL),
    UNIQUE NULLS NOT DISTINCT (email_id, source, attachment_id, chunk_index, model)
);

CREATE INDEX chunks_embedding_hnsw      ON mail.chunks USING hnsw (embedding halfvec_cosine_ops);
CREATE INDEX chunks_tsv_idx             ON mail.chunks USING gin (tsv);
CREATE INDEX chunks_account_received_idx ON mail.chunks (account, received_at DESC);
CREATE INDEX chunks_attachment_idx      ON mail.chunks (attachment_id) WHERE attachment_id IS NOT NULL;
CREATE INDEX chunks_sha_model_idx       ON mail.chunks (content_sha256, model);   -- no recalcular el mismo texto (#85)

CREATE FUNCTION mail.chunks_fill()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = mail, pg_temp AS $$
BEGIN
    SELECT e.account, e.received_at INTO NEW.account, NEW.received_at FROM mail.emails e WHERE e.id = NEW.email_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'chunks: no existe el correo %', NEW.email_id;
    END IF;
    IF NEW.attachment_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM mail.attachments a WHERE a.id = NEW.attachment_id AND a.email_id = NEW.email_id) THEN
        RAISE EXCEPTION 'chunks: el adjunto % no es del correo %', NEW.attachment_id, NEW.email_id;
    END IF;
    NEW.content_sha256 := encode(sha256(convert_to(NEW.content, 'UTF8')), 'hex');
    RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION mail.chunks_fill() FROM PUBLIC;

CREATE TRIGGER chunks_fill BEFORE INSERT ON mail.chunks FOR EACH ROW EXECUTE FUNCTION mail.chunks_fill();

-- mail_app (workflow 12) escribe y borra; no actualiza: un trozo cambiado es otro trozo.
GRANT SELECT, INSERT, DELETE ON mail.chunks TO mail_app;
GRANT USAGE ON SEQUENCE mail.chunks_id_seq TO mail_app;
-- mail_reader (MCP, 06, 15) no lee mail.chunks directamente: solo con las funciones de búsqueda (#86), que no
-- devuelven el embedding ni el texto completo de los adjuntos.
REVOKE ALL ON mail.chunks FROM mail_reader;
