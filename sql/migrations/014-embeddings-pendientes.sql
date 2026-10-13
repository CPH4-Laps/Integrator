-- 014: lo que falta vectorizar para el workflow 12 (HU #85) y dónde guarda 12 sus trozos. La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez. Necesita la 003 (mail.chunks, #84) y la 002 (mail.extractions).

\set ON_ERROR_STOP on

-- ¿Queda algo después de quitar lo que «Trocear» de 12 limpia (controles, invisibles y espacios de Unicode)? Un texto
-- solo con eso no produce trozos, así que no puede contar como pendiente: quedaría así para siempre (#504).
CREATE FUNCTION mail.has_visible_text(t text)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT t ~ '[^[:space:][:cntrl:]\u00A0\u00AD\u1680\u2000-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u2069\u3000\uFEFF]'
$$;

-- Fuentes que 12 no puede vectorizar: «Trocear» no saca ningún trozo válido (#504) o Postgres rechaza los datos de la
-- fuente al guardarla (#503). Una fila por fuente y modelo, con el motivo; deja de estar pendiente en vez de volver a
-- fallar en cada lote. Una extracción posterior a la marca se vuelve a intentar. Se borra con su correo o su adjunto.
CREATE TABLE mail.embedding_skips (
    source        text NOT NULL CHECK (source IN ('body', 'attachment', 'extraction')),
    email_id      bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    attachment_id bigint REFERENCES mail.attachments (id) ON DELETE CASCADE,
    model         text NOT NULL,
    reason        text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE NULLS NOT DISTINCT (source, email_id, attachment_id, model)
);

-- Fuentes pendientes de vectorizar con p_model, una fila por fuente:
--   body        cuerpo del correo (body_text o, si no tiene texto visible, snippet), si aún no tiene trozos con p_model;
--   attachment  texto de un adjunto en estado extracted, si aún no tiene trozos con p_model. Ningún otro estado
--               entra: infected, pending, scanning, clean, blocked, unscannable o error no se vectorizan nunca;
--   extraction  la última extracción valid o partial del correo (categoría y resumen), si no tiene trozos con
--               p_model creados después de ella: una extracción nueva sustituye a la anterior.
-- Lo marcado en mail.embedding_skips con p_model no cuenta (en extraction, si la marca es posterior a la extracción).
-- 12 la usa para elegir el trabajo y 13 para contarlo. Es SQL simple y STABLE, sin SECURITY DEFINER: Postgres la
-- inlinea, así que el recuento de 13 no lee los textos, y corre con los permisos de quien la llama.
CREATE FUNCTION mail.embedding_pending(p_model text)
RETURNS TABLE (email_id bigint, attachment_id bigint, source text, received_at timestamptz, title text, content text)
LANGUAGE sql STABLE AS $$
    SELECT e.id, NULL::bigint, 'body'::text, e.received_at, e.subject,
           CASE WHEN mail.has_visible_text(e.body_text) THEN btrim(e.body_text) ELSE btrim(e.snippet) END
      FROM mail.emails e
     WHERE (mail.has_visible_text(e.body_text) OR mail.has_visible_text(e.snippet))
       AND NOT EXISTS (SELECT 1 FROM mail.chunks c
                        WHERE c.email_id = e.id AND c.source = 'body' AND c.model = p_model)
       AND NOT EXISTS (SELECT 1 FROM mail.embedding_skips s
                        WHERE s.email_id = e.id AND s.source = 'body' AND s.model = p_model)
    UNION ALL
    SELECT a.email_id, a.id, 'attachment'::text, e.received_at, coalesce(a.filename, '(adjunto sin nombre)'),
           btrim(a.extracted_text)
      FROM mail.attachments a
      JOIN mail.emails e ON e.id = a.email_id
     WHERE a.status = 'extracted'
       AND mail.has_visible_text(a.extracted_text)
       AND NOT EXISTS (SELECT 1 FROM mail.chunks c
                        WHERE c.attachment_id = a.id AND c.source = 'attachment' AND c.model = p_model)
       AND NOT EXISTS (SELECT 1 FROM mail.embedding_skips s
                        WHERE s.attachment_id = a.id AND s.source = 'attachment' AND s.model = p_model)
    UNION ALL
    SELECT x.email_id, NULL::bigint, 'extraction'::text, e.received_at, e.subject,
           concat_ws(E'\n', 'Categoría: ' || x.categoria, nullif(btrim(x.resumen), ''))
      FROM (SELECT DISTINCT ON (y.email_id) y.email_id, y.categoria, y.resumen, y.created_at
              FROM mail.extractions y
             WHERE y.validation_status IN ('valid', 'partial')
             ORDER BY y.email_id, y.created_at DESC, y.id DESC) x
      JOIN mail.emails e ON e.id = x.email_id
     WHERE NOT EXISTS (SELECT 1 FROM mail.chunks c
                        WHERE c.email_id = x.email_id AND c.source = 'extraction' AND c.model = p_model
                          AND c.created_at >= x.created_at)
       AND NOT EXISTS (SELECT 1 FROM mail.embedding_skips s
                        WHERE s.email_id = x.email_id AND s.source = 'extraction' AND s.model = p_model
                          AND s.created_at >= x.created_at)
$$;

-- Guarda un lote de 12 (nodo «Guardar trozos»): p = {modelo, fuentes: [{email_id, attachment_id, source, trozos: [{i,
-- content, embedding}]}], descartadas: [{email_id, attachment_id, source, motivo}]}. Fuente a fuente: cada una entra
-- entera o no entra, y una extracción nueva sustituye a los trozos de la anterior del mismo correo y modelo. Si Postgres
-- rechaza los datos de una fuente (por ejemplo, un vector o un texto no válido), esa fuente se marca en
-- mail.embedding_skips con el error y las demás se guardan (#503). Las descartadas por «Trocear» se marcan igual.
-- Otros errores (conexión, permisos, un correo borrado a la vez) siguen fallando el lote: la fuente no se marca y se
-- reintenta. account, received_at y content_sha256 los pone el trigger de la 003; reprocesar no duplica (ON CONFLICT DO
-- NOTHING contra la clave única). Sin SECURITY DEFINER: corre con los permisos de quien la llama.
CREATE FUNCTION mail.save_chunks(p jsonb)
RETURNS TABLE (guardados integer, borrados integer, marcadas integer, motivos text[])
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    v_model    text := p->>'modelo';
    v_marcas   jsonb := coalesce(p->'descartadas', '[]'::jsonb);
    v_borrados integer;
    v_nuevos   integer;
    f          record;
BEGIN
    guardados := 0;
    borrados := 0;
    FOR f IN SELECT x.* FROM jsonb_to_recordset(coalesce(p->'fuentes', '[]'::jsonb))
                          AS x(email_id bigint, attachment_id bigint, source text, trozos jsonb)
    LOOP
        BEGIN
            v_borrados := 0;
            IF f.source = 'extraction' THEN
                DELETE FROM mail.chunks c
                 WHERE c.source = 'extraction' AND c.email_id = f.email_id AND c.model = v_model;
                GET DIAGNOSTICS v_borrados = ROW_COUNT;
            END IF;
            INSERT INTO mail.chunks (email_id, attachment_id, source, chunk_index, content, embedding, model)
            SELECT f.email_id, f.attachment_id, f.source, (t->>'i')::int, t->>'content', (t->>'embedding')::halfvec, v_model
              FROM jsonb_array_elements(f.trozos) t
            ON CONFLICT DO NOTHING;
            GET DIAGNOSTICS v_nuevos = ROW_COUNT;
            guardados := guardados + v_nuevos;
            borrados := borrados + v_borrados;
        EXCEPTION WHEN data_exception OR program_limit_exceeded OR check_violation OR not_null_violation THEN
            v_marcas := v_marcas || jsonb_build_array(jsonb_build_object('email_id', f.email_id, 'attachment_id', f.attachment_id,
                'source', f.source, 'motivo', format('%s: %s', SQLSTATE, SQLERRM)));
        END;
    END LOOP;

    INSERT INTO mail.embedding_skips AS s (source, email_id, attachment_id, model, reason)
    SELECT DISTINCT ON (x.source, x.email_id, x.attachment_id) x.source, x.email_id, x.attachment_id, v_model,
           left(coalesce(nullif(btrim(x.motivo), ''), 'sin motivo'), 300)
      FROM jsonb_to_recordset(v_marcas) AS x(email_id bigint, attachment_id bigint, source text, motivo text)
    ON CONFLICT (source, email_id, attachment_id, model) DO UPDATE SET reason = EXCLUDED.reason, created_at = now();
    GET DIAGNOSTICS marcadas = ROW_COUNT;
    motivos := ARRAY(SELECT left(format('%s %s%s: %s', x.source, x.email_id, coalesce('/' || x.attachment_id, ''), x.motivo), 200)
                       FROM jsonb_to_recordset(v_marcas) AS x(email_id bigint, attachment_id bigint, source text, motivo text)
                      LIMIT 5);
    RETURN NEXT;
END
$$;

REVOKE EXECUTE ON FUNCTION mail.embedding_pending(text), mail.save_chunks(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.embedding_pending(text), mail.save_chunks(jsonb) TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.embedding_skips TO mail_app;
