-- 014: lo que falta vectorizar para el workflow 12 (HU #85). La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez. Necesita la 003 (mail.chunks, #84) y la 002 (mail.extractions). No crea tablas.

\set ON_ERROR_STOP on

-- ¿Queda algo después de quitar lo que «Trocear» de 12 limpia (controles, invisibles y espacios de Unicode)? Un texto
-- solo con eso no produce trozos, así que no puede contar como pendiente: quedaría así para siempre (#504).
CREATE FUNCTION mail.has_visible_text(t text)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT t ~ '[^[:space:][:cntrl:]\u00A0\u00AD\u1680\u2000-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u2069\u3000\uFEFF]'
$$;

-- Fuentes pendientes de vectorizar con p_model, una fila por fuente:
--   body        cuerpo del correo (body_text o, si no tiene texto visible, snippet), si aún no tiene trozos con p_model;
--   attachment  texto de un adjunto en estado extracted, si aún no tiene trozos con p_model. Ningún otro estado
--               entra: infected, pending, scanning, clean, blocked, unscannable o error no se vectorizan nunca;
--   extraction  la última extracción valid o partial del correo (categoría y resumen), si no tiene trozos con
--               p_model creados después de ella: una extracción nueva sustituye a la anterior.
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
    UNION ALL
    SELECT a.email_id, a.id, 'attachment'::text, e.received_at, coalesce(a.filename, '(adjunto sin nombre)'),
           btrim(a.extracted_text)
      FROM mail.attachments a
      JOIN mail.emails e ON e.id = a.email_id
     WHERE a.status = 'extracted'
       AND mail.has_visible_text(a.extracted_text)
       AND NOT EXISTS (SELECT 1 FROM mail.chunks c
                        WHERE c.attachment_id = a.id AND c.source = 'attachment' AND c.model = p_model)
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
$$;

REVOKE EXECUTE ON FUNCTION mail.embedding_pending(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.embedding_pending(text) TO mail_app;
