-- 022: la retención de binarios (011, workflow 14) no vacía adjuntos que aún esperan extracción (#599, #579). La aplica
-- scripts/migrate.ps1 como superusuario, en una transacción y una sola vez. Necesita la 011.
--
-- Desde la 006, "clean" ya no es un estado final: es la cola de trabajo de 10 (Tika, sin motivo o con dedupe_24h o
-- empty), la del OCR (pending_ocr, 016) y la de la visión (pending_vision, 017). La 011 lo contaba como vencido a los
-- 30 días del alta, así que con Tika u Ollama caídos (o 13 sin llamar a una fase) 14 vaciaba el binario antes de
-- extraerlo y 10 lo cerraba como error/sin_binario. Ahora solo vencen los adjuntos ya procesados (extracted, skipped)
-- y los unscannable, con los mismos plazos y contados igual, desde el alta: un adjunto que sale de la cola después del
-- día 30 se vacía en la siguiente ejecución de 14. Misma firma y mismos permisos (solo mail_app).

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.expired_attachment_files(p_limit int DEFAULT 200, p_clean_days int DEFAULT 30,
                                                         p_unscannable_days int DEFAULT 7)
RETURNS TABLE (storage_path text, ids bigint[])
LANGUAGE sql STABLE AS $$
    SELECT a.storage_path, array_agg(a.id ORDER BY a.id)
      FROM mail.attachments a
     WHERE a.storage_path IS NOT NULL
     GROUP BY a.storage_path
    HAVING bool_and((a.status IN ('extracted', 'skipped')
                     AND a.created_at < now() - make_interval(days => greatest(coalesce(p_clean_days, 30), 1)))
                 OR (a.status = 'unscannable'
                     AND a.created_at < now() - make_interval(days => greatest(coalesce(p_unscannable_days, 7), 1))))
     ORDER BY min(a.created_at), a.storage_path
     LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000);
$$;

COMMENT ON FUNCTION mail.expired_attachment_files(int, int, int) IS
    'Archivos cuyos adjuntos han vencido todos: extracted o skipped con más de p_clean_days días y unscannable con más de '
    'p_unscannable_days, desde el alta. Un clean está en una cola (Tika, OCR o visión) y no vence (022, #599).';

REVOKE EXECUTE ON FUNCTION mail.expired_attachment_files(int, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.expired_attachment_files(int, int, int) TO mail_app;
