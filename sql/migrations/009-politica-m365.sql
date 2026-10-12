-- 009: política M365 en la base (#333). La aplica scripts/migrate.ps1 como superusuario, en una transacción y una
-- sola vez; se puede volver a ejecutar sin efectos (idempotente).
--
-- El correo de una cuenta m365 nunca se reenvía (docs/setup-oauth.md, 2.3). Hasta ahora solo lo impedía 03. Con esta
-- migración:
--   * mail.actions no admite un forward de una cuenta m365 y ninguna versión de claim_actions lo puede reclamar: si
--     llega uno a la cola, queda en error sin reintentos (triggers, sin redefinir claim_actions: no choca con las
--     migraciones que la redefinen, en cualquier orden);
--     cada forward m365 que el trigger o 04 cierran deja una sola alerta;
--   * pasar una cuenta a m365 cancela sus forward pendientes con una alerta, y rebajarla a personal solo lo puede
--     hacer el superusuario;
--   * upsert_email valida account_kind en cada ingesta: sube a m365, nunca rebaja, y sin tipo no supone personal;
--     mail.accounts.kind deja de tener valor por defecto.

\set ON_ERROR_STOP on

-- Motivo que queda en last_error. 04 usa el mismo texto.
CREATE OR REPLACE FUNCTION mail.m365_forward_reason()
RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT 'bloqueado: política M365 (el correo de cuentas m365 nunca se reenvía)'::text;
$$;

-- Una sola alerta por acción bloqueada (sin cuerpo ni adjuntos), aunque 04 la vuelva a intentar en cada pasada.
-- cancel_m365_forwards ya deja una alerta por cuenta y la suprime con mailhub.m365_cancelando.
CREATE OR REPLACE FUNCTION mail.alert_m365_forward(p_id bigint, p_provider text, p_account text, p_email bigint)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_email bigint := coalesce(p_email, (SELECT max(e.id) FROM mail.emails e WHERE e.provider = p_provider AND e.account = p_account));
    v_msg   text   := format('Reenvío BLOQUEADO por la política M365: acción %s (forward de %s, %s) cerrada sin enviar; el correo de cuentas m365 nunca se reenvía.',
                             p_id, p_account, p_provider);
BEGIN
    IF current_setting('mailhub.m365_cancelando', true) = 'on' THEN
        RETURN;
    END IF;
    IF v_email IS NULL THEN
        RAISE WARNING '%', v_msg;
        RETURN;
    END IF;
    INSERT INTO mail.notifications (email_id, rule, message)
    SELECT v_email, 'politica_m365', v_msg
     WHERE NOT EXISTS (SELECT 1 FROM mail.notifications n WHERE n.rule = 'politica_m365' AND n.message = v_msg);
END;
$$;

CREATE OR REPLACE FUNCTION mail.actions_m365_guard()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.action <> 'forward' THEN
        RETURN NEW;
    END IF;
    -- La cuenta de la acción o la del correo que se reenviaría.
    IF NOT EXISTS (
        SELECT 1 FROM mail.accounts a
         WHERE a.kind = 'm365'
           AND ((a.provider = NEW.provider AND a.address = NEW.account)
                OR EXISTS (SELECT 1 FROM mail.emails e
                            WHERE e.id = NEW.email_id AND e.provider = a.provider AND e.account = a.address))) THEN
        -- 04 lo bloqueó con su propia comprobación (cuenta sin tipo personal): también es definitivo.
        IF TG_OP = 'UPDATE' AND NEW.status = 'error' AND NEW.last_error = mail.m365_forward_reason()
           AND OLD.last_error IS DISTINCT FROM NEW.last_error THEN
            NEW.attempts := greatest(NEW.attempts, 99);
            PERFORM mail.alert_m365_forward(NEW.id, NEW.provider, NEW.account, NEW.email_id);
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
        RAISE EXCEPTION 'Política M365: la cuenta % es m365 y su correo nunca se reenvía (forward rechazado)', NEW.account
            USING ERRCODE = 'check_violation';
    END IF;
    -- claim_actions marca running lo que va a entregar a 04: sin actualizar, la fila no sale en su RETURNING.
    -- actions_m365_close la cierra al terminar la sentencia (la misma fila no se puede actualizar dentro de ella).
    IF NEW.status = 'running' THEN
        PERFORM set_config('mailhub.m365_cerrar', coalesce(current_setting('mailhub.m365_cerrar', true), '') || NEW.id || ',', true);
        RETURN NULL;
    END IF;
    IF NEW.status IN ('pending', 'error') THEN
        IF OLD.status IS DISTINCT FROM 'error' OR OLD.attempts < 99 OR OLD.last_error IS DISTINCT FROM mail.m365_forward_reason() THEN
            PERFORM mail.alert_m365_forward(NEW.id, NEW.provider, NEW.account, NEW.email_id);
        END IF;
        NEW.status := 'error';
        NEW.attempts := greatest(NEW.attempts, 99);
        NEW.last_error := mail.m365_forward_reason();
    END IF;
    RETURN NEW;
END;
$$;

-- Deja en error, sin reintentos y con su alerta, los forward m365 que claim_actions intentó reclamar.
CREATE OR REPLACE FUNCTION mail.actions_m365_close()
RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_ids text := coalesce(current_setting('mailhub.m365_cerrar', true), '');
BEGIN
    IF v_ids = '' THEN
        RETURN NULL;
    END IF;
    PERFORM set_config('mailhub.m365_cerrar', '', true);
    UPDATE mail.actions a SET status = 'error', updated_at = now()
     WHERE a.id = ANY (string_to_array(rtrim(v_ids, ','), ',')::bigint[]);
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS actions_m365_guard ON mail.actions;
CREATE TRIGGER actions_m365_guard
    BEFORE INSERT OR UPDATE ON mail.actions
    FOR EACH ROW EXECUTE FUNCTION mail.actions_m365_guard();

DROP TRIGGER IF EXISTS actions_m365_close ON mail.actions;
CREATE TRIGGER actions_m365_close
    AFTER UPDATE ON mail.actions
    FOR EACH STATEMENT EXECUTE FUNCTION mail.actions_m365_close();

-- Cancela los forward reclamables de una cuenta y deja una alerta (sin cuerpo ni adjuntos) en su último correo.
CREATE OR REPLACE FUNCTION mail.cancel_m365_forwards(p_provider text, p_address text, p_motivo text)
RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n     int;
    v_email bigint;
BEGIN
    PERFORM set_config('mailhub.m365_cancelando', 'on', true);
    WITH canceladas AS (
        UPDATE mail.actions a
           SET status = 'error', attempts = greatest(a.attempts, 99), last_error = mail.m365_forward_reason(), updated_at = now()
         WHERE a.provider = p_provider AND a.account = p_address AND a.action = 'forward'
           AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 99))
        RETURNING a.email_id
    )
    SELECT count(*), max(email_id) INTO v_n, v_email FROM canceladas;
    PERFORM set_config('mailhub.m365_cancelando', 'off', true);

    v_email := coalesce(v_email, (SELECT max(e.id) FROM mail.emails e WHERE e.provider = p_provider AND e.account = p_address));
    IF v_email IS NULL THEN
        RAISE WARNING 'Política M365: % (%) sin correos; no hay dónde dejar la alerta (%)', p_address, p_provider, p_motivo;
    ELSE
        INSERT INTO mail.notifications (email_id, rule, message)
        VALUES (v_email, 'politica_m365', format('Cuenta %s (%s): %s. %s reenvío(s) pendiente(s) cancelado(s); su correo ya no se reenvía.',
                                                 p_address, p_provider, p_motivo, v_n));
    END IF;
    RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION mail.accounts_kind_guard()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.kind = 'm365' AND NEW.kind IS DISTINCT FROM 'm365'
       AND NOT coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
        RAISE EXCEPTION 'Política M365: % es m365 y solo el superusuario puede cambiarla a % (docs/setup-oauth.md, 2.3)',
            OLD.address, NEW.kind USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION mail.accounts_kind_changed()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM mail.cancel_m365_forwards(NEW.provider, NEW.address, format('pasó de %s a m365', OLD.kind));
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS accounts_kind_guard ON mail.accounts;
CREATE TRIGGER accounts_kind_guard
    BEFORE UPDATE OF kind ON mail.accounts
    FOR EACH ROW EXECUTE FUNCTION mail.accounts_kind_guard();

DROP TRIGGER IF EXISTS accounts_kind_changed ON mail.accounts;
CREATE TRIGGER accounts_kind_changed
    AFTER UPDATE OF kind ON mail.accounts
    FOR EACH ROW WHEN (OLD.kind IS DISTINCT FROM 'm365' AND NEW.kind = 'm365')
    EXECUTE FUNCTION mail.accounts_kind_changed();

-- Igual que en init.sql y además valida account_kind en cada ingesta:
--   m365 para una cuenta guardada como personal -> pasa a m365 (cancela sus forward y alerta);
--   personal para una cuenta m365 -> sigue m365 y alerta de la discrepancia (nunca se rebaja sola);
--   sin account_kind -> una cuenta nueva se guarda como m365 y se alerta; una existente conserva su tipo y se alerta;
--   cualquier otro valor -> error.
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

-- Forward de cuentas m365 que ya estaban en la cola: se cancelan con una alerta por cuenta.
SELECT mail.cancel_m365_forwards(a.provider, a.address, 'tenía reenvíos en cola al aplicar la migración 009')
  FROM mail.accounts a
 WHERE a.kind = 'm365'
   AND EXISTS (SELECT 1 FROM mail.actions x
                WHERE x.provider = a.provider AND x.account = a.address AND x.action = 'forward'
                  AND (x.status IN ('pending', 'running') OR (x.status = 'error' AND x.attempts < 99)));

-- Una cuenta nueva siempre llega con tipo (upsert_email); un INSERT sin kind no debe quedar como personal.
ALTER TABLE mail.accounts ALTER COLUMN kind DROP DEFAULT;

REVOKE EXECUTE ON FUNCTION mail.m365_forward_reason(), mail.actions_m365_guard(), mail.actions_m365_close(),
    mail.cancel_m365_forwards(text, text, text), mail.alert_m365_forward(bigint, text, text, bigint),
    mail.accounts_kind_guard(), mail.accounts_kind_changed() FROM PUBLIC;
-- Los triggers corren con el rol que escribe (mail_app) y llaman a estas tres.
GRANT EXECUTE ON FUNCTION mail.m365_forward_reason(), mail.cancel_m365_forwards(text, text, text),
    mail.alert_m365_forward(bigint, text, text, bigint) TO mail_app;
