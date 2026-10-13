-- 018: hallazgos 4 y 5 de la auditoría de seguridad (#337). La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez.
--
-- Hallazgo 4: la IA (workflow 11) escribe con mail_app, que puede encolar acciones (reenvíos incluidos), cambiar
-- estados de adjuntos y modificar correos. Se crea mail_ai, un rol de grupo SIN login con solo lo que usa 11:
-- leer correos y adjuntos (columnas concretas), insertar extracciones y aplicar etiquetas o alertas ia:* con
-- mail.apply_ai_result, que pasa a SECURITY DEFINER (dueño mail_app, search_path fijo) como mail.request_draft.
-- No es miembro de mail_reader: heredaría request_draft y podría crear borradores.
-- Cablearlo (login y contraseña, credencial de n8n en bootstrap.ps1 y cambiar la credencial de 11) queda para
-- cuando estén en develop los PR que tocan docker-compose.yml, bootstrap.ps1 y el workflow 11 (lista en #337).
-- Aviso: un CREATE OR REPLACE posterior de apply_ai_result sin SECURITY DEFINER volvería a dejarlo como INVOKER y
-- mail_ai ya no podría aplicar etiquetas (falla cerrado: sin permisos sobre mail.emails ni mail.notifications).
--
-- Hallazgo 5 (parte SQL): la regla de m365 para borradores nuevos (solo destinatarios del dominio de la cuenta)
-- estaba solo en el nodo crear_borrador_nuevo del workflow 05. Quien llamara a mail.request_draft por otro camino
-- (p. ej. crear_borrador_respuesta sin reply_to_email_id) la saltaba. Ahora la aplica la propia función.
-- Las respuestas (draft_reply) no cambian: van al remitente de un correo recibido.

\set ON_ERROR_STOP on

-- Rol global del servidor, como mail_app y mail_reader. Varias bases en el mismo servidor (entorno de pruebas)
-- pueden aplicar la migración a la vez: si otra transacción lo crea antes, basta con que exista.
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_ai') THEN
        CREATE ROLE mail_ai NOLOGIN;
    END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
    NULL;
END $$;

-- apply_ai_result corre con los privilegios de mail_app: mail_ai no necesita UPDATE en mail.emails ni INSERT en
-- mail.notifications, y la función sigue ignorando las acciones.
ALTER FUNCTION mail.apply_ai_result(jsonb) OWNER TO mail_app;
ALTER FUNCTION mail.apply_ai_result(jsonb) SECURITY DEFINER SET search_path = mail, pg_temp;

GRANT USAGE ON SCHEMA mail TO mail_ai;
GRANT EXECUTE ON FUNCTION mail.apply_ai_result(jsonb), mail.attachments_incomplete(bigint) TO mail_ai;
-- Lo que lee la consulta "Seleccionar correos" de 11 (y attachments_incomplete, que es SECURITY INVOKER).
GRANT SELECT (id, account, received_at, from_name, from_addr, subject, body_text, snippet, has_attachments, tags, labels)
    ON mail.emails TO mail_ai;
GRANT SELECT (id, email_id, part_index, filename, declared_mime, detected_mime, status, status_reason, extracted_text, updated_at)
    ON mail.attachments TO mail_ai;
GRANT SELECT (email_id, expected) ON mail.attachment_parts TO mail_ai;
-- "Ya extraídos" y el RETURNING de "Guardar extracción". Sin raw_output, como mail_reader.
GRANT SELECT (id, email_id, prompt_version, input_sha256, validation_status, created_at) ON mail.extractions TO mail_ai;
-- Solo las columnas que inserta 11: id y created_at los pone la base (created_at decide qué correos se reprocesan).
GRANT INSERT (email_id, categoria, prioridad, requiere_accion, resumen, data, raw_output, model, prompt_version,
              input_sha256, confidence, validation_status, validation_errors, duration_ms)
    ON mail.extractions TO mail_ai;
GRANT USAGE ON SEQUENCE mail.extractions_id_seq TO mail_ai;

-- Igual que en sql/init.sql y además, en los borradores nuevos de una cuenta m365, todos los destinatarios deben ser
-- del dominio de la cuenta (sin subdominios, sin distinguir mayúsculas), la misma regla que crear_borrador_nuevo (05).
CREATE OR REPLACE FUNCTION mail.request_draft(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = mail, pg_temp AS $$
DECLARE
    v_body text := p->>'body';
    v_email mail.emails%ROWTYPE;
    v_account mail.accounts%ROWTYPE;
    v_id bigint;
BEGIN
    IF coalesce(length(v_body), 0) = 0 OR length(v_body) > 20000 THEN
        RAISE EXCEPTION 'body es obligatorio y debe tener como máximo 20000 caracteres';
    END IF;

    IF nullif(p->>'reply_to_email_id', '') IS NOT NULL THEN
        SELECT * INTO v_email FROM mail.emails WHERE id = (p->>'reply_to_email_id')::bigint;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'reply_to_email_id % no existe', p->>'reply_to_email_id';
        END IF;
        INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
        VALUES (v_email.provider, v_email.account, v_email.id, 'draft_reply',
                jsonb_build_object('body', v_body), 'mcp')
        RETURNING id INTO v_id;
        RETURN jsonb_build_object('action_id', v_id, 'status', 'pending', 'account', v_email.account);
    END IF;

    SELECT * INTO v_account FROM mail.accounts WHERE address = lower(p->>'account') AND enabled;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'account % no existe o está deshabilitada', p->>'account';
    END IF;
    IF jsonb_typeof(p->'to') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'to') = 0 THEN
        RAISE EXCEPTION 'to debe ser una lista con al menos un destinatario';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(p->'to') t
                WHERE t !~ '^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$') THEN
        RAISE EXCEPTION 'to contiene direcciones no válidas';
    END IF;
    -- Cualquier fila m365 con esa dirección (la misma comprobación que el workflow 05).
    IF EXISTS (SELECT 1 FROM mail.accounts a WHERE a.address = v_account.address AND a.kind = 'm365')
       AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(p->'to') t
                    WHERE lower(split_part(t, '@', 2)) <> split_part(v_account.address, '@', 2)) THEN
        RAISE EXCEPTION 'las cuentas m365 solo pueden crear borradores nuevos para destinatarios de su mismo dominio (@%); para escribir fuera, responde a un correo recibido (reply_to_email_id) o redacta el correo en Outlook',
            split_part(v_account.address, '@', 2);
    END IF;

    INSERT INTO mail.actions (provider, account, action, payload, source)
    VALUES (v_account.provider, v_account.address, 'draft_new',
            jsonb_build_object('to', p->'to', 'subject', left(coalesce(p->>'subject', ''), 500), 'body', v_body),
            'mcp')
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('action_id', v_id, 'status', 'pending', 'account', v_account.address);
END;
$$;

-- CREATE OR REPLACE conserva dueño y permisos; se repite el dueño por si la función se hubiera recreado a mano.
ALTER FUNCTION mail.request_draft(jsonb) OWNER TO mail_app;
