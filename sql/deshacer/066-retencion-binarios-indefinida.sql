-- Deshace sql/migrations/066-retencion-binarios-indefinida.sql. No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve a la función de la 022: a las 03:00, 14 vaciará los binarios de los unscannable con más de 7 días
-- y los de los extracted y skipped con más de 30. Para volver a los plazos sin deshacer la migración basta con
--   UPDATE mail.settings SET value = 'plazos', updated_at = now() WHERE key = 'attachments_binary_retention';
BEGIN;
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
ALTER TABLE mail.settings DROP CONSTRAINT IF EXISTS settings_attachments_binary_retention_check;
DELETE FROM mail.settings WHERE key = 'attachments_binary_retention';
DELETE FROM mail.schema_migrations WHERE version = '066-retencion-binarios-indefinida';
COMMIT;
