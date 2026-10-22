-- 052: índice remitente→carpeta de Outlook (#902, fase 2; decisión del usuario del 22-oct, 15:56: «NO quiero que de
-- esos correos guardes copia del correo, sino del REMITENTE y su UBICACIÓN»). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada. Gmail no cambia.
--
--   * mail.outlook_sender_folders: por cuenta, remitente (en minúsculas), dominio y carpeta, solo agregados: número de
--     correos y primera y última fecha. Nunca ids de mensaje, asuntos, cuerpos ni adjuntos. Lo llena el tramo
--     «Carpetas» del 00 de Outlook con GET de mailFolders/{id}/messages?$select=from,sender,parentFolderId,receivedDateTime
--     (nada más), página a página por @odata.nextLink, reanudable: completo cada 7 días y solo lo nuevo
--     (receivedDateTime) cada 20 h. Carpetas que se indexan (mail_folders.indexable): todas menos la Bandeja de entrada,
--     Borradores, Enviados, Elementos eliminados, Correo no deseado, Bandeja de salida, lo que cuelga de las cinco
--     últimas y las ocultas (las subcarpetas de la Bandeja de entrada sí). Ajuste mail.accounts.outlook_indice_remitentes
--     (activado). Sigue siendo solo lectura sobre el buzón.
--   * Señal determinista para la Bandeja de entrada: un correo de un remitente que el usuario suele guardar en la carpeta
--     X (≥ 3 correos y ≥ 60 % en X; si no, su dominio, ≥ 5 y ≥ 60 %, nunca webmail ni el dominio de la cuenta) guarda
--     X como carpeta sugerida (mail.outlook_email_suggestions) y, si X tiene categoría en
--     mail.outlook_folder_categories (propuesta automática por el nombre de la carpeta, editable con
--     scripts\outlook-carpetas.ps1), recibe esa categoría de la taxonomía 01–10 (en lugar de «Sin clasificar»). Nunca
--     mueve el correo.
--   * Propuestas de reglas de Outlook (mail.outlook_reglas_propuestas, scripts\proponer-reglas-outlook.ps1, informe local
--     fuera de git) y solicitudes aprobadas por el usuario (mail.outlook_rule_requests). Crear reglas de bandeja
--     (messageRules) queda fuera del pipeline y de la lista blanca de 04: aquí solo se anotan.
--   * panel.estado: el índice de cada cuenta outlook, solo con números.

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '051-outlook-carpetas-intocables') THEN
        RAISE EXCEPTION '052 necesita la 051-outlook-carpetas-intocables aplicada antes';
    END IF;
END $$;

ALTER TABLE mail.accounts ADD COLUMN IF NOT EXISTS outlook_indice_remitentes boolean NOT NULL DEFAULT true;

ALTER TABLE mail.mail_folders ADD COLUMN IF NOT EXISTS indexable boolean NOT NULL DEFAULT false;
ALTER TABLE mail.mail_folders ADD COLUMN IF NOT EXISTS indexed_until timestamptz;
ALTER TABLE mail.mail_folders ADD COLUMN IF NOT EXISTS indexed_at timestamptz;
ALTER TABLE mail.mail_folders ADD COLUMN IF NOT EXISTS full_indexed_at timestamptz;
ALTER TABLE mail.mail_folders ADD COLUMN IF NOT EXISTS pending_max timestamptz;
ALTER TABLE mail.mail_folder_queue ADD COLUMN IF NOT EXISTS modo text CHECK (modo IS NULL OR modo IN ('total', 'nuevos'));

CREATE TABLE IF NOT EXISTS mail.outlook_sender_folders (
    provider   text NOT NULL DEFAULT 'outlook' CHECK (provider = 'outlook'),
    account    text NOT NULL,
    sender     text NOT NULL CHECK (sender = lower(sender) AND length(sender) <= 320 AND sender ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
    domain     text NOT NULL CHECK (domain = lower(domain) AND length(domain) <= 255),
    folder_id  text NOT NULL,
    n          int NOT NULL CHECK (n >= 0),
    first_at   timestamptz,
    last_at    timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account, sender, folder_id),
    FOREIGN KEY (provider, account, folder_id) REFERENCES mail.mail_folders (provider, account, folder_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS outlook_sender_folders_domain_idx ON mail.outlook_sender_folders (provider, account, domain);

-- Carpeta → categoría de la taxonomía. origen auto: propuesta por el nombre de la carpeta; usuario: la puso o la
-- confirmó el usuario (scripts\outlook-carpetas.ps1 -Carpeta ... -Categoria ...). Solo las activas se aplican.
CREATE TABLE IF NOT EXISTS mail.outlook_folder_categories (
    provider   text NOT NULL DEFAULT 'outlook' CHECK (provider = 'outlook'),
    account    text NOT NULL,
    folder_id  text NOT NULL,
    label      text NOT NULL REFERENCES mail.gmail_managed_labels (name) ON DELETE CASCADE
               CHECK (label !~ '^01 ACCIÓN/(Urgente|Hoy|Esta semana)$' AND label <> '10 ARCHIVO Y CONTROL/Candidato a papelera'),
    origen     text NOT NULL CHECK (origen IN ('auto', 'usuario')),
    activa     boolean NOT NULL DEFAULT true,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account, folder_id),
    FOREIGN KEY (provider, account, folder_id) REFERENCES mail.mail_folders (provider, account, folder_id) ON DELETE CASCADE
);

-- La carpeta sugerida de cada correo de la Bandeja de entrada (folder_id NULL: mirado, sin sugerencia). Nunca se mueve.
CREATE TABLE IF NOT EXISTS mail.outlook_email_suggestions (
    email_id    bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    folder_id   text,
    via         text CHECK (via IN ('remitente', 'dominio')),
    n           int,
    total       int,
    computed_at timestamptz NOT NULL DEFAULT now()
);

-- Propuestas de reglas de la última vez que se generaron (scripts\proponer-reglas-outlook.ps1) y las que el usuario
-- aprobó con -Aplicar. Ninguna se crea en Outlook desde mailhub en esta versión.
CREATE TABLE IF NOT EXISTS mail.outlook_rule_proposals (
    id         serial PRIMARY KEY,
    account    text NOT NULL,
    tipo       text NOT NULL CHECK (tipo IN ('remitente', 'dominio')),
    valor      text NOT NULL CHECK (length(valor) <= 320),
    folder_id  text NOT NULL,
    n          int NOT NULL,
    total      int NOT NULL,
    conflicto  boolean NOT NULL,
    label      text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mail.outlook_rule_requests (
    id          serial PRIMARY KEY,
    account     text NOT NULL,
    tipo        text NOT NULL CHECK (tipo IN ('remitente', 'dominio')),
    valor       text NOT NULL CHECK (length(valor) <= 320),
    folder_id   text NOT NULL,
    label       text,
    mover       boolean NOT NULL DEFAULT false,
    estado      text NOT NULL DEFAULT 'aprobada' CHECK (estado IN ('aprobada', 'hecha', 'error', 'cancelada')),
    aprobada_en timestamptz NOT NULL DEFAULT now(),
    resultado   text CHECK (length(resultado) <= 300)
);

-- La de 051 y además qué carpetas se indexan: ni ocultas, ni la Bandeja de entrada, Borradores, Enviados, Eliminados,
-- No deseado ni Salida, ni lo que cuelga de estas cinco últimas.
CREATE OR REPLACE FUNCTION mail.outlook_carpetas_rutas(p_account text, p_desde timestamptz) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    DELETE FROM mail.mail_folders f WHERE f.provider = 'outlook' AND f.account = p_account AND f.seen_at < p_desde;
    WITH RECURSIVE f AS (
        SELECT folder_id, parent_id, name, well_known, hidden FROM mail.mail_folders WHERE provider = 'outlook' AND account = p_account
    ), r AS (
        SELECT f.folder_id, f.name::text AS path, 0 AS depth,
               f.hidden OR coalesce(f.well_known IN ('drafts', 'sentitems', 'deleteditems', 'junkemail', 'outbox'), false) AS fuera
          FROM f WHERE f.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM f p WHERE p.folder_id = f.parent_id)
        UNION ALL
        SELECT c.folder_id, r.path || '/' || c.name, r.depth + 1,
               r.fuera OR c.hidden OR coalesce(c.well_known IN ('drafts', 'sentitems', 'deleteditems', 'junkemail', 'outbox'), false)
          FROM f c JOIN r ON c.parent_id = r.folder_id
         WHERE r.depth < 30
    )
    UPDATE mail.mail_folders m
       SET path = left(r.path, 2000), depth = r.depth,
           indexable = NOT r.fuera AND m.well_known IS DISTINCT FROM 'inbox', updated_at = now()
      FROM r WHERE m.provider = 'outlook' AND m.account = p_account AND m.folder_id = r.folder_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- Propuesta automática carpeta → categoría por el nombre de la carpeta (sin tildes, en minúsculas). Solo crea filas
-- nuevas: lo que el usuario puso o desactivó se respeta.
CREATE OR REPLACE FUNCTION mail.outlook_proponer_categorias(p_account text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    WITH reglas (orden, patron, label) AS (VALUES
        (1, 'factura|recibo', '06 COMPRAS Y SERVICIOS/Facturas'),
        (2, 'impuesto|dian|renta|tribut', '05 FINANZAS/Impuestos'),
        (3, 'seguro|poliza', '05 FINANZAS/Seguros'),
        (4, 'banco|bancari|extracto|tarjeta|davivienda|bancolombia|nequi|daviplata', '05 FINANZAS/Bancos'),
        (5, 'pago|transferencia|cobro', '05 FINANZAS/Pagos'),
        (6, 'pedido|envio|compra|amazon|mercado ?libre|tienda', '06 COMPRAS Y SERVICIOS/Pedidos y envíos'),
        (7, 'garantia', '06 COMPRAS Y SERVICIOS/Garantías'),
        (8, 'reserva', '06 COMPRAS Y SERVICIOS/Reservas'),
        (9, 'viaje|vuelo|hotel|evento', '04 PERSONAL/Eventos y viajes'),
        (10, 'familia', '04 PERSONAL/Familia'),
        (11, 'amig', '04 PERSONAL/Amigos'),
        (12, 'proyecto', '02 TRABAJO/Proyectos'),
        (13, 'cliente|proveedor', '02 TRABAJO/Clientes y proveedores'),
        (14, 'recursos humanos|rrhh|nomina', '02 TRABAJO/Recursos humanos'),
        (15, 'empleo|trabajo|oficina|empresa', '02 TRABAJO/Empleo actual'),
        (16, 'carrera|hoja de vida|cv|linkedin empleo', '02 TRABAJO/Carrera profesional'),
        (17, 'universidad|maestria|posgrado|doctorado|especializacion', '03 EDUCACIÓN/Universidad'),
        (18, 'colegio', '03 EDUCACIÓN/Colegio'),
        (19, 'certificaci', '03 EDUCACIÓN/Certificaciones'),
        (20, 'curso|capacitaci|formacion|estudio', '03 EDUCACIÓN/Cursos'),
        (21, 'segurida|contrasena|password', '07 CUENTAS Y SEGURIDAD/Alertas de seguridad'),
        (22, 'suscripci', '07 CUENTAS Y SEGURIDAD/Suscripciones digitales'),
        (23, 'boletin|newsletter', '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines'),
        (24, 'noticia', '08 INFORMACIÓN Y SUSCRIPCIONES/Noticias'),
        (25, 'redes|facebook|instagram|twitter|linkedin|tiktok', '08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales'),
        (26, 'promo|publicidad|oferta|marketing|descuento', '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'),
        (27, 'webinar', '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars'),
        (28, 'leer|lectura', '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente'),
        (29, 'tramite|gobierno|notaria|alcaldia|registradur', '09 TRÁMITES Y DOCUMENTOS/Entidades públicas'),
        (30, 'radicado|solicitud|peticion', '09 TRÁMITES Y DOCUMENTOS/Solicitudes y radicados'),
        (31, 'legal|contrato|documento|escritura', '09 TRÁMITES Y DOCUMENTOS/Documentos legales'),
        (32, 'notificaci|alerta|aviso', '10 ARCHIVO Y CONTROL/Notificaciones automáticas'),
        (33, 'completad|hecho|terminad', '10 ARCHIVO Y CONTROL/Completados'),
        (34, 'archivo|referencia|historico', '10 ARCHIVO Y CONTROL/Referencia futura')
    ), f AS (
        SELECT m.folder_id,
               lower(translate(m.name, 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) AS nombre,
               lower(translate(coalesce(m.path, m.name), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun')) AS ruta
          FROM mail.mail_folders m
         WHERE m.provider = 'outlook' AND m.account = p_account AND m.indexable
           AND NOT EXISTS (SELECT 1 FROM mail.outlook_folder_categories c
                            WHERE c.provider = 'outlook' AND c.account = p_account AND c.folder_id = m.folder_id)
    )
    INSERT INTO mail.outlook_folder_categories (provider, account, folder_id, label, origen)
    SELECT 'outlook', p_account, f.folder_id,
           coalesce((SELECT r.label FROM reglas r WHERE f.nombre ~ r.patron ORDER BY r.orden LIMIT 1),
                    (SELECT r.label FROM reglas r WHERE f.ruta ~ r.patron ORDER BY r.orden LIMIT 1)),
           'auto'
      FROM f
     WHERE coalesce((SELECT r.label FROM reglas r WHERE f.nombre ~ r.patron ORDER BY r.orden LIMIT 1),
                    (SELECT r.label FROM reglas r WHERE f.ruta ~ r.patron ORDER BY r.orden LIMIT 1)) IN
           (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia')
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- La carpeta donde el usuario suele guardar lo de ese remitente (o dominio): la dominante con al menos 3 correos y el
-- 60 % (dominio: 5 y 60 %, nunca webmail ni el dominio de la cuenta), entre las carpetas indexables.
CREATE OR REPLACE FUNCTION mail.outlook_carpeta_de(p_account text, p_from text)
RETURNS TABLE (folder_id text, via text, n int, total int)
LANGUAGE sql STABLE AS $$
    WITH s AS (
        SELECT x.folder_id, x.n, sum(x.n) OVER () AS total
          FROM mail.outlook_sender_folders x
          JOIN mail.mail_folders f ON f.provider = x.provider AND f.account = x.account AND f.folder_id = x.folder_id AND f.indexable
         WHERE x.provider = 'outlook' AND x.account = p_account AND x.sender = lower(btrim(p_from))
    ), d AS (
        SELECT y.folder_id, y.n, sum(y.n) OVER () AS total
          FROM (SELECT x.folder_id, sum(x.n)::int AS n
                  FROM mail.outlook_sender_folders x
                  JOIN mail.mail_folders f ON f.provider = x.provider AND f.account = x.account AND f.folder_id = x.folder_id AND f.indexable
                 WHERE x.provider = 'outlook' AND x.account = p_account
                   AND x.domain = split_part(lower(btrim(p_from)), '@', 2)
                   AND NOT mail.webmail_domain(x.domain) AND x.domain <> split_part(p_account, '@', 2)
                 GROUP BY x.folder_id) y
    )
    SELECT c.folder_id, c.via, c.n, c.total FROM (
        SELECT s.folder_id, 'remitente'::text AS via, s.n::int, s.total::int, 1 AS prio FROM s WHERE s.n >= 3 AND s.n >= 0.6 * s.total
        UNION ALL
        SELECT d.folder_id, 'dominio', d.n::int, d.total::int, 2 FROM d WHERE d.n >= 5 AND d.n >= 0.6 * d.total
    ) c
     ORDER BY c.prio, c.n DESC, c.folder_id
     LIMIT 1;
$$;

-- Carpeta sugerida de los correos de la Bandeja de entrada: los nuevos (sin fila) o, con p_todos, todos otra vez.
CREATE OR REPLACE FUNCTION mail.outlook_sugerir(p_account text, p_todos boolean DEFAULT false) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    IF p_todos THEN
        DELETE FROM mail.outlook_email_suggestions s USING mail.emails e
         WHERE e.id = s.email_id AND e.provider = 'outlook' AND e.account = p_account;
    END IF;
    INSERT INTO mail.outlook_email_suggestions (email_id, folder_id, via, n, total)
    SELECT e.id, c.folder_id, c.via, c.n, c.total
      FROM mail.emails e
      LEFT JOIN LATERAL mail.outlook_carpeta_de(e.account, e.from_addr) c ON true
     WHERE e.provider = 'outlook' AND e.account = p_account AND e.from_addr IS NOT NULL
       AND mail.outlook_en_bandeja(e.id, e.account)
       AND NOT EXISTS (SELECT 1 FROM mail.outlook_email_suggestions s WHERE s.email_id = e.id)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- Las categorías que quiere un correo de Outlook: las de la taxonomía y, si su carpeta sugerida tiene categoría
-- activa, también esa (en lugar de «Sin clasificar»).
CREATE OR REPLACE FUNCTION mail.outlook_categorias_quiere(p_email_id bigint, p_tax text[]) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_tax IS NULL OR sug.label IS NULL OR sug.label = ANY (p_tax) THEN p_tax
                ELSE array_remove(p_tax, '10 ARCHIVO Y CONTROL/Sin clasificar') || sug.label END
      FROM (SELECT (SELECT c.label
                      FROM mail.outlook_email_suggestions s
                      JOIN mail.emails e ON e.id = s.email_id
                      JOIN mail.outlook_folder_categories c
                        ON c.provider = 'outlook' AND c.account = e.account AND c.folder_id = s.folder_id AND c.activa
                     WHERE s.email_id = p_email_id) AS label) sug;
$$;

-- La de 051 con la categoría de la carpeta sugerida.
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
        SELECT e.id, e.received_at, mail.outlook_categorias_quiere(e.id, mail.taxonomy_labels(e)) AS quiere,
               coalesce((SELECT array_agg(g.name) FROM mail.gmail_label_applied g WHERE g.email_id = e.id), '{}') AS tiene
          FROM e
    )
    SELECT w.id, w.received_at,
           ARRAY(SELECT q FROM unnest(w.quiere) q WHERE q <> ALL (w.tiene) ORDER BY q),
           ARRAY(SELECT h FROM unnest(w.tiene) h WHERE h <> ALL (w.quiere) ORDER BY h)
      FROM w
     WHERE w.quiere IS NOT NULL AND NOT (w.quiere <@ w.tiene AND w.tiene <@ w.quiere);
$$;

-- La de 051: el inventario cada 6 h y, con outlook_indice_remitentes, el índice remitente→carpeta de las carpetas
-- indexables cuyo índice venció (completo cada 7 días, solo lo nuevo cada 20 h). Nunca pide ni copia ningún correo.
-- Al terminar, la propuesta de categorías por carpeta y las carpetas sugeridas; en cada paso, las de los correos nuevos.
CREATE OR REPLACE FUNCTION mail.outlook_carpetas_paso(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_acc    text := lower(btrim(coalesce(p->>'account', '')));
    v_base   text := 'https://graph.microsoft.com/v1.0/me/mailFolders';
    v_sel    text := '$select=id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden';
    v_msg    text := '/messages?$select=from,sender,parentFolderId,receivedDateTime&$top=500';
    v_indice boolean;
    v_s      mail.mail_folder_scans%ROWTYPE;
    v_urls   jsonb;
    v_n      int;
    f        record;
BEGIN
    SELECT a.outlook_indice_remitentes INTO v_indice
      FROM mail.accounts a WHERE a.provider = 'outlook' AND a.address = v_acc AND a.enabled;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('accion', 'esperar', 'motivo', 'sin_cuenta');
    END IF;
    PERFORM pg_advisory_xact_lock(779050, hashtext(v_acc));
    PERFORM mail.outlook_sugerir(v_acc, false);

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
            PERFORM mail.outlook_proponer_categorias(v_acc);
            v_n := 0;
            IF v_indice THEN
                FOR f IN SELECT m.folder_id, m.indexed_until,
                                (m.full_indexed_at IS NULL OR m.full_indexed_at < now() - interval '7 days' OR m.indexed_until IS NULL) AS total
                           FROM mail.mail_folders m
                          WHERE m.provider = 'outlook' AND m.account = v_acc AND m.indexable
                            AND (m.indexed_at IS NULL OR m.indexed_at < now() - interval '20 hours') LOOP
                    IF f.total THEN
                        DELETE FROM mail.outlook_sender_folders x
                         WHERE x.provider = 'outlook' AND x.account = v_acc AND x.folder_id = f.folder_id;
                    END IF;
                    UPDATE mail.mail_folders m SET pending_max = NULL
                     WHERE m.provider = 'outlook' AND m.account = v_acc AND m.folder_id = f.folder_id;
                    INSERT INTO mail.mail_folder_queue (provider, account, url, kind, ref, modo)
                    VALUES ('outlook', v_acc,
                            v_base || '/' || f.folder_id || v_msg
                              || CASE WHEN f.total THEN ''
                                      ELSE '&$filter=receivedDateTime%20gt%20' || to_char(f.indexed_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END,
                            'mensajes', f.folder_id, CASE WHEN f.total THEN 'total' ELSE 'nuevos' END)
                    ON CONFLICT DO NOTHING;
                    v_n := v_n + 1;
                END LOOP;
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
        PERFORM mail.outlook_sugerir(v_acc, true);
    END IF;
    RETURN jsonb_build_object('accion', 'esperar', 'motivo', 'al_dia');
END;
$$;

-- La de 051 y, para el índice, los agregados por remitente de cada página (r.remitentes: [{s, n, primero, ultimo}]):
-- nunca ids de mensaje ni nada del correo. Con la última página de una carpeta, su índice queda al día.
CREATE OR REPLACE FUNCTION mail.outlook_carpetas_guardar(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_acc    text := lower(btrim(coalesce(p->>'account', '')));
    v_base   text := 'https://graph.microsoft.com/v1.0/me/mailFolders';
    v_sel    text := '$select=id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden';
    v_fecha  text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,7})?Z$';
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
            v_next := r->>'next';
            IF NOT (v_next ~* '^https://graph\.microsoft\.com/v1\.0/[^?#]*mailFolders' AND length(v_next) <= 4000) THEN
                v_next := NULL;
            END IF;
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
            ELSIF v_q.kind = 'mensajes' AND EXISTS (SELECT 1 FROM mail.mail_folders m
                                                     WHERE m.provider = 'outlook' AND m.account = v_acc AND m.folder_id = v_q.ref) THEN
                INSERT INTO mail.outlook_sender_folders AS o (provider, account, sender, domain, folder_id, n, first_at, last_at)
                SELECT 'outlook', v_acc, lower(s->>'s'), split_part(lower(s->>'s'), '@', 2), v_q.ref, (s->>'n')::int,
                       CASE WHEN s->>'primero' ~ v_fecha THEN (s->>'primero')::timestamptz END,
                       CASE WHEN s->>'ultimo' ~ v_fecha THEN (s->>'ultimo')::timestamptz END
                  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'remitentes') = 'array' THEN r->'remitentes' ELSE '[]' END) s
                 WHERE s->>'s' ~ '^[^@[:space:]]{1,200}@[^@[:space:]]{1,119}$' AND s->>'n' ~ '^[1-9][0-9]{0,5}$'
                ON CONFLICT (provider, account, sender, folder_id) DO UPDATE
                   SET n = o.n + EXCLUDED.n, first_at = least(o.first_at, EXCLUDED.first_at),
                       last_at = greatest(o.last_at, EXCLUDED.last_at), updated_at = now();
                UPDATE mail.mail_folders m
                   SET pending_max = greatest(m.pending_max, (SELECT max((s->>'ultimo')::timestamptz)
                                                                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r->'remitentes') = 'array' THEN r->'remitentes' ELSE '[]' END) s
                                                               WHERE s->>'ultimo' ~ v_fecha))
                 WHERE m.provider = 'outlook' AND m.account = v_acc AND m.folder_id = v_q.ref;
                IF v_next IS NULL THEN
                    UPDATE mail.mail_folders m
                       SET indexed_until = greatest(m.indexed_until, m.pending_max), indexed_at = now(),
                           full_indexed_at = CASE WHEN v_q.modo = 'total' THEN now() ELSE m.full_indexed_at END
                     WHERE m.provider = 'outlook' AND m.account = v_acc AND m.folder_id = v_q.ref;
                END IF;
            END IF;
            IF v_next IS NOT NULL THEN
                INSERT INTO mail.mail_folder_queue (provider, account, url, kind, ref, modo)
                VALUES ('outlook', v_acc, v_next, v_q.kind, v_q.ref, v_q.modo) ON CONFLICT DO NOTHING;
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

-- Propuestas de reglas de Outlook de una cuenta: por remitente (≥ 3 correos) y por dominio (≥ 5, nunca webmail ni el
-- de la cuenta) con su carpeta dominante, el número de correos, el total y si hay conflicto (< 60 % en la dominante).
-- Reemplaza las de la vez anterior (los ids de -Aplicar son los del último informe).
CREATE OR REPLACE FUNCTION mail.outlook_reglas_proponer(p_account text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    DELETE FROM mail.outlook_rule_proposals WHERE account = p_account;
    WITH base AS (
        SELECT x.sender, x.domain, x.folder_id, x.n
          FROM mail.outlook_sender_folders x
          JOIN mail.mail_folders f ON f.provider = x.provider AND f.account = x.account AND f.folder_id = x.folder_id AND f.indexable
         WHERE x.provider = 'outlook' AND x.account = p_account
    ), rem AS (
        SELECT 'remitente'::text AS tipo, b.sender AS valor, b.folder_id, b.n,
               sum(b.n) OVER (PARTITION BY b.sender) AS total,
               row_number() OVER (PARTITION BY b.sender ORDER BY b.n DESC, b.folder_id) AS k
          FROM base b
    ), dom AS (
        SELECT 'dominio'::text AS tipo, y.domain AS valor, y.folder_id, y.n,
               sum(y.n) OVER (PARTITION BY y.domain) AS total,
               row_number() OVER (PARTITION BY y.domain ORDER BY y.n DESC, y.folder_id) AS k
          FROM (SELECT b.domain, b.folder_id, sum(b.n)::int AS n FROM base b
                 WHERE NOT mail.webmail_domain(b.domain) AND b.domain <> split_part(p_account, '@', 2)
                 GROUP BY b.domain, b.folder_id) y
    ), todo AS (
        SELECT * FROM rem WHERE k = 1 AND total >= 3
        UNION ALL
        SELECT * FROM dom WHERE k = 1 AND total >= 5
    )
    INSERT INTO mail.outlook_rule_proposals (account, tipo, valor, folder_id, n, total, conflicto, label)
    SELECT p_account, t.tipo, t.valor, t.folder_id, t.n, t.total, t.n < 0.6 * t.total,
           (SELECT c.label FROM mail.outlook_folder_categories c
             WHERE c.provider = 'outlook' AND c.account = p_account AND c.folder_id = t.folder_id AND c.activa)
      FROM todo t
     ORDER BY t.n DESC, t.tipo, t.valor;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

REVOKE ALL ON mail.outlook_sender_folders, mail.outlook_folder_categories, mail.outlook_email_suggestions,
    mail.outlook_rule_proposals, mail.outlook_rule_requests FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON mail.outlook_sender_folders, mail.outlook_folder_categories,
    mail.outlook_email_suggestions TO mail_app;
-- Remitentes y carpetas son datos personales: mail_reader (MCP e IA) solo ve la carpeta sugerida de cada correo.
GRANT SELECT ON mail.outlook_email_suggestions TO mail_reader;
REVOKE ALL ON FUNCTION mail.outlook_proponer_categorias(text), mail.outlook_carpeta_de(text, text),
    mail.outlook_sugerir(text, boolean), mail.outlook_categorias_quiere(bigint, text[]),
    mail.outlook_reglas_proponer(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.outlook_proponer_categorias(text), mail.outlook_carpeta_de(text, text),
    mail.outlook_sugerir(text, boolean), mail.outlook_categorias_quiere(bigint, text[]) TO mail_app;

-- Panel (la de 051) con el índice de cada cuenta outlook, solo números ---------------------------------------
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
                                                        AND x.status = 'error' AND x.last_error LIKE 'bloqueado%'),
                              'indice', jsonb_build_object(
                                  'activo', a.outlook_indice_remitentes,
                                  'carpetas_indexables', (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address AND f.indexable),
                                  'carpetas_indexadas', (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address AND f.indexable AND f.indexed_at IS NOT NULL),
                                  'remitentes_unicos', (SELECT count(DISTINCT o.sender) FROM mail.outlook_sender_folders o WHERE o.provider = a.provider AND o.account = a.address),
                                  'correos_indexados', (SELECT coalesce(sum(o.n), 0) FROM mail.outlook_sender_folders o WHERE o.provider = a.provider AND o.account = a.address),
                                  'carpetas_con_categoria', (SELECT count(*) FROM mail.outlook_folder_categories c WHERE c.provider = a.provider AND c.account = a.address AND c.activa),
                                  'correos_con_sugerencia', (SELECT count(*) FROM mail.outlook_email_suggestions g JOIN mail.emails e ON e.id = g.email_id
                                                              WHERE e.provider = a.provider AND e.account = a.address AND g.folder_id IS NOT NULL)))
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
