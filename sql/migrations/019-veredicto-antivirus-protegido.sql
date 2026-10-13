-- 019: hallazgo 3 de la auditoría de seguridad (#337). La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez.
--
-- attachments_guard prometía que un adjunto «solo llega a clean desde el antivirus», pero mail_app (con UPDATE en
-- mail.attachments) podía hacer pending -> scanning -> clean a mano, y desde la 007 también pending -> skipped con
-- av_scanned_at, saltar a extracting o extracted, o rellenar av_scanned_at en un skipped sin escanear. Todo eso deja
-- el adjunto apto para reenviar (mail.attachment_forwardable) sin veredicto.
--
-- Ahora el veredicto solo lo anotan finish_attachment y reuse_clean_scan, que pasan a SECURITY DEFINER con dueño
-- mail_av (rol de grupo sin login, solo con lo que necesitan esas dos funciones) y search_path fijo. El trigger
-- rechaza, salvo para mail_av y el superusuario (migraciones, restauraciones):
--   - que un adjunto pase a ser apto para reenviar sin haberlo sido antes;
--   - insertar o cambiar av_scanned_at, av_engine o av_signature;
--   - cambiar a qué binario y correo apunta el veredicto (email_id, part_index, sha256, size_bytes y storage_path,
--     que solo puede vaciarse, como hacen attachment_neutralized y la retención).
-- Las transiciones que no dan aptitud siguen permitidas a mail_app (reservar, devolver a pending o clean, error,
-- extraer, OCR y visión): no cambia ningún workflow ni el JSON que devuelven las funciones.
-- Aviso: un CREATE OR REPLACE posterior de finish_attachment o reuse_clean_scan sin SECURITY DEFINER las dejaría
-- como INVOKER y 09 ya no podría cerrar escaneos (falla cerrado: los adjuntos se quedan sin veredicto y los
-- reenvíos retenidos, con el error del trigger).

\set ON_ERROR_STOP on

-- Rol global del servidor, como mail_app y mail_reader. Varias bases del mismo servidor (entorno de pruebas)
-- pueden aplicar la migración a la vez: si otra transacción lo crea antes, basta con que exista.
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_av') THEN
        CREATE ROLE mail_av NOLOGIN;
    END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
    NULL;
END $$;

GRANT USAGE ON SCHEMA mail TO mail_av;
GRANT SELECT, UPDATE ON mail.attachments TO mail_av;
-- finish_attachment: alerta del antivirus y bloqueo de los reenvíos del correo con un adjunto infectado.
GRANT INSERT ON mail.notifications TO mail_av;
GRANT USAGE ON SEQUENCE mail.notifications_id_seq TO mail_av;
GRANT SELECT, UPDATE ON mail.actions TO mail_av;
GRANT EXECUTE ON FUNCTION mail.inline_filter_reason(text), mail.attachment_forwardable(text, timestamptz) TO mail_av;
-- Ese UPDATE de mail.actions dispara actions_m365_guard (009), que corre como mail_av: mira si la cuenta de la
-- acción o la del correo es m365 y, si lo es, deja la alerta de alert_m365_forward. Solo las columnas que leen.
GRANT SELECT (provider, address, kind) ON mail.accounts TO mail_av;
GRANT SELECT (id, provider, account) ON mail.emails TO mail_av;
GRANT SELECT (rule, message) ON mail.notifications TO mail_av;
GRANT EXECUTE ON FUNCTION mail.m365_forward_reason(), mail.alert_m365_forward(bigint, text, text, bigint) TO mail_av;

ALTER FUNCTION mail.finish_attachment(jsonb) OWNER TO mail_av;
ALTER FUNCTION mail.finish_attachment(jsonb) SECURITY DEFINER SET search_path = mail, pg_temp;
ALTER FUNCTION mail.reuse_clean_scan(bigint) OWNER TO mail_av;
ALTER FUNCTION mail.reuse_clean_scan(bigint) SECURITY DEFINER SET search_path = mail, pg_temp;

-- Como en la 001 (entrada sin veredicto, clean solo desde scanning o extracting, infected y blocked definitivos) y,
-- para quien no sea mail_av ni superusuario, las reglas de la cabecera. Corre con el rol de quien escribe: dentro de
-- finish_attachment y reuse_clean_scan, current_user es mail_av.
CREATE OR REPLACE FUNCTION mail.attachments_guard()
RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_confiable boolean := current_user = 'mail_av'
                           OR coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false);
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status NOT IN ('pending', 'skipped', 'blocked', 'unscannable') THEN
            RAISE EXCEPTION 'un adjunto nuevo no puede entrar como "%" (transición no permitida)', NEW.status;
        END IF;
        IF NOT v_confiable AND (NEW.av_scanned_at IS NOT NULL OR NEW.av_engine IS NOT NULL OR NEW.av_signature IS NOT NULL) THEN
            RAISE EXCEPTION 'un adjunto nuevo no puede traer veredicto del antivirus (av_scanned_at, av_engine, av_signature)';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF OLD.status IN ('infected', 'blocked') THEN
            RAISE EXCEPTION 'transición % -> % no permitida (adjunto %)', OLD.status, NEW.status, OLD.id;
        END IF;
        IF NEW.status = 'clean' AND OLD.status NOT IN ('scanning', 'extracting') THEN
            RAISE EXCEPTION 'transición % -> clean no permitida sin veredicto del antivirus (adjunto %)', OLD.status, OLD.id;
        END IF;
    END IF;
    IF v_confiable THEN
        RETURN NEW;
    END IF;

    IF (NEW.av_scanned_at, NEW.av_engine, NEW.av_signature) IS DISTINCT FROM (OLD.av_scanned_at, OLD.av_engine, OLD.av_signature) THEN
        RAISE EXCEPTION 'solo el antivirus anota el veredicto (av_scanned_at, av_engine, av_signature) del adjunto %: usa mail.finish_scan o mail.reuse_clean_scan', OLD.id;
    END IF;
    IF mail.attachment_forwardable(NEW.status, NEW.av_scanned_at) AND NOT mail.attachment_forwardable(OLD.status, OLD.av_scanned_at) THEN
        RAISE EXCEPTION 'transición % -> % no permitida sin veredicto del antivirus (adjunto %): usa mail.finish_scan o mail.reuse_clean_scan', OLD.status, NEW.status, OLD.id;
    END IF;
    IF (NEW.email_id, NEW.part_index, NEW.sha256, NEW.size_bytes) IS DISTINCT FROM (OLD.email_id, OLD.part_index, OLD.sha256, OLD.size_bytes)
       OR (NEW.storage_path IS NOT NULL AND NEW.storage_path IS DISTINCT FROM OLD.storage_path) THEN
        RAISE EXCEPTION 'no se puede cambiar el correo, la parte, el sha256, el tamaño ni la ruta del binario del adjunto % (la ruta solo puede vaciarse)', OLD.id;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER attachments_guard ON mail.attachments;
CREATE TRIGGER attachments_guard
    BEFORE INSERT OR UPDATE OF status, av_scanned_at, av_engine, av_signature, email_id, part_index, sha256, size_bytes, storage_path
    ON mail.attachments
    FOR EACH ROW EXECUTE FUNCTION mail.attachments_guard();

-- Adjuntos que ya cuentan como aptos para reenviar sin veredicto anotado: con las funciones no debería haber ninguno.
-- No se tocan (no se cambia el comportamiento del stack); solo se avisa para revisarlos.
DO $$
DECLARE
    v_n bigint;
BEGIN
    SELECT count(*) INTO v_n FROM mail.attachments
     WHERE mail.attachment_forwardable(status, av_scanned_at) AND av_scanned_at IS NULL;
    IF v_n > 0 THEN
        RAISE NOTICE '019: % adjuntos aptos para reenviar sin av_scanned_at (posible cambio a mano anterior a la 019): revisalos', v_n;
    END IF;
END $$;
