-- 051: carpetas de Outlook intocables (#902, petición del usuario del 22-oct, 14:54: «no quiero que toques nada de esas
-- carpetas»). La aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no
-- cambia nada. Para las cuentas Gmail no cambia nada.
--
--   * Lista blanca de acciones de Outlook (trigger en mail.actions): en una cuenta outlook solo valen las categorías
--     administradas de la taxonomía 01–10 (sync_labels, create_label y patch_label de mailhub-etiquetas, y add_labels de
--     mailhub-etiquetas sobre un correo de la Bandeja de entrada) y mark_read solo con outlook_marcar_leido. Cualquier
--     otra (mover, archivar, borrar, reenviar, responder, borradores, filtros, carpetas...) queda en error con
--     attempts = 99, nunca se reserva y salta la invariante outlook_acciones_bloqueadas_7d. Un error «bloqueado: ...» de
--     Outlook que devuelva 04 tampoco se reintenta.
--   * Ajustes por cuenta en mail.accounts, desactivados: outlook_marcar_leido y outlook_importar_carpetas
--     (scripts\outlook-carpetas.ps1).
--   * Carpeta de cada correo: mail.emails.folder_id (el parentFolderId de Graph, lo pone un trigger desde raw) y
--     mail.email_folders con su ruta. Las categorías solo se aplican en la Bandeja de entrada.
--   * Inventario de solo lectura de las carpetas (mail.mail_folders: nombre, ruta, totales; nunca contenido), que lee el
--     tramo «Carpetas» del 00 de Outlook con GET cada 6 h (mail.outlook_carpetas_paso/guardar/fallo). Con
--     outlook_importar_carpetas, además los ids de las demás carpetas (salvo Borradores y Bandeja de salida) en
--     mail.outlook_folder_ids y sus correos, en solo lectura: ni categorías ni ninguna acción sobre ellos.
--   * Histórico de Outlook (049): Postgres no admite {1,512} en una expresión regular (como mucho 255), y cada página de
--     ids de Graph fallaba en mail.history_listed. Ahora el id se valida con + y length() <= 512.
--   * panel.estado (las cuentas outlook con sus carpetas) y obs.invariantes (acciones de Outlook bloqueadas o no
--     permitidas hechas, errores seguidos del inventario): las de 049 con eso.

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '049-outlook-todo-en-uno') THEN
        RAISE EXCEPTION '051 necesita la 049-outlook-todo-en-uno aplicada antes';
    END IF;
END $$;

-- Histórico de Outlook: ids de Graph sin repeticiones {1,512} --------------------------------------------------------
ALTER TABLE mail.history_import_ids DROP CONSTRAINT IF EXISTS history_import_ids_message_id_check;
ALTER TABLE mail.history_import_ids ADD CONSTRAINT history_import_ids_message_id_check
    CHECK (CASE WHEN provider = 'gmail' THEN message_id ~ '^[A-Za-z0-9]{1,64}$'
                ELSE length(message_id) <= 512 AND message_id ~ '^[A-Za-z0-9_=+/-]+$' END);

-- La de 049 con el id de Graph validado sin {1,512}.
CREATE OR REPLACE FUNCTION mail.history_listed(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_provider text := coalesce(nullif(p->>'provider', ''), 'gmail');
    v_account  text := lower(btrim(coalesce(p->>'account', '')));
    v_next     text := nullif(p->>'next_page_token', '');
    v_estimate int := CASE WHEN p->>'estimate' ~ '^[0-9]{1,9}$' THEN (p->>'estimate')::int END;
    v_id       text := CASE WHEN v_provider = 'gmail' THEN '^[A-Za-z0-9]{1,64}$' ELSE '^[A-Za-z0-9_=+/-]+$' END;
BEGIN
    IF jsonb_typeof(p->'ids') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'history_listed: faltan los ids';
    END IF;
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    IF NOT EXISTS (SELECT 1 FROM mail.history_import
                    WHERE provider = v_provider AND account = v_account AND state = 'listando') THEN
        RAISE EXCEPTION 'history_listed: la importacion de esa cuenta no esta listando';
    END IF;
    -- En el orden de la página (del más reciente al más antiguo); un id repetido no cambia nada.
    INSERT INTO mail.history_import_ids (provider, account, message_id)
    SELECT v_provider, v_account, x.id
      FROM jsonb_array_elements_text(p->'ids') WITH ORDINALITY AS x (id, n)
     WHERE x.id ~ v_id AND length(x.id) <= 512
     ORDER BY x.n
    ON CONFLICT DO NOTHING;
    UPDATE mail.history_import
       SET page_token = v_next,
           pages = pages + 1,
           estimate = CASE WHEN pages = 0 THEN v_estimate ELSE coalesce(estimate, v_estimate) END,
           state = CASE WHEN v_next IS NULL THEN 'importando' ELSE state END,
           errors_in_row = 0, retry_after = NULL, updated_at = now()
     WHERE provider = v_provider AND account = v_account;
    RETURN mail.history_step(p);
END;
$$;

-- Ajustes por cuenta ------------------------------------------------------------------------------------------------
ALTER TABLE mail.accounts ADD COLUMN IF NOT EXISTS outlook_marcar_leido boolean NOT NULL DEFAULT false;
ALTER TABLE mail.accounts ADD COLUMN IF NOT EXISTS outlook_importar_carpetas boolean NOT NULL DEFAULT false;

-- Carpetas ----------------------------------------------------------------------------------------------------------
-- Ids de Graph: base64 (también URL-safe), hasta 512 caracteres.
CREATE OR REPLACE FUNCTION mail.graph_id_valido(p text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT p IS NOT NULL AND length(p) BETWEEN 1 AND 512 AND p ~ '^[A-Za-z0-9_=+/-]+$';
$$;

CREATE TABLE IF NOT EXISTS mail.mail_folders (
    provider     text NOT NULL DEFAULT 'outlook' CHECK (provider = 'outlook'),
    account      text NOT NULL,
    folder_id    text NOT NULL CHECK (mail.graph_id_valido(folder_id)),
    parent_id    text CHECK (parent_id IS NULL OR mail.graph_id_valido(parent_id)),
    name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
    path         text CHECK (length(path) <= 2000),
    depth        int,
    well_known   text CHECK (well_known IN ('inbox', 'drafts', 'outbox', 'sentitems', 'deleteditems', 'junkemail', 'archive')),
    total_items  int CHECK (total_items >= 0),
    unread_items int CHECK (unread_items >= 0),
    child_count  int CHECK (child_count >= 0),
    hidden       boolean NOT NULL DEFAULT false,
    seen_at      timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account, folder_id),
    FOREIGN KEY (provider, account) REFERENCES mail.accounts (provider, address) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS mail_folders_well_known_idx ON mail.mail_folders (provider, account, well_known)
    WHERE well_known IS NOT NULL;

CREATE TABLE IF NOT EXISTS mail.mail_folder_scans (
    provider      text NOT NULL DEFAULT 'outlook' CHECK (provider = 'outlook'),
    account       text NOT NULL,
    state         text NOT NULL CHECK (state IN ('carpetas', 'mensajes', 'terminado')),
    started_at    timestamptz NOT NULL DEFAULT now(),
    finished_at   timestamptz,
    requests      int NOT NULL DEFAULT 0,
    errors_in_row int NOT NULL DEFAULT 0,
    retry_after   timestamptz,
    last_error    text CHECK (length(last_error) <= 300),
    last_error_at timestamptz,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account),
    FOREIGN KEY (provider, account) REFERENCES mail.accounts (provider, address) ON DELETE CASCADE
);

-- Lo que queda por pedir a Graph en la lectura en curso: siempre GET de carpetas (mailFolders), nunca otra cosa.
CREATE TABLE IF NOT EXISTS mail.mail_folder_queue (
    provider text NOT NULL DEFAULT 'outlook' CHECK (provider = 'outlook'),
    account  text NOT NULL,
    url      text NOT NULL CHECK (length(url) <= 4000 AND url ~* '^https://graph\.microsoft\.com/v1\.0/[^?#]*mailFolders'),
    kind     text NOT NULL CHECK (kind IN ('conocida', 'carpetas', 'mensajes')),
    ref      text CHECK (length(ref) <= 512),
    added_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account, url),
    FOREIGN KEY (provider, account) REFERENCES mail.accounts (provider, address) ON DELETE CASCADE
);

-- outlook_importar_carpetas: los correos de las demás carpetas, en solo lectura. Un correo con su id aquí nunca es de la
-- Bandeja de entrada.
CREATE TABLE IF NOT EXISTS mail.outlook_folder_ids (
    provider     text NOT NULL DEFAULT 'outlook' CHECK (provider = 'outlook'),
    account      text NOT NULL,
    message_id   text NOT NULL CHECK (mail.graph_id_valido(message_id)),
    folder_id    text NOT NULL CHECK (mail.graph_id_valido(folder_id)),
    state        text NOT NULL DEFAULT 'pendiente' CHECK (state IN ('pendiente', 'pedido', 'importado', 'omitido')),
    tries        int NOT NULL DEFAULT 0,
    requested_at timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account, message_id),
    FOREIGN KEY (provider, account) REFERENCES mail.accounts (provider, address) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS outlook_folder_ids_state_idx ON mail.outlook_folder_ids (provider, account, state);

-- La carpeta de cada correo de Outlook (parentFolderId de Graph, que 02 guarda en raw) y su bandera (flag.flagStatus).
ALTER TABLE mail.emails ADD COLUMN IF NOT EXISTS folder_id text;
ALTER TABLE mail.emails ADD COLUMN IF NOT EXISTS flag_status text;
ALTER TABLE mail.emails ADD COLUMN IF NOT EXISTS pinned boolean;
ALTER TABLE mail.emails ADD COLUMN IF NOT EXISTS marca_checked_at timestamptz;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'mail.emails'::regclass AND conname = 'emails_folder_id_check') THEN
        ALTER TABLE mail.emails ADD CONSTRAINT emails_folder_id_check
            CHECK (folder_id IS NULL OR mail.graph_id_valido(folder_id)) NOT VALID;
    END IF;
END $$;
CREATE OR REPLACE FUNCTION mail.outlook_carpeta_correo() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF mail.graph_id_valido(NEW.raw->>'parentFolderId') THEN
        NEW.folder_id := NEW.raw->>'parentFolderId';
    END IF;
    IF NEW.raw->'flag'->>'flagStatus' IN ('notFlagged', 'flagged', 'complete') THEN
        NEW.flag_status := NEW.raw->'flag'->>'flagStatus';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS emails_outlook_carpeta ON mail.emails;
CREATE TRIGGER emails_outlook_carpeta BEFORE INSERT OR UPDATE OF raw ON mail.emails
    FOR EACH ROW WHEN (NEW.provider = 'outlook') EXECUTE FUNCTION mail.outlook_carpeta_correo();
UPDATE mail.emails SET folder_id = raw->>'parentFolderId'
 WHERE provider = 'outlook' AND folder_id IS NULL AND mail.graph_id_valido(raw->>'parentFolderId');
CREATE INDEX IF NOT EXISTS emails_outlook_carpeta_idx ON mail.emails (account, folder_id) WHERE provider = 'outlook';

-- ¿Es un correo de la Bandeja de entrada de esa cuenta? No si vino de otra carpeta (outlook_folder_ids) ni si su carpeta
-- no es la Bandeja de entrada del inventario. Sin inventario todavía, los del trigger y el histórico (solo leen la
-- Bandeja de entrada).
CREATE OR REPLACE FUNCTION mail.outlook_en_bandeja(p_email_id bigint, p_account text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM mail.emails e
         WHERE e.id = p_email_id AND e.provider = 'outlook' AND e.account = p_account
           AND NOT EXISTS (SELECT 1 FROM mail.outlook_folder_ids i
                            WHERE i.provider = 'outlook' AND i.account = e.account AND i.message_id = e.message_id)
           AND (e.folder_id IS NULL
                OR coalesce((SELECT f.folder_id = e.folder_id FROM mail.mail_folders f
                              WHERE f.provider = 'outlook' AND f.account = e.account AND f.well_known = 'inbox'), true)));
$$;

-- Lista blanca de acciones de Outlook ---------------------------------------------------------------------------------
-- NULL si la acción está permitida; si no, el motivo («bloqueado: ...»).
CREATE OR REPLACE FUNCTION mail.outlook_accion_motivo(p_account text, p_action text, p_rule text, p_payload jsonb,
                                                      p_email_id bigint) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_p      jsonb := coalesce(p_payload, '{}'::jsonb);
    v_tax    text[] := ARRAY(SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia');
    v_claves text[];
    v_lista  text[];
BEGIN
    IF jsonb_typeof(v_p) <> 'object' THEN
        RETURN 'bloqueado: Outlook solo categorías (datos de la acción no válidos)';
    END IF;
    v_claves := ARRAY(SELECT jsonb_object_keys(v_p));
    IF p_action IN ('sync_labels', 'create_label', 'patch_label') THEN
        IF coalesce(p_rule, '') = 'mailhub-etiquetas' AND p_email_id IS NULL AND (
               (p_action = 'sync_labels' AND v_claves <@ ARRAY['names']
                AND (NOT v_p ? 'names' OR (jsonb_typeof(v_p->'names') = 'array'
                                            AND ARRAY(SELECT jsonb_array_elements_text(v_p->'names')) <@ v_tax)))
            OR (p_action = 'create_label' AND v_claves <@ ARRAY['name', 'color'] AND v_p->>'name' = ANY (v_tax))
            OR (p_action = 'patch_label' AND v_claves <@ ARRAY['labelId', 'name', 'color'] AND v_p->>'name' = ANY (v_tax))) THEN
            RETURN NULL;
        END IF;
        RETURN 'bloqueado: Outlook solo categorías administradas (' || p_action || ' no permitida)';
    ELSIF p_action = 'check_marca' THEN
        -- Releer la bandera y el anclado de un correo (GET, solo lectura).
        IF coalesce(p_rule, '') = 'mailhub-etiquetas' AND p_email_id IS NOT NULL AND cardinality(v_claves) = 0
           AND EXISTS (SELECT 1 FROM mail.emails e WHERE e.id = p_email_id AND e.provider = 'outlook' AND e.account = p_account) THEN
            RETURN NULL;
        END IF;
        RETURN 'bloqueado: Outlook solo categorías (check_marca no permitida)';
    ELSIF p_action = 'add_labels' THEN
        IF coalesce(p_rule, '') <> 'mailhub-etiquetas' THEN
            RETURN 'bloqueado: en Outlook las reglas no ponen categorías (solo la taxonomía 01-10)';
        END IF;
        IF p_email_id IS NULL OR NOT v_claves <@ ARRAY['labelNames', 'removeLabelNames']
           OR jsonb_typeof(coalesce(v_p->'labelNames', '[]')) <> 'array'
           OR jsonb_typeof(coalesce(v_p->'removeLabelNames', '[]')) <> 'array' THEN
            RETURN 'bloqueado: Outlook solo categorías (add_labels con datos no permitidos)';
        END IF;
        v_lista := ARRAY(SELECT jsonb_array_elements_text(coalesce(v_p->'labelNames', '[]'))
                         UNION ALL SELECT jsonb_array_elements_text(coalesce(v_p->'removeLabelNames', '[]')));
        IF NOT v_lista <@ v_tax THEN
            RETURN 'bloqueado: Outlook solo categorías administradas de la taxonomía 01-10';
        END IF;
        IF NOT mail.outlook_en_bandeja(p_email_id, p_account) THEN
            RETURN 'bloqueado: correo fuera de la Bandeja de entrada (las demás carpetas son de solo lectura)';
        END IF;
        RETURN NULL;
    ELSIF p_action = 'mark_read' THEN
        IF NOT coalesce((SELECT a.outlook_marcar_leido FROM mail.accounts a
                          WHERE a.provider = 'outlook' AND a.address = p_account), false) THEN
            RETURN 'bloqueado: marcar como leído está desactivado en Outlook (outlook_marcar_leido)';
        END IF;
        IF p_email_id IS NULL OR cardinality(v_claves) > 0 OR NOT mail.outlook_en_bandeja(p_email_id, p_account) THEN
            RETURN 'bloqueado: marcar como leído solo en correos de la Bandeja de entrada';
        END IF;
        RETURN NULL;
    END IF;
    RETURN 'bloqueado: Outlook solo categorías, nunca ' || left(coalesce(p_action, '?'), 40) || ' (las carpetas no se tocan)';
END;
$$;

-- Antes de guardar cualquier acción de Outlook (nueva, reservada o devuelta a la cola): si no está en la lista blanca,
-- queda en error sin reintento. Lo ya hecho no se toca (ya no se puede deshacer; lo cuenta obs.invariantes).
CREATE OR REPLACE FUNCTION mail.outlook_proteger_acciones() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_motivo text;
BEGIN
    IF NEW.status = 'done' OR (NEW.status = 'error' AND NEW.attempts >= 99) THEN
        RETURN NEW;
    END IF;
    IF NEW.status = 'error' AND (coalesce(NEW.last_error, '') LIKE 'bloqueado%' OR coalesce(NEW.last_error, '') LIKE 'omitido:%') THEN
        NEW.attempts := 99;
        RETURN NEW;
    END IF;
    v_motivo := mail.outlook_accion_motivo(NEW.account, NEW.action, NEW.rule, NEW.payload, NEW.email_id);
    IF v_motivo IS NOT NULL THEN
        NEW.status := 'error';
        NEW.attempts := 99;
        NEW.last_error := v_motivo;
        NEW.updated_at := now();
    ELSIF NEW.action = 'add_labels' AND NEW.status = 'pending' AND mail.email_marcado(NEW.email_id) THEN
        -- Marcado con bandera o anclado: ni se añaden ni se quitan categorías (no es un error ni gasta tope).
        NEW.status := 'error';
        NEW.attempts := 99;
        NEW.last_error := 'omitido: correo marcado con bandera o anclado (no se categoriza)';
        NEW.updated_at := now();
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS actions_outlook_lista_blanca ON mail.actions;
CREATE TRIGGER actions_outlook_lista_blanca BEFORE INSERT OR UPDATE ON mail.actions
    FOR EACH ROW WHEN (NEW.provider = 'outlook') EXECUTE FUNCTION mail.outlook_proteger_acciones();
-- Correos marcados o anclados (petición del usuario del 22-oct, 15:32: «NO etiquetar correos MARCADOS o ANCLADOS») ------
-- Outlook: bandera (flag.flagStatus flagged o complete, del raw que guarda 02 o de la relectura de 04) o anclado (Pin:
-- la propiedad MAPI PidTagRenewTime2, SystemTime 0x0F02, con año >= 4000; Outlook no lo documenta, lo lee 04 justo antes
-- de categorizar y en la relectura). Gmail: STARRED, solo si la cuenta lo activa. Ajuste por cuenta
-- mail.accounts.no_etiquetar_marcados: sin valor, activado en Outlook y desactivado en Gmail.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'mail.emails'::regclass AND conname = 'emails_flag_status_check') THEN
        ALTER TABLE mail.emails ADD CONSTRAINT emails_flag_status_check
            CHECK (flag_status IS NULL OR flag_status IN ('notFlagged', 'flagged', 'complete')) NOT VALID;
    END IF;
END $$;
ALTER TABLE mail.accounts ADD COLUMN IF NOT EXISTS no_etiquetar_marcados boolean;
UPDATE mail.emails SET flag_status = raw->'flag'->>'flagStatus'
 WHERE provider = 'outlook' AND flag_status IS NULL AND raw->'flag'->>'flagStatus' IN ('notFlagged', 'flagged', 'complete');

CREATE OR REPLACE FUNCTION mail.email_marcado(p_email_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce((
        SELECT coalesce(a.no_etiquetar_marcados, e.provider = 'outlook')
               AND CASE WHEN e.provider = 'outlook'
                        THEN coalesce(e.flag_status IN ('flagged', 'complete'), false) OR coalesce(e.pinned, false)
                        ELSE 'STARRED' = ANY (e.labels) END
          FROM mail.emails e
          JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
         WHERE e.id = p_email_id), false);
$$;

-- check_marca: releer la bandera y el anclado de un correo de Outlook (GET, solo lectura).
ALTER TABLE mail.actions DROP CONSTRAINT IF EXISTS actions_action_check;
ALTER TABLE mail.actions ADD CONSTRAINT actions_action_check CHECK (action IN
    ('mark_read', 'archive', 'add_labels', 'forward', 'draft_reply', 'draft_new', 'sync_labels', 'create_label',
     'patch_label', 'check_label', 'delete_label', 'create_filter', 'list_ids', 'check_marca'));

-- Releer la bandera y el anclado (check_marca, GET) no gasta el freno de 300: cuenta como las de etiquetas.
CREATE OR REPLACE FUNCTION mail.is_label_action(p_rule text, p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_rule = 'mailhub-etiquetas' AND p_action IN ('add_labels', 'sync_labels', 'create_label', 'check_marca'), false);
$$;

-- Lo omitido (correo marcado o anclado al ir a categorizarlo) tampoco gasta freno ni tope y no es un error.
CREATE OR REPLACE FUNCTION mail.action_gone(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') LIKE 'borrado en Gmail%' OR coalesce(p_error, '') LIKE 'no está en Outlook%'
        OR coalesce(p_error, '') LIKE 'omitido:%';
$$;

-- La de 048 sin los correos destacados (STARRED) si la cuenta Gmail activa no_etiquetar_marcados (por defecto no).
CREATE OR REPLACE FUNCTION mail.gmail_label_plan(p_account text)
RETURNS TABLE(email_id bigint, received_at timestamp with time zone, agregar text[], quitar text[])
LANGUAGE sql STABLE AS $$
    WITH e AS (
        SELECT x.* FROM mail.emails x
         WHERE x.provider = 'gmail' AND x.account = p_account
           AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = x.id)
           AND NOT EXISTS (SELECT 1 FROM mail.actions a
                            WHERE a.email_id = x.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                              AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3)))
           AND (SELECT count(*) FROM mail.actions a
                 WHERE a.email_id = x.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.status = 'error'
                   AND a.attempts >= 3 AND a.updated_at > now() - interval '24 hours') < 3
           AND NOT ('STARRED' = ANY (x.labels)
                    AND coalesce((SELECT c.no_etiquetar_marcados FROM mail.accounts c
                                   WHERE c.provider = 'gmail' AND c.address = x.account), false))
    ), w AS MATERIALIZED (
        SELECT e.id, e.received_at, mail.taxonomy_labels(e) AS quiere,
               coalesce((SELECT array_agg(g.name) FROM mail.gmail_label_applied g WHERE g.email_id = e.id), '{}') AS tiene
          FROM e
    )
    SELECT w.id, w.received_at,
           ARRAY(SELECT q FROM unnest(w.quiere) q WHERE q <> ALL (w.tiene) ORDER BY q),
           ARRAY(SELECT h FROM unnest(w.tiene) h WHERE h <> ALL (w.quiere) ORDER BY h)
      FROM w
     WHERE w.quiere IS NOT NULL AND NOT (w.quiere <@ w.tiene AND w.tiene <@ w.quiere);
$$;

-- La de 049 solo con los correos de la Bandeja de entrada que no están marcados ni anclados.
CREATE OR REPLACE FUNCTION mail.outlook_category_plan(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, agregar text[], quitar text[])
LANGUAGE sql STABLE AS $$
    WITH e AS (
        SELECT x.* FROM mail.emails x
         WHERE x.provider = 'outlook' AND x.account = p_account
           AND mail.outlook_en_bandeja(x.id, x.account)
           AND NOT mail.email_marcado(x.id)
           AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = x.id)
           AND NOT EXISTS (SELECT 1 FROM mail.actions a
                            WHERE a.email_id = x.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                              AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3)))
           AND (SELECT count(*) FROM mail.actions a
                 WHERE a.email_id = x.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.status = 'error'
                   AND a.attempts >= 3 AND a.updated_at > now() - interval '24 hours') < 3
    ), w AS MATERIALIZED (
        SELECT e.id, e.received_at, mail.taxonomy_labels(e) AS quiere,
               coalesce((SELECT array_agg(g.name) FROM mail.gmail_label_applied g WHERE g.email_id = e.id), '{}') AS tiene
          FROM e
    )
    SELECT w.id, w.received_at,
           ARRAY(SELECT q FROM unnest(w.quiere) q WHERE q <> ALL (w.tiene) ORDER BY q),
           ARRAY(SELECT h FROM unnest(w.tiene) h WHERE h <> ALL (w.quiere) ORDER BY h)
      FROM w
     WHERE w.quiere IS NOT NULL AND NOT (w.quiere <@ w.tiene AND w.tiene <@ w.quiere);
$$;

-- Inventario de carpetas (solo lectura) ------------------------------------------------------------------------------
-- Rutas («Padre/Hija») y profundidad desde las carpetas raíz; olvida las que no salieron en esta lectura.
CREATE OR REPLACE FUNCTION mail.outlook_carpetas_rutas(p_account text, p_desde timestamptz) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    DELETE FROM mail.mail_folders f WHERE f.provider = 'outlook' AND f.account = p_account AND f.seen_at < p_desde;
    WITH RECURSIVE f AS (
        SELECT folder_id, parent_id, name FROM mail.mail_folders WHERE provider = 'outlook' AND account = p_account
    ), r AS (
        SELECT f.folder_id, f.name::text AS path, 0 AS depth
          FROM f WHERE f.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM f p WHERE p.folder_id = f.parent_id)
        UNION ALL
        SELECT c.folder_id, r.path || '/' || c.name, r.depth + 1
          FROM f c JOIN r ON c.parent_id = r.folder_id
         WHERE r.depth < 30
    )
    UPDATE mail.mail_folders m SET path = left(r.path, 2000), depth = r.depth, updated_at = now()
      FROM r WHERE m.provider = 'outlook' AND m.account = p_account AND m.folder_id = r.folder_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- El paso siguiente del tramo «Carpetas» del 00 de Outlook (cada 5 min): listar (hasta 10 GET de mailFolders), obtener
-- (hasta 20 correos de otras carpetas, solo con outlook_importar_carpetas y las reglas activas) o esperar. Una lectura
-- completa cada 6 h: las carpetas conocidas, la raíz y las subcarpetas, y con outlook_importar_carpetas los ids.
CREATE OR REPLACE FUNCTION mail.outlook_carpetas_paso(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_acc      text := lower(btrim(coalesce(p->>'account', '')));
    v_lote     int := CASE WHEN p->>'lote' ~ '^[0-9]{1,3}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 20 END;
    v_base     text := 'https://graph.microsoft.com/v1.0/me/mailFolders';
    v_sel      text := '$select=id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden';
    v_importar boolean;
    v_s        mail.mail_folder_scans%ROWTYPE;
    v_urls     jsonb;
    v_ids      jsonb;
    v_n        int;
BEGIN
    -- Decisión del usuario (22-oct, 15:56): de las demás carpetas no se guarda copia de ningún correo (ni con
    -- outlook_importar_carpetas): solo el índice remitente→carpeta que llega después. Aquí solo el inventario.
    SELECT false INTO v_importar
      FROM mail.accounts a WHERE a.provider = 'outlook' AND a.address = v_acc AND a.enabled;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('accion', 'esperar', 'motivo', 'sin_cuenta');
    END IF;
    PERFORM pg_advisory_xact_lock(779050, hashtext(v_acc));

    -- Conciliar lo pedido de otras carpetas: lo que ya está en la bandeja, importado; lo que no llegó en 15 min, otra vez.
    UPDATE mail.outlook_folder_ids i SET state = 'importado', updated_at = now()
     WHERE i.provider = 'outlook' AND i.account = v_acc AND i.state = 'pedido'
       AND EXISTS (SELECT 1 FROM mail.emails e WHERE e.provider = 'outlook' AND e.account = v_acc AND e.message_id = i.message_id);
    UPDATE mail.outlook_folder_ids i
       SET state = CASE WHEN i.tries >= 5 THEN 'omitido' ELSE 'pendiente' END, updated_at = now()
     WHERE i.provider = 'outlook' AND i.account = v_acc AND i.state = 'pedido' AND i.requested_at < now() - interval '15 minutes';

    SELECT * INTO v_s FROM mail.mail_folder_scans WHERE provider = 'outlook' AND account = v_acc FOR UPDATE;
    IF FOUND AND v_s.retry_after > now() THEN
        RETURN jsonb_build_object('accion', 'esperar', 'motivo', 'reintento',
                                  'en_min', ceil(extract(epoch FROM v_s.retry_after - now()) / 60));
    END IF;
    IF NOT FOUND OR (v_s.state = 'terminado' AND v_s.finished_at < now() - interval '6 hours') THEN
        INSERT INTO mail.mail_folder_scans AS s (provider, account, state, started_at)
        VALUES ('outlook', v_acc, 'carpetas', now())
        ON CONFLICT (provider, account) DO UPDATE
           SET state = 'carpetas', started_at = now(), finished_at = NULL, requests = 0, updated_at = now();
        DELETE FROM mail.mail_folder_queue q WHERE q.provider = 'outlook' AND q.account = v_acc;
        INSERT INTO mail.mail_folder_queue (provider, account, url, kind, ref)
        SELECT 'outlook', v_acc, v_base || '/' || w || '?' || v_sel, 'conocida', w
          FROM unnest(ARRAY['inbox', 'drafts', 'outbox', 'sentitems', 'deleteditems', 'junkemail', 'archive']) w
        UNION ALL
        SELECT 'outlook', v_acc, v_base || '?$top=100&' || v_sel, 'carpetas', NULL;
        SELECT * INTO v_s FROM mail.mail_folder_scans WHERE provider = 'outlook' AND account = v_acc;
    END IF;

    IF v_s.state IN ('carpetas', 'mensajes') THEN
        SELECT jsonb_agg(jsonb_build_object('url', q.url, 'kind', q.kind, 'ref', q.ref) ORDER BY q.kind <> 'conocida', q.added_at, q.url)
          INTO v_urls
          FROM (SELECT * FROM mail.mail_folder_queue x WHERE x.provider = 'outlook' AND x.account = v_acc
                 ORDER BY x.kind <> 'conocida', x.added_at, x.url LIMIT 10) q;
        IF v_urls IS NOT NULL THEN
            RETURN jsonb_build_object('accion', 'listar', 'urls', v_urls);
        END IF;
        IF v_s.state = 'carpetas' THEN
            PERFORM mail.outlook_carpetas_rutas(v_acc, v_s.started_at);
            v_n := 0;
            IF v_importar THEN
                INSERT INTO mail.mail_folder_queue (provider, account, url, kind, ref)
                SELECT 'outlook', v_acc, v_base || '/' || f.folder_id || '/messages?$select=id&$top=500', 'mensajes', f.folder_id
                  FROM mail.mail_folders f
                 WHERE f.provider = 'outlook' AND f.account = v_acc AND NOT f.hidden AND coalesce(f.total_items, 1) > 0
                   AND f.folder_id NOT IN (SELECT k.folder_id FROM mail.mail_folders k
                                            WHERE k.provider = 'outlook' AND k.account = v_acc
                                              AND k.well_known IN ('inbox', 'drafts', 'outbox'))
                ON CONFLICT DO NOTHING;
                GET DIAGNOSTICS v_n = ROW_COUNT;
            END IF;
            UPDATE mail.mail_folder_scans SET state = CASE WHEN v_n > 0 THEN 'mensajes' ELSE 'terminado' END,
                   finished_at = CASE WHEN v_n > 0 THEN NULL ELSE now() END, updated_at = now()
             WHERE provider = 'outlook' AND account = v_acc;
            IF v_n > 0 THEN
                SELECT jsonb_agg(jsonb_build_object('url', q.url, 'kind', q.kind, 'ref', q.ref) ORDER BY q.added_at, q.url)
                  INTO v_urls
                  FROM (SELECT * FROM mail.mail_folder_queue x WHERE x.provider = 'outlook' AND x.account = v_acc
                         ORDER BY x.added_at, x.url LIMIT 10) q;
                RETURN jsonb_build_object('accion', 'listar', 'urls', v_urls);
            END IF;
        ELSE
            UPDATE mail.mail_folder_scans SET state = 'terminado', finished_at = now(), updated_at = now()
             WHERE provider = 'outlook' AND account = v_acc;
        END IF;
    END IF;

    -- Correos de otras carpetas: solo con el ajuste y las reglas activas (scripts\reglas-modo.ps1 -Pausar lo para).
    IF v_importar AND mail.rules_mode() = 'activo' THEN
        WITH sel AS (
            SELECT i.message_id FROM mail.outlook_folder_ids i
             WHERE i.provider = 'outlook' AND i.account = v_acc AND i.state = 'pendiente'
             ORDER BY i.created_at, i.message_id
             LIMIT v_lote
             FOR UPDATE SKIP LOCKED
        ), pedidos AS (
            UPDATE mail.outlook_folder_ids i
               SET state = 'pedido', tries = i.tries + 1, requested_at = now(), updated_at = now()
              FROM sel WHERE i.provider = 'outlook' AND i.account = v_acc AND i.message_id = sel.message_id
            RETURNING i.message_id
        )
        SELECT jsonb_agg(message_id) INTO v_ids FROM pedidos;
        IF v_ids IS NOT NULL THEN
            RETURN jsonb_build_object('accion', 'obtener', 'ids', v_ids);
        END IF;
    END IF;
    RETURN jsonb_build_object('accion', 'esperar', 'motivo', 'al_dia');
END;
$$;

-- Lo que devolvieron los GET de una pasada del tramo «Carpetas»: p = {account, resultados: [{url, kind, ref, status,
-- retry_after_s, codigo, carpetas: [{id, nombre, padre, hijas, total, no_leidos, oculta}], ids, next}]}. Solo se
-- aceptan resultados de URLs que estaban en la cola; un 404 (carpeta conocida que no existe o carpeta borrada a mitad)
-- se descarta; cualquier otro fallo deja la URL en la cola y espera (exponencial, o el Retry-After si es más).
CREATE OR REPLACE FUNCTION mail.outlook_carpetas_guardar(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_acc    text := lower(btrim(coalesce(p->>'account', '')));
    v_base   text := 'https://graph.microsoft.com/v1.0/me/mailFolders';
    v_sel    text := '$select=id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden';
    r        jsonb;
    v_q      mail.mail_folder_queue%ROWTYPE;
    v_status int;
    v_ok     int := 0;
    v_mal    int := 0;
    v_retry  int := 0;
    v_error  text;
    v_next   text;
BEGIN
    IF jsonb_typeof(p->'resultados') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'outlook_carpetas_guardar: faltan los resultados';
    END IF;
    PERFORM pg_advisory_xact_lock(779050, hashtext(v_acc));
    FOR r IN SELECT x FROM jsonb_array_elements(p->'resultados') x LOOP
        SELECT * INTO v_q FROM mail.mail_folder_queue q WHERE q.provider = 'outlook' AND q.account = v_acc AND q.url = r->>'url';
        CONTINUE WHEN NOT FOUND;
        v_status := CASE WHEN r->>'status' ~ '^[0-9]{3}$' THEN (r->>'status')::int ELSE 0 END;
        IF v_status = 200 THEN
            IF v_q.kind IN ('conocida', 'carpetas') THEN
                IF v_q.kind = 'conocida' THEN
                    UPDATE mail.mail_folders f SET well_known = NULL
                     WHERE f.provider = 'outlook' AND f.account = v_acc AND f.well_known = v_q.ref
                       AND f.folder_id IS DISTINCT FROM (r->'carpetas'->0->>'id');
                END IF;
                INSERT INTO mail.mail_folders AS m (provider, account, folder_id, parent_id, name, well_known, total_items,
                                                    unread_items, child_count, hidden, seen_at, updated_at)
                SELECT 'outlook', v_acc, c->>'id',
                       CASE WHEN mail.graph_id_valido(c->>'padre') THEN c->>'padre' END,
                       left(coalesce(nullif(regexp_replace(c->>'nombre', '[[:cntrl:]]', ' ', 'g'), ''), '(sin nombre)'), 255),
                       CASE WHEN v_q.kind = 'conocida' THEN v_q.ref END,
                       CASE WHEN c->>'total' ~ '^[0-9]{1,9}$' THEN (c->>'total')::int END,
                       CASE WHEN c->>'no_leidos' ~ '^[0-9]{1,9}$' THEN (c->>'no_leidos')::int END,
                       CASE WHEN c->>'hijas' ~ '^[0-9]{1,9}$' THEN (c->>'hijas')::int END,
                       coalesce((c->>'oculta')::boolean, false), now(), now()
                  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'carpetas') = 'array' THEN r->'carpetas' ELSE '[]' END) c
                 WHERE mail.graph_id_valido(c->>'id')
                ON CONFLICT (provider, account, folder_id) DO UPDATE
                   SET parent_id = EXCLUDED.parent_id, name = EXCLUDED.name,
                       well_known = coalesce(EXCLUDED.well_known, m.well_known),
                       total_items = EXCLUDED.total_items, unread_items = EXCLUDED.unread_items,
                       child_count = EXCLUDED.child_count, hidden = EXCLUDED.hidden, seen_at = now(), updated_at = now();
                IF v_q.kind = 'carpetas' THEN
                    INSERT INTO mail.mail_folder_queue (provider, account, url, kind, ref)
                    SELECT 'outlook', v_acc, v_base || '/' || (c->>'id') || '/childFolders?$top=100&' || v_sel, 'carpetas', c->>'id'
                      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'carpetas') = 'array' THEN r->'carpetas' ELSE '[]' END) c
                     WHERE mail.graph_id_valido(c->>'id') AND c->>'hijas' ~ '^[1-9][0-9]{0,8}$'
                    ON CONFLICT DO NOTHING;
                END IF;
            ELSIF mail.graph_id_valido(v_q.ref) THEN
                INSERT INTO mail.outlook_folder_ids (provider, account, message_id, folder_id)
                SELECT 'outlook', v_acc, x, v_q.ref
                  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(r->'ids') = 'array' THEN r->'ids' ELSE '[]' END) x
                 WHERE mail.graph_id_valido(x)
                   AND NOT EXISTS (SELECT 1 FROM mail.emails e WHERE e.provider = 'outlook' AND e.account = v_acc AND e.message_id = x)
                ON CONFLICT DO NOTHING;
            END IF;
            v_next := r->>'next';
            IF v_next ~* '^https://graph\.microsoft\.com/v1\.0/[^?#]*mailFolders' AND length(v_next) <= 4000 THEN
                INSERT INTO mail.mail_folder_queue (provider, account, url, kind, ref)
                VALUES ('outlook', v_acc, v_next, v_q.kind, v_q.ref) ON CONFLICT DO NOTHING;
            END IF;
            DELETE FROM mail.mail_folder_queue q WHERE q.provider = 'outlook' AND q.account = v_acc AND q.url = v_q.url;
            v_ok := v_ok + 1;
        ELSIF v_status = 404 THEN
            DELETE FROM mail.mail_folder_queue q WHERE q.provider = 'outlook' AND q.account = v_acc AND q.url = v_q.url;
            v_ok := v_ok + 1;
        ELSE
            v_mal := v_mal + 1;
            v_retry := greatest(v_retry, CASE WHEN r->>'retry_after_s' ~ '^[0-9]{1,5}$' THEN least((r->>'retry_after_s')::int, 3600) ELSE 0 END);
            v_error := coalesce(v_error, 'carpetas: HTTP ' || CASE WHEN v_status > 0 THEN v_status::text ELSE 'sin respuesta' END
                       || coalesce(' ' || substring(r->>'codigo' FROM '^[A-Za-z_.]{1,60}'), ''));
        END IF;
    END LOOP;
    UPDATE mail.mail_folder_scans s
       SET requests = s.requests + v_ok + v_mal,
           errors_in_row = CASE WHEN v_mal > 0 THEN s.errors_in_row + 1 ELSE 0 END,
           retry_after = CASE WHEN v_mal > 0
                              THEN now() + greatest(make_interval(mins => least(60, (2 ^ least(s.errors_in_row + 1, 6))::int)),
                                                    make_interval(secs => v_retry)) END,
           last_error = CASE WHEN v_mal > 0 THEN v_error ELSE s.last_error END,
           last_error_at = CASE WHEN v_mal > 0 THEN now() ELSE s.last_error_at END,
           updated_at = now()
     WHERE s.provider = 'outlook' AND s.account = v_acc;
    RETURN jsonb_build_object('guardadas', v_ok, 'fallidas', v_mal);
END;
$$;

-- Un fallo de la pasada (sin respuesta de Graph, credencial caducada al pedir un correo...): espera y devuelve a
-- pendiente lo pedido que no llegó.
CREATE OR REPLACE FUNCTION mail.outlook_carpetas_fallo(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_acc   text := lower(btrim(coalesce(p->>'account', '')));
    v_error text := left(regexp_replace(regexp_replace(coalesce(p->>'error', 'sin mensaje'),
                                                       '[^[:space:]@<>"'']+@[^[:space:]@<>"'']+', '<direccion>', 'g'),
                                        '[[:space:]]+', ' ', 'g'), 200);
    v_retry int := CASE WHEN p->>'retry_after_s' ~ '^[0-9]{1,5}$' THEN least((p->>'retry_after_s')::int, 3600) ELSE 0 END;
    v_n     int;
BEGIN
    PERFORM pg_advisory_xact_lock(779050, hashtext(v_acc));
    UPDATE mail.mail_folder_scans s
       SET errors_in_row = s.errors_in_row + 1,
           retry_after = now() + greatest(make_interval(mins => least(60, (2 ^ least(s.errors_in_row + 1, 6))::int)),
                                          make_interval(secs => v_retry)),
           last_error = v_error, last_error_at = now(), updated_at = now()
     WHERE s.provider = 'outlook' AND s.account = v_acc
    RETURNING s.errors_in_row INTO v_n;
    UPDATE mail.outlook_folder_ids i SET state = 'pendiente', updated_at = now()
     WHERE i.provider = 'outlook' AND i.account = v_acc AND i.state = 'pedido'
       AND NOT EXISTS (SELECT 1 FROM mail.emails e WHERE e.provider = 'outlook' AND e.account = v_acc AND e.message_id = i.message_id);
    RETURN jsonb_build_object('errores_seguidos', v_n);
END;
$$;

-- La carpeta de cada correo de Outlook (para guías, búsqueda e informes, y como señal local).
CREATE OR REPLACE VIEW mail.email_folders AS
SELECT e.id AS email_id, e.account, e.folder_id, f.path AS folder_path, f.well_known,
       mail.outlook_en_bandeja(e.id, e.account) AS en_bandeja
  FROM mail.emails e
  LEFT JOIN mail.mail_folders f ON f.provider = 'outlook' AND f.account = e.account AND f.folder_id = e.folder_id
 WHERE e.provider = 'outlook';

REVOKE ALL ON mail.mail_folders, mail.mail_folder_scans, mail.mail_folder_queue, mail.outlook_folder_ids, mail.email_folders FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON mail.mail_folders, mail.mail_folder_scans, mail.mail_folder_queue,
    mail.outlook_folder_ids TO mail_app;
GRANT SELECT ON mail.email_folders TO mail_app;
-- Solo lectura del inventario y de la carpeta de cada correo (nombres y totales, nunca contenido nuevo).
GRANT SELECT ON mail.mail_folders, mail.email_folders TO mail_reader;
REVOKE ALL ON FUNCTION mail.outlook_carpetas_paso(jsonb), mail.outlook_carpetas_guardar(jsonb), mail.outlook_carpetas_fallo(jsonb),
    mail.outlook_carpetas_rutas(text, timestamptz), mail.outlook_accion_motivo(text, text, text, jsonb, bigint),
    mail.outlook_en_bandeja(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.outlook_carpetas_paso(jsonb), mail.outlook_carpetas_guardar(jsonb), mail.outlook_carpetas_fallo(jsonb),
    mail.outlook_carpetas_rutas(text, timestamptz), mail.outlook_accion_motivo(text, text, text, jsonb, bigint),
    mail.outlook_en_bandeja(bigint, text) TO mail_app;
GRANT EXECUTE ON FUNCTION mail.outlook_en_bandeja(bigint, text) TO mail_reader;
GRANT EXECUTE ON FUNCTION mail.graph_id_valido(text) TO mail_app, mail_reader;
REVOKE ALL ON FUNCTION mail.email_marcado(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.email_marcado(bigint) TO mail_app, mail_reader;

-- Encolar categorías y terminar acciones (las de 049 con lo de 051) -------------------------------------------------
-- El 00 de Outlook de 051 llama a mail.outlook_encolar_categorias: la de 049 con la relectura de los correos marcados.
-- La de 049 (mail.enqueue_outlook_categories) ya no encola nada: un 00 de Outlook anterior a 051 que siga en memoria
-- de n8n no categoriza hasta que se publique el nuevo (sin su lista blanca de Graph ni su comprobación de anclados).
CREATE OR REPLACE FUNCTION mail.outlook_encolar_categorias(p_account text, p_limit int DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_acc      text := lower(btrim(coalesce(p_account, '')));
    v_limit    int := least(greatest(coalesce(p_limit, 20), 0), 50);
    v_mode     text := mail.rules_mode();
    v_espera   int := coalesce((SELECT s.value::int FROM mail.settings s WHERE s.key = 'gmail_labels_min_interval_s'), 45);
    v_names    jsonb := (SELECT jsonb_agg(m.name ORDER BY m.orden) FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia');
    v_id       int;
    v_papelera boolean;
    v_lote     text;
    v_ini      timestamptz := clock_timestamp();
    v_fin      timestamptz;
    v_cap      int;
    v_used     int;
    v_budget   int;
    v_faltan   text[];
    v_n        int := 0;
    v_k        int;
    v_pend     int := 0;
    v_added    int := 0;
    v_motivo   text;
BEGIN
    IF v_mode <> 'activo' THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reglas_' || v_mode);
    END IF;
    SELECT a.id, coalesce(a.gmail_trash_candidates, true) INTO v_id, v_papelera
      FROM mail.accounts a WHERE a.provider = 'outlook' AND a.address = v_acc AND a.enabled;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'sin_cuenta');
    END IF;
    PERFORM pg_advisory_xact_lock(769049, v_id);
    -- Como mucho una pasada cada gmail_labels_min_interval_s (048), por cuenta.
    v_lote := 'encolar_categorias_' || v_id;
    SELECT b.last_finished INTO v_fin FROM mail.batch_runs b WHERE b.name = v_lote;
    IF v_espera > 0 AND v_fin > v_ini - make_interval(secs => v_espera) THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reciente');
    END IF;

    v_cap := mail.gmail_labels_daily_cap(v_acc);
    SELECT count(*) INTO v_used
      FROM mail.actions a
     WHERE a.source = 'rule' AND a.provider = 'outlook' AND a.account = v_acc
       AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action)
       AND NOT mail.action_gone(a.last_error);
    v_budget := least(v_limit, v_cap - v_used);

    -- Nada sobre correos que ya no están en Outlook: lo que quede en cola se cancela (no gasta freno ni tope).
    UPDATE mail.actions a SET status = 'error', attempts = 99, last_error = 'no está en Outlook: cancelada', updated_at = now()
      FROM mail.gmail_deleted d
     WHERE d.email_id = a.email_id AND a.provider = 'outlook' AND a.account = v_acc
       AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3));

    DROP TABLE IF EXISTS pg_temp.plan_categorias;
    CREATE TEMP TABLE plan_categorias ON COMMIT DROP AS SELECT * FROM mail.outlook_category_plan(v_acc);
    SELECT count(*) INTO v_pend FROM plan_categorias;

    IF v_budget <= 0 THEN
        v_motivo := 'tope_etiquetas_24h';
    ELSIF EXISTS (SELECT 1 FROM mail.actions a
                   WHERE a.provider = 'outlook' AND a.account = v_acc AND a.rule = 'mailhub-etiquetas'
                     AND a.status = 'error' AND a.updated_at > now() - interval '10 minutes'
                     AND (mail.gmail_label_retry_error(a.last_error) OR coalesce(a.last_error, '') ~* '(reconnect|invalid_grant|HTTP 401)')) THEN
        v_motivo := 'backoff_api';
    ELSE
        -- 1. Categorías maestras con su color: leerlas (como mucho cada 30 min) y crear las que falten. Los correos no
        -- las esperan: Outlook empareja las categorías por nombre y les da el color en cuanto existen.
        SELECT coalesce(array_agg(m.name ORDER BY m.orden), '{}') INTO v_faltan
          FROM mail.gmail_managed_labels m
         WHERE m.kind = 'taxonomia'
           AND (v_papelera OR m.name <> '10 ARCHIVO Y CONTROL/Candidato a papelera')
           AND NOT EXISTS (SELECT 1 FROM mail.outlook_categories c
                            WHERE c.provider = 'outlook' AND c.account = v_acc AND c.name = m.name);
        IF cardinality(v_faltan) > 0 AND NOT EXISTS (
               SELECT 1 FROM mail.actions a
                WHERE a.provider = 'outlook' AND a.account = v_acc
                  AND a.action IN ('sync_labels', 'create_label', 'patch_label')
                  AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3))) THEN
            IF NOT EXISTS (SELECT 1 FROM mail.actions a
                            WHERE a.provider = 'outlook' AND a.account = v_acc AND a.action = 'sync_labels'
                              AND a.status = 'done' AND a.executed_at > now() - interval '30 minutes') THEN
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                VALUES ('outlook', v_acc, 'sync_labels', jsonb_build_object('names', v_names), 'rule', 'mailhub-etiquetas');
                v_n := 1;
                v_motivo := 'leyendo_categorias';
            ELSE
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                SELECT 'outlook', v_acc, 'create_label',
                       jsonb_build_object('name', m.name, 'color', coalesce(m.outlook_color, 'preset12')),
                       'rule', 'mailhub-etiquetas'
                  FROM unnest(v_faltan) WITH ORDINALITY u (n, i)
                  JOIN mail.gmail_managed_labels m ON m.name = u.n
                 WHERE NOT EXISTS (SELECT 1 FROM mail.actions a
                                    WHERE a.provider = 'outlook' AND a.account = v_acc AND a.action = 'create_label'
                                      AND a.payload->>'name' = m.name AND a.status = 'error'
                                      AND a.created_at > now() - interval '6 hours')
                 ORDER BY u.i
                 LIMIT v_budget;
                GET DIAGNOSTICS v_n = ROW_COUNT;
                IF v_n > 0 THEN
                    v_motivo := 'creando_categorias';
                END IF;
            END IF;
            v_budget := v_budget - v_n;
        END IF;

        -- 2. Colores: una sola vez por categoría que exista con otro color (si luego el usuario lo cambia, se respeta).
        IF v_budget > 0 AND cardinality(v_faltan) = 0 THEN
            INSERT INTO mail.actions (provider, account, action, payload, source, rule)
            SELECT 'outlook', v_acc, 'patch_label',
                   jsonb_build_object('labelId', c.category_id, 'name', m.name, 'color', m.outlook_color),
                   'rule', 'mailhub-etiquetas'
              FROM mail.gmail_managed_labels m
              JOIN mail.outlook_categories c ON c.provider = 'outlook' AND c.account = v_acc AND c.name = m.name
             WHERE m.outlook_color IS NOT NULL AND c.color IS DISTINCT FROM m.outlook_color
               AND NOT EXISTS (SELECT 1 FROM mail.actions a
                                WHERE a.provider = 'outlook' AND a.account = v_acc AND a.action = 'patch_label'
                                  AND a.payload->>'name' = m.name
                                  AND (a.status = 'done' OR a.created_at > now() - interval '6 hours'))
             ORDER BY m.orden
             LIMIT v_budget;
            GET DIAGNOSTICS v_k = ROW_COUNT;
            v_n := v_n + v_k;
            v_budget := v_budget - v_k;
        END IF;

        -- 3. Un PATCH por correo (04 lee antes sus categorías): añadir y quitar a la vez, del más reciente al más antiguo.
        IF v_budget > 0 THEN
            INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
            SELECT 'outlook', v_acc, p.email_id, 'add_labels',
                   jsonb_build_object('labelNames', to_jsonb(p.agregar), 'removeLabelNames', to_jsonb(p.quitar)),
                   'rule', 'mailhub-etiquetas'
              FROM plan_categorias p
             ORDER BY p.received_at DESC, p.email_id DESC
             LIMIT v_budget;
            GET DIAGNOSTICS v_added = ROW_COUNT;
            v_n := v_n + v_added;
            IF v_added > 0 AND v_motivo IS NULL THEN
                v_motivo := 'categorizando';
            END IF;
        END IF;
        -- 4. Releer la bandera y el anclado de los correos marcados (como mucho cada 6 h por correo, 10 por pasada): si
        -- el usuario los desmarca, vuelven a categorizarse en la pasada siguiente (051).
        IF v_budget > 0 AND coalesce((SELECT a.no_etiquetar_marcados FROM mail.accounts a
                                       WHERE a.provider = 'outlook' AND a.address = v_acc), true) THEN
            INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
            SELECT 'outlook', v_acc, e.id, 'check_marca', '{}'::jsonb, 'rule', 'mailhub-etiquetas'
              FROM mail.emails e
             WHERE e.provider = 'outlook' AND e.account = v_acc
               AND (coalesce(e.flag_status IN ('flagged', 'complete'), false) OR coalesce(e.pinned, false))
               AND (e.marca_checked_at IS NULL OR e.marca_checked_at < now() - interval '6 hours')
               AND mail.outlook_en_bandeja(e.id, e.account)
               AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id)
               AND NOT EXISTS (SELECT 1 FROM mail.actions a WHERE a.email_id = e.id AND a.action = 'check_marca'
                                  AND (a.status IN ('pending', 'running') OR a.created_at > now() - interval '6 hours'))
             ORDER BY e.received_at DESC, e.id DESC
             LIMIT least(v_budget, 10);
            GET DIAGNOSTICS v_k = ROW_COUNT;
            v_n := v_n + v_k;
            v_budget := v_budget - v_k;
        END IF;
        IF v_motivo IS NULL THEN
            v_motivo := CASE WHEN v_pend = 0 THEN 'al_dia' ELSE 'esperando_categorias' END;
        END IF;
    END IF;

    INSERT INTO mail.batch_runs AS b (name, last_started, last_finished, last_stats)
    VALUES (v_lote, v_ini, clock_timestamp(),
            jsonb_build_object('encoladas', v_n, 'duracion_ms', round(extract(epoch FROM clock_timestamp() - v_ini) * 1000)))
    ON CONFLICT (name) DO UPDATE
       SET last_started = EXCLUDED.last_started, last_finished = EXCLUDED.last_finished, last_stats = EXCLUDED.last_stats;
    RETURN jsonb_build_object('encoladas', v_n, 'motivo', v_motivo, 'pendientes', v_pend - v_added,
                              'usadas_24h', v_used + v_n, 'tope_24h', v_cap);
END;
$$;

CREATE OR REPLACE FUNCTION mail.enqueue_outlook_categories(p_account text, p_limit int DEFAULT 20) RETURNS jsonb
LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object('encoladas', 0, 'motivo', 'actualiza_el_00_de_outlook');
$$;
REVOKE ALL ON FUNCTION mail.outlook_encolar_categorias(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.outlook_encolar_categorias(text, int) TO mail_app;

-- La de 049 y además la bandera y el anclado leídos por 04.
CREATE OR REPLACE FUNCTION mail.finish_action(p jsonb)
RETURNS void
LANGUAGE sql AS $$
    UPDATE mail.actions
       SET status      = CASE WHEN (p->>'ok')::boolean THEN 'done' ELSE 'error' END,
           last_error  = CASE WHEN (p->>'ok')::boolean THEN NULL ELSE left(p->>'error', 2000) END,
           result      = p->'result',
           executed_at = CASE WHEN (p->>'ok')::boolean THEN now() ELSE executed_at END,
           updated_at  = now()
     WHERE id = (p->>'id')::bigint;

    UPDATE mail.emails e
       SET is_read = true, updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean
       AND a.action = 'mark_read' AND e.id = a.email_id;

    -- Un 404 sobre un correo: ya no está en Gmail. Se marca, no se reintenta y no gasta freno ni tope.
    INSERT INTO mail.gmail_deleted (email_id, origen)
    SELECT a.email_id, '404' FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false) AND a.provider = 'gmail'
       AND a.email_id IS NOT NULL AND coalesce(p->>'error', '') ~ '^HTTP 404'
    ON CONFLICT DO NOTHING;
    UPDATE mail.actions a SET last_error = 'borrado en Gmail (HTTP 404)', attempts = 99
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false) AND a.provider = 'gmail'
       AND a.email_id IS NOT NULL AND coalesce(p->>'error', '') ~ '^HTTP 404';

    -- Outlook: un 404 sobre un correo es que ya no está donde se guardó (movido de carpeta, que cambia su id, o borrado).
    INSERT INTO mail.gmail_deleted (email_id, origen)
    SELECT a.email_id, '404' FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false) AND a.provider = 'outlook'
       AND a.email_id IS NOT NULL AND coalesce(p->>'error', '') ~ '^HTTP 404'
    ON CONFLICT DO NOTHING;
    UPDATE mail.actions a SET last_error = 'no está en Outlook (HTTP 404: movido de carpeta o borrado)', attempts = 99
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false) AND a.provider = 'outlook'
       AND a.email_id IS NOT NULL AND coalesce(p->>'error', '') ~ '^HTTP 404';

    -- Outlook (051): la bandera y el anclado que 04 leyó justo antes de categorizar (add_labels omitido) o al releer
    -- (check_marca). Con la bandera quitada y sin anclar, el correo vuelve a categorizarse en la pasada siguiente.
    UPDATE mail.emails e
       SET flag_status = CASE WHEN p->'result'->'marca'->>'flag' IN ('notFlagged', 'flagged', 'complete')
                              THEN p->'result'->'marca'->>'flag' ELSE e.flag_status END,
           pinned = CASE WHEN p->'result'->'marca'->>'anclado' IN ('true', 'false')
                         THEN (p->'result'->'marca'->>'anclado')::boolean ELSE e.pinned END,
           marca_checked_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND a.provider = 'outlook' AND a.email_id = e.id
       AND a.action IN ('add_labels', 'check_marca') AND jsonb_typeof(p->'result'->'marca') = 'object';

    SELECT mail.gmail_sweep_page(p);

    DELETE FROM mail.gmail_labels g
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'sync_labels' AND a.provider = 'gmail'
       AND jsonb_typeof(p->'result'->'labels') = 'array'
       AND g.provider = a.provider AND g.account = a.account
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p->'result'->'labels') l WHERE l->>'name' = g.name);

    INSERT INTO mail.gmail_labels (provider, account, name, label_id, bg, fg)
    SELECT DISTINCT ON (l->>'name') a.provider, a.account, l->>'name', l->>'id',
           lower(nullif(l->'color'->>'backgroundColor', '')), lower(nullif(l->'color'->>'textColor', ''))
      FROM mail.actions a
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p->'result'->'labels') = 'array'
                                                  THEN p->'result'->'labels' ELSE '[]'::jsonb END) l
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean
       AND a.action IN ('sync_labels', 'create_label') AND a.provider = 'gmail'
       AND (l->>'name') IN (SELECT m.name FROM mail.gmail_managed_labels m)
       AND (l->>'id') ~ '^[A-Za-z0-9_-]{1,64}$'
       AND (a.action = 'sync_labels' OR (l->>'name') = a.payload->>'name')
    ON CONFLICT (provider, account, name) DO UPDATE
       SET label_id = EXCLUDED.label_id, bg = EXCLUDED.bg, fg = EXCLUDED.fg, updated_at = now();

    UPDATE mail.gmail_labels g
       SET bg = lower(a.payload->'color'->>'backgroundColor'), fg = lower(a.payload->'color'->>'textColor'), updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'patch_label'
       AND g.provider = a.provider AND g.account = a.account AND g.label_id = a.payload->>'labelId';

    UPDATE mail.gmail_labels g
       SET messages_total = CASE WHEN p->'result'->>'messagesTotal' ~ '^[0-9]{1,9}$' THEN (p->'result'->>'messagesTotal')::int END,
           checked_at = now(), updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'check_label'
       AND g.provider = a.provider AND g.account = a.account AND g.label_id = a.payload->>'labelId';

    DELETE FROM mail.gmail_label_applied ap
     USING mail.actions a, mail.emails e
     WHERE a.id = (p->>'id')::bigint AND a.action IN ('check_label', 'delete_label')
       AND ((p->>'ok')::boolean AND a.action = 'delete_label' OR coalesce(p->>'error', '') ~ '^HTTP 404')
       AND ap.name = a.payload->>'name' AND e.id = ap.email_id AND e.provider = a.provider AND e.account = a.account;

    DELETE FROM mail.gmail_labels g
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND a.action IN ('check_label', 'delete_label')
       AND ((p->>'ok')::boolean AND a.action = 'delete_label' OR coalesce(p->>'error', '') ~ '^HTTP 404')
       AND g.provider = a.provider AND g.account = a.account AND g.label_id = a.payload->>'labelId'
       AND g.name IN (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'antigua');

    -- Categorías maestras de Outlook: solo las administradas de la taxonomía, con su id y su color.
    DELETE FROM mail.outlook_categories c
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'sync_labels' AND a.provider = 'outlook'
       AND jsonb_typeof(p->'result'->'labels') = 'array'
       AND c.provider = a.provider AND c.account = a.account
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p->'result'->'labels') l WHERE l->>'name' = c.name);

    INSERT INTO mail.outlook_categories (provider, account, name, category_id, color)
    SELECT DISTINCT ON (l->>'name') a.provider, a.account, l->>'name', l->>'id',
           CASE WHEN l->>'color' ~ '^(none|preset([0-9]|1[0-9]|2[0-4]))$' THEN l->>'color' END
      FROM mail.actions a
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p->'result'->'labels') = 'array'
                                                  THEN p->'result'->'labels' ELSE '[]'::jsonb END) l
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean
       AND a.action IN ('sync_labels', 'create_label') AND a.provider = 'outlook'
       AND (l->>'name') IN (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia')
       AND (l->>'id') ~ '^[A-Za-z0-9-]{1,64}$'
       AND (a.action = 'sync_labels' OR (l->>'name') = a.payload->>'name')
       AND EXISTS (SELECT 1 FROM mail.accounts x WHERE x.provider = a.provider AND x.address = a.account)
    ON CONFLICT (provider, account, name) DO UPDATE
       SET category_id = EXCLUDED.category_id, color = EXCLUDED.color, updated_at = now();

    UPDATE mail.outlook_categories c
       SET color = a.payload->>'color', updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'patch_label' AND a.provider = 'outlook'
       AND c.provider = a.provider AND c.account = a.account AND c.category_id = a.payload->>'labelId'
       AND a.payload->>'color' ~ '^preset([0-9]|1[0-9]|2[0-4])$';

    INSERT INTO mail.gmail_label_applied (email_id, name)
    SELECT a.email_id, n
      FROM mail.actions a
     CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(a.payload->'labelNames', '[]'::jsonb)) n
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
       AND n IN (SELECT m.name FROM mail.gmail_managed_labels m)
    ON CONFLICT DO NOTHING;

    DELETE FROM mail.gmail_label_applied ap
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
       AND ap.email_id = a.email_id
       AND ap.name IN (SELECT jsonb_array_elements_text(coalesce(a.payload->'removeLabelNames', '[]'::jsonb)));

    -- Gmail: lo que se quería quitar pero ya no tiene id en Gmail (etiqueta borrada) ya no está puesto.
    DELETE FROM mail.gmail_label_applied ap
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
       AND a.provider = 'gmail' AND ap.email_id = a.email_id
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_labels g WHERE g.provider = a.provider AND g.account = a.account AND g.name = ap.name);

    DELETE FROM mail.gmail_labels g
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false)
       AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.provider = 'gmail'
       AND coalesce(p->>'error', '') ~* 'invalid label'
       AND g.provider = a.provider AND g.account = a.account
       AND g.label_id IN (SELECT jsonb_array_elements_text(a.payload->'labelIds')
                          UNION SELECT jsonb_array_elements_text(coalesce(a.payload->'removeLabelIds', '[]'::jsonb)));
$$;

-- Panel, Grafana e invariantes (las de 049) ---------------------------------------------------------------------------
-- La de 049: la cuenta outlook con sus carpetas (solo lectura, ajustes, inventario y acciones bloqueadas).
CREATE OR REPLACE FUNCTION panel.estado() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_cuentas  jsonb;
    v_ia       jsonb;
    v_lote     jsonb;
    v_errores  jsonb;
BEGIN
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', a.id,
               'proveedor', a.provider,
               'tipo', a.kind,
               'activa', a.enabled,
               'direccion', panel.enmascarar(a.address),
               'papelera', CASE WHEN a.provider = 'gmail' THEN a.gmail_trash_candidates END,
               'correos', (SELECT count(*) FROM mail.emails e WHERE e.provider = a.provider AND e.account = a.address),
               'ultimo_correo', (SELECT max(e.received_at) FROM mail.emails e WHERE e.provider = a.provider AND e.account = a.address),
               'borrados_en_gmail', (SELECT count(*) FROM mail.gmail_deleted d JOIN mail.emails e ON e.id = d.email_id
                                      WHERE e.provider = a.provider AND e.account = a.address),
               'historico', (
                   SELECT jsonb_build_object(
                              'estado', h.state, 'espera', h.last_wait, 'paginas', h.pages, 'estimado', h.estimate,
                              'errores_seguidos', h.errors_in_row,
                              'reintento_en_min', CASE WHEN h.retry_after > now()
                                                       THEN ceil(extract(epoch FROM h.retry_after - now()) / 60)::int END,
                              'ultimo_error', panel.redactar(regexp_replace(h.last_error, '^\d{4}-\d{2}-\d{2} \d{2}:\d{2} ', '')),
                              'ultimo_error_en', h.last_error_at,
                              'ultimo_paso', h.last_step_at, 'terminado', h.finished_at,
                              'listados', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account),
                              'importados', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'importado'),
                              'pendientes', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pendiente'),
                              'en_curso', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pedido'),
                              'omitidos', (SELECT count(*) FROM mail.history_import_ids i WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'omitido'))
                     FROM mail.history_import h WHERE h.provider = a.provider AND h.account = a.address),
               'etiquetas', CASE WHEN a.provider IN ('gmail', 'outlook') THEN (
                   SELECT jsonb_build_object('por_encolar', count(*) FILTER (WHERE cardinality(p.agregar) > 0),
                                             'por_quitar', count(*) FILTER (WHERE cardinality(p.quitar) > 0))
                     FROM mail.label_plan(a.provider, a.address) p) || jsonb_build_object(
                   'pendientes', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                    AND x.rule = 'mailhub-etiquetas' AND x.status IN ('pending', 'running')),
                   'hechas', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                AND x.rule = 'mailhub-etiquetas' AND x.status = 'done'),
                   'con_error', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                   AND x.rule = 'mailhub-etiquetas' AND x.status = 'error' AND NOT mail.action_gone(x.last_error)),
                   'correos_etiquetados', (SELECT count(DISTINCT g.email_id) FROM mail.gmail_label_applied g
                                            JOIN mail.emails e ON e.id = g.email_id
                                           WHERE e.provider = a.provider AND e.account = a.address),
                   'usadas_24h', (SELECT count(*) FROM mail.actions x
                                   WHERE x.source = 'rule' AND x.provider = a.provider AND x.account = a.address
                                     AND x.created_at > now() - interval '24 hours' AND mail.is_label_action(x.rule, x.action)
                                     AND NOT mail.action_gone(x.last_error)),
                   'tope_24h', mail.gmail_labels_daily_cap(a.address)) END,
               'carpetas', CASE WHEN a.provider = 'outlook' THEN (
                   SELECT jsonb_build_object(
                              'modo', 'solo_lectura',
                              'marcar_leido', a.outlook_marcar_leido,
                              'importar_otras', a.outlook_importar_carpetas,
                              'estado', s.state, 'leidas_en', s.finished_at, 'errores_seguidos', coalesce(s.errors_in_row, 0),
                              'ultimo_error', panel.redactar(s.last_error),
                              'total', (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address),
                              'inventario', coalesce((
                                  SELECT jsonb_agg(jsonb_build_object('ruta', f.path, 'conocida', f.well_known, 'total', f.total_items,
                                                                      'no_leidos', f.unread_items) ORDER BY f.path)
                                    FROM (SELECT * FROM mail.mail_folders x WHERE x.provider = a.provider AND x.account = a.address
                                           ORDER BY x.path LIMIT 300) f), '[]'::jsonb),
                              'otras_importados', (SELECT count(*) FROM mail.outlook_folder_ids i
                                                    WHERE i.provider = a.provider AND i.account = a.address AND i.state = 'importado'),
                              'otras_pendientes', (SELECT count(*) FROM mail.outlook_folder_ids i
                                                    WHERE i.provider = a.provider AND i.account = a.address AND i.state IN ('pendiente', 'pedido')),
                              'acciones_bloqueadas', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                                        AND x.status = 'error' AND x.last_error LIKE 'bloqueado%'))
                     FROM (SELECT 1) uno
                     LEFT JOIN mail.mail_folder_scans s ON s.provider = a.provider AND s.account = a.address) END,
               'freno', jsonb_build_object('usadas_24h', mail.rule_actions_24h(a.provider, a.address), 'tope_24h', 300),
               'acciones', jsonb_build_object(
                   'pendientes', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                    AND coalesce(x.rule, '') <> 'mailhub-etiquetas' AND x.status IN ('pending', 'running')),
                   'con_error', (SELECT count(*) FROM mail.actions x WHERE x.provider = a.provider AND x.account = a.address
                                   AND coalesce(x.rule, '') <> 'mailhub-etiquetas' AND x.status = 'error'
                                   AND NOT mail.action_gone(x.last_error)))
           ) ORDER BY a.id), '[]'::jsonb)
      INTO v_cuentas
      FROM mail.accounts a;

    SELECT jsonb_build_object(
        'intereses', (
            SELECT jsonb_build_object(
                'version', mail.interest_version(),
                'pendientes', (SELECT count(*) FROM mail.emails e
                                WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results r
                                                   WHERE r.email_id = e.id)),
                'en_curso', count(*) FILTER (WHERE r.status = 'en_curso'),
                'con_error', count(*) FILTER (WHERE r.status = 'error'),
                'clasificados', count(*) FILTER (WHERE r.status = 'clasificado'),
                'hechos_1h', count(*) FILTER (WHERE r.status <> 'en_curso' AND r.updated_at > now() - interval '1 hour'),
                'seg_por_correo', round(avg(r.duration_ms) FILTER (WHERE r.status IN ('clasificado', 'error')
                                        AND r.updated_at > now() - interval '1 hour') / 1000.0, 1))
              FROM mail.interest_results r),
        'taxonomia', (
            SELECT jsonb_build_object(
                'version', mail.taxonomy_version(),
                'pendientes', (SELECT count(*) FROM mail.emails e
                                WHERE e.ingested_at >= now() - interval '6 hours' AND mail.taxonomy_labels(e) IS NULL),
                'en_curso', count(*) FILTER (WHERE r.status = 'en_curso'),
                'con_error', count(*) FILTER (WHERE r.status = 'error'),
                'clasificados', count(*) FILTER (WHERE r.status = 'clasificado'),
                'hechos_1h', count(*) FILTER (WHERE r.status IN ('clasificado', 'error') AND r.updated_at > now() - interval '1 hour'),
                'seg_por_correo', round(avg(r.duration_ms) FILTER (WHERE r.status IN ('clasificado', 'error')
                                        AND r.updated_at > now() - interval '1 hour') / 1000.0, 1))
              FROM mail.taxonomy_results r))
      INTO v_ia;

    SELECT jsonb_build_object(
        'adjuntos', coalesce((SELECT jsonb_object_agg(t.status, t.n)
                                FROM (SELECT a.status, count(*) AS n FROM mail.attachments a GROUP BY a.status) t), '{}'::jsonb),
        'embeddings_pendientes', (SELECT count(*) FROM mail.embedding_pending('qwen3-embedding:0.6b')),
        'ultimo_fin', (SELECT b.last_finished FROM mail.batch_runs b WHERE b.name = 'orquestador_lotes'),
        'ultimo_duracion_s', (SELECT b.last_stats->>'duracion_s' FROM mail.batch_runs b WHERE b.name = 'orquestador_lotes'))
      INTO v_lote;

    SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.cuando DESC), '[]'::jsonb)
      INTO v_errores
      FROM (
        (SELECT x.updated_at AS cuando, 'accion ' || x.action AS origen, c.id AS cuenta_id, x.rule AS regla,
                x.attempts AS intentos, panel.redactar(x.last_error) AS error
           FROM mail.actions x LEFT JOIN mail.accounts c ON c.provider = x.provider AND c.address = x.account
          WHERE x.status = 'error' AND NOT mail.action_gone(x.last_error)
          ORDER BY x.updated_at DESC LIMIT 8)
        UNION ALL
        (SELECT coalesce(h.last_error_at, h.updated_at), 'historico', c.id, NULL, h.errors_in_row,
                panel.redactar(regexp_replace(h.last_error, '^\d{4}-\d{2}-\d{2} \d{2}:\d{2} ', ''))
           FROM mail.history_import h LEFT JOIN mail.accounts c ON c.provider = h.provider AND c.address = h.account
          WHERE h.last_error IS NOT NULL AND h.errors_in_row > 0)
        UNION ALL
        (SELECT r.updated_at, 'ia taxonomia', NULL, NULL, r.attempts, panel.redactar(r.last_error)
           FROM mail.taxonomy_results r WHERE r.status = 'error' ORDER BY r.updated_at DESC LIMIT 3)
        UNION ALL
        (SELECT r.updated_at, 'ia intereses', NULL, NULL, r.attempts, panel.redactar(r.last_error)
           FROM mail.interest_results r WHERE r.status = 'error' ORDER BY r.updated_at DESC LIMIT 3)
        UNION ALL
        (SELECT x.updated_at, 'adjunto', NULL, NULL, x.attempts, panel.redactar(x.last_error)
           FROM mail.attachments x WHERE x.status = 'error' ORDER BY x.updated_at DESC LIMIT 3)
      ) t;

    RETURN jsonb_build_object(
        'generado', now(),
        'reglas', jsonb_build_object(
            'modo', mail.rules_mode(),
            'ajuste', (SELECT s.value FROM mail.settings s WHERE s.key = 'rules_mode'),
            'simulacro_hasta', (SELECT s.value FROM mail.settings s WHERE s.key = 'rules_simulation_until')),
        'cuentas', v_cuentas,
        'ia', v_ia,
        'lote13', v_lote,
        'n8n', panel.n8n_estado(),
        'errores', v_errores,
        'auditoria', coalesce((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.creado DESC)
                                 FROM (SELECT u.creado, u.accion, u.cuenta_id, u.antes, u.despues, u.cambio
                                         FROM panel.auditoria u ORDER BY u.creado DESC LIMIT 15) t), '[]'::jsonb));
END;
$$;

-- La de 049 y además: acciones de Outlook bloqueadas (7 días) o no permitidas hechas, y errores del inventario.
CREATE OR REPLACE FUNCTION obs.invariantes()
RETURNS TABLE (area text, nombre text, severidad text, valor bigint, umbral text, estado text, tendencia boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
    RETURN QUERY
    WITH cfg AS (
        SELECT coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false) AS reenvios_on,
               'qwen3-embedding:0.6b'::text AS modelo
    ), cuenta AS (
        SELECT a.id, a.provider, a.address, a.kind, a.enabled FROM mail.accounts a
    ), activa AS (
        SELECT * FROM cuenta WHERE enabled
    ), r (orden, area, nombre, valor, aviso, fallo, tendencia) AS (
        SELECT 10, 'reservas', 'acciones_reserva_doble', count(*), NULL::bigint, 1::bigint, 0
          FROM (SELECT 1 FROM mail.actions a
                 WHERE a.status = 'running' AND a.email_id IS NOT NULL AND a.updated_at > now() - interval '15 minutes'
                 GROUP BY a.account, a.email_id, a.action, a.rule HAVING count(*) > 1) t
        UNION ALL
        SELECT 11, 'reservas', 'ia_reserva_doble_16_y_17', count(*), NULL, 1, 0
          FROM mail.interest_results i
          JOIN mail.taxonomy_results t ON t.email_id = i.email_id
         WHERE i.status = 'en_curso' AND t.status = 'en_curso'
           AND i.updated_at > now() - interval '15 minutes' AND t.updated_at > now() - interval '15 minutes'
        UNION ALL
        SELECT 12, 'reservas', 'ia_reserva_doble_mismo_tramo', count(*), NULL, 1, 0
          FROM (SELECT 1 FROM mail.interest_results x WHERE x.status = 'en_curso' AND x.updated_at > now() - interval '15 minutes'
                 GROUP BY x.email_id HAVING count(*) > 1
                UNION ALL
                SELECT 1 FROM mail.taxonomy_results x WHERE x.status = 'en_curso' AND x.updated_at > now() - interval '15 minutes'
                 GROUP BY x.email_id HAVING count(*) > 1
                UNION ALL
                SELECT 1 FROM mail.study_extractions x WHERE x.status = 'en_curso' AND x.updated_at > now() - interval '15 minutes'
                 GROUP BY x.email_id HAVING count(*) > 1) t
        UNION ALL
        SELECT 13, 'reservas', 'leases_16_y_17_a_la_vez', count(*), NULL, 2, 0
          FROM mail.batch_runs b WHERE b.name IN ('interesantes', 'taxonomia') AND b.lease_until > now()
        UNION ALL
        SELECT 14, 'reservas', 'lease_vigente_excesivo', count(*), NULL, 1, 0
          FROM mail.batch_runs b WHERE b.lease_until > now() + interval '241 minutes'
        UNION ALL
        SELECT 20, 'caducadas', 'lotes_sin_terminar', count(*), 1, NULL, 0
          FROM mail.batch_runs b
         WHERE b.lease_until < now() AND b.last_started IS NOT NULL
           AND (b.last_finished IS NULL OR b.last_finished < b.last_started)
        UNION ALL
        SELECT 21, 'caducadas', 'acciones_running_15min', count(*), NULL, 1, 0
          FROM mail.actions a WHERE a.status = 'running' AND a.updated_at < now() - interval '15 minutes'
        UNION ALL
        SELECT 22, 'caducadas', 'adjuntos_reserva_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - x.updated_at)) / 60), 0))::bigint,
               31, 120, 0
          FROM mail.attachments x WHERE x.status IN ('scanning', 'extracting')
        UNION ALL
        SELECT 23, 'caducadas', 'ia_reserva_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - x.u)) / 60), 0))::bigint, 30, 120, 0
          FROM (SELECT updated_at AS u FROM mail.interest_results WHERE status = 'en_curso'
                UNION ALL SELECT updated_at FROM mail.taxonomy_results WHERE status = 'en_curso'
                UNION ALL SELECT updated_at FROM mail.study_extractions WHERE status = 'en_curso') x
        UNION ALL
        SELECT 24, 'caducadas', 'historico_pedido_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - i.requested_at)) / 60), 0))::bigint,
               30, 120, 0
          FROM mail.history_import_ids i WHERE i.state = 'pedido'
        UNION ALL
        SELECT 30, 'acciones', 'reenvios_hechos', count(*), 1, CASE WHEN (SELECT reenvios_on FROM cfg) THEN NULL ELSE 1 END, 0
          FROM mail.actions a WHERE a.action = 'forward' AND a.status = 'done'
        UNION ALL
        SELECT 31, 'acciones', 'reenvios_sin_veredicto_limpio', count(*), NULL, 1, 0
          FROM mail.actions a
         WHERE a.action = 'forward' AND a.status IN ('running', 'done')
           AND (mail.attachments_incomplete(a.email_id)
                OR EXISTS (SELECT 1 FROM mail.attachments x
                            WHERE x.email_id = a.email_id AND NOT mail.attachment_forwardable(x.status, x.av_scanned_at)))
        UNION ALL
        SELECT 32, 'acciones', 'reenvios_m365', count(*), NULL, 1, 0
          FROM mail.actions a JOIN cuenta c ON c.provider = a.provider AND c.address = a.account AND c.kind = 'm365'
         WHERE a.action = 'forward' AND a.status IN ('pending', 'running', 'done')
        UNION ALL
        SELECT 33, 'acciones', 'acciones_pendientes_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - a.created_at)) / 60), 0))::bigint,
               30, 360, 0
          FROM mail.actions a JOIN activa c ON c.provider = a.provider AND c.address = a.account
         WHERE a.status = 'pending'
        UNION ALL
        SELECT 34, 'acciones', 'acciones_error_reintentables_30min', count(*), 1, NULL, 0
          FROM mail.actions a JOIN activa c ON c.provider = a.provider AND c.address = a.account
         WHERE a.status = 'error' AND a.attempts < 3 AND a.updated_at < now() - interval '30 minutes'
        UNION ALL
        SELECT 35, 'acciones', 'borrados_gmail_con_acciones_vivas', count(*), NULL, 1, 0
          FROM mail.actions a JOIN mail.gmail_deleted d ON d.email_id = a.email_id
         WHERE d.detected_at < now() - interval '10 minutes'
           AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3))
        UNION ALL
        SELECT 36, 'acciones', 'acciones_reintentos_altos', count(*), 1, NULL, 0
          FROM mail.actions a JOIN activa c ON c.provider = a.provider AND c.address = a.account
         WHERE a.status = 'error' AND a.attempts BETWEEN 6 AND 98 AND mail.accion_reintentable(a.rule, a.action)
           AND mail.error_transitorio(a.last_error)
        UNION ALL
        SELECT 37, 'acciones', 'acciones_no_repetibles_en_error', count(*), 1, NULL, 0
          FROM mail.actions a
         WHERE a.status = 'error' AND a.attempts BETWEEN 3 AND 98 AND a.action IN ('forward', 'draft_reply', 'draft_new', 'create_filter')
           AND mail.error_transitorio(a.last_error)
        UNION ALL
        SELECT 38, 'acciones', 'outlook_acciones_bloqueadas_7d', count(*), NULL, 1, 0
          FROM mail.actions a
         WHERE a.provider = 'outlook' AND a.status = 'error' AND coalesce(a.last_error, '') LIKE 'bloqueado%'
           AND a.updated_at > now() - interval '7 days'
        UNION ALL
        SELECT 39, 'acciones', 'outlook_acciones_no_permitidas_hechas', count(*), NULL, 1, 0
          FROM mail.actions a
         WHERE a.provider = 'outlook' AND a.status IN ('running', 'done')
           AND a.action NOT IN ('sync_labels', 'create_label', 'patch_label', 'add_labels', 'check_marca', 'mark_read')
        UNION ALL
        SELECT 40, 'topes', 'etiquetas_24h #' || c.id, count(a.id), mail.gmail_labels_daily_cap(c.address)::bigint,
               mail.gmail_labels_daily_cap(c.address)::bigint + 1, 0
          FROM activa c
          LEFT JOIN mail.actions a ON a.provider = c.provider AND a.account = c.address AND a.source = 'rule'
               AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action)
               AND NOT mail.action_gone(a.last_error)
         WHERE c.provider IN ('gmail', 'outlook') GROUP BY c.id, c.address
        UNION ALL
        SELECT 41, 'topes', 'freno_24h #' || c.id, mail.rule_actions_24h(c.provider, c.address)::bigint, 270, 301, 0
          FROM activa c
        UNION ALL
        SELECT 50, 'antivirus', 'antivirus_caido_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - s.down_since)) / 60), 0))::bigint, 1, 60, 0
          FROM mail.av_service s
        UNION ALL
        SELECT 51, 'antivirus', 'adjuntos_limpios_sin_antivirus', count(*), NULL, 1, 0
          FROM mail.attachments x WHERE x.status IN ('clean', 'extracting', 'extracted') AND x.av_scanned_at IS NULL
        UNION ALL
        SELECT 52, 'antivirus', 'adjuntos_pendientes_min', greatest(0, coalesce(floor(max(extract(epoch FROM now() - x.created_at)) / 60), 0))::bigint,
               31, 240, 0
          FROM mail.attachments x WHERE x.status = 'pending'
        UNION ALL
        SELECT 53, 'antivirus', 'adjuntos_en_error', count(*), 1, NULL, 0
          FROM mail.attachments x WHERE x.status = 'error'
        UNION ALL
        SELECT 54, 'antivirus', 'correos_adjuntos_sin_registrar_30min', count(*), 1, NULL, 0
          FROM mail.emails e
         WHERE e.has_attachments AND e.ingested_at < now() - interval '30 minutes' AND mail.attachments_incomplete(e.id)
        UNION ALL
        SELECT 55, 'antivirus', 'trozos_de_adjuntos_no_extraidos', count(*), NULL, 1, 0
          FROM mail.chunks k JOIN mail.attachments x ON x.id = k.attachment_id
         WHERE k.source = 'attachment' AND x.status <> 'extracted'
        UNION ALL
        SELECT 56, 'antivirus', 'adjuntos_error_reintentos_agotados', count(*), 1, NULL, 0
          FROM mail.attachments x LEFT JOIN mail.attachment_retries r ON r.attachment_id = x.id
         WHERE x.status = 'error' AND mail.adjunto_error_reintentable(x.status_reason)
           AND (coalesce(r.requeues, 0) >= 5 OR x.storage_path IS NULL)
        UNION ALL
        SELECT 60, 'datos', 'correos_duplicados', count(*), NULL, 1, 0
          FROM (SELECT 1 FROM mail.emails e GROUP BY e.provider, e.account, e.message_id HAVING count(*) > 1) t
        UNION ALL
        SELECT 61, 'datos', 'extracciones_huerfanas', count(*), NULL, 1, 0
          FROM mail.extractions x WHERE NOT EXISTS (SELECT 1 FROM mail.emails e WHERE e.id = x.email_id)
        UNION ALL
        SELECT 62, 'datos', 'adjuntos_extraidos_sin_metodo', count(*), 1, NULL, 0
          FROM mail.attachments x WHERE x.status = 'extracted' AND x.extraction_method IS NULL
        UNION ALL
        SELECT 63, 'datos', 'trozos_huerfanos', count(*), NULL, 1, 0
          FROM mail.chunks k
         WHERE NOT EXISTS (SELECT 1 FROM mail.emails e WHERE e.id = k.email_id)
            OR (k.source = 'attachment' AND (k.attachment_id IS NULL
                                             OR NOT EXISTS (SELECT 1 FROM mail.attachments x WHERE x.id = k.attachment_id)))
            OR (k.source <> 'attachment' AND k.attachment_id IS NOT NULL)
        UNION ALL
        SELECT 64, 'datos', 'trozos_sin_vector', count(*), 1, NULL, 0
          FROM mail.chunks k WHERE k.embedding IS NULL
        UNION ALL
        SELECT 65, 'datos', 'correos_sin_trozos_6h', count(*), 1, NULL, 0
          FROM mail.embedding_pending((SELECT modelo FROM cfg)) p JOIN mail.emails e ON e.id = p.email_id
         WHERE p.source = 'body' AND e.ingested_at < now() - interval '6 hours'
        UNION ALL
        SELECT 66, 'datos', 'embeddings_pendientes', count(*), NULL, NULL, 1
          FROM mail.embedding_pending((SELECT modelo FROM cfg))
        UNION ALL
        SELECT 70, 'historico', 'historico_errores_seguidos #' || coalesce(c.id::text, '?'), h.errors_in_row::bigint, 3, 10, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 71, 'historico', 'historico_reintento_lejano_min #' || coalesce(c.id::text, '?'),
               greatest(0, ceil(extract(epoch FROM coalesce(h.retry_after, now()) - now()) / 60))::bigint, 30, 61, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 72, 'historico', 'historico_omitidos #' || coalesce(c.id::text, '?'),
               (SELECT count(*) FROM mail.history_import_ids i
                 WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'omitido'), 1, NULL, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 73, 'historico', 'historico_parado_min #' || coalesce(c.id::text, '?'),
               CASE WHEN h.state = 'terminado' THEN 0
                    ELSE greatest(0, floor(extract(epoch FROM now() - coalesce(h.last_step_at, h.updated_at)) / 60)) END::bigint, 10, 60, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 74, 'historico', 'historico_terminado_con_pendientes #' || coalesce(c.id::text, '?'),
               CASE WHEN h.state <> 'terminado' THEN 0
                    ELSE (SELECT count(*) FROM mail.history_import_ids i
                           WHERE i.provider = h.provider AND i.account = h.account AND i.state IN ('pendiente', 'pedido')) END,
               1, NULL, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 75, 'historico', 'historico_pendientes #' || coalesce(c.id::text, '?'),
               (SELECT count(*) FROM mail.history_import_ids i
                 WHERE i.provider = h.provider AND i.account = h.account AND i.state = 'pendiente'), NULL, NULL, 1
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 76, 'historico', 'historico_ids_muchos_intentos #' || coalesce(c.id::text, '?'),
               (SELECT count(*) FROM mail.history_import_ids i
                 WHERE i.provider = h.provider AND i.account = h.account AND i.state IN ('pendiente', 'pedido') AND i.tries >= 6),
               1, NULL, 0
          FROM mail.history_import h LEFT JOIN cuenta c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 77, 'historico', 'historico_reconciliacion_h #' || c.id,
               CASE WHEN h.state <> 'terminado' THEN 0
                    ELSE greatest(0, floor(extract(epoch FROM now() - coalesce(h.reconciled_at, h.finished_at, h.started_at)) / 3600)) END::bigint,
               13, NULL, 0
          FROM mail.history_import h JOIN activa c ON c.provider = h.provider AND c.address = h.account
        UNION ALL
        SELECT 78, 'historico', 'carpetas_outlook_errores_seguidos #' || c.id, s.errors_in_row::bigint, 3, NULL, 0
          FROM mail.mail_folder_scans s JOIN activa c ON c.provider = s.provider AND c.address = s.account
        UNION ALL
        SELECT 80, 'etiquetas', 'reglas_no_activas', (mail.rules_mode() <> 'activo')::int::bigint, 1, NULL, 0
        UNION ALL
        SELECT 81, 'etiquetas', 'etiquetas_por_encolar #' || c.id, (SELECT count(*) FROM mail.label_plan(c.provider, c.address) p WHERE cardinality(p.agregar) > 0), NULL, NULL, 1
          FROM activa c WHERE c.provider IN ('gmail', 'outlook')
        UNION ALL
        SELECT 82, 'etiquetas', 'etiquetas_fallidas_sin_aplicar_25h', count(DISTINCT a.email_id), 1, NULL, 0
          FROM mail.actions a
         WHERE a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.status = 'error' AND a.attempts BETWEEN 3 AND 98
           AND a.updated_at < now() - interval '25 hours'
           AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = a.email_id)
           AND NOT EXISTS (SELECT 1 FROM mail.actions b
                            WHERE b.email_id = a.email_id AND b.action = 'add_labels' AND b.rule = 'mailhub-etiquetas'
                              AND b.id > a.id AND b.status IN ('pending', 'running'))
           AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(a.payload->'labelNames', '[]'::jsonb)) n
                        WHERE n IN (SELECT m.name FROM mail.gmail_managed_labels m)
                          AND NOT EXISTS (SELECT 1 FROM mail.gmail_label_applied ap WHERE ap.email_id = a.email_id AND ap.name = n))
        UNION ALL
        SELECT 96, 'copias', 'copia_ultima_buena_h',
               greatest(0, coalesce((SELECT floor(extract(epoch FROM now() - max(k.hecha_en)) / 3600)::bigint
                           FROM obs.copias k WHERE k.ok), 99999)), 26, 50, 0
        UNION ALL
        SELECT 97, 'copias', 'copia_ultima_fallida',
               coalesce((SELECT (NOT k.ok)::int::bigint FROM obs.copias k ORDER BY k.hecha_en DESC, k.id DESC LIMIT 1), 0), NULL, 1, 0
    )
    SELECT r.area::text, r.nombre::text, CASE WHEN r.fallo IS NOT NULL THEN 'alta' ELSE 'media' END, r.valor::bigint,
           coalesce(nullif(concat_ws(';', 'aviso>=' || r.aviso, 'fallo>=' || r.fallo), ''), 'tendencia'),
           CASE WHEN r.fallo IS NOT NULL AND r.valor >= r.fallo THEN 'FALLO'
                WHEN r.aviso IS NOT NULL AND r.valor >= r.aviso THEN 'AVISO' ELSE 'OK' END,
           r.tendencia = 1
      FROM r ORDER BY r.orden, r.nombre;

    IF to_regclass('public.execution_entity') IS NULL OR to_regclass('public.workflow_entity') IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH prog AS (
        SELECT w.id AS wf,
               min(CASE i ->> 'field'
                       WHEN 'seconds' THEN 1
                       WHEN 'minutes' THEN greatest(coalesce((i ->> 'minutesInterval')::int, 1), 1)
                       WHEN 'hours' THEN 60 * greatest(coalesce((i ->> 'hoursInterval')::int, 1), 1)
                       WHEN 'days' THEN 1440 * greatest(coalesce((i ->> 'daysInterval')::int, 1), 1)
                       WHEN 'weeks' THEN 10080 * greatest(coalesce((i ->> 'weeksInterval')::int, 1), 1)
                       ELSE 1440 END) AS periodo
          FROM public.workflow_entity w,
               jsonb_array_elements(w.nodes::jsonb) n,
               jsonb_array_elements(coalesce(n -> 'parameters' -> 'rule' -> 'interval', '[]'::jsonb)) i
         WHERE w.active AND n ->> 'type' = 'n8n-nodes-base.scheduleTrigger' AND NOT coalesce((n ->> 'disabled')::boolean, false)
         GROUP BY w.id
    ), lease (nombre, periodo, aviso) AS (
        VALUES ('orquestador_lotes', 15, 50), ('interesantes', 3, 45), ('taxonomia', 2, 45)
    ), r (orden, area, nombre, valor, aviso, fallo, tendencia) AS (
        SELECT 90, 'n8n', 'n8n_en_curso_max_min',
               greatest(0, coalesce(floor(max(extract(epoch FROM now() - e."startedAt")) / 60), 0))::bigint, 15::bigint, 30::bigint, 0
          FROM public.execution_entity e
         WHERE e."deletedAt" IS NULL AND e.status IN ('new', 'running') AND e."stoppedAt" IS NULL AND e."startedAt" IS NOT NULL
        UNION ALL
        SELECT 91, 'n8n', 'n8n_errores_1h', count(*), 1, 10, 0
          FROM public.execution_entity e
         WHERE e."deletedAt" IS NULL AND e.status IN ('error', 'crashed') AND e."startedAt" > now() - interval '1 hour'
        UNION ALL
        SELECT 92, 'n8n', 'n8n_ultima_ejecucion_min ' || p.wf,
               coalesce((SELECT greatest(0, floor(extract(epoch FROM now() - max(e."startedAt")) / 60))::bigint
                           FROM public.execution_entity e
                          WHERE e."workflowId" = p.wf AND e.mode = 'trigger' AND e."deletedAt" IS NULL), 99999),
               3 * p.periodo + 5, 10 * p.periodo + 30, 0
          FROM prog p
        UNION ALL
        SELECT 93, 'n8n', 'lease_latido_min ' || l.nombre,
               coalesce(greatest(0, floor(extract(epoch FROM now() - b.last_started) / 60))::bigint, 99999), l.aviso, 240, 0
          FROM lease l LEFT JOIN mail.batch_runs b ON b.name = l.nombre
         WHERE EXISTS (SELECT 1 FROM public.workflow_entity w
                        WHERE w.active AND strpos(w.nodes::text, '''' || l.nombre || '''') > 0)
        UNION ALL
        SELECT 94, 'n8n', 'registro_errores_fallido_24h', count(*), 1, NULL, 0
          FROM public.execution_entity e
         WHERE e."deletedAt" IS NULL AND e."workflowId" = 'mhRegistroErr018' AND e.status IN ('error', 'crashed')
           AND e."startedAt" > now() - interval '24 hours'
    )
    SELECT r.area::text, r.nombre::text, CASE WHEN r.fallo IS NOT NULL THEN 'alta' ELSE 'media' END, r.valor::bigint,
           coalesce(nullif(concat_ws(';', 'aviso>=' || r.aviso, 'fallo>=' || r.fallo), ''), 'tendencia'),
           CASE WHEN r.fallo IS NOT NULL AND r.valor >= r.fallo THEN 'FALLO'
                WHEN r.aviso IS NOT NULL AND r.valor >= r.aviso THEN 'AVISO' ELSE 'OK' END,
           r.tendencia = 1
      FROM r ORDER BY r.orden, r.nombre;
END;
$$;

-- Lo que ya estuviera en cola de Outlook pasa ahora por la lista blanca (y por la de correos marcados).
UPDATE mail.actions SET updated_at = updated_at
 WHERE provider = 'outlook' AND (status IN ('pending', 'running') OR (status = 'error' AND attempts < 99));
