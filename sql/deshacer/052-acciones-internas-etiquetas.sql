-- Deshace sql/migrations/052-acciones-internas-etiquetas.sql (#917). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve a la mail.is_label_action de 051.
BEGIN;
CREATE OR REPLACE FUNCTION mail.is_label_action(p_rule text, p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_rule = 'mailhub-etiquetas' AND p_action IN ('add_labels', 'sync_labels', 'create_label', 'check_marca'), false);
$$;
DELETE FROM mail.schema_migrations WHERE version = '052-acciones-internas-etiquetas';
COMMIT;
