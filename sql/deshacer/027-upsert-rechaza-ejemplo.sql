-- Deshace sql/migrations/027-upsert-rechaza-ejemplo.sql (#766). No lo aplica migrate.ps1: se ejecuta a mano.
-- Restaura mail.upsert_email al cuerpo de la 009 y quita el ajuste allow_reserved_accounts.
BEGIN;

CREATE OR REPLACE FUNCTION mail.upsert_email(p jsonb)
RETURNS TABLE (email_id bigint, inserted boolean)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
    v_provider text := p->>'provider';
    v_account  text := lower(p->>'account');
    v_kind     text := p->>'account_kind';
    v_saved    text;
    v_id       bigint;
    v_new      boolean;
    v_msg      text;
BEGIN
    IF v_kind IS NOT NULL AND v_kind NOT IN ('personal', 'm365') THEN
        RAISE EXCEPTION 'account_kind no válido (%): usa personal o m365 en _account_kind del nodo "Cuenta: ..." de 01 (política M365)',
            left(v_kind, 40) USING ERRCODE = 'check_violation';
    END IF;

    INSERT INTO mail.accounts (provider, address, kind)
    VALUES (v_provider, v_account, coalesce(v_kind, 'm365'))
    ON CONFLICT (provider, address) DO NOTHING;

    INSERT INTO mail.emails AS e (
        provider, account, message_id, internet_message_id, thread_id,
        from_addr, from_name, to_addrs, cc_addrs, subject, snippet, body_text,
        has_attachments, is_read, labels, received_at, raw)
    VALUES (
        v_provider,
        v_account,
        p->>'message_id',
        p->>'internet_message_id',
        p->>'thread_id',
        lower(p->>'from_addr'),
        p->>'from_name',
        ARRAY(SELECT lower(jsonb_array_elements_text(coalesce(p->'to_addrs', '[]')))),
        ARRAY(SELECT lower(jsonb_array_elements_text(coalesce(p->'cc_addrs', '[]')))),
        p->>'subject',
        p->>'snippet',
        p->>'body_text',
        coalesce((p->>'has_attachments')::boolean, false),
        (p->>'is_read')::boolean,
        ARRAY(SELECT jsonb_array_elements_text(coalesce(p->'labels', '[]'))),
        coalesce((p->>'received_at')::timestamptz, now()),
        p->'raw')
    ON CONFLICT (provider, account, message_id) DO UPDATE SET
        is_read    = EXCLUDED.is_read,
        labels     = EXCLUDED.labels,
        updated_at = now()
    RETURNING e.id, (e.xmax = 0) INTO v_id, v_new;

    SELECT a.kind INTO v_saved FROM mail.accounts a WHERE a.provider = v_provider AND a.address = v_account FOR UPDATE;
    IF v_kind = 'm365' AND v_saved <> 'm365' THEN
        UPDATE mail.accounts a SET kind = 'm365' WHERE a.provider = v_provider AND a.address = v_account;
    ELSIF v_kind IS NULL OR (v_kind = 'personal' AND v_saved = 'm365') THEN
        v_msg := CASE
            WHEN v_kind IS NOT NULL THEN format('Cuenta %s (%s): 01 la marca personal pero está guardada como m365. Sigue como m365 y no se reenvía; para rebajarla, docs/setup-oauth.md (2.3).', v_account, v_provider)
            ELSE format('Cuenta %s (%s): llegó sin account_kind. Se trata como %s; fija _account_kind (personal o m365) en el nodo "Cuenta: ..." de 01.', v_account, v_provider, v_saved)
        END;
        INSERT INTO mail.notifications (email_id, rule, message)
        SELECT v_id, 'politica_m365', v_msg
         WHERE NOT EXISTS (
               SELECT 1 FROM mail.notifications n JOIN mail.emails x ON x.id = n.email_id
                WHERE n.rule = 'politica_m365' AND n.seen_at IS NULL AND n.message = v_msg
                  AND x.provider = v_provider AND x.account = v_account);
    END IF;

    email_id := v_id;
    inserted := v_new;
    RETURN NEXT;
END;
$$;

REVOKE EXECUTE ON FUNCTION mail.upsert_email(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.upsert_email(jsonb) TO mail_app;

ALTER TABLE mail.settings DROP CONSTRAINT IF EXISTS settings_allow_reserved_accounts_check;
DELETE FROM mail.settings WHERE key = 'allow_reserved_accounts';
DELETE FROM mail.schema_migrations WHERE version = '027-upsert-rechaza-ejemplo';
COMMIT;
