-- 055: el tope temporal de etiquetas por cuenta (042) también vale para Outlook (#953). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.gmail_labels_daily_cap(cuenta): desde la 049 también da el tope de categorías de Outlook
--     (mail.enqueue_outlook_categories, panel.estado, obs.cuentas y obs.invariantes), pero solo miraba los ajustes de
--     mail.gmail_labels_cap_temp de las cuentas gmail: el de una cuenta de Outlook se guardaba y no hacía nada. Ahora mira
--     los de gmail y outlook; si una misma dirección estuviera en los dos, vale el menor de los vigentes.
--   * Sin cambios: límites del ajuste (0 a 20000, como mucho 7 días), global de la 029, freno de 300, regla del 50 %,
--     modo de reglas y política M365.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.gmail_labels_daily_cap(p_account text) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce((SELECT min(t.cap) FROM mail.gmail_labels_cap_temp t JOIN mail.accounts a ON a.id = t.account_id
                      WHERE a.provider IN ('gmail', 'outlook') AND a.address = p_account AND t.hasta > now()),
                    mail.gmail_labels_daily_cap());
$$;
REVOKE ALL ON FUNCTION mail.gmail_labels_daily_cap(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.gmail_labels_daily_cap(text) TO mail_app;
