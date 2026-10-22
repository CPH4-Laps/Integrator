-- 052: las acciones internas de la taxonomía vuelven a no gastar el freno de 300 (#917). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
-- 051 (#902) redefinió mail.is_label_action para añadir check_marca partiendo de la versión de 029, y perdió las que
-- añadió 035: patch_label, check_label, delete_label, create_filter y list_ids de mailhub-etiquetas. Desde entonces el
-- barrido (list_ids) y el mantenimiento de etiquetas y categorías contaban en mail.rule_actions_24h (freno de reglas e
-- histórico) y dejaban de contar como de etiquetas en el panel, obs y las invariantes. Esta es la unión de 035 y 051.
-- La lista blanca de Outlook de 051 no usa esta función: no cambia.

CREATE OR REPLACE FUNCTION mail.is_label_action(p_rule text, p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_rule = 'mailhub-etiquetas' AND p_action IN
        ('add_labels', 'sync_labels', 'create_label', 'patch_label', 'check_label', 'delete_label', 'create_filter',
         'list_ids', 'check_marca'), false);
$$;
