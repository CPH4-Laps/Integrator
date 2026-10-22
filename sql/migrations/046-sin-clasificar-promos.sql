-- 046: los «Sin clasificar» reciben categoría y las promociones disfrazadas de «gratis» dejan de ser cursos o
-- herramientas gratis (#871, peticiones del usuario del 22-oct, 07:27 y 07:32). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * Notas de Apple guardadas por IMAP en Gmail (cabecera X-Uniform-Type-Identifier com.apple.mail-note, remitente la
--     propia cuenta o vacío, fuera de INBOX): eran el 87 % de los «Sin clasificar». Van a 10 ARCHIVO Y CONTROL/Referencia
--     futura (desde ahora mailhub puede ponerla, solo por esta regla) y no pasan por la IA 17.
--   * mail.sender_rules: reglas por dominio de remitente y cuenta, como DATOS de la base (los dominios del buzón nunca van
--     al repo). origen 'dominio': las propone mail.sender_rules_proponer a partir de agregados (dominio con al menos N
--     correos y una etiqueta mayoritaria en el resto de su correo) y las activa mail.sender_rules_aplicar; las gestiona
--     scripts\reglas-remitente.ps1. origen 'promo': un remitente con muchas promociones disfrazadas (CA6), se activa solo.
--     Nunca para webmail personal ni el dominio de la cuenta. taxonomy_det las usa si nada más da contexto.
--   * Promoción disfrazada: mail.promo_patterns (patrones ES/EN ajustables, fuerza fuerte, debil, gratis o gratis_fuerte)
--     y mail.email_promo (señales de cada correo, calculadas al guardarlo; mail.promo_recalcular() tras cambiar
--     patrones). mail.email_is_promo: alguna señal fuerte (descuento porcentual, precio o moneda, cupón, pago o
--     membresía, prueba con tarjeta), o una débil (urgencia) en Promociones, o un remitente 'promo' sin evidencia fuerte
--     de gratuidad. Si lo es, taxonomy_labels cambia Cursos, Cursos gratis, Webinars y Lectura pendiente por 08
--     Marketing y promociones (y Candidato a papelera si la cuenta lo tiene); finish_interest no deja ia:curso-gratis ni
--     ia:herramienta-gratis; un disparador de mail.study_extractions pasa a 'pago' el recurso de la guía.
--     Tras aplicarla: scripts\reglas-remitente.ps1 -RecalcularPromo (señales de todo el correo, ~70 s, fuera de la
--     transacción) y -Proponer / -Aplicar para las reglas por dominio.
--   * Prompts: tax-v2 (17) solo vuelve a mirar los tax-v1 que quedaron sin categoría y sin contexto determinista;
--     int-v3 (16) y est-v3 (guía) no repiten lo ya clasificado con la versión anterior (lo corrige lo determinista).
--     panel.estado() y obs.ia() cuentan como pendiente de 16 el correo sin ninguna fila, no el de otra versión.
--   * Lo ya guardado se corrige aquí mismo (señales, remitentes 'promo', intereses y guía); las etiquetas de Gmail las
--     cambia 04 por el camino de siempre (solo administradas, tope por cuenta, nunca archivar, leído, papelera ni
--     reenviar).
-- Deshacer: sql/deshacer/046-sin-clasificar-promos.sql.

\set ON_ERROR_STOP on

-- Ajustes (los cambia el superusuario; scripts\reglas-remitente.ps1 los muestra).
INSERT INTO mail.settings (key, value) VALUES
    ('reglas_remitente_min', '5'),
    ('reglas_remitente_proporcion', '0.6'),
    ('promo_remitente_min', '3'),
    ('promo_remitente_proporcion', '0.5')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION mail.ajuste_num(p_key text, p_defecto numeric) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT coalesce((SELECT s.value::numeric FROM mail.settings s WHERE s.key = p_key AND s.value ~ '^[0-9]+(\.[0-9]+)?$'), p_defecto);
$$;

-- Notas de Apple (no son correo). La cabecera sola no basta: alguien podría enviarla en un correo.
UPDATE mail.gmail_managed_labels SET auto = true WHERE name = '10 ARCHIVO Y CONTROL/Referencia futura';
CREATE OR REPLACE FUNCTION mail.email_is_apple_note(e mail.emails) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(e.raw->'headers'->>'x-uniform-type-identifier', '') ~* 'com\.apple\.mail-note'
       AND (coalesce(e.from_addr, '') = '' OR lower(e.from_addr) = lower(e.account))
       AND NOT coalesce('INBOX' = ANY (e.labels), false);
$$;

-- Webmail personal: nunca una regla por dominio.
CREATE OR REPLACE FUNCTION mail.webmail_domain(p_domain text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_domain, '') ~ ('(^|\.)(gmail\.com|googlemail\.com|hotmail\.[a-z.]+|outlook\.[a-z.]+|live\.[a-z.]+|msn\.com'
                                     '|yahoo\.[a-z.]+|ymail\.com|icloud\.com|me\.com|mac\.com|aol\.com|proton(mail)?\.[a-z.]+|pm\.me'
                                     '|gmx\.[a-z.]+|zoho\.com|mail\.com|yandex\.[a-z.]+|tutanota\.[a-z.]+)$');
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Promoción disfrazada: patrones (datos, ajustables) y señales por correo.
CREATE TABLE IF NOT EXISTS mail.promo_patterns (
    senal      text PRIMARY KEY CHECK (senal ~ '^[a-z_]{1,30}$'),
    fuerza     text NOT NULL CHECK (fuerza IN ('fuerte', 'debil', 'gratis', 'gratis_fuerte')),
    regex      text NOT NULL CHECK (length(regex) BETWEEN 3 AND 4000),
    activo     boolean NOT NULL DEFAULT true,
    nota       text CHECK (length(nota) <= 300),
    updated_at timestamptz NOT NULL DEFAULT now()
);
-- Una expresión inválida no puede llegar a la tabla (rompería el guardado de correo).
CREATE OR REPLACE FUNCTION mail.promo_patterns_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM '' ~ NEW.regex;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS promo_patterns_check ON mail.promo_patterns;
CREATE TRIGGER promo_patterns_check BEFORE INSERT OR UPDATE ON mail.promo_patterns
    FOR EACH ROW EXECUTE FUNCTION mail.promo_patterns_check();

-- Se aplican sobre asunto y cuerpo en minúsculas, sin tildes y con los espacios colapsados (mail.promo_norm). Las copias
-- de las 'fuerte' en prompts/tax-v2, int-v3 y est-v3 (validacion.js) solo filtran antes; la que decide es esta tabla.
INSERT INTO mail.promo_patterns (senal, fuerza, regex, nota) VALUES
    ('descuento_pct', 'fuerte',
     '\m[1-9][0-9]? ?% ?(de )?(descuento|dcto|off|de beca|beca)|(descuento|discount|dcto|beca|scholarship|ahorra|save) (del? |of |up to |hasta (el )?)?[1-9][0-9]? ?%',
     'descuento o beca parcial en porcentaje (1-99 %): «50 % de descuento», «beca del 70 %»'),
    ('precio', 'fuerte',
     '\m(us|usd|cop|mxn|ars|clp|pen|eur)\$ ?[1-9]|\m(usd|cop|mxn|ars|clp|pen|eur) ?[1-9]|\$ ?[1-9]|€ ?[1-9]|\m[1-9][0-9.,]* ?(usd|cop|eur|dolares|pesos|euros)\M|\m[1-9][0-9.,]* ?€|precio (regular|normal|original|especial|final|de lista)|regular price|list price',
     'precio o moneda distinto de cero, «precio regular»'),
    ('cupon', 'fuerte',
     '\mcupon|\mcoupon|codigo (promocional|de descuento|promo)|promo ?code|discount code|\muse code',
     'cupón o código promocional'),
    ('pago_membresia', 'fuerte',
     '\mmembresia|suscripcion (anual|mensual|premium|pro)\M|\mplan (pro|premium|anual|mensual|plus)\M|pago unico|meses sin intereses|compra (ahora|ya)\M|buy now|\mcheckout|tarjeta de credito|credit card|free trial|prueba (gratis|gratuita) de [0-9]+|[0-9]+ dias (gratis|de prueba)',
     'pago, membresía o prueba gratuita que pasa a pago'),
    ('urgencia', 'debil',
     'ultimas? horas|solo (por )?hoy|cupos limitados|plazas limitadas|ultimos cupos|ultima oportunidad|termina (hoy|manana|esta noche)|quedan [0-9]+ (horas|dias|cupos|plazas)|tiempo limitado|oferta (valida|por tiempo)|cuenta regresiva|last chance|ends (today|tonight)|only today|limited time|final hours|last day to',
     'urgencia: solo cuenta junto con la categoría Promociones de Gmail'),
    ('gratis', 'gratis',
     '\mgratis\M|\mgratuit[oa]s?\M|sin cost[oe]|\mfree\M|no cost|\mbecas?\M|\mbecad[oa]s?\M|scholarships?|fellowships?|sin cargo',
     'el correo dice gratis o beca'),
    ('gratis_fuerte', 'gratis_fuerte',
     '100 ?% (gratis|gratuit[oa]|free|financiad[oa])|totalmente (gratis|gratuit[oa]|financiad[oa])|completamente (gratis|gratuit[oa])|sin costo alguno|beca (completa|total|del 100)|full scholarship|fully funded|completely free|totally free|free of charge',
     'evidencia fuerte de gratuidad (salva a un remitente promo si no hay señales fuertes)')
ON CONFLICT (senal) DO NOTHING;

CREATE OR REPLACE FUNCTION mail.promo_norm(p text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT regexp_replace(lower(translate(coalesce(p, ''), 'ÁÉÍÓÚÜÑÀÈÌÒÙáéíóúüñàèìòù', 'AEIOUUNAEIOUaeiouunaeiou')), '\s+', ' ', 'g');
$$;

CREATE OR REPLACE FUNCTION mail.promo_senales(p_subject text, p_body text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(p.senal ORDER BY p.senal), '{}')
      FROM mail.promo_patterns p,
           (SELECT mail.promo_norm(coalesce(p_subject, '') || ' ' || left(coalesce(p_body, ''), 8000)) AS x) t
     WHERE p.activo AND t.x ~ p.regex;
$$;

CREATE TABLE IF NOT EXISTS mail.email_promo (
    email_id    bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    senales     text[] NOT NULL DEFAULT '{}',
    computed_at timestamptz NOT NULL DEFAULT now()
);

-- Al guardar o cambiar asunto o cuerpo. Un fallo aquí nunca impide guardar el correo.
CREATE OR REPLACE FUNCTION mail.emails_promo_cache() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        INSERT INTO mail.email_promo (email_id, senales) VALUES (NEW.id, mail.promo_senales(NEW.subject, NEW.body_text))
        ON CONFLICT (email_id) DO UPDATE SET senales = EXCLUDED.senales, computed_at = now();
    EXCEPTION WHEN OTHERS THEN
        NULL;
    END;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS emails_promo_insert ON mail.emails;
CREATE TRIGGER emails_promo_insert AFTER INSERT ON mail.emails
    FOR EACH ROW EXECUTE FUNCTION mail.emails_promo_cache();
DROP TRIGGER IF EXISTS emails_promo_update ON mail.emails;
CREATE TRIGGER emails_promo_update AFTER UPDATE OF subject, body_text ON mail.emails
    FOR EACH ROW WHEN (OLD.subject IS DISTINCT FROM NEW.subject OR OLD.body_text IS DISTINCT FROM NEW.body_text)
    EXECUTE FUNCTION mail.emails_promo_cache();

CREATE OR REPLACE FUNCTION mail.email_promo_senales(e mail.emails) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce((SELECT x.senales FROM mail.email_promo x WHERE x.email_id = e.id), mail.promo_senales(e.subject, e.body_text));
$$;

-- Tras cambiar mail.promo_patterns (superusuario): vuelve a calcular las señales de todo el correo guardado.
CREATE OR REPLACE FUNCTION mail.promo_recalcular() RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    INSERT INTO mail.email_promo AS x (email_id, senales)
    SELECT e.id, mail.promo_senales(e.subject, e.body_text) FROM mail.emails e
    ON CONFLICT (email_id) DO UPDATE SET senales = EXCLUDED.senales, computed_at = now()
     WHERE x.senales IS DISTINCT FROM EXCLUDED.senales;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Reglas por remitente (datos de la base; nunca en el repo).
CREATE TABLE IF NOT EXISTS mail.sender_rules (
    id         bigserial PRIMARY KEY,
    account_id int NOT NULL REFERENCES mail.accounts (id) ON DELETE CASCADE,
    domain     text NOT NULL CHECK (domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
    origen     text NOT NULL CHECK (origen IN ('dominio', 'promo', 'manual')),
    label      text NOT NULL REFERENCES mail.gmail_managed_labels (name) ON UPDATE CASCADE,
    estado     text NOT NULL DEFAULT 'propuesta' CHECK (estado IN ('propuesta', 'activa', 'descartada')),
    correos    int NOT NULL DEFAULT 0 CHECK (correos >= 0),
    proporcion numeric(4, 3) CHECK (proporcion BETWEEN 0 AND 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (account_id, domain, origen)
);
CREATE INDEX IF NOT EXISTS sender_rules_activas_idx ON mail.sender_rules (account_id) WHERE estado = 'activa';

CREATE OR REPLACE FUNCTION mail.sender_rules_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM mail.gmail_managed_labels m
                    WHERE m.name = NEW.label AND m.kind = 'taxonomia' AND m.auto AND m.name !~ '^01 '
                      AND m.name NOT IN ('10 ARCHIVO Y CONTROL/Sin clasificar', '10 ARCHIVO Y CONTROL/Candidato a papelera',
                                         '10 ARCHIVO Y CONTROL/Referencia futura')) THEN
        RAISE EXCEPTION 'sender_rules: etiqueta no permitida para una regla por remitente';
    END IF;
    IF NEW.origen = 'promo' AND NEW.label <> '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones' THEN
        RAISE EXCEPTION 'sender_rules: una regla promo solo pone Marketing y promociones';
    END IF;
    IF mail.webmail_domain(NEW.domain)
       OR EXISTS (SELECT 1 FROM mail.accounts a WHERE a.id = NEW.account_id AND mail.email_domain(a.address) = NEW.domain) THEN
        RAISE EXCEPTION 'sender_rules: dominio de webmail personal o de la propia cuenta';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS sender_rules_check ON mail.sender_rules;
CREATE TRIGGER sender_rules_check BEFORE INSERT OR UPDATE ON mail.sender_rules
    FOR EACH ROW EXECUTE FUNCTION mail.sender_rules_check();

CREATE OR REPLACE FUNCTION mail.sender_rule_match(p_domain text, p_rule text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT p_domain <> '' AND (p_domain = p_rule OR right(p_domain, length(p_rule) + 1) = '.' || p_rule);
$$;

-- Etiqueta de la regla activa más específica para el remitente del correo (manual antes que dominio y que promo).
CREATE OR REPLACE FUNCTION mail.sender_rule_label(e mail.emails) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT r.label
      FROM mail.sender_rules r JOIN mail.accounts a ON a.id = r.account_id
     WHERE r.estado = 'activa' AND a.provider = e.provider AND a.address = e.account
       AND mail.sender_rule_match(mail.email_domain(e.from_addr), r.domain)
     ORDER BY length(r.domain) DESC, CASE r.origen WHEN 'manual' THEN 0 WHEN 'dominio' THEN 1 ELSE 2 END
     LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION mail.email_is_promo(e mail.emails) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
DECLARE
    s text[] := mail.email_promo_senales(e);
BEGIN
    IF s && ARRAY(SELECT p.senal FROM mail.promo_patterns p WHERE p.activo AND p.fuerza = 'fuerte') THEN
        RETURN true;
    END IF;
    IF s && ARRAY(SELECT p.senal FROM mail.promo_patterns p WHERE p.activo AND p.fuerza = 'debil')
       AND (coalesce('CATEGORY_PROMOTIONS' = ANY (e.labels), false) OR coalesce('promocion' = ANY (e.tags), false)) THEN
        RETURN true;
    END IF;
    RETURN EXISTS (SELECT 1 FROM mail.sender_rules r JOIN mail.accounts a ON a.id = r.account_id
                    WHERE r.origen = 'promo' AND r.estado = 'activa' AND a.provider = e.provider AND a.address = e.account
                      AND mail.sender_rule_match(mail.email_domain(e.from_addr), r.domain))
       AND NOT s && ARRAY(SELECT p.senal FROM mail.promo_patterns p WHERE p.activo AND p.fuerza = 'gratis_fuerte');
END;
$$;

-- Remitentes promocionales (CA6): dominio con al menos promo_remitente_min correos «gratis» que venden y una
-- proporción promo_remitente_proporcion de sus «gratis». Se activan solos (una 'descartada' por el usuario se respeta).
-- Sin argumentos, todas las cuentas y dominios.
CREATE OR REPLACE FUNCTION mail.sender_promo_refresh(p_account_id int DEFAULT NULL, p_domain text DEFAULT NULL) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_min    int := mail.ajuste_num('promo_remitente_min', 3);
    v_ratio  numeric := mail.ajuste_num('promo_remitente_proporcion', 0.5);
    v_gratis text[] := ARRAY(SELECT p.senal FROM mail.promo_patterns p WHERE p.activo AND p.fuerza = 'gratis');
    v_fuerte text[] := ARRAY(SELECT p.senal FROM mail.promo_patterns p WHERE p.activo AND p.fuerza = 'fuerte');
    v_n      int;
BEGIN
    WITH base AS MATERIALIZED (
        SELECT a.id AS acc, a.address, mail.email_domain(e.from_addr) AS dom, coalesce(x.senales, '{}') AS s,
               coalesce(e.tags, '{}') AS tags, coalesce(ir.result->>'promo_disfrazada', '') = 'true' AS ia_promo
          FROM mail.emails e
          JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
          LEFT JOIN mail.email_promo x ON x.email_id = e.id
          LEFT JOIN mail.interest_results ir ON ir.email_id = e.id
         WHERE (p_account_id IS NULL OR a.id = p_account_id)
           AND (p_domain IS NULL OR mail.email_domain(e.from_addr) = p_domain)
    ), g AS (
        SELECT b.acc, b.dom,
               count(*) FILTER (WHERE b.s && v_gratis OR b.tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis'] OR b.ia_promo) AS ng,
               count(*) FILTER (WHERE (b.s && v_gratis OR b.tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis'] OR b.ia_promo)
                                  AND (b.s && v_fuerte OR b.ia_promo)) AS nf
          FROM base b
         WHERE b.dom ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
           AND NOT mail.webmail_domain(b.dom) AND b.dom <> mail.email_domain(b.address)
         GROUP BY 1, 2
    )
    INSERT INTO mail.sender_rules AS r (account_id, domain, origen, label, estado, correos, proporcion)
    SELECT g.acc, g.dom, 'promo', '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones', 'activa', g.nf,
           round(g.nf::numeric / g.ng, 3)
      FROM g
     WHERE g.nf >= v_min AND g.nf >= g.ng * v_ratio
    ON CONFLICT (account_id, domain, origen) DO UPDATE
       SET correos = EXCLUDED.correos, proporcion = EXCLUDED.proporcion
     WHERE r.correos IS DISTINCT FROM EXCLUDED.correos OR r.proporcion IS DISTINCT FROM EXCLUDED.proporcion;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- Propuestas por dominio (CA2): en cada cuenta Gmail, dominios con al menos p_min correos clasificados cuya etiqueta
-- mayoritaria (en Gmail, sin 01, Sin clasificar, Candidato a papelera ni Referencia futura) tiene al menos p_ratio del
-- total clasificado. Solo los que tienen algún «Sin clasificar», salvo p_todos. Devuelve solo conteos.
CREATE OR REPLACE FUNCTION mail.sender_rules_proponer(p_min int DEFAULT NULL, p_ratio numeric DEFAULT NULL,
                                                      p_todos boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_min   int := coalesce(p_min, mail.ajuste_num('reglas_remitente_min', 5));
    v_ratio numeric := coalesce(p_ratio, mail.ajuste_num('reglas_remitente_proporcion', 0.6));
    v_res   jsonb;
BEGIN
    CREATE TEMP TABLE IF NOT EXISTS pg_temp.prop_remitente (acc int, dom text, label text, k int, c int) ON COMMIT DROP;
    TRUNCATE pg_temp.prop_remitente;
    WITH base AS MATERIALIZED (
        SELECT a.id AS acc, e.id, mail.email_domain(e.from_addr) AS dom, a.address
          FROM mail.emails e JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
         WHERE e.provider = 'gmail' AND NOT mail.email_is_apple_note(e)
           AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id)
    ), lab AS MATERIALIZED (
        SELECT b.acc, b.dom, b.id, ap.name
          FROM base b JOIN mail.gmail_label_applied ap ON ap.email_id = b.id
          JOIN mail.gmail_managed_labels m ON m.name = ap.name AND m.kind = 'taxonomia' AND m.auto
         WHERE ap.name !~ '^01 ' AND ap.name NOT IN ('10 ARCHIVO Y CONTROL/Sin clasificar', '10 ARCHIVO Y CONTROL/Candidato a papelera',
                                                      '10 ARCHIVO Y CONTROL/Referencia futura')
           AND b.dom ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
           AND NOT mail.webmail_domain(b.dom) AND b.dom <> mail.email_domain(b.address)
    ), k AS (
        SELECT acc, dom, count(DISTINCT id) AS k FROM lab GROUP BY 1, 2
    ), top AS (
        SELECT DISTINCT ON (l.acc, l.dom) l.acc, l.dom, l.name, count(DISTINCT l.id) AS c
          FROM lab l GROUP BY l.acc, l.dom, l.name ORDER BY l.acc, l.dom, count(DISTINCT l.id) DESC, l.name
    ), sc AS (
        SELECT DISTINCT b.acc, b.dom FROM base b
          JOIN mail.gmail_label_applied ap ON ap.email_id = b.id AND ap.name = '10 ARCHIVO Y CONTROL/Sin clasificar'
    )
    INSERT INTO pg_temp.prop_remitente
    SELECT t.acc, t.dom, t.name, k.k, t.c
      FROM top t JOIN k USING (acc, dom)
     WHERE k.k >= v_min AND t.c >= k.k * v_ratio
       AND (p_todos OR EXISTS (SELECT 1 FROM sc WHERE sc.acc = t.acc AND sc.dom = t.dom));
    INSERT INTO mail.sender_rules AS r (account_id, domain, origen, label, estado, correos, proporcion)
    SELECT acc, dom, 'dominio', label, 'propuesta', k, round(c::numeric / k, 3) FROM pg_temp.prop_remitente
    ON CONFLICT (account_id, domain, origen) DO UPDATE
       SET label = EXCLUDED.label, correos = EXCLUDED.correos, proporcion = EXCLUDED.proporcion,
           estado = CASE WHEN r.estado = 'descartada' THEN 'descartada'
                         WHEN r.estado = 'activa' AND r.label = EXCLUDED.label THEN 'activa' ELSE 'propuesta' END;
    SELECT jsonb_build_object('min', v_min, 'proporcion', v_ratio,
               'propuestas', (SELECT count(*) FROM pg_temp.prop_remitente),
               'por_etiqueta', coalesce((SELECT jsonb_object_agg(label, n) FROM (SELECT label, count(*) AS n FROM pg_temp.prop_remitente GROUP BY 1) z), '{}'),
               'por_cuenta', coalesce((SELECT jsonb_object_agg(acc::text, n) FROM (SELECT acc, count(*) AS n FROM pg_temp.prop_remitente GROUP BY 1) z), '{}'))
      INTO v_res;
    RETURN v_res;
END;
$$;

-- Activa propuestas (todas las de p_origen, o solo p_ids). Devuelve cuántas.
CREATE OR REPLACE FUNCTION mail.sender_rules_aplicar(p_ids bigint[] DEFAULT NULL, p_origen text DEFAULT 'dominio') RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    UPDATE mail.sender_rules SET estado = 'activa'
     WHERE estado = 'propuesta' AND origen = p_origen AND (p_ids IS NULL OR id = ANY (p_ids));
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

-- Resumen sin dominios: reglas por cuenta, origen, estado y etiqueta, y correos a los que afectan.
CREATE OR REPLACE FUNCTION mail.sender_rules_resumen() RETURNS TABLE (cuenta int, origen text, estado text, etiqueta text, reglas bigint, correos bigint)
LANGUAGE sql STABLE AS $$
    SELECT r.account_id, r.origen, r.estado, r.label, count(*), sum(r.correos)
      FROM mail.sender_rules r GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;
$$;

-- tax-v1 que quedó sin nada: lo vuelve a mirar tax-v2 (si sigue sin contexto determinista).
CREATE OR REPLACE FUNCTION mail.taxonomy_rerun(x mail.taxonomy_results) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT x.prompt_version <> mail.taxonomy_version() AND x.status = 'clasificado' AND cardinality(x.labels) = 0
       AND NOT x.pending_reply;
$$;

CREATE OR REPLACE FUNCTION mail.interest_version() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT 'int-v3'::text;
$$;

CREATE OR REPLACE FUNCTION mail.taxonomy_version() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT 'tax-v2'::text;
$$;

-- La de 035 (det-v1) con las notas de Apple y las reglas por remitente (#871).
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
    v_sr  text;
BEGIN
    -- Notas de Apple guardadas en Gmail (#871): no son correo; van a Referencia futura y no pasan por la IA.
    IF mail.email_is_apple_note(e) THEN
        RETURN ARRAY['10 ARCHIVO Y CONTROL/Referencia futura'];
    END IF;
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

    -- Regla por remitente (#871, mail.sender_rules, datos de la base): solo si nada de lo anterior da contexto.
    IF NOT EXISTS (SELECT 1 FROM unnest(r) x WHERE x !~ '^01 ' AND x <> '10 ARCHIVO Y CONTROL/Candidato a papelera') THEN
        v_sr := mail.sender_rule_label(e);
        IF v_sr IS NOT NULL THEN
            r := r || v_sr;
        END IF;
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

-- La de 035 sin las notas de Apple.
CREATE OR REPLACE FUNCTION mail.taxonomy_candidate(e mail.emails) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT NOT coalesce('STARRED' = ANY (e.labels), false)
       AND NOT mail.email_is_apple_note(e)
       AND coalesce(e.raw->'flag'->>'flagStatus', '') <> 'flagged'
       AND NOT coalesce(e.tags && ARRAY['seguridad', 'sospechoso-banco', 'banco', 'banco-posible'], false)
       AND (NOT mail.email_is_mass(e)
            OR (NOT (det && ARRAY['08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones', '08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales',
                                  '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines', '10 ARCHIVO Y CONTROL/Candidato a papelera'])
                AND NOT EXISTS (SELECT 1 FROM unnest(det) x WHERE x ~ '^0[2-79] ')))
      FROM (SELECT mail.taxonomy_det(e) AS det) x;
$$;

-- La de 036 con la promoción disfrazada y los resultados de tax-v1 que tax-v2 no repite.
CREATE OR REPLACE FUNCTION mail.taxonomy_labels(e mail.emails) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r       text[];
    x       mail.taxonomy_results%ROWTYPE;
    v_hay   boolean;
    v_final boolean;
    v_edu   text[] := ARRAY['03 EDUCACIÓN/Cursos', '03 EDUCACIÓN/Cursos gratis', '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars',
                            '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente'];
BEGIN
    IF coalesce('STARRED' = ANY (e.labels), false) OR coalesce(e.raw->'flag'->>'flagStatus', '') = 'flagged' THEN
        RETURN '{}';
    END IF;
    SELECT * INTO x FROM mail.taxonomy_results WHERE email_id = e.id;
    v_hay := FOUND;
    -- Un resultado de una versión anterior vale salvo que la nueva lo vaya a repetir (mail.taxonomy_rerun).
    v_final := v_hay AND (x.prompt_version = mail.taxonomy_version() OR NOT mail.taxonomy_rerun(x))
               AND (x.status IN ('sin_candidato', 'clasificado') OR (x.status = 'error' AND x.attempts >= 3));
    IF NOT v_final AND e.ingested_at >= now() - interval '6 hours' AND mail.taxonomy_candidate(e) THEN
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
    -- Promoción disfrazada (#871): un curso, una beca, un webinar o un recurso «gratis» que vende va a Marketing y
    -- promociones (y a Candidato a papelera si la cuenta lo tiene). Nunca los de banco, seguridad, facturas o pagos.
    IF r && v_edu AND NOT coalesce(e.tags && ARRAY['factura', 'banco', 'banco-posible', 'sospechoso-banco', 'seguridad'], false)
       AND NOT r && ARRAY['05 FINANZAS/Pagos', '06 COMPRAS Y SERVICIOS/Facturas', '06 COMPRAS Y SERVICIOS/Pedidos y envíos']
       AND mail.email_is_promo(e) THEN
        r := ARRAY(SELECT y FROM unnest(r) y WHERE y <> ALL (v_edu)) || '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'::text;
        IF coalesce((SELECT a.gmail_trash_candidates FROM mail.accounts a WHERE a.provider = e.provider AND a.address = e.account), true) THEN
            r := r || '10 ARCHIVO Y CONTROL/Candidato a papelera'::text;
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

-- La de 035 para tax-v2: señales para el prompt y solo repite lo que tax-v1 dejó sin nada.
CREATE OR REPLACE FUNCTION mail.claim_taxonomy(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version text := coalesce(nullif(p->>'prompt_version', ''), 'tax-v2');
    v_lote    int := CASE WHEN p->>'lote' ~ '^[0-9]{1,2}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 8 END;
    v_sin     int;
    v_correos jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(796034);
    INSERT INTO mail.taxonomy_results AS r (email_id, prompt_version, status)
    SELECT e.id, v_version, 'sin_candidato'
      FROM mail.emails e
     WHERE NOT EXISTS (SELECT 1 FROM mail.taxonomy_results x WHERE x.email_id = e.id)
       AND NOT mail.taxonomy_candidate(e)
    ON CONFLICT (email_id) DO UPDATE
       SET prompt_version = EXCLUDED.prompt_version, status = 'sin_candidato', labels = '{}', pending_reply = false,
           attempts = 0, last_error = NULL, updated_at = now();
    GET DIAGNOSTICS v_sin = ROW_COUNT;

    WITH c AS (
        SELECT e.id
          FROM mail.emails e
          LEFT JOIN mail.taxonomy_results x ON x.email_id = e.id
         WHERE (x.email_id IS NULL
                -- De otra versión: solo lo que quedó sin nada y sigue sin contexto determinista (#871), y los errores.
                OR (x.prompt_version <> v_version
                    AND (x.status IN ('error', 'en_curso')
                         OR (mail.taxonomy_rerun(x)
                             AND NOT EXISTS (SELECT 1 FROM unnest(mail.taxonomy_det(e)) y
                                              WHERE y !~ '^01 ' AND y <> '10 ARCHIVO Y CONTROL/Candidato a papelera'))))
                OR (x.prompt_version = v_version AND x.status = 'error' AND x.attempts < 3 AND x.updated_at < now() - interval '10 minutes')
                OR (x.prompt_version = v_version AND x.status = 'en_curso' AND x.updated_at < now() - interval '15 minutes' AND x.attempts < 3))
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
               'received_at', e.received_at, 'body_text', left(coalesce(e.body_text, e.snippet, ''), 6000),
               -- Señales de tax-v2: las calcula mailhub, van fuera de los delimitadores del correo.
               'senales', jsonb_build_object(
                   'dominio', mail.email_domain(e.from_addr),
                   'lista', coalesce(e.raw->'headers'->>'list-unsubscribe', '') <> '' OR coalesce(e.raw->'headers'->>'list-id', '') <> '',
                   'categoria_gmail', (SELECT l FROM unnest(e.labels) l WHERE l LIKE 'CATEGORY\_%' ORDER BY l LIMIT 1),
                   'automatico', lower(split_part(coalesce(e.from_addr, ''), '@', 1)) ~ '(no-?reply|do-?not-?reply|notific|notify|alert|mailer|bounce)'))
               ORDER BY e.received_at DESC), '[]'::jsonb)
      INTO v_correos
      FROM u JOIN mail.emails e ON e.id = u.email_id;
    UPDATE mail.taxonomy_results SET status = 'error', updated_at = now(),
           last_error = coalesce(last_error, 'en_curso sin respuesta')
     WHERE status = 'en_curso' AND attempts >= 3 AND updated_at < now() - interval '15 minutes';
    RETURN jsonb_build_object('correos', v_correos, 'sin_candidato', v_sin);
END;
$$;

-- La de 030 para int-v3: no repite lo ya clasificado con otra versión (salvo errores).
CREATE OR REPLACE FUNCTION mail.claim_interest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version text := coalesce(nullif(p->>'prompt_version', ''), mail.interest_version());
    v_lote    int := CASE WHEN p->>'lote' ~ '^[0-9]{1,2}$' THEN least(greatest((p->>'lote')::int, 1), 20) ELSE 6 END;
    v_sin     int;
    v_correos jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(774030);
    -- Los que no pasan el prefiltro (o son de banco, seguridad o facturas): anotados y nunca a Ollama.
    WITH nuevos AS MATERIALIZED (
        SELECT e.id, e.subject, e.body_text, e.tags
          FROM mail.emails e
         -- #871: lo ya clasificado con otra versión no se repite (lo corrige lo determinista).
         WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results x WHERE x.email_id = e.id)
    )
    INSERT INTO mail.interest_results AS r (email_id, prompt_version, status)
    SELECT n.id, v_version, 'sin_candidato'
      FROM nuevos n
     WHERE mail.interest_excluded(n.tags) OR NOT mail.interest_prefilter(n.subject, n.body_text)
    ON CONFLICT (email_id) DO UPDATE
       SET prompt_version = EXCLUDED.prompt_version, status = 'sin_candidato', attempts = 0, last_error = NULL,
           updated_at = now();
    GET DIAGNOSTICS v_sin = ROW_COUNT;

    WITH pend AS MATERIALIZED (
        SELECT e.id, e.received_at, e.subject, e.body_text, e.tags
          FROM mail.emails e
          LEFT JOIN mail.interest_results x ON x.email_id = e.id
         WHERE x.email_id IS NULL OR (x.prompt_version <> v_version AND x.status IN ('error', 'en_curso'))
            OR (x.status = 'error' AND x.attempts < 3 AND x.updated_at < now() - interval '10 minutes')
            OR (x.status = 'en_curso' AND x.updated_at < now() - interval '15 minutes' AND x.attempts < 3)
    ), c AS (
        SELECT p.id FROM pend p
         WHERE NOT mail.interest_excluded(p.tags) AND mail.interest_prefilter(p.subject, p.body_text)
         ORDER BY p.received_at DESC, p.id DESC
         LIMIT v_lote
    ), u AS (
        INSERT INTO mail.interest_results AS r (email_id, prompt_version, status, attempts)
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
    -- Los que agotaron los intentos quedan en error para siempre (hasta otra versión del prompt).
    UPDATE mail.interest_results SET status = 'error', updated_at = now(),
           last_error = coalesce(last_error, 'en_curso sin respuesta')
     WHERE status = 'en_curso' AND attempts >= 3 AND updated_at < now() - interval '15 minutes';
    RETURN jsonb_build_object('correos', v_correos, 'sin_candidato', v_sin);
END;
$$;

-- La de 033 con p.compatibles: las extracciones de esas versiones se conservan (est-v3 reutiliza las de est-v2).
CREATE OR REPLACE FUNCTION mail.study_prefilter(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_version  text := coalesce(nullif(p->>'prompt_version', ''), 'est-v1');
    v_pre      text := coalesce(nullif(p->>'prefiltro', ''), 'pre-v1');
    v_regen    boolean := coalesce((p->>'regenerar')::boolean, false);
    v_desde    timestamptz := CASE WHEN p->>'desde' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN (p->>'desde')::date::timestamptz END;
    v_umbral   float8 := CASE WHEN p->>'umbral' ~ '^(0(\.[0-9]+)?|1(\.0+)?)$' THEN (p->>'umbral')::float8 ELSE 0.55 END;
    v_min_b    int := CASE WHEN p->>'min_terminos' ~ '^[0-9]{1,2}$' THEN (p->>'min_terminos')::int ELSE 2 END;
    v_min_c    int := CASE WHEN p->>'min_terminos_promo' ~ '^[0-9]{1,2}$' THEN (p->>'min_terminos_promo')::int ELSE 4 END;
    v_semillas public.halfvec(1024)[];
    v_res      jsonb;
    -- #871: versiones anteriores con el mismo esquema cuyo resultado se conserva (no se vuelve a extraer).
    v_compat   text[] := CASE WHEN jsonb_typeof(p->'compatibles') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p->'compatibles')) ELSE '{}' END;
BEGIN
    PERFORM pg_advisory_xact_lock(787033);
    IF jsonb_typeof(p->'semillas') = 'array' AND jsonb_array_length(p->'semillas') > 0 THEN
        SELECT array_agg(x::text::public.halfvec(1024)) INTO v_semillas FROM jsonb_array_elements(p->'semillas') x;
    END IF;
    WITH base AS MATERIALIZED (
        SELECT e.id, e.tags, coalesce(e.subject, '') || ' ' || left(coalesce(e.body_text, e.snippet, ''), 20000) AS texto
          FROM mail.emails e
          LEFT JOIN mail.study_extractions x0 ON x0.email_id = e.id
         WHERE (v_desde IS NULL OR e.received_at >= v_desde)
           AND (x0.email_id IS NULL OR v_regen OR (x0.prompt_version <> v_version AND NOT (x0.prompt_version = ANY (v_compat) AND x0.status IN ('extraido', 'descartado'))) OR x0.prefilter_version <> v_pre
                -- Un correo descartado que luego recibe etiquetas (16, 03) se vuelve a mirar.
                OR (x0.status = 'descartado' AND e.updated_at > x0.updated_at))
           AND (x0.status IS DISTINCT FROM 'en_curso' OR x0.updated_at < now() - interval '15 minutes')
    ), g AS (
        SELECT b.id, b.texto,
               CASE WHEN b.tags && ARRAY['banco', 'banco-posible', 'sospechoso-banco', 'factura', 'seguridad'] THEN 'excluido'
                    WHEN b.tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis', 'ia:webinar-grabado', 'ia:webinar-proximo'] THEN 'a'
                    WHEN b.tags && ARRAY['promocion', 'apps', 'redes', 'candidato-papelera'] THEN 'c'
                    ELSE 'b' END AS grupo
          FROM base b
    ), t AS (
        SELECT g.id, g.grupo, CASE WHEN g.grupo IN ('b', 'c') THEN mail.study_tech_terms(g.texto) ELSE 0 END AS terminos,
               CASE g.grupo WHEN 'b' THEN v_min_b ELSE v_min_c END AS minimo
          FROM g
    ), s AS (
        SELECT t.*,
               CASE WHEN t.grupo IN ('b', 'c') AND t.terminos < t.minimo AND v_semillas IS NOT NULL THEN
                    (SELECT max(1 - (ch.embedding <=> sd.v)) FROM mail.chunks ch CROSS JOIN unnest(v_semillas) sd(v)
                      WHERE ch.email_id = t.id AND ch.attachment_id IS NULL) END AS sim
          FROM t
    ), d AS (
        SELECT s.id, CASE WHEN s.grupo = 'excluido' THEN 'excluido'
                          WHEN s.grupo = 'a' THEN 'etiqueta'
                          WHEN s.terminos >= s.minimo THEN 'terminos'
                          WHEN s.sim >= v_umbral + CASE s.grupo WHEN 'c' THEN 0.05 ELSE 0 END THEN 'similitud'
                          ELSE 'sin_senal' END AS motivo
          FROM s
    ), u AS (
        INSERT INTO mail.study_extractions AS x (email_id, prompt_version, prefilter_version, status, motivo)
        SELECT d.id, v_version, v_pre, CASE WHEN d.motivo IN ('excluido', 'sin_senal') THEN 'descartado' ELSE 'pendiente' END, d.motivo
          FROM d
        ON CONFLICT (email_id) DO UPDATE
           SET prompt_version = EXCLUDED.prompt_version, prefilter_version = EXCLUDED.prefilter_version,
               status = EXCLUDED.status, motivo = EXCLUDED.motivo, attempts = 0, last_error = NULL, model = NULL,
               input_sha256 = NULL, result = NULL, es_educativo = NULL, costo = NULL, nivel = NULL, tipo_recurso = NULL,
               main_url = NULL, injection = false, topic_embedding = NULL, embedding_model = NULL, embedding_sha256 = NULL,
               duration_ms = NULL, updated_at = now()
        RETURNING x.motivo
    )
    SELECT jsonb_build_object('evaluados', coalesce(sum(n), 0), 'por_motivo', coalesce(jsonb_object_agg(motivo, n), '{}'::jsonb))
      INTO v_res
      FROM (SELECT motivo, count(*) AS n FROM u GROUP BY motivo) z;
    RETURN v_res;
END;
$$;

-- La de 041: pendiente de 16 = correo sin ninguna fila (no de otra versión).
CREATE OR REPLACE FUNCTION obs.ia()
RETURNS TABLE (cola text, pendientes bigint, en_curso bigint, con_error bigint, hechos_1h bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT 'intereses',
           (SELECT count(*) FROM mail.emails e
             WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results r WHERE r.email_id = e.id)),
           count(*) FILTER (WHERE r.status = 'en_curso'),
           count(*) FILTER (WHERE r.status = 'error'),
           count(*) FILTER (WHERE r.status <> 'en_curso' AND r.updated_at > now() - interval '1 hour')
      FROM mail.interest_results r
    UNION ALL
    SELECT 'taxonomia',
           (SELECT count(*) FROM mail.emails e WHERE mail.taxonomy_labels(e) IS NULL),
           count(*) FILTER (WHERE r.status = 'en_curso'),
           count(*) FILTER (WHERE r.status = 'error'),
           count(*) FILTER (WHERE r.status IN ('clasificado', 'error') AND r.updated_at > now() - interval '1 hour')
      FROM mail.taxonomy_results r
    UNION ALL
    SELECT 'embeddings', (SELECT count(*) FROM mail.embedding_pending('qwen3-embedding:0.6b')), NULL, NULL, NULL;
$$;

-- La de 044 con la versión de 16 de mail.interest_version() y el mismo pendiente que obs.ia().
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
               'etiquetas', CASE WHEN a.provider = 'gmail' THEN (
                   SELECT jsonb_build_object('por_encolar', count(*) FILTER (WHERE cardinality(p.agregar) > 0),
                                             'por_quitar', count(*) FILTER (WHERE cardinality(p.quitar) > 0))
                     FROM mail.gmail_label_plan(a.address) p) || jsonb_build_object(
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
                'pendientes', (SELECT count(*) FROM mail.emails e WHERE mail.taxonomy_labels(e) IS NULL),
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

-- La de 030 y además (#871): un «gratis» que es promoción disfrazada no da ia:curso-gratis ni ia:herramienta-gratis,
-- queda marcado en el resultado y cuenta para el remitente promocional de su dominio.
CREATE OR REPLACE FUNCTION mail.finish_interest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_id    bigint := (p->>'email_id')::bigint;
    v_ok    boolean := coalesce((p->>'ok')::boolean, false);
    v_event date := CASE WHEN p->>'event_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN (p->>'event_date')::date END;
    v_rec   text := CASE WHEN p->>'recording_url' ~ '^https?://' THEN left(p->>'recording_url', 1000) END;
    v_main  text := CASE WHEN p->>'main_url' ~ '^https?://' THEN left(p->>'main_url', 1000) END;
    v_res   jsonb := CASE WHEN jsonb_typeof(p->'result') = 'object' THEN p->'result' END;
    v_tags  text[];
    v_e     mail.emails%ROWTYPE;
    v_promo boolean := false;
BEGIN
    IF NOT v_ok THEN
        UPDATE mail.interest_results
           SET status = 'error', last_error = left(coalesce(p->>'error', 'sin detalle'), 500), updated_at = now(),
               duration_ms = CASE WHEN p->>'duration_ms' ~ '^[0-9]{1,9}$' THEN (p->>'duration_ms')::int END
         WHERE email_id = v_id;
        RETURN jsonb_build_object('email_id', v_id, 'status', 'error');
    END IF;
    v_tags := mail.interest_tags(v_res, v_event,
                                 v_rec IS NOT NULL OR coalesce((v_res->>'grabacion_mencionada')::boolean, false),
                                 (now() AT TIME ZONE 'America/Bogota')::date);
    SELECT * INTO v_e FROM mail.emails WHERE id = v_id;
    IF coalesce(v_res->>'promo_disfrazada', '') = 'true' THEN
        v_promo := true;
    ELSIF v_tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis'] AND v_e.id IS NOT NULL THEN
        v_promo := mail.email_is_promo(v_e);
    END IF;
    IF v_promo THEN
        v_tags := ARRAY(SELECT t FROM unnest(v_tags) t WHERE t NOT IN ('ia:curso-gratis', 'ia:herramienta-gratis'));
        v_res := coalesce(v_res, '{}'::jsonb) || jsonb_build_object('promo_disfrazada', true, 'curso_gratis', false, 'herramienta_gratis', false);
    END IF;
    UPDATE mail.interest_results
       SET status = 'clasificado', prompt_version = coalesce(nullif(p->>'prompt_version', ''), prompt_version),
           model = left(p->>'model', 200),
           input_sha256 = CASE WHEN p ? 'entrada' THEN encode(sha256(convert_to(p->>'entrada', 'UTF8')), 'hex') END,
           result = v_res,
           tags = v_tags, event_date = v_event, recording_url = v_rec, main_url = v_main,
           injection = coalesce((p->>'injection')::boolean, false), last_error = NULL,
           duration_ms = CASE WHEN p->>'duration_ms' ~ '^[0-9]{1,9}$' THEN (p->>'duration_ms')::int END,
           updated_at = now()
     WHERE email_id = v_id;
    IF cardinality(v_tags) > 0 THEN
        PERFORM mail.apply_ai_result(jsonb_build_object('email_id', v_id, 'tags', to_jsonb(v_tags)));
    END IF;
    IF v_promo AND v_e.id IS NOT NULL THEN
        PERFORM mail.sender_promo_refresh((SELECT a.id FROM mail.accounts a WHERE a.provider = v_e.provider AND a.address = v_e.account),
                                          mail.email_domain(v_e.from_addr));
    END IF;
    RETURN jsonb_build_object('email_id', v_id, 'status', 'clasificado', 'tags', to_jsonb(v_tags), 'promo', v_promo);
END;
$$;

-- Guía de estudio: un recurso «gratis» o «sin precio indicado» de un correo que es promoción disfrazada pasa a 'pago'
-- (sea cual sea la versión del prompt que lo extrajo).
CREATE OR REPLACE FUNCTION mail.study_promo_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_e mail.emails%ROWTYPE;
BEGIN
    SELECT * INTO v_e FROM mail.emails WHERE id = NEW.email_id;
    IF FOUND AND mail.email_is_promo(v_e) THEN
        NEW.result := coalesce(NEW.result, '{}'::jsonb) || jsonb_build_object('promo_disfrazada', true, 'costo_modelo', NEW.costo);
        NEW.costo := 'pago';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS study_extractions_promo ON mail.study_extractions;
CREATE TRIGGER study_extractions_promo BEFORE INSERT OR UPDATE OF costo, status ON mail.study_extractions
    FOR EACH ROW WHEN (NEW.status = 'extraido' AND NEW.costo IN ('gratis', 'desconocido'))
    EXECUTE FUNCTION mail.study_promo_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Corrige lo ya guardado con las señales y los remitentes promocionales actuales (idempotente; la vuelve a llamar
-- scripts\reglas-remitente.ps1 -RecalcularPromo tras mail.promo_recalcular()). Solo quita «gratis»: si luego se
-- relajan los patrones, lo ya corregido no vuelve solo (deshacer: result->'tags_antes_promo').
CREATE OR REPLACE FUNCTION mail.promo_corregir() RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_int   int;
    v_tags  int;
    v_guia  int;
    v_antes int := (SELECT count(*) FROM mail.study_extractions WHERE result ? 'costo_modelo');
BEGIN
    PERFORM mail.sender_promo_refresh();
    WITH p AS (
        SELECT ir.email_id, ir.tags
          FROM mail.interest_results ir JOIN mail.emails e ON e.id = ir.email_id
         WHERE ir.tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis']
           AND coalesce(ir.result->>'promo_disfrazada', '') <> 'true'
           AND mail.email_is_promo(e)
    )
    UPDATE mail.interest_results ir
       SET tags = ARRAY(SELECT t FROM unnest(ir.tags) t WHERE t NOT IN ('ia:curso-gratis', 'ia:herramienta-gratis')),
           result = coalesce(ir.result, '{}'::jsonb) || jsonb_build_object('promo_disfrazada', true, 'curso_gratis', false,
                                                                            'herramienta_gratis', false, 'tags_antes_promo', to_jsonb(p.tags)),
           updated_at = now()
      FROM p
     WHERE ir.email_id = p.email_id;
    GET DIAGNOSTICS v_int = ROW_COUNT;

    UPDATE mail.emails e
       SET tags = ARRAY(SELECT t FROM unnest(e.tags) t WHERE t NOT IN ('ia:curso-gratis', 'ia:herramienta-gratis')), updated_at = now()
      FROM mail.interest_results ir
     WHERE ir.email_id = e.id AND ir.result->>'promo_disfrazada' = 'true'
       AND e.tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis'];
    GET DIAGNOSTICS v_tags = ROW_COUNT;

    -- Con los de 16 recién marcados, los remitentes promocionales otra vez.
    PERFORM mail.sender_promo_refresh();

    -- El disparador study_extractions_promo decide en cada fila.
    UPDATE mail.study_extractions SET costo = costo
     WHERE status = 'extraido' AND costo IN ('gratis', 'desconocido') AND NOT coalesce(result ? 'costo_modelo', false);
    v_guia := (SELECT count(*) FROM mail.study_extractions WHERE result ? 'costo_modelo') - v_antes;
    RETURN jsonb_build_object('intereses', v_int, 'correos_sin_gratis', v_tags, 'guia_a_pago', v_guia,
                              'remitentes_promo', (SELECT count(*) FROM mail.sender_rules WHERE origen = 'promo' AND estado = 'activa'));
END;
$$;

-- Señales, de momento, solo del correo que puede cambiar aquí (16, guía y etiquetas de educación o webinars): el resto
-- lo calcula después mail.promo_recalcular() fuera de esta transacción (~70 s para ~10 000 correos), y mientras tanto
-- mail.email_promo_senales las calcula al vuelo.
INSERT INTO mail.email_promo (email_id, senales)
SELECT e.id, mail.promo_senales(e.subject, e.body_text) FROM mail.emails e
 WHERE e.tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis', 'ia:webinar-proximo', 'ia:webinar-grabado', 'ia:webinar-vencido']
    OR EXISTS (SELECT 1 FROM mail.interest_results ir WHERE ir.email_id = e.id AND ir.status = 'clasificado')
    OR EXISTS (SELECT 1 FROM mail.study_extractions s WHERE s.email_id = e.id AND s.status = 'extraido')
    OR EXISTS (SELECT 1 FROM mail.gmail_label_applied ap WHERE ap.email_id = e.id
                  AND ap.name IN ('03 EDUCACIÓN/Cursos', '03 EDUCACIÓN/Cursos gratis', '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars',
                                  '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente'))
ON CONFLICT (email_id) DO NOTHING;

SELECT mail.promo_corregir();

-- Ningún nombre de etiqueta escrito en las funciones de la taxonomía puede faltar en la lista administrada (con auto).
DO $$
DECLARE
    v_falta text;
BEGIN
    SELECT string_agg(DISTINCT m[1], ', ') INTO v_falta
      FROM (SELECT pg_get_functiondef(f.oid) AS def FROM pg_proc f
             WHERE f.pronamespace = 'mail'::regnamespace
               AND f.proname IN ('taxonomy_det', 'taxonomy_labels', 'taxonomy_candidate', 'sender_promo_refresh')) d
     CROSS JOIN LATERAL regexp_matches(d.def, '''((?:0[1-9]|10) [^''/]+/[^'']+)''', 'g') m
     WHERE m[1] NOT IN (SELECT name FROM mail.gmail_managed_labels WHERE kind = 'taxonomia' AND auto);
    IF v_falta IS NOT NULL THEN
        RAISE EXCEPTION 'Etiquetas de la taxonomia sin dar de alta en mail.gmail_managed_labels: %', v_falta;
    END IF;
END $$;

REVOKE ALL ON FUNCTION mail.ajuste_num(text, numeric), mail.email_is_apple_note(mail.emails), mail.webmail_domain(text),
    mail.promo_norm(text), mail.promo_senales(text, text), mail.email_promo_senales(mail.emails), mail.promo_recalcular(),
    mail.sender_rule_match(text, text), mail.sender_rule_label(mail.emails), mail.email_is_promo(mail.emails),
    mail.sender_promo_refresh(int, text), mail.sender_rules_proponer(int, numeric, boolean), mail.sender_rules_aplicar(bigint[], text),
    mail.sender_rules_resumen(), mail.taxonomy_rerun(mail.taxonomy_results), mail.interest_version(), mail.promo_corregir() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.ajuste_num(text, numeric), mail.email_is_apple_note(mail.emails), mail.webmail_domain(text),
    mail.promo_norm(text), mail.promo_senales(text, text), mail.email_promo_senales(mail.emails),
    mail.sender_rule_match(text, text), mail.sender_rule_label(mail.emails), mail.email_is_promo(mail.emails),
    mail.sender_promo_refresh(int, text), mail.taxonomy_rerun(mail.taxonomy_results), mail.interest_version() TO mail_app;
-- mail_app (02, 16, 17, 04 y la guía con SET ROLE) lee patrones y reglas y mantiene la caché de señales y las reglas
-- promo; proponer, aplicar y recalcular solo el superusuario (scripts\reglas-remitente.ps1). mail_reader, nada.
GRANT SELECT ON mail.promo_patterns TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.email_promo TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.sender_rules TO mail_app;
GRANT USAGE ON SEQUENCE mail.sender_rules_id_seq TO mail_app;
REVOKE ALL ON mail.promo_patterns, mail.email_promo, mail.sender_rules FROM mail_reader;
