-- 066: los binarios de adjuntos se conservan indefinidamente salvo que se pida lo contrario (#988). La aplica
-- scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
-- Necesita la 022.
--
-- La 011 y la 022 vaciaban con 0 bytes los binarios de los extracted y skipped a los 30 días del alta y los de los
-- unscannable a los 7 (rama 14 de las 03:00, dentro del 00). El usuario borra correos de sus buzones y esos binarios
-- pueden ser la única copia, así que ahora mail.expired_attachment_files solo devuelve archivos si
-- mail.settings.attachments_binary_retention = 'plazos' (y entonces con los criterios y plazos de la 022). Sin la fila
-- o con 'indefinida', el valor por defecto, no vence nada y 14 no vacía ningún binario. No cambia ningún workflow: 14
-- sigue llamando a la función con los mismos parámetros. Los unscannable conservan el binario en cuarentena: el visor
-- (065) solo deja descargar los clean, extracting y extracted. Volver a los plazos (solo el superusuario):
--   UPDATE mail.settings SET value = 'plazos', updated_at = now() WHERE key = 'attachments_binary_retention';
-- Deshacer entera: sql/deshacer/066-retencion-binarios-indefinida.sql.

\set ON_ERROR_STOP on

UPDATE mail.settings SET value = 'indefinida', updated_at = now()
 WHERE key = 'attachments_binary_retention' AND value NOT IN ('indefinida', 'plazos');
INSERT INTO mail.settings (key, value) VALUES ('attachments_binary_retention', 'indefinida') ON CONFLICT (key) DO NOTHING;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'mail.settings'::regclass AND conname = 'settings_attachments_binary_retention_check') THEN
        ALTER TABLE mail.settings ADD CONSTRAINT settings_attachments_binary_retention_check
            CHECK (key <> 'attachments_binary_retention' OR value IN ('indefinida', 'plazos'));
    END IF;
END $$;

CREATE OR REPLACE FUNCTION mail.expired_attachment_files(p_limit int DEFAULT 200, p_clean_days int DEFAULT 30,
                                                         p_unscannable_days int DEFAULT 7)
RETURNS TABLE (storage_path text, ids bigint[])
LANGUAGE sql STABLE AS $$
    SELECT a.storage_path, array_agg(a.id ORDER BY a.id)
      FROM mail.attachments a
     WHERE a.storage_path IS NOT NULL
       AND EXISTS (SELECT 1 FROM mail.settings s WHERE s.key = 'attachments_binary_retention' AND s.value = 'plazos')
     GROUP BY a.storage_path
    HAVING bool_and((a.status IN ('extracted', 'skipped')
                     AND a.created_at < now() - make_interval(days => greatest(coalesce(p_clean_days, 30), 1)))
                 OR (a.status = 'unscannable'
                     AND a.created_at < now() - make_interval(days => greatest(coalesce(p_unscannable_days, 7), 1))))
     ORDER BY min(a.created_at), a.storage_path
     LIMIT least(greatest(coalesce(p_limit, 200), 1), 1000);
$$;

COMMENT ON FUNCTION mail.expired_attachment_files(int, int, int) IS
    'Archivos cuyos adjuntos han vencido todos, solo con mail.settings.attachments_binary_retention = ''plazos'': '
    'extracted o skipped con más de p_clean_days días y unscannable con más de p_unscannable_days, desde el alta. '
    'Sin la fila o con ''indefinida'' no devuelve nada (066, #988). Un clean está en una cola y no vence (022).';

REVOKE EXECUTE ON FUNCTION mail.expired_attachment_files(int, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.expired_attachment_files(int, int, int) TO mail_app;
