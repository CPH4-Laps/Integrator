-- 011: retención de binarios de adjuntos (HU #68, tarea #69, workflow 14 a las 03:00). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez. Necesita la 001. Plazos D8 (plan, sección 9.3); neutralizar
-- con 0 bytes, D15. No cambia status ni status_reason: el texto extraído se conserva.

\set ON_ERROR_STOP on

-- Cuándo 14 vació el binario por plazo vencido. NULL: no lo ha hecho (sin binario por otro motivo o aún en plazo).
ALTER TABLE mail.attachments ADD COLUMN binary_purged_at timestamptz;

-- Archivos en disco cuyas filas han vencido todas: clean, extracted o skipped con más de p_clean_days días y
-- unscannable con más de p_unscannable_days, contados desde el alta de la fila. Si alguna fila que comparte el
-- archivo está en plazo o en otro estado (pending, scanning, extracting, error...), el archivo no se toca.
CREATE FUNCTION mail.expired_attachment_files(p_limit int DEFAULT 200, p_clean_days int DEFAULT 30,
                                              p_unscannable_days int DEFAULT 7)
RETURNS TABLE (storage_path text, ids bigint[])
LANGUAGE sql STABLE AS $$
    SELECT a.storage_path, array_agg(a.id ORDER BY a.id)
      FROM mail.attachments a
     WHERE a.storage_path IS NOT NULL
     GROUP BY a.storage_path
    HAVING bool_and((a.status IN ('clean', 'extracted', 'skipped')
                     AND a.created_at < now() - make_interval(days => greatest(coalesce(p_clean_days, 30), 1)))
                 OR (a.status = 'unscannable'
                     AND a.created_at < now() - make_interval(days => greatest(coalesce(p_unscannable_days, 7), 1))))
     ORDER BY min(a.created_at), a.storage_path
     LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000);
$$;

-- 14 la llama tras sobrescribir el archivo con 0 bytes: p = {storage_path, ids}. Deja storage_path NULL y
-- binary_purged_at en esas filas (así no se repite y 08 vuelve a escribir el archivo si llega otro adjunto con
-- el mismo sha256). Devuelve cuántas filas anotó.
CREATE FUNCTION mail.attachment_file_purged(p jsonb)
RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    UPDATE mail.attachments a
       SET storage_path = NULL, binary_purged_at = now(), updated_at = now()
     WHERE a.storage_path = p->>'storage_path'
       AND a.id IN (SELECT jsonb_array_elements_text(coalesce(p->'ids', '[]'))::bigint);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

REVOKE EXECUTE ON FUNCTION mail.expired_attachment_files(int, int, int), mail.attachment_file_purged(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.expired_attachment_files(int, int, int), mail.attachment_file_purged(jsonb) TO mail_app;
