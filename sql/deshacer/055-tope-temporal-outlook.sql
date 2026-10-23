-- Deshace sql/migrations/055-tope-temporal-outlook.sql (#953). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve a la mail.gmail_labels_daily_cap(cuenta) de 042 (el ajuste temporal, solo para gmail).
BEGIN;
CREATE OR REPLACE FUNCTION mail.gmail_labels_daily_cap(p_account text) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce((SELECT t.cap FROM mail.gmail_labels_cap_temp t JOIN mail.accounts a ON a.id = t.account_id
                      WHERE a.provider = 'gmail' AND a.address = p_account AND t.hasta > now()),
                    mail.gmail_labels_daily_cap());
$$;
REVOKE ALL ON FUNCTION mail.gmail_labels_daily_cap(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.gmail_labels_daily_cap(text) TO mail_app;
DELETE FROM mail.schema_migrations WHERE version = '055-tope-temporal-outlook';
COMMIT;
