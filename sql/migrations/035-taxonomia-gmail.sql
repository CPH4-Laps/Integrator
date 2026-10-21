-- 035: taxonomía 01–10 del usuario en Gmail, con colores, en lugar de las etiquetas mailhub/<etiqueta> (#796, #797, #798;
-- petición del usuario del 21-oct). La aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez;
-- volver a ejecutarla no cambia nada.
--
--   * mail.gmail_managed_labels: las ÚNICAS etiquetas de Gmail que mailhub puede crear, poner, quitar, colorear o borrar.
--     'taxonomia': las del usuario (nombres exactos, anidadas con «/»); auto = mailhub puede ponerlas solo. Nunca auto:
--     las 10 categorías (solo agrupan), 01 Urgente, Hoy, Esta semana y Esperando respuesta (mailhub no importa los
--     enviados) y 10 Completados y Referencia futura. 'antigua': mailhub y mailhub/*, que se quitan y se borran vacías.
--     Colores de la paleta de la API de Gmail, solo en las 10 categorías y en 01 ACCIÓN.
--   * mail.gmail_label_applied: lo que mailhub ha puesto en Gmail y sigue puesto (lo mantiene finish_action). Se rellena
--     con el historial de mail.actions de 028-032.
--   * mail.taxonomy_det(e) (det-v1): etiquetas deterministas (las etiquetas de 03 y 16, categorías de Gmail, List-*,
--     remitentes no-reply y dominios de mail.taxonomy_domains). mail.taxonomy_results: lo que añade la IA local del
--     tramo 17 (prompt tax-v1, citas literales verificadas). mail.taxonomy_labels(e) junta las dos, 01 Pendiente de
--     respuesta (IA + remitente no masivo + menos de 30 días) y 10 Sin clasificar si nada más encaja.
--   * mail.enqueue_gmail_labels: por cuenta, crea y colorea las etiquetas que falten y encola UN messages.modify por
--     correo con lo que hay que añadir y lo que hay que quitar (las mailhub/* se quitan en la misma llamada en que se
--     ponen las nuevas). Cuando ningún correo conserva una mailhub/*, comprueba en Gmail que está vacía y la borra.
--   * Tope: todas esas acciones (añadir, quitar, crear, colorear, comprobar y borrar etiquetas administradas, y crear
--     filtros) cuentan solo para gmail_labels_daily_cap (3000/24 h por cuenta). Lo demás sigue con el freno de 300 y la
--     regla del 50 %. Nunca se archiva, marca leído, borra un correo ni se reenvía; D35, modo estricto y M365 igual.
--   * mail.claim_actions(p_limit, p_account): cada workflow de Gmail reserva solo las acciones de su cuenta (#797).
--   * Correos borrados en Gmail (petición del usuario del 21-oct, 13:06): mail.gmail_deleted. Un barrido por cuenta
--     (mail.gmail_sweeps, acción list_ids: users.messages.list solo con ids, 500 por página) marca los correos de la base
--     que ya no están en el buzón; se hace antes de etiquetar y luego una vez al día. Un 404 de Gmail sobre un correo
--     también lo marca, sin reintentos. Los datos locales se conservan (guía de estudio, informes). Las acciones
--     pendientes sobre un correo borrado se cancelan, y ni esas ni los 404 cuentan para el freno ni para el tope.
--   * Candidato a papelera por cuenta (mail.accounts.gmail_trash_candidates): las cuentas Gmail que ya existen al
--     aplicar esta migración quedan sin ella en Gmail (solo la etiqueta local de 03); las nuevas la tienen desde el
--     primer día, también en su histórico. Se cambia con scripts\candidato-papelera.ps1.

\set ON_ERROR_STOP on

ALTER TABLE mail.accounts ADD COLUMN IF NOT EXISTS gmail_trash_candidates boolean NOT NULL DEFAULT true;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '035-taxonomia-gmail' AND applied_at < now()) THEN
        UPDATE mail.accounts SET gmail_trash_candidates = false WHERE provider = 'gmail';
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS mail.gmail_deleted (
    email_id    bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    origen      text NOT NULL CHECK (origen IN ('barrido', '404')),
    detected_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mail.gmail_sweeps (
    provider    text NOT NULL DEFAULT 'gmail' CHECK (provider = 'gmail'),
    account     text NOT NULL,
    state       text NOT NULL CHECK (state IN ('pendiente', 'listando', 'terminado', 'sospechoso')),
    page_token  text CHECK (length(page_token) <= 500),
    started_at  timestamptz,
    finished_at timestamptz,
    pages       int NOT NULL DEFAULT 0,
    listed      int NOT NULL DEFAULT 0,
    marked      int,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account)
);
CREATE TABLE IF NOT EXISTS mail.gmail_sweep_ids (
    provider   text NOT NULL DEFAULT 'gmail',
    account    text NOT NULL,
    message_id text NOT NULL CHECK (message_id ~ '^[A-Za-z0-9]{1,64}$'),
    PRIMARY KEY (provider, account, message_id)
);
INSERT INTO mail.gmail_sweeps (provider, account, state)
SELECT 'gmail', a.address, 'pendiente' FROM mail.accounts a WHERE a.provider = 'gmail'
ON CONFLICT DO NOTHING;

-- Los 404 que ya había (correos borrados en Gmail antes de esta migración): marcados y fuera del freno y del tope.
INSERT INTO mail.gmail_deleted (email_id, origen)
SELECT DISTINCT a.email_id, '404' FROM mail.actions a
 WHERE a.provider = 'gmail' AND a.email_id IS NOT NULL AND a.status = 'error' AND coalesce(a.last_error, '') ~ '^HTTP 404'
ON CONFLICT DO NOTHING;
UPDATE mail.actions SET last_error = 'borrado en Gmail (HTTP 404)', attempts = 99, updated_at = now()
 WHERE provider = 'gmail' AND email_id IS NOT NULL AND status = 'error' AND coalesce(last_error, '') ~ '^HTTP 404';

-- Paleta de colores de etiquetas de la API de Gmail (users.labels, color.backgroundColor y color.textColor).
CREATE OR REPLACE FUNCTION mail.gmail_palette_ok(p text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p = ANY (ARRAY[
        '#000000', '#434343', '#666666', '#999999', '#cccccc', '#efefef', '#f3f3f3', '#ffffff',
        '#fb4c2f', '#ffad47', '#fad165', '#16a766', '#43d692', '#4a86e8', '#a479e2', '#f691b3',
        '#f6c5be', '#ffe6c7', '#fef1d1', '#b9e4d0', '#c6f3de', '#c9daf8', '#e4d7f5', '#fcdee8',
        '#efa093', '#ffd6a2', '#fce8b3', '#89d3b2', '#a0eac9', '#a4c2f4', '#d0bcf1', '#fbc8d9',
        '#e66550', '#ffbc6b', '#fcda83', '#44b984', '#68dfa9', '#6d9eeb', '#b694e8', '#f7a7c0',
        '#cc3a21', '#eaa041', '#f2c960', '#149e60', '#3dc789', '#3c78d8', '#8e63ce', '#e07798',
        '#ac2b16', '#cf8933', '#d5ae49', '#0b804b', '#2a9c68', '#285bac', '#653e9b', '#b65775',
        '#822111', '#a46a21', '#aa8831', '#076239', '#1a764d', '#1c4587', '#41236d', '#83334c',
        '#464646', '#e7e7e7', '#0d3472', '#b6cff5', '#0d3b44', '#98d7e4', '#3d188e', '#e3d7ff',
        '#711a36', '#fbd3e0', '#8a1c0a', '#f2b2a8', '#7a2e0b', '#ffc8af', '#7a4706', '#ffdeb5',
        '#594c05', '#fbe983', '#684e07', '#fdedc1', '#0b4f30', '#b3efd3', '#04502e', '#a2dcc1',
        '#c2c2c2', '#4986e7', '#2da2bb', '#b99aff', '#994a64', '#f691b2', '#ff7537', '#ffad46',
        '#662e37', '#ebdbde', '#cca6ac', '#094228', '#42d692', '#16a765']), false);
$$;

CREATE TABLE IF NOT EXISTS mail.gmail_managed_labels (
    name  text PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 120 AND name !~ '[\r\n]'),
    kind  text NOT NULL CHECK (kind IN ('taxonomia', 'antigua')),
    auto  boolean NOT NULL DEFAULT false,
    bg    text,
    fg    text,
    orden int NOT NULL DEFAULT 0,
    CHECK ((bg IS NULL AND fg IS NULL) OR (mail.gmail_palette_ok(bg) AND mail.gmail_palette_ok(fg))),
    CHECK (kind = 'taxonomia' OR (NOT auto AND bg IS NULL)),
    CHECK ((kind = 'antigua') = (name ~ '^mailhub(/[a-z0-9-]{1,40})?$'))
);

INSERT INTO mail.gmail_managed_labels (name, kind, auto, bg, fg, orden) VALUES
    ('01 ACCIÓN', 'taxonomia', false, '#fb4c2f', '#ffffff', 100),
    ('01 ACCIÓN/Urgente', 'taxonomia', false, '#822111', '#ffffff', 101),
    ('01 ACCIÓN/Hoy', 'taxonomia', false, '#cc3a21', '#ffffff', 102),
    ('01 ACCIÓN/Esta semana', 'taxonomia', false, '#e66550', '#ffffff', 103),
    ('01 ACCIÓN/Pendiente de respuesta', 'taxonomia', true, '#efa093', '#000000', 104),
    ('01 ACCIÓN/Esperando respuesta', 'taxonomia', false, '#f6c5be', '#000000', 105),
    ('01 ACCIÓN/Requiere revisión', 'taxonomia', true, '#f691b3', '#000000', 106),
    ('02 TRABAJO', 'taxonomia', false, '#4a86e8', '#ffffff', 200),
    ('02 TRABAJO/Empleo actual', 'taxonomia', true, NULL, NULL, 201),
    ('02 TRABAJO/Proyectos', 'taxonomia', true, NULL, NULL, 202),
    ('02 TRABAJO/Recursos humanos', 'taxonomia', true, NULL, NULL, 203),
    ('02 TRABAJO/Clientes y proveedores', 'taxonomia', true, NULL, NULL, 204),
    ('02 TRABAJO/Carrera profesional', 'taxonomia', true, NULL, NULL, 205),
    ('03 EDUCACIÓN', 'taxonomia', false, '#a479e2', '#ffffff', 300),
    ('03 EDUCACIÓN/Universidad', 'taxonomia', true, NULL, NULL, 301),
    ('03 EDUCACIÓN/Colegio', 'taxonomia', true, NULL, NULL, 302),
    ('03 EDUCACIÓN/Cursos', 'taxonomia', true, NULL, NULL, 303),
    ('03 EDUCACIÓN/Cursos gratis', 'taxonomia', true, NULL, NULL, 304),
    ('03 EDUCACIÓN/Certificaciones', 'taxonomia', true, NULL, NULL, 305),
    ('04 PERSONAL', 'taxonomia', false, '#16a766', '#ffffff', 400),
    ('04 PERSONAL/Familia', 'taxonomia', true, NULL, NULL, 401),
    ('04 PERSONAL/Amigos', 'taxonomia', true, NULL, NULL, 402),
    ('04 PERSONAL/Eventos y viajes', 'taxonomia', true, NULL, NULL, 403),
    ('05 FINANZAS', 'taxonomia', false, '#0b804b', '#ffffff', 500),
    ('05 FINANZAS/Bancos', 'taxonomia', true, NULL, NULL, 501),
    ('05 FINANZAS/Pagos', 'taxonomia', true, NULL, NULL, 502),
    ('05 FINANZAS/Impuestos', 'taxonomia', true, NULL, NULL, 503),
    ('05 FINANZAS/Seguros', 'taxonomia', true, NULL, NULL, 504),
    ('06 COMPRAS Y SERVICIOS', 'taxonomia', false, '#ffad47', '#ffffff', 600),
    ('06 COMPRAS Y SERVICIOS/Pedidos y envíos', 'taxonomia', true, NULL, NULL, 601),
    ('06 COMPRAS Y SERVICIOS/Facturas', 'taxonomia', true, NULL, NULL, 602),
    ('06 COMPRAS Y SERVICIOS/Reservas', 'taxonomia', true, NULL, NULL, 603),
    ('06 COMPRAS Y SERVICIOS/Garantías', 'taxonomia', true, NULL, NULL, 604),
    ('07 CUENTAS Y SEGURIDAD', 'taxonomia', false, '#ac2b16', '#ffffff', 700),
    ('07 CUENTAS Y SEGURIDAD/Alertas de seguridad', 'taxonomia', true, NULL, NULL, 701),
    ('07 CUENTAS Y SEGURIDAD/Recuperación de cuentas', 'taxonomia', true, NULL, NULL, 702),
    ('07 CUENTAS Y SEGURIDAD/Suscripciones digitales', 'taxonomia', true, NULL, NULL, 703),
    ('08 INFORMACIÓN Y SUSCRIPCIONES', 'taxonomia', false, '#999999', '#ffffff', 800),
    ('08 INFORMACIÓN Y SUSCRIPCIONES/Boletines', 'taxonomia', true, NULL, NULL, 801),
    ('08 INFORMACIÓN Y SUSCRIPCIONES/Noticias', 'taxonomia', true, NULL, NULL, 802),
    ('08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales', 'taxonomia', true, NULL, NULL, 803),
    ('08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones', 'taxonomia', true, NULL, NULL, 804),
    ('08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente', 'taxonomia', true, NULL, NULL, 805),
    ('08 INFORMACIÓN Y SUSCRIPCIONES/Webinars', 'taxonomia', true, NULL, NULL, 806),
    ('09 TRÁMITES Y DOCUMENTOS', 'taxonomia', false, '#fad165', '#000000', 900),
    ('09 TRÁMITES Y DOCUMENTOS/Entidades públicas', 'taxonomia', true, NULL, NULL, 901),
    ('09 TRÁMITES Y DOCUMENTOS/Solicitudes y radicados', 'taxonomia', true, NULL, NULL, 902),
    ('09 TRÁMITES Y DOCUMENTOS/Documentos legales', 'taxonomia', true, NULL, NULL, 903),
    ('10 ARCHIVO Y CONTROL', 'taxonomia', false, '#434343', '#ffffff', 1000),
    ('10 ARCHIVO Y CONTROL/Notificaciones automáticas', 'taxonomia', true, NULL, NULL, 1001),
    ('10 ARCHIVO Y CONTROL/Completados', 'taxonomia', false, NULL, NULL, 1002),
    ('10 ARCHIVO Y CONTROL/Referencia futura', 'taxonomia', false, NULL, NULL, 1003),
    ('10 ARCHIVO Y CONTROL/Sin clasificar', 'taxonomia', true, NULL, NULL, 1004),
    ('10 ARCHIVO Y CONTROL/Candidato a papelera', 'taxonomia', true, NULL, NULL, 1005)
ON CONFLICT (name) DO UPDATE SET kind = EXCLUDED.kind, auto = EXCLUDED.auto, bg = EXCLUDED.bg, fg = EXCLUDED.fg,
                                 orden = EXCLUDED.orden;
INSERT INTO mail.gmail_managed_labels (name, kind, auto, orden)
SELECT n, 'antigua', false, 9000 + row_number() OVER (ORDER BY n)
  FROM unnest(ARRAY['mailhub', 'mailhub/factura', 'mailhub/boletin', 'mailhub/sospechoso-banco', 'mailhub/seguridad',
                    'mailhub/banco', 'mailhub/banco-posible', 'mailhub/candidato-papelera', 'mailhub/redes', 'mailhub/apps',
                    'mailhub/promocion', 'mailhub/curso-gratis', 'mailhub/herramienta-gratis', 'mailhub/webinar-vencido',
                    'mailhub/webinar-grabado', 'mailhub/webinar-proximo', 'mailhub/sin-clasificar']) n
ON CONFLICT (name) DO NOTHING;

-- Las etiquetas de Gmail conocidas: solo administradas (las del usuario nunca se guardan), con su color y, para las
-- antiguas, cuántos mensajes tenían la última vez que se comprobaron.
ALTER TABLE mail.gmail_labels DROP CONSTRAINT IF EXISTS gmail_labels_name_check;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'mail.gmail_labels'::regclass AND conname = 'gmail_labels_managed_fk') THEN
        ALTER TABLE mail.gmail_labels ADD CONSTRAINT gmail_labels_managed_fk
            FOREIGN KEY (name) REFERENCES mail.gmail_managed_labels (name) ON DELETE CASCADE;
    END IF;
END $$;
ALTER TABLE mail.gmail_labels ADD COLUMN IF NOT EXISTS bg text;
ALTER TABLE mail.gmail_labels ADD COLUMN IF NOT EXISTS fg text;
ALTER TABLE mail.gmail_labels ADD COLUMN IF NOT EXISTS messages_total int;
ALTER TABLE mail.gmail_labels ADD COLUMN IF NOT EXISTS checked_at timestamptz;

CREATE TABLE IF NOT EXISTS mail.gmail_label_applied (
    email_id   bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    name       text NOT NULL REFERENCES mail.gmail_managed_labels (name) ON DELETE CASCADE,
    applied_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (email_id, name)
);
CREATE INDEX IF NOT EXISTS gmail_label_applied_name_idx ON mail.gmail_label_applied (name);

-- Lo ya puesto por 028-032: se reproduce el historial de acciones hechas, en orden (poner y luego quitar).
DO $$
DECLARE
    r record;
BEGIN
    IF EXISTS (SELECT 1 FROM mail.gmail_label_applied) THEN
        RETURN;
    END IF;
    FOR r IN SELECT a.email_id, a.payload FROM mail.actions a
              WHERE a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.status = 'done' AND a.email_id IS NOT NULL
              ORDER BY a.id LOOP
        INSERT INTO mail.gmail_label_applied (email_id, name)
        SELECT r.email_id, n FROM jsonb_array_elements_text(coalesce(r.payload->'labelNames', '[]'::jsonb)) n
         WHERE n IN (SELECT m.name FROM mail.gmail_managed_labels m)
        ON CONFLICT DO NOTHING;
        DELETE FROM mail.gmail_label_applied g
         WHERE g.email_id = r.email_id
           AND g.name IN (SELECT jsonb_array_elements_text(coalesce(r.payload->'removeLabelNames', '[]'::jsonb)));
    END LOOP;
END $$;

-- Dominios de remitente conocidos por grupo (un dominio cubre sus subdominios). Solo dominios públicos de empresas y
-- entidades; los del buzón real nunca van al repo (scripts\filtros-gmail.ps1 los saca de la base al vuelo).
CREATE TABLE IF NOT EXISTS mail.taxonomy_domains (
    domain text NOT NULL CHECK (domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
    grupo  text NOT NULL CHECK (grupo IN ('educacion', 'tienda', 'envios', 'reservas', 'impuestos', 'seguros',
                                          'suscripciones', 'plataformas', 'empleo', 'redes')),
    PRIMARY KEY (domain, grupo)
);
INSERT INTO mail.taxonomy_domains (domain, grupo)
SELECT d, g FROM (VALUES
    ('educacion', ARRAY['coursera.org', 'edx.org', 'udemy.com', 'platzi.com', 'domestika.org', 'khanacademy.org',
                        'datacamp.com', 'codecademy.com', 'freecodecamp.org', 'udacity.com', 'skillshare.com',
                        'pluralsight.com', 'crehana.com', 'futurelearn.com', 'sena.edu.co', 'deeplearning.ai',
                        'aluracursos.com', 'openwebinars.net', 'linkedinlearning.com', 'educacionit.com']),
    ('tienda', ARRAY['amazon.com', 'mercadolibre.com', 'mercadolibre.com.co', 'mercadopago.com', 'falabella.com',
                     'falabella.com.co', 'exito.com', 'alkosto.com', 'ktronix.com', 'homecenter.com.co', 'rappi.com',
                     'aliexpress.com', 'temu.com', 'shein.com', 'ebay.com', 'dafiti.com.co', 'linio.com.co']),
    ('envios', ARRAY['servientrega.com', 'interrapidisimo.com', 'coordinadora.com', 'envia.co', '4-72.com.co',
                     'dhl.com', 'fedex.com', 'ups.com', 'deprisa.com', 'tcc.com.co', 'usps.com']),
    ('reservas', ARRAY['booking.com', 'airbnb.com', 'despegar.com', 'expedia.com', 'avianca.com', 'latam.com',
                       'latamairlines.com', 'wingo.com', 'jetsmart.com', 'hotels.com', 'opentable.com']),
    ('impuestos', ARRAY['dian.gov.co']),
    ('seguros', ARRAY['segurossura.com.co', 'sura.com', 'allianz.co', 'mapfre.com.co', 'axacolpatria.co',
                      'segurosbolivar.com', 'libertyseguros.co', 'segurosmundial.com.co', 'hdi.com.co']),
    ('suscripciones', ARRAY['netflix.com', 'spotify.com', 'disneyplus.com', 'primevideo.com', 'max.com', 'apple.com',
                            'google.com', 'microsoft.com', 'openai.com', 'adobe.com', 'dropbox.com', 'canva.com']),
    ('plataformas', ARRAY['github.com', 'gitlab.com', 'bitbucket.org', 'atlassian.net', 'atlassian.com', 'slack.com',
                          'trello.com', 'notion.so', 'vercel.com', 'netlify.com', 'heroku.com', 'docker.com',
                          'npmjs.com', 'calendly.com', 'figma.com', 'digitalocean.com', 'cloudflare.com', 'render.com',
                          'supabase.com', 'zoom.us']),
    ('empleo', ARRAY['computrabajo.com', 'elempleo.com', 'magneto365.com', 'indeed.com', 'glassdoor.com', 'ticjob.co',
                     'workana.com', 'upwork.com', 'getonbrd.com']),
    ('redes', ARRAY['facebookmail.com', 'facebook.com', 'instagram.com', 'linkedin.com', 'x.com', 'twitter.com',
                    'tiktok.com', 'pinterest.com', 'redditmail.com', 'youtube.com'])
) v (g, ds), unnest(ds) d
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION mail.email_domain(p_from text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(rtrim(lower(substring(btrim(coalesce(p_from, '')) FROM '@([^@<>\s"]+)$')), '.'), '');
$$;

CREATE OR REPLACE FUNCTION mail.taxonomy_domain_in(p_domain text, p_grupo text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT p_domain <> '' AND EXISTS (SELECT 1 FROM mail.taxonomy_domains d
                                       WHERE d.grupo = p_grupo AND (p_domain = d.domain OR right(p_domain, length(d.domain) + 1) = '.' || d.domain));
$$;

-- Correo masivo o automático: listas, precedencia bulk, remitentes no-reply o de notificaciones, categorías de Gmail
-- distintas de Principal. Nunca es «pide respuesta».
CREATE OR REPLACE FUNCTION mail.email_is_mass(e mail.emails) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT coalesce(e.raw->'headers'->>'list-unsubscribe', '') <> ''
        OR coalesce(e.raw->'headers'->>'list-id', '') <> ''
        OR lower(coalesce(e.raw->'headers'->>'precedence', '')) ~ '(bulk|list|junk)'
        OR lower(split_part(coalesce(e.from_addr, ''), '@', 1)) ~
           '(no-?reply|do-?not-?reply|notific|notify|newsletter|boletin|mailer|bounce|alert|news|marketing|promo|info$|^hola$|^hello$|^team$|^equipo$|support|soporte|ventas|sales|billing|facturacion|account|cuenta)'
        OR coalesce(e.labels && ARRAY['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS', 'CATEGORY_UPDATES'], false)
        OR lower(coalesce(e.from_addr, '')) = lower(e.account);
$$;

-- det-v1: etiquetas deterministas de un correo. Solo nombres 'taxonomia' con auto (lo comprueba el bloque del final).
CREATE OR REPLACE FUNCTION mail.taxonomy_det(e mail.emails) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    t     text[] := coalesce(e.tags, '{}');
    l     text[] := coalesce(e.labels, '{}');
    d     text := mail.email_domain(e.from_addr);
    lp    text := lower(split_part(coalesce(e.from_addr, ''), '@', 1));
    s     text := lower(translate(coalesce(e.subject, ''), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'));
    lista boolean := coalesce(e.raw->'headers'->>'list-unsubscribe', '') <> '' OR coalesce(e.raw->'headers'->>'list-id', '') <> '';
    papelera boolean := coalesce((SELECT a.gmail_trash_candidates FROM mail.accounts a
                                   WHERE a.provider = e.provider AND a.address = e.account), true);
    r     text[] := '{}';
BEGIN
    IF 'promocion' = ANY (t) OR 'CATEGORY_PROMOTIONS' = ANY (l) THEN
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'::text;
    END IF;
    IF 'redes' = ANY (t) OR 'CATEGORY_SOCIAL' = ANY (l) OR mail.taxonomy_domain_in(d, 'redes') THEN
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales'::text;
    END IF;
    IF 'seguridad' = ANY (t) THEN
        r := r || '07 CUENTAS Y SEGURIDAD/Alertas de seguridad'::text;
        IF s !~ '(codigo de (verificacion|seguridad|acceso|confirmacion)|verification code|security code|\motp\M|one-time|un solo uso|codigo temporal)' THEN
            r := r || '01 ACCIÓN/Requiere revisión'::text;
        END IF;
        IF s ~ '(restablec|recupera|reset|recover|olvidaste|forgot)' THEN
            r := r || '07 CUENTAS Y SEGURIDAD/Recuperación de cuentas'::text;
        END IF;
    END IF;
    IF 'sospechoso-banco' = ANY (t) THEN
        r := r || ARRAY['07 CUENTAS Y SEGURIDAD/Alertas de seguridad', '01 ACCIÓN/Requiere revisión'];
    END IF;
    IF 'banco' = ANY (t) THEN
        r := r || '05 FINANZAS/Bancos'::text;
    END IF;
    IF 'banco-posible' = ANY (t) THEN
        r := r || ARRAY['05 FINANZAS/Bancos', '01 ACCIÓN/Requiere revisión'];
    END IF;
    IF 'factura' = ANY (t) THEN
        r := r || '06 COMPRAS Y SERVICIOS/Facturas'::text;
    END IF;
    IF papelera AND ('candidato-papelera' = ANY (t) OR 'ia:webinar-vencido' = ANY (t)) THEN
        r := r || '10 ARCHIVO Y CONTROL/Candidato a papelera'::text;
    END IF;
    IF 'ia:curso-gratis' = ANY (t) THEN
        r := r || ARRAY['03 EDUCACIÓN/Cursos', '03 EDUCACIÓN/Cursos gratis'];
    END IF;
    IF 'ia:herramienta-gratis' = ANY (t) OR 'ia:webinar-grabado' = ANY (t) THEN
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente'::text;
    END IF;
    IF t && ARRAY['ia:webinar-proximo', 'ia:webinar-grabado', 'ia:webinar-vencido'] THEN
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars'::text;
    END IF;

    IF mail.taxonomy_domain_in(d, 'educacion') THEN
        r := r || '03 EDUCACIÓN/Cursos'::text;
    ELSIF d ~ '\.edu(\.[a-z]{2})?$' THEN
        r := r || '03 EDUCACIÓN/Universidad'::text;
    END IF;
    IF mail.taxonomy_domain_in(d, 'envios')
       OR (mail.taxonomy_domain_in(d, 'tienda')
           AND s ~ '(pedido|orden|order|compra|envio|enviado|shipped|shipping|entrega|delivered|tracking|guia|despacho|paquete)') THEN
        r := r || '06 COMPRAS Y SERVICIOS/Pedidos y envíos'::text;
    END IF;
    IF mail.taxonomy_domain_in(d, 'reservas')
       AND s ~ '(reserva|booking|confirmacion|confirmation|itinerario|itinerary|check-?in|vuelo|flight|hotel|tiquete)' THEN
        r := r || ARRAY['06 COMPRAS Y SERVICIOS/Reservas', '04 PERSONAL/Eventos y viajes'];
    END IF;
    IF d ~ '(^|\.)(gov\.co|gov|mil|gob\.[a-z]{2})$' THEN
        r := r || '09 TRÁMITES Y DOCUMENTOS/Entidades públicas'::text;
    END IF;
    IF mail.taxonomy_domain_in(d, 'impuestos') THEN
        r := r || '05 FINANZAS/Impuestos'::text;
    END IF;
    IF s ~ '(radicad|\mpqrsd?\M|numero de (solicitud|caso|ticket|tramite)|solicitud (no\.?|n[o°]\.?|numero) ?[0-9])' THEN
        r := r || '09 TRÁMITES Y DOCUMENTOS/Solicitudes y radicados'::text;
    END IF;
    IF mail.taxonomy_domain_in(d, 'seguros') THEN
        r := r || '05 FINANZAS/Seguros'::text;
    END IF;
    IF s ~ '(comprobante de pago|pago (exitoso|recibido|aprobado|realizado|confirmado)|confirmacion de (tu |su )?pago|payment (received|confirmation|successful)|transferencia (exitosa|recibida|realizada)|recibo de pago)' THEN
        r := r || '05 FINANZAS/Pagos'::text;
    END IF;
    IF mail.taxonomy_domain_in(d, 'suscripciones')
       AND s ~ '(suscripci|subscription|membresi|membership|renov|renewal|recibo|receipt|factura|invoice|cobro|charge|tu plan|your plan|trial|prueba gratuita)' THEN
        r := r || '07 CUENTAS Y SEGURIDAD/Suscripciones digitales'::text;
    END IF;
    IF mail.taxonomy_domain_in(d, 'empleo') THEN
        r := r || '02 TRABAJO/Carrera profesional'::text;
    END IF;
    IF 'apps' = ANY (t) OR mail.taxonomy_domain_in(d, 'plataformas') THEN
        r := r || '10 ARCHIVO Y CONTROL/Notificaciones automáticas'::text;
    END IF;

    -- Boletines solo si no es ya publicidad, red social o notificación de una plataforma.
    IF ('boletin' = ANY (t) OR lista OR 'CATEGORY_FORUMS' = ANY (l))
       AND NOT r && ARRAY['08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones', '08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales',
                          '10 ARCHIVO Y CONTROL/Notificaciones automáticas'] THEN
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines'::text;
    END IF;
    -- Aviso automático sin otro contexto: remitente no-reply o categoría Notificaciones de Gmail.
    IF NOT EXISTS (SELECT 1 FROM unnest(r) x WHERE x !~ '^01 ' AND x <> '10 ARCHIVO Y CONTROL/Candidato a papelera')
       AND (lp ~ '(no-?reply|do-?not-?reply|notific|notify|alert|mailer|bounce)' OR 'CATEGORY_UPDATES' = ANY (l)) THEN
        r := r || '10 ARCHIVO Y CONTROL/Notificaciones automáticas'::text;
    END IF;
    RETURN ARRAY(SELECT DISTINCT x FROM unnest(r) x ORDER BY x);
END;
$$;

-- Lo que añade la IA local (tramo 17, prompt tax-v1).
CREATE TABLE IF NOT EXISTS mail.taxonomy_results (
    email_id       bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    prompt_version text NOT NULL CHECK (prompt_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$'),
    status         text NOT NULL CHECK (status IN ('sin_candidato', 'en_curso', 'clasificado', 'error')),
    model          text CHECK (length(model) <= 200),
    input_sha256   text CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
    result         jsonb CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    labels         text[] NOT NULL DEFAULT '{}',
    pending_reply  boolean NOT NULL DEFAULT false,
    injection      boolean NOT NULL DEFAULT false,
    attempts       int NOT NULL DEFAULT 0,
    last_error     text CHECK (length(last_error) <= 500),
    duration_ms    int CHECK (duration_ms >= 0),
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS taxonomy_results_status_idx ON mail.taxonomy_results (prompt_version, status);

CREATE OR REPLACE FUNCTION mail.taxonomy_version() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT 'tax-v1'::text;
$$;

-- Candidato para la IA: no destacado ni con bandera, nada de banca ni seguridad (lo decide 03), ni publicidad, redes,
-- boletines o candidatos a papelera, y o bien sin contexto determinista de 02 a 07 o 09, o bien de una persona
-- (posible «pide respuesta»).
CREATE OR REPLACE FUNCTION mail.taxonomy_candidate(e mail.emails) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT NOT coalesce('STARRED' = ANY (e.labels), false)
       AND coalesce(e.raw->'flag'->>'flagStatus', '') <> 'flagged'
       AND NOT coalesce(e.tags && ARRAY['seguridad', 'sospechoso-banco', 'banco', 'banco-posible'], false)
       AND (NOT mail.email_is_mass(e)
            OR (NOT (det && ARRAY['08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones', '08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales',
                                  '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines', '10 ARCHIVO Y CONTROL/Candidato a papelera'])
                AND NOT EXISTS (SELECT 1 FROM unnest(det) x WHERE x ~ '^0[2-79] ')))
      FROM (SELECT mail.taxonomy_det(e) AS det) x;
$$;

-- Etiquetas que debe tener el correo en Gmail (taxonomía completa). '{}' para los destacados o con bandera (no se
-- tocan). NULL mientras la IA (17) o la de interesantes (16) no hayan terminado con él: así cada correo recibe un solo
-- messages.modify, con lo nuevo y lo antiguo a la vez.
CREATE OR REPLACE FUNCTION mail.taxonomy_labels(e mail.emails) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r       text[];
    x       mail.taxonomy_results%ROWTYPE;
    v_hay   boolean;
    v_final boolean;
BEGIN
    IF coalesce('STARRED' = ANY (e.labels), false) OR coalesce(e.raw->'flag'->>'flagStatus', '') = 'flagged' THEN
        RETURN '{}';
    END IF;
    SELECT * INTO x FROM mail.taxonomy_results WHERE email_id = e.id;
    v_hay := FOUND;
    v_final := v_hay AND x.prompt_version = mail.taxonomy_version()
               AND (x.status IN ('sin_candidato', 'clasificado') OR (x.status = 'error' AND x.attempts >= 3));
    IF NOT v_final AND mail.taxonomy_candidate(e) THEN
        RETURN NULL;
    END IF;
    r := mail.taxonomy_det(e);
    IF v_hay AND x.status = 'clasificado' THEN
        r := r || ARRAY(SELECT l FROM unnest(x.labels) l
                         WHERE l !~ '^01 ' AND l IN (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia' AND m.auto));
        IF x.pending_reply THEN
            r := r || '01 ACCIÓN/Pendiente de respuesta'::text;
        END IF;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM unnest(r) y WHERE y !~ '^01 ') THEN
        -- Sin clasificar solo cuando 16 ya terminó con el correo (o lleva más de 6 h): así no se pone y se quita.
        IF e.ingested_at >= now() - interval '6 hours'
           AND NOT EXISTS (SELECT 1 FROM mail.interest_results i WHERE i.email_id = e.id
                              AND (i.status IN ('sin_candidato', 'clasificado') OR (i.status = 'error' AND i.attempts >= 3))) THEN
            RETURN NULL;
        END IF;
        r := r || '10 ARCHIVO Y CONTROL/Sin clasificar'::text;
    END IF;
    RETURN ARRAY(SELECT DISTINCT y FROM unnest(r) y ORDER BY y);
END;
$$;

-- p: {prompt_version, lote (1-20)}. Como mail.claim_interest (030): los no candidatos quedan 'sin_candidato' y nunca
-- van a Ollama; reserva como mucho «lote», de los más recientes a los más antiguos; un error se reintenta a los 10 min.
CREATE OR REPLACE FUNCTION mail.claim_taxonomy(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version text := coalesce(nullif(p->>'prompt_version', ''), 'tax-v1');
    v_lote    int := CASE WHEN p->>'lote' ~ '^[0-9]{1,2}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 8 END;
    v_sin     int;
    v_correos jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(796034);
    INSERT INTO mail.taxonomy_results AS r (email_id, prompt_version, status)
    SELECT e.id, v_version, 'sin_candidato'
      FROM mail.emails e
     WHERE NOT EXISTS (SELECT 1 FROM mail.taxonomy_results x WHERE x.email_id = e.id AND x.prompt_version = v_version)
       AND NOT mail.taxonomy_candidate(e)
    ON CONFLICT (email_id) DO UPDATE
       SET prompt_version = EXCLUDED.prompt_version, status = 'sin_candidato', labels = '{}', pending_reply = false,
           attempts = 0, last_error = NULL, updated_at = now();
    GET DIAGNOSTICS v_sin = ROW_COUNT;

    WITH c AS (
        SELECT e.id
          FROM mail.emails e
          LEFT JOIN mail.taxonomy_results x ON x.email_id = e.id
         WHERE (x.email_id IS NULL OR x.prompt_version <> v_version
                OR (x.status = 'error' AND x.attempts < 3 AND x.updated_at < now() - interval '10 minutes')
                OR (x.status = 'en_curso' AND x.updated_at < now() - interval '15 minutes' AND x.attempts < 3))
           AND mail.taxonomy_candidate(e)
         ORDER BY e.received_at DESC, e.id DESC
         LIMIT v_lote
    ), u AS (
        INSERT INTO mail.taxonomy_results AS r (email_id, prompt_version, status, attempts)
        SELECT c.id, v_version, 'en_curso', 1 FROM c
        ON CONFLICT (email_id) DO UPDATE
           SET status = 'en_curso',
               attempts = CASE WHEN r.prompt_version = EXCLUDED.prompt_version THEN r.attempts + 1 ELSE 1 END,
               prompt_version = EXCLUDED.prompt_version, updated_at = now()
        RETURNING r.email_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'email_id', e.id, 'subject', e.subject, 'from_name', e.from_name, 'from_addr', e.from_addr,
               'received_at', e.received_at, 'body_text', left(coalesce(e.body_text, e.snippet, ''), 6000))
               ORDER BY e.received_at DESC), '[]'::jsonb)
      INTO v_correos
      FROM u JOIN mail.emails e ON e.id = u.email_id;
    UPDATE mail.taxonomy_results SET status = 'error', updated_at = now(),
           last_error = coalesce(last_error, 'en_curso sin respuesta')
     WHERE status = 'en_curso' AND attempts >= 3 AND updated_at < now() - interval '15 minutes';
    RETURN jsonb_build_object('correos', v_correos, 'sin_candidato', v_sin);
END;
$$;

-- p: {email_id, prompt_version, model, entrada (solo para su sha256), ok, error, result, labels, pide_respuesta,
-- injection, duration_ms}. Solo guarda etiquetas de la taxonomía con auto y fuera de 01; «pide respuesta» cuenta solo si
-- el remitente no es masivo, no hay instrucciones a la IA y el correo tiene menos de 30 días.
CREATE OR REPLACE FUNCTION mail.finish_taxonomy(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_id     bigint := (p->>'email_id')::bigint;
    v_e      mail.emails%ROWTYPE;
    v_labels text[];
    v_inj    boolean := coalesce((p->>'injection')::boolean, false);
    v_pend   boolean;
BEGIN
    SELECT * INTO v_e FROM mail.emails WHERE id = v_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('email_id', v_id, 'status', 'no_existe');
    END IF;
    IF NOT coalesce((p->>'ok')::boolean, false) THEN
        UPDATE mail.taxonomy_results
           SET status = 'error', last_error = left(coalesce(p->>'error', 'sin detalle'), 500), updated_at = now(),
               duration_ms = CASE WHEN p->>'duration_ms' ~ '^[0-9]{1,9}$' THEN (p->>'duration_ms')::int END
         WHERE email_id = v_id;
        RETURN jsonb_build_object('email_id', v_id, 'status', 'error');
    END IF;
    v_labels := ARRAY(SELECT DISTINCT l FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p->'labels') = 'array' THEN p->'labels' ELSE '[]'::jsonb END) l
                       WHERE l !~ '^01 ' AND l IN (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia' AND m.auto)
                       ORDER BY l);
    v_pend := coalesce((p->>'pide_respuesta')::boolean, false) AND NOT v_inj AND NOT mail.email_is_mass(v_e)
              AND v_e.received_at > now() - interval '30 days';
    UPDATE mail.taxonomy_results
       SET status = 'clasificado', prompt_version = coalesce(nullif(p->>'prompt_version', ''), prompt_version),
           model = left(p->>'model', 200),
           input_sha256 = CASE WHEN p ? 'entrada' THEN encode(sha256(convert_to(p->>'entrada', 'UTF8')), 'hex') END,
           result = CASE WHEN jsonb_typeof(p->'result') = 'object' THEN p->'result' END,
           labels = v_labels, pending_reply = v_pend, injection = v_inj, last_error = NULL,
           duration_ms = CASE WHEN p->>'duration_ms' ~ '^[0-9]{1,9}$' THEN (p->>'duration_ms')::int END,
           updated_at = now()
     WHERE email_id = v_id;
    RETURN jsonb_build_object('email_id', v_id, 'status', 'clasificado', 'labels', to_jsonb(v_labels), 'pendiente', v_pend);
END;
$$;

-- Plan por correo de una cuenta: qué etiquetas administradas añadir y cuáles quitar. Sin correos con una acción de
-- etiquetas en curso, ni los borrados en Gmail, ni los que fallaron 3 veces sin remedio en 24 h.
CREATE OR REPLACE FUNCTION mail.gmail_label_plan(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, agregar text[], quitar text[])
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
    ), w AS (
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

-- Compatibles con sql/conteos-colas.sql (028-032): lo que falta por poner y lo que falta por quitar.
CREATE OR REPLACE FUNCTION mail.gmail_labels_missing(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, nombres text[])
LANGUAGE sql STABLE AS $$
    SELECT p.email_id, p.received_at, p.agregar FROM mail.gmail_label_plan(p_account) p WHERE cardinality(p.agregar) > 0;
$$;
DROP FUNCTION IF EXISTS mail.gmail_labels_to_remove(text);
CREATE FUNCTION mail.gmail_labels_to_remove(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, nombres text[])
LANGUAGE sql STABLE AS $$
    SELECT p.email_id, p.received_at, p.quitar FROM mail.gmail_label_plan(p_account) p WHERE cardinality(p.quitar) > 0;
$$;

ALTER TABLE mail.actions DROP CONSTRAINT IF EXISTS actions_action_check;
ALTER TABLE mail.actions ADD CONSTRAINT actions_action_check CHECK (action IN
    ('mark_read', 'archive', 'add_labels', 'forward', 'draft_reply', 'draft_new', 'sync_labels', 'create_label',
     'patch_label', 'check_label', 'delete_label', 'create_filter', 'list_ids'));
ALTER TABLE mail.actions DROP CONSTRAINT IF EXISTS actions_check;
ALTER TABLE mail.actions ADD CONSTRAINT actions_check
    CHECK (action IN ('draft_new', 'sync_labels', 'create_label', 'patch_label', 'check_label', 'delete_label', 'create_filter',
                      'list_ids')
           OR email_id IS NOT NULL);

CREATE OR REPLACE FUNCTION mail.is_label_action(p_rule text, p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_rule = 'mailhub-etiquetas' AND p_action IN
        ('add_labels', 'sync_labels', 'create_label', 'patch_label', 'check_label', 'delete_label', 'create_filter', 'list_ids'), false);
$$;

-- Acciones que no gastan ni el freno ni el tope: canceladas o con 404 porque el correo ya no está en Gmail.
CREATE OR REPLACE FUNCTION mail.action_gone(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') LIKE 'borrado en Gmail%';
$$;

-- La de 029, sin las acciones sobre correos borrados en Gmail.
CREATE OR REPLACE FUNCTION mail.rule_actions_24h(p_provider text, p_account text) RETURNS int
LANGUAGE sql STABLE AS $$
    SELECT count(*)::int
      FROM mail.actions a
     WHERE a.source = 'rule' AND a.provider = p_provider AND a.account = p_account
       AND a.created_at > now() - interval '24 hours'
       AND NOT mail.is_label_action(a.rule, a.action)
       AND NOT mail.action_gone(a.last_error);
$$;

-- Barrido de una cuenta terminado: los correos de la base que no salieron en el listado (y ya estaban antes de empezar)
-- se marcan como borrados en Gmail y se cancelan sus acciones. Si saldrían más del 60 % de los correos de la cuenta, no
-- marca nada y deja el barrido como 'sospechoso' (un listado incompleto no puede dejar el buzón sin etiquetar).
CREATE OR REPLACE FUNCTION mail.gmail_sweep_finish(p_account text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_s     mail.gmail_sweeps%ROWTYPE;
    v_total int;
    v_n     int;
BEGIN
    SELECT * INTO v_s FROM mail.gmail_sweeps WHERE provider = 'gmail' AND account = p_account FOR UPDATE;
    SELECT count(*) INTO v_total FROM mail.emails e
     WHERE e.provider = 'gmail' AND e.account = p_account AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id);
    SELECT count(*) INTO v_n FROM mail.emails e
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.ingested_at < v_s.started_at
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id)
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_sweep_ids i WHERE i.provider = 'gmail' AND i.account = p_account AND i.message_id = e.message_id);
    IF v_total > 20 AND v_n * 10 > v_total * 6 THEN
        UPDATE mail.gmail_sweeps SET state = 'sospechoso', finished_at = now(), marked = 0, page_token = NULL, updated_at = now()
         WHERE provider = 'gmail' AND account = p_account;
        DELETE FROM mail.gmail_sweep_ids WHERE provider = 'gmail' AND account = p_account;
        RETURN 0;
    END IF;
    INSERT INTO mail.gmail_deleted (email_id, origen)
    SELECT e.id, 'barrido' FROM mail.emails e
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.ingested_at < v_s.started_at
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_sweep_ids i WHERE i.provider = 'gmail' AND i.account = p_account AND i.message_id = e.message_id)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    UPDATE mail.actions a SET status = 'error', attempts = 99, last_error = 'borrado en Gmail: cancelada', updated_at = now()
      FROM mail.gmail_deleted d
     WHERE d.email_id = a.email_id AND a.provider = 'gmail' AND a.account = p_account
       AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3));
    UPDATE mail.gmail_sweeps SET state = 'terminado', finished_at = now(), marked = v_n, page_token = NULL, updated_at = now()
     WHERE provider = 'gmail' AND account = p_account;
    DELETE FROM mail.gmail_sweep_ids WHERE provider = 'gmail' AND account = p_account;
    RETURN v_n;
END;
$$;

CREATE OR REPLACE FUNCTION mail.enqueue_gmail_labels(p_limit int DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_limit    int := least(greatest(coalesce(p_limit, 20), 0), 50);
    v_mode     text := mail.rules_mode();
    v_cap      int := mail.gmail_labels_daily_cap();
    v_names    jsonb := (SELECT jsonb_agg(m.name ORDER BY m.orden) FROM mail.gmail_managed_labels m);
    v_acc      text;
    v_used     int;
    v_budget   int;
    v_unmapped text[];
    v_n        int;
    v_k        int;
    v_pend     int;
    v_added    int;
    v_total    int := 0;
    v_cuentas  jsonb := '[]'::jsonb;
    v_motivo   text;
    v_papelera boolean;
    v_sweep    mail.gmail_sweeps%ROWTYPE;
BEGIN
    IF v_mode <> 'activo' THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reglas_' || v_mode);
    END IF;
    PERFORM pg_advisory_xact_lock(769028);

    FOR v_acc IN SELECT a.address FROM mail.accounts a WHERE a.provider = 'gmail' AND a.enabled ORDER BY a.address LOOP
        v_motivo := NULL;
        v_n := 0;
        v_added := 0;
        v_pend := 0;
        SELECT count(*) INTO v_used
          FROM mail.actions a
         WHERE a.source = 'rule' AND a.provider = 'gmail' AND a.account = v_acc
           AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action)
           AND NOT mail.action_gone(a.last_error);
        v_budget := least(v_limit, v_cap - v_used);
        SELECT coalesce(a.gmail_trash_candidates, true) INTO v_papelera FROM mail.accounts a WHERE a.provider = 'gmail' AND a.address = v_acc;

        -- Nada sobre correos borrados en Gmail: lo que quede en cola se cancela (no gasta freno ni tope).
        UPDATE mail.actions a SET status = 'error', attempts = 99, last_error = 'borrado en Gmail: cancelada', updated_at = now()
          FROM mail.gmail_deleted d
         WHERE d.email_id = a.email_id AND a.provider = 'gmail' AND a.account = v_acc
           AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3));

        -- Barrido de borrados (antes de etiquetar y luego una vez al día): una página de ids por vez.
        SELECT * INTO v_sweep FROM mail.gmail_sweeps WHERE provider = 'gmail' AND account = v_acc;
        IF NOT FOUND OR (v_sweep.state IN ('terminado', 'sospechoso') AND v_sweep.finished_at < now() - interval '24 hours') THEN
            INSERT INTO mail.gmail_sweeps (provider, account, state) VALUES ('gmail', v_acc, 'pendiente')
            ON CONFLICT (provider, account) DO UPDATE SET state = 'pendiente', page_token = NULL, updated_at = now();
            SELECT * INTO v_sweep FROM mail.gmail_sweeps WHERE provider = 'gmail' AND account = v_acc;
        END IF;

        IF v_sweep.state IN ('pendiente', 'listando') THEN
            v_pend := 0;
            IF v_budget <= 0 THEN
                v_motivo := 'tope_etiquetas_24h';
            ELSIF NOT EXISTS (SELECT 1 FROM mail.actions a
                               WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'list_ids'
                                 AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3))) THEN
                IF v_sweep.state = 'pendiente' THEN
                    DELETE FROM mail.gmail_sweep_ids WHERE provider = 'gmail' AND account = v_acc;
                    UPDATE mail.gmail_sweeps SET state = 'listando', started_at = now(), finished_at = NULL, pages = 0,
                                                 listed = 0, marked = NULL, page_token = NULL, updated_at = now()
                     WHERE provider = 'gmail' AND account = v_acc;
                END IF;
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                VALUES ('gmail', v_acc, 'list_ids',
                        CASE WHEN v_sweep.state = 'listando' AND v_sweep.page_token IS NOT NULL
                             THEN jsonb_build_object('pageToken', v_sweep.page_token) ELSE '{}'::jsonb END,
                        'rule', 'mailhub-etiquetas');
                v_n := 1;
                v_motivo := 'comprobando_borrados';
            ELSE
                v_motivo := 'comprobando_borrados';
            END IF;
        ELSE
        DROP TABLE IF EXISTS pg_temp.plan_etiquetas;
        CREATE TEMP TABLE plan_etiquetas ON COMMIT DROP AS SELECT * FROM mail.gmail_label_plan(v_acc);
        SELECT count(*) INTO v_pend FROM plan_etiquetas;

        IF v_budget <= 0 THEN
            v_motivo := 'tope_etiquetas_24h';
        ELSIF EXISTS (SELECT 1 FROM mail.actions a
                       WHERE a.provider = 'gmail' AND a.account = v_acc AND a.rule = 'mailhub-etiquetas'
                         AND a.status = 'error' AND a.updated_at > now() - interval '10 minutes'
                         AND (mail.gmail_label_retry_error(a.last_error) OR coalesce(a.last_error, '') ~* '(reconnect|invalid_grant|HTTP 401)')
                         AND coalesce(a.last_error, '') !~* 'invalid label') THEN
            v_motivo := 'backoff_api';
        ELSIF EXISTS (SELECT 1 FROM mail.actions a
                       WHERE a.provider = 'gmail' AND a.account = v_acc AND a.rule = 'mailhub-etiquetas'
                         AND a.action IN ('sync_labels', 'create_label', 'patch_label', 'check_label', 'delete_label')
                         AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3))) THEN
            v_motivo := 'esperando_etiquetas';
        ELSE
            -- 1. Todas las etiquetas de la taxonomía existen en Gmail (las padre primero). Si falta alguna, se leen las de
            -- Gmail (como mucho cada 30 min) y se crean las que sigan faltando, con su color.
            SELECT coalesce(array_agg(m.name ORDER BY position('/' IN m.name) > 0, m.orden), '{}') INTO v_unmapped
              FROM mail.gmail_managed_labels m
             WHERE m.kind = 'taxonomia'
               AND (v_papelera OR m.name <> '10 ARCHIVO Y CONTROL/Candidato a papelera')
               AND NOT EXISTS (SELECT 1 FROM mail.gmail_labels g WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = m.name);
            IF cardinality(v_unmapped) > 0 THEN
                IF NOT EXISTS (SELECT 1 FROM mail.actions a
                                WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'sync_labels'
                                  AND a.status = 'done' AND a.executed_at > now() - interval '30 minutes') THEN
                    INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                    VALUES ('gmail', v_acc, 'sync_labels', jsonb_build_object('names', v_names), 'rule', 'mailhub-etiquetas');
                    v_n := 1;
                    v_motivo := 'leyendo_etiquetas';
                ELSE
                    INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                    SELECT 'gmail', v_acc, 'create_label',
                           jsonb_build_object('name', m.name) || CASE WHEN m.bg IS NULL THEN '{}'::jsonb
                               ELSE jsonb_build_object('color', jsonb_build_object('backgroundColor', m.bg, 'textColor', m.fg)) END,
                           'rule', 'mailhub-etiquetas'
                      FROM unnest(v_unmapped) WITH ORDINALITY u (n, i)
                      JOIN mail.gmail_managed_labels m ON m.name = u.n
                     WHERE NOT EXISTS (SELECT 1 FROM mail.actions a
                                        WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'create_label'
                                          AND a.payload->>'name' = m.name AND a.status = 'error'
                                          AND a.created_at > now() - interval '1 hour')
                     ORDER BY u.i
                     LIMIT v_budget;
                    GET DIAGNOSTICS v_n = ROW_COUNT;
                    v_motivo := CASE WHEN v_n > 0 THEN 'creando_etiquetas' ELSE 'esperando_etiquetas' END;
                END IF;
                v_budget := v_budget - v_n;
            END IF;

            -- 2. Colores: una sola vez por etiqueta que exista con otro color (si luego el usuario lo cambia, se respeta).
            IF v_budget > 0 AND cardinality(v_unmapped) = 0 THEN
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                SELECT 'gmail', v_acc, 'patch_label',
                       jsonb_build_object('labelId', g.label_id, 'name', m.name,
                                          'color', jsonb_build_object('backgroundColor', m.bg, 'textColor', m.fg)),
                       'rule', 'mailhub-etiquetas'
                  FROM mail.gmail_managed_labels m
                  JOIN mail.gmail_labels g ON g.provider = 'gmail' AND g.account = v_acc AND g.name = m.name
                 WHERE m.bg IS NOT NULL AND (g.bg IS DISTINCT FROM m.bg OR g.fg IS DISTINCT FROM m.fg)
                   AND NOT EXISTS (SELECT 1 FROM mail.actions a
                                    WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'patch_label'
                                      AND a.payload->>'name' = m.name
                                      AND (a.status = 'done' OR a.created_at > now() - interval '6 hours'))
                 ORDER BY m.orden
                 LIMIT v_budget;
                GET DIAGNOSTICS v_k = ROW_COUNT;
                v_n := v_n + v_k;
                v_budget := v_budget - v_k;
            END IF;

            -- 3. Un messages.modify por correo: añadir y quitar a la vez, del más reciente al más antiguo. Solo con todos
            -- los ids de lo que se añade; lo que se quita sin id (etiqueta ya borrada) se olvida en finish_action.
            IF v_budget > 0 THEN
                INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
                SELECT 'gmail', v_acc, p.email_id, 'add_labels',
                       jsonb_build_object('labelIds', to_jsonb(coalesce(ia.ids, '{}')), 'labelNames', to_jsonb(p.agregar),
                                          'removeLabelIds', to_jsonb(coalesce(iq.ids, '{}')), 'removeLabelNames', to_jsonb(p.quitar)),
                       'rule', 'mailhub-etiquetas'
                  FROM plan_etiquetas p
                  LEFT JOIN LATERAL (SELECT array_agg(g.label_id ORDER BY g.name) AS ids, count(*) AS n FROM mail.gmail_labels g
                                      WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = ANY (p.agregar)) ia ON true
                  LEFT JOIN LATERAL (SELECT array_agg(g.label_id ORDER BY g.name) AS ids FROM mail.gmail_labels g
                                      WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = ANY (p.quitar)) iq ON true
                 WHERE coalesce(ia.n, 0) = cardinality(p.agregar)
                 ORDER BY p.received_at DESC, p.email_id DESC
                 LIMIT v_budget;
                GET DIAGNOSTICS v_added = ROW_COUNT;
                v_n := v_n + v_added;
                v_budget := v_budget - v_added;
                IF v_added > 0 THEN
                    v_motivo := 'etiquetando';
                END IF;
            END IF;

            -- 4. Etiquetas antiguas que ningún correo conserva: comprobar en Gmail que están vacías y borrarlas
            -- (mailhub, la padre, la última).
            IF v_budget > 0 AND NOT EXISTS (SELECT 1 FROM plan_etiquetas p WHERE p.quitar && ARRAY(
                       SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'antigua')) THEN
                INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                SELECT 'gmail', v_acc,
                       CASE WHEN g.checked_at > now() - interval '30 minutes' AND g.messages_total = 0 THEN 'delete_label'
                            ELSE 'check_label' END,
                       jsonb_build_object('labelId', g.label_id, 'name', g.name), 'rule', 'mailhub-etiquetas'
                  FROM mail.gmail_labels g
                  JOIN mail.gmail_managed_labels m ON m.name = g.name AND m.kind = 'antigua'
                 WHERE g.provider = 'gmail' AND g.account = v_acc
                   AND NOT EXISTS (SELECT 1 FROM mail.gmail_label_applied ap JOIN mail.emails e ON e.id = ap.email_id
                                    WHERE ap.name = g.name AND e.provider = 'gmail' AND e.account = v_acc
                                      AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id))
                   AND (g.name <> 'mailhub' OR NOT EXISTS (SELECT 1 FROM mail.gmail_labels h
                                                           WHERE h.provider = 'gmail' AND h.account = v_acc AND h.name LIKE 'mailhub/%'))
                   -- Una con mensajes que no son de mailhub (puestos a mano) se deja: se vuelve a mirar cada 6 h.
                   AND (g.checked_at IS NULL OR g.messages_total = 0 OR g.checked_at < now() - interval '6 hours')
                   AND NOT EXISTS (SELECT 1 FROM mail.actions a
                                    WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action IN ('check_label', 'delete_label')
                                      AND a.payload->>'labelId' = g.label_id AND a.created_at > now() - interval '30 minutes'
                                      AND NOT (a.action = 'check_label' AND a.status = 'done'))
                 ORDER BY g.name = 'mailhub', g.name
                 LIMIT v_budget;
                GET DIAGNOSTICS v_k = ROW_COUNT;
                v_n := v_n + v_k;
                IF v_k > 0 AND v_motivo IS NULL THEN
                    v_motivo := 'borrando_antiguas';
                END IF;
            END IF;
            IF v_motivo IS NULL THEN
                v_motivo := CASE WHEN v_pend = 0 THEN 'al_dia' ELSE 'esperando_etiquetas' END;
            END IF;
        END IF;
        END IF;
        v_total := v_total + v_n;
        v_cuentas := v_cuentas || jsonb_build_object('encoladas', v_n, 'motivo', v_motivo, 'pendientes', v_pend - v_added,
                                                     'usadas_24h', v_used + v_n, 'tope_24h', v_cap);
    END LOOP;
    RETURN jsonb_build_object('encoladas', v_total, 'cuentas', v_cuentas);
END;
$$;

-- Una página del barrido (list_ids hecha): guarda los ids y pide la siguiente o termina (mail.gmail_sweep_finish).
CREATE OR REPLACE FUNCTION mail.gmail_sweep_page(p jsonb) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_a    mail.actions%ROWTYPE;
    v_next text := left(nullif(p->'result'->>'nextPageToken', ''), 500);
    v_n    int;
BEGIN
    SELECT * INTO v_a FROM mail.actions WHERE id = (p->>'id')::bigint;
    IF NOT FOUND OR v_a.action <> 'list_ids' OR NOT coalesce((p->>'ok')::boolean, false)
       OR NOT EXISTS (SELECT 1 FROM mail.gmail_sweeps s WHERE s.provider = v_a.provider AND s.account = v_a.account AND s.state = 'listando') THEN
        RETURN;
    END IF;
    IF jsonb_typeof(p->'result'->'ids') <> 'array' THEN
        UPDATE mail.gmail_sweeps SET state = 'sospechoso', finished_at = now(), marked = 0, updated_at = now()
         WHERE provider = v_a.provider AND account = v_a.account;
        RETURN;
    END IF;
    INSERT INTO mail.gmail_sweep_ids (provider, account, message_id)
    SELECT v_a.provider, v_a.account, i FROM jsonb_array_elements_text(p->'result'->'ids') i
     WHERE i ~ '^[A-Za-z0-9]{1,64}$'
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    UPDATE mail.gmail_sweeps SET pages = pages + 1, listed = listed + v_n, page_token = v_next, updated_at = now()
     WHERE provider = v_a.provider AND account = v_a.account;
    IF v_next IS NULL THEN
        PERFORM mail.gmail_sweep_finish(v_a.account);
    END IF;
END;
$$;

-- La de 028 y además: sync_labels y create_label guardan solo etiquetas administradas (con su color); patch_label su
-- color; check_label cuántos mensajes tiene; delete_label (o un 404 al comprobar o borrar) la olvida; un add_labels de
-- mailhub hecho actualiza mail.gmail_label_applied (pone labelNames y quita removeLabelNames).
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

    -- Lo que se quería quitar pero ya no tiene id en Gmail (etiqueta borrada): ya no está puesto.
    DELETE FROM mail.gmail_label_applied ap
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
       AND ap.email_id = a.email_id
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

-- La de 023 con p_account: cada workflow de Gmail (el 00 y los de cada cuenta extra, #797) reserva solo las acciones de
-- su cuenta; sin p_account, todas (04 separado). Los bloqueos de reenvíos (D35, inline, modo estricto) son los de 023.
DROP FUNCTION IF EXISTS mail.claim_actions(int);
CREATE OR REPLACE FUNCTION mail.claim_actions(p_limit int DEFAULT 20, p_account text DEFAULT NULL)
RETURNS TABLE (id bigint, provider text, account text, action text, payload jsonb, email jsonb)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
    v_forwards boolean := coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false);
    v_strict   boolean := coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'attachments_pipeline'), false);
    v_timeout  int := coalesce((SELECT s.value::int FROM mail.settings s WHERE s.key = 'attachments_pipeline_timeout_min'), 60);
    v_account  text := nullif(lower(btrim(coalesce(p_account, ''))), '');
BEGIN
    IF NOT v_forwards AND EXISTS (
        SELECT 1 FROM mail.actions a
         WHERE a.action = 'forward' AND a.status IN ('pending', 'error', 'running')
           AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3)
                OR (a.status = 'running' AND a.updated_at < now() - interval '15 minutes'))) THEN
        PERFORM pg_advisory_xact_lock(659035);
        WITH cerradas AS (
            SELECT a.id
              FROM mail.actions a
             WHERE a.action = 'forward'
               AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3)
                    OR (a.status = 'running' AND a.updated_at < now() - interval '15 minutes'))
             FOR UPDATE OF a SKIP LOCKED
        ), bloqueadas AS (
            UPDATE mail.actions a
               SET status = 'error', attempts = 99, last_error = mail.forwards_disabled_reason(), updated_at = now()
              FROM cerradas c
             WHERE a.id = c.id
            RETURNING a.email_id, a.last_error
        )
        INSERT INTO mail.notifications (email_id, rule, message)
        SELECT e.id, 'reenvios_desactivados',
               format('Reenvío NO enviado: "%s" coincide con una regla que reenvía, pero los reenvíos automáticos están desactivados (D35). Si quieres reenviarlo, hazlo tú a mano desde tu buzón.',
                      left(coalesce(e.subject, '(sin asunto)'), 100))
          FROM (SELECT DISTINCT b.email_id FROM bloqueadas b WHERE b.last_error = mail.forwards_disabled_reason()) b
          JOIN mail.emails e ON e.id = b.email_id
         WHERE NOT EXISTS (SELECT 1 FROM mail.notifications n WHERE n.email_id = e.id AND n.rule = 'reenvios_desactivados');
    END IF;

    WITH vencidas AS (
        SELECT a.id
          FROM mail.actions a
          JOIN mail.attachment_parts x ON x.email_id = a.email_id AND x.inline_missing > 0
         WHERE a.action = 'forward'
           AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3))
           AND a.created_at < now() - make_interval(mins => v_timeout)
         FOR UPDATE OF a, x SKIP LOCKED
    ), bloqueadas AS (
        UPDATE mail.actions a
           SET status = 'error', attempts = 99, last_error = 'bloqueado: imágenes inline sin obtener de Outlook',
               updated_at = now()
          FROM vencidas v
         WHERE a.id = v.id
        RETURNING a.email_id
    )
    INSERT INTO mail.notifications (email_id, rule, message)
    SELECT e.id, 'inline_bloqueado',
           format('Reenvío BLOQUEADO: "%s" tiene imágenes inline que no se pudieron obtener de Outlook y siguen sin escanear tras %s min. No se reenviará: reenvíalo a mano si es de confianza.',
                  left(coalesce(e.subject, '(sin asunto)'), 100), v_timeout)
      FROM (SELECT DISTINCT b.email_id FROM bloqueadas b) b
      JOIN mail.emails e ON e.id = b.email_id
     WHERE NOT EXISTS (SELECT 1 FROM mail.notifications n WHERE n.email_id = e.id AND n.rule = 'inline_bloqueado');

    IF v_strict THEN
        WITH vencidas AS (
            SELECT a.id
              FROM mail.actions a
             WHERE a.action = 'forward'
               AND (a.status = 'pending' OR (a.status = 'error' AND a.attempts < 3))
               AND a.created_at < now() - make_interval(mins => v_timeout)
               AND mail.attachments_incomplete(a.email_id)
             FOR UPDATE OF a SKIP LOCKED
        ), bloqueadas AS (
            UPDATE mail.actions a
               SET status = 'error', attempts = 99, last_error = 'bloqueado: adjuntos sin procesar (modo estricto)',
                   updated_at = now()
              FROM vencidas v
             WHERE a.id = v.id
            RETURNING a.email_id
        )
        INSERT INTO mail.notifications (email_id, rule, message)
        SELECT e.id, 'adjuntos_sin_procesar',
               format('Reenvío BLOQUEADO: los adjuntos de "%s" no se registraron en %s min. No se reenvía sin escanear: revisa 02 y 08.',
                      left(coalesce(e.subject, '(sin asunto)'), 100), v_timeout)
          FROM (SELECT DISTINCT b.email_id FROM bloqueadas b) b
          JOIN mail.emails e ON e.id = b.email_id;
    END IF;

    RETURN QUERY
    WITH picked AS (
        SELECT a.id
          FROM mail.actions a
          JOIN mail.accounts acc ON acc.provider = a.provider AND acc.address = a.account AND acc.enabled
         WHERE (a.status = 'pending'
                OR (a.status = 'error' AND a.attempts < 3 AND a.updated_at < now() - interval '5 minutes')
                OR (a.status = 'running' AND a.updated_at < now() - interval '15 minutes'))
           AND (v_account IS NULL OR a.account = v_account)
           AND (a.email_id IS NULL OR NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = a.email_id))
           AND (v_forwards OR a.action <> 'forward')
           AND (a.action <> 'forward' OR NOT EXISTS (
                   SELECT 1 FROM mail.attachments x
                    WHERE x.email_id = a.email_id
                      AND NOT mail.attachment_forwardable(x.status, x.av_scanned_at)))
           AND (a.action <> 'forward' OR NOT mail.inline_missing(a.email_id))
           AND (NOT v_strict OR a.action <> 'forward' OR NOT mail.attachments_incomplete(a.email_id))
         ORDER BY a.id
         LIMIT p_limit
         FOR UPDATE OF a SKIP LOCKED
    ), claimed AS (
        UPDATE mail.actions a
           SET status = 'running', attempts = a.attempts + 1, updated_at = now()
          FROM picked
         WHERE a.id = picked.id
        RETURNING a.*
    )
    SELECT c.id, c.provider, c.account, c.action, c.payload,
           CASE WHEN e.id IS NULL THEN NULL ELSE jsonb_build_object(
               'id', e.id, 'message_id', e.message_id, 'internet_message_id', e.internet_message_id,
               'thread_id', e.thread_id, 'from_addr', e.from_addr, 'from_name', e.from_name,
               'to_addrs', e.to_addrs, 'subject', e.subject, 'body_text', e.body_text,
               'labels', e.labels, 'received_at', e.received_at) END
      FROM claimed c
      LEFT JOIN mail.emails e ON e.id = c.email_id
     ORDER BY c.id;
END;
$$;

-- Ningún nombre de etiqueta escrito en las funciones de la taxonomía puede faltar en la lista administrada.
DO $$
DECLARE
    v_falta text;
BEGIN
    SELECT string_agg(DISTINCT m[1], ', ') INTO v_falta
      FROM (SELECT pg_get_functiondef(f.oid) AS def FROM pg_proc f
             WHERE f.pronamespace = 'mail'::regnamespace
               AND f.proname IN ('taxonomy_det', 'taxonomy_labels', 'taxonomy_candidate')) d
     CROSS JOIN LATERAL regexp_matches(d.def, '''((?:0[1-9]|10) [^''/]+/[^'']+)''', 'g') m
     WHERE m[1] NOT IN (SELECT name FROM mail.gmail_managed_labels WHERE kind = 'taxonomia' AND auto);
    IF v_falta IS NOT NULL THEN
        RAISE EXCEPTION 'Etiquetas de la taxonomia sin dar de alta en mail.gmail_managed_labels: %', v_falta;
    END IF;
END $$;

REVOKE ALL ON FUNCTION mail.gmail_palette_ok(text), mail.email_domain(text), mail.taxonomy_domain_in(text, text),
    mail.email_is_mass(mail.emails), mail.taxonomy_det(mail.emails), mail.taxonomy_candidate(mail.emails), mail.taxonomy_version(),
    mail.taxonomy_labels(mail.emails), mail.claim_taxonomy(jsonb), mail.finish_taxonomy(jsonb),
    mail.gmail_label_plan(text), mail.gmail_labels_missing(text), mail.gmail_labels_to_remove(text),
    mail.claim_actions(int, text), mail.action_gone(text), mail.gmail_sweep_finish(text), mail.gmail_sweep_page(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.gmail_palette_ok(text), mail.email_domain(text), mail.taxonomy_domain_in(text, text),
    mail.email_is_mass(mail.emails), mail.taxonomy_det(mail.emails), mail.taxonomy_candidate(mail.emails), mail.taxonomy_version(),
    mail.taxonomy_labels(mail.emails), mail.claim_taxonomy(jsonb), mail.finish_taxonomy(jsonb),
    mail.gmail_label_plan(text), mail.gmail_labels_missing(text), mail.gmail_labels_to_remove(text),
    mail.claim_actions(int, text), mail.action_gone(text), mail.gmail_sweep_finish(text), mail.gmail_sweep_page(jsonb) TO mail_app;
GRANT SELECT, INSERT ON mail.gmail_deleted TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.gmail_sweeps TO mail_app;
GRANT SELECT, INSERT, DELETE ON mail.gmail_sweep_ids TO mail_app;
GRANT SELECT ON mail.gmail_managed_labels, mail.taxonomy_domains TO mail_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mail.gmail_label_applied TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.taxonomy_results TO mail_app;
