-- 058: regla persistente remitente -> tema de estudio y categoría de aprendizaje (#960, petición del usuario del 23-oct:
-- todo el correo de un remitente es de un tema y su contenido sirve para aprender). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada. No cambia nada hasta que se crea
-- una regla (scripts\reglas-tema-remitente.ps1).
--
--   * mail.sender_topic_rules: reglas del usuario por dirección exacta o por dominio (y sus subdominios), para todas las
--     cuentas o para una, con un tema de mail.tema_catalogo y una etiqueta de aprendizaje de la taxonomía 01-10. Son
--     DATOS de la base: las direcciones nunca van al repo y mail_reader no las lee.
--   * mail.taxonomy_labels pasa a ser un envoltorio: la de 047 sigue entera como mail.taxonomy_labels_base y, si el
--     correo tiene regla, se le añade la etiqueta de la regla y se le quitan Marketing y promociones, Candidato a
--     papelera, Boletines, Notificaciones automáticas y Sin clasificar (el resto se conserva; un destacado o marcado
--     sigue sin etiquetas). Sin regla, el resultado es exactamente el de antes. Gmail (04) y Outlook (categorías) lo
--     reflejan por el camino de siempre: tope de 24 h, freno, solo etiquetas administradas, nunca archivar ni borrar.
--     Una migración posterior que cambie la taxonomía debe redefinir mail.taxonomy_labels_base, no el envoltorio.
--   * Tema: mail.sender_topic_aplicar() deja en mail.tema_asignaciones el tema de la regla (posición 1, método
--     regla_remitente) a todo el correo guardado del remitente (salvo los que el usuario corrigió en el panel) y quita
--     las de reglas que ya no aplican; un disparador hace lo mismo con cada correo nuevo. informe-temas.js lo respeta.
--   * Guía: mail.sender_topic_estudio(versión) pasa a pendiente los correos con regla que el prefiltro descartó, para
--     que guia-estudio.js los extraiga (primero) y los agrupe en el tema de la regla.
-- Deshacer: sql/deshacer/058-reglas-remitente-tema.sql.

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS mail.sender_topic_rules (
    id         bigserial PRIMARY KEY,
    account_id int REFERENCES mail.accounts (id) ON DELETE CASCADE,
    address    text CHECK (address ~ '^[a-z0-9._%+-]{1,64}@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
    domain     text CHECK (domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
    tema_id    text NOT NULL REFERENCES mail.tema_catalogo (tema_id) ON UPDATE CASCADE,
    label      text NOT NULL REFERENCES mail.gmail_managed_labels (name) ON UPDATE CASCADE,
    estado     text NOT NULL DEFAULT 'activa' CHECK (estado IN ('activa', 'pausada')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((address IS NULL) <> (domain IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS sender_topic_rules_unica
    ON mail.sender_topic_rules (coalesce(account_id, 0), coalesce(address, ''), coalesce(domain, ''));

-- Etiquetas que una regla sustituye: la regla dice qué es el correo, así que no es publicidad, papelera ni un aviso.
CREATE OR REPLACE FUNCTION mail.sender_topic_quitar() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT ARRAY['08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones', '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines',
                 '10 ARCHIVO Y CONTROL/Candidato a papelera', '10 ARCHIVO Y CONTROL/Notificaciones automáticas',
                 '10 ARCHIVO Y CONTROL/Sin clasificar'];
$$;

CREATE OR REPLACE FUNCTION mail.sender_topic_rules_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.address := nullif(lower(btrim(NEW.address)), '');
    NEW.domain := nullif(rtrim(lower(btrim(NEW.domain)), '.'), '');
    IF NEW.tema_id = 'otros' THEN
        RAISE EXCEPTION 'sender_topic_rules: el tema de una regla no puede ser otros';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM mail.gmail_managed_labels m
                    WHERE m.name = NEW.label AND m.kind = 'taxonomia' AND m.auto AND m.name !~ '^01 '
                      AND m.name <> ALL (mail.sender_topic_quitar() || ARRAY['10 ARCHIVO Y CONTROL/Referencia futura',
                                                                            '08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales'])) THEN
        RAISE EXCEPTION 'sender_topic_rules: etiqueta no permitida para una regla de tema';
    END IF;
    IF NEW.domain IS NOT NULL AND (mail.webmail_domain(NEW.domain)
       OR EXISTS (SELECT 1 FROM mail.accounts a WHERE (NEW.account_id IS NULL OR a.id = NEW.account_id)
                                                  AND mail.sender_rule_match(mail.email_domain(a.address), NEW.domain))) THEN
        RAISE EXCEPTION 'sender_topic_rules: dominio de webmail personal o de una cuenta propia';
    END IF;
    IF NEW.address IS NOT NULL AND EXISTS (SELECT 1 FROM mail.accounts a WHERE (NEW.account_id IS NULL OR a.id = NEW.account_id)
                                                                          AND lower(a.address) = NEW.address) THEN
        RAISE EXCEPTION 'sender_topic_rules: la direccion es de una cuenta propia';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS sender_topic_rules_check ON mail.sender_topic_rules;
CREATE TRIGGER sender_topic_rules_check BEFORE INSERT OR UPDATE ON mail.sender_topic_rules
    FOR EACH ROW EXECUTE FUNCTION mail.sender_topic_rules_check();

-- La regla activa más específica para el remitente del correo: dirección antes que dominio, la de su cuenta antes que
-- la de todas y el dominio más largo primero. Devuelve solo el id, el tema y la etiqueta (nunca la dirección).
CREATE OR REPLACE FUNCTION mail.sender_topic_rule(e mail.emails, OUT regla_id bigint, OUT tema_id text, OUT label text)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_dir text := lower(btrim(coalesce(e.from_addr, '')));
BEGIN
    IF v_dir = '' THEN
        RETURN;
    END IF;
    SELECT r.id, r.tema_id, r.label INTO regla_id, tema_id, label
      FROM mail.sender_topic_rules r
     WHERE r.estado = 'activa'
       AND (r.address = v_dir OR (r.domain IS NOT NULL AND mail.sender_rule_match(mail.email_domain(v_dir), r.domain)))
       AND (r.account_id IS NULL
            OR r.account_id = (SELECT a.id FROM mail.accounts a WHERE a.provider = e.provider AND a.address = e.account))
     ORDER BY r.address IS NULL, r.account_id IS NULL, length(r.domain) DESC NULLS FIRST, r.id
     LIMIT 1;
END;
$$;

-- Todos los correos guardados con regla (mismo orden de preferencia que mail.sender_topic_rule).
CREATE OR REPLACE FUNCTION mail.sender_topic_correos()
RETURNS TABLE (email_id bigint, regla_id bigint, tema_id text, label text)
LANGUAGE sql STABLE AS $$
    SELECT DISTINCT ON (e.id) e.id, r.id, r.tema_id, r.label
      FROM mail.sender_topic_rules r
      JOIN mail.emails e
        ON (r.address IS NOT NULL AND lower(btrim(e.from_addr)) = r.address)
        OR (r.domain IS NOT NULL AND mail.sender_rule_match(mail.email_domain(e.from_addr), r.domain))
      LEFT JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
     WHERE r.estado = 'activa' AND (r.account_id IS NULL OR r.account_id = a.id)
     ORDER BY e.id, r.address IS NULL, r.account_id IS NULL, length(r.domain) DESC NULLS FIRST, r.id;
$$;

-- La de 047 queda entera como mail.taxonomy_labels_base.
DO $$
BEGIN
    IF to_regprocedure('mail.taxonomy_labels_base(mail.emails)') IS NULL THEN
        ALTER FUNCTION mail.taxonomy_labels(mail.emails) RENAME TO taxonomy_labels_base;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION mail.taxonomy_labels(e mail.emails) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_label text := (mail.sender_topic_rule(e)).label;
    r       text[];
BEGIN
    IF v_label IS NULL THEN
        RETURN mail.taxonomy_labels_base(e);
    END IF;
    IF coalesce('STARRED' = ANY (e.labels), false) OR coalesce(e.raw->'flag'->>'flagStatus', '') = 'flagged' THEN
        RETURN '{}';
    END IF;
    -- NULL = la base espera a 16/17 con un correo recién llegado; con regla no hace falta esperar.
    r := coalesce(mail.taxonomy_labels_base(e), '{}') || v_label;
    RETURN ARRAY(SELECT DISTINCT x FROM unnest(r) x WHERE x <> ALL (mail.sender_topic_quitar()) ORDER BY x);
END;
$$;

-- Tema de la regla en mail.tema_asignaciones para el correo guardado (todas las reglas o solo p_regla). Los corregidos
-- por el usuario en el panel no se tocan; las filas regla_remitente de correos que ya no tienen regla se quitan.
CREATE OR REPLACE FUNCTION mail.sender_topic_aplicar(p_regla bigint DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_quitadas int;
    v_puestas  int;
    v_res      jsonb;
BEGIN
    CREATE TEMP TABLE IF NOT EXISTS _sender_topic (email_id bigint PRIMARY KEY, regla_id bigint, tema_id text) ON COMMIT DROP;
    TRUNCATE _sender_topic;
    INSERT INTO _sender_topic SELECT c.email_id, c.regla_id, c.tema_id FROM mail.sender_topic_correos() c
     WHERE p_regla IS NULL OR c.regla_id = p_regla;

    WITH d AS (
        DELETE FROM mail.tema_asignaciones x
         WHERE (x.metodo = 'regla_remitente' AND p_regla IS NULL
                AND NOT EXISTS (SELECT 1 FROM _sender_topic t WHERE t.email_id = x.email_id))
            OR (EXISTS (SELECT 1 FROM _sender_topic t WHERE t.email_id = x.email_id)
                AND NOT EXISTS (SELECT 1 FROM mail.tema_correcciones c WHERE c.email_id = x.email_id))
        RETURNING 1
    )
    SELECT count(*) INTO v_quitadas FROM d;
    INSERT INTO mail.tema_asignaciones (email_id, tema_id, posicion, metodo, confianza, similitud, version)
    SELECT t.email_id, t.tema_id, 1, 'regla_remitente', 'alta', NULL, 'regla-rem-v1'
      FROM _sender_topic t
     WHERE NOT EXISTS (SELECT 1 FROM mail.tema_correcciones c WHERE c.email_id = t.email_id)
    ON CONFLICT (email_id, tema_id) DO NOTHING;
    GET DIAGNOSTICS v_puestas = ROW_COUNT;

    SELECT jsonb_build_object(
               'correos', count(*),
               'asignados', v_puestas,
               'filas_quitadas', v_quitadas,
               'con_correccion', count(*) FILTER (WHERE EXISTS (SELECT 1 FROM mail.tema_correcciones c WHERE c.email_id = t.email_id)),
               'por_tema', coalesce((SELECT jsonb_object_agg(z.tema_id, z.n) FROM (SELECT tema_id, count(*) AS n FROM _sender_topic GROUP BY 1) z), '{}'),
               'por_cuenta', coalesce((SELECT jsonb_object_agg(z.cuenta, z.n) FROM (
                    SELECT coalesce(a.id::text, 'sin_cuenta') AS cuenta, count(*) AS n
                      FROM _sender_topic t2 JOIN mail.emails e ON e.id = t2.email_id
                      LEFT JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account GROUP BY 1) z), '{}'))
      INTO v_res
      FROM _sender_topic t;
    RETURN v_res;
END;
$$;

-- Correo nuevo de un remitente con regla: su tema desde el primer momento. Un fallo aquí nunca impide guardar el correo.
CREATE OR REPLACE FUNCTION mail.emails_sender_topic() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_tema text;
BEGIN
    BEGIN
        v_tema := (mail.sender_topic_rule(NEW)).tema_id;
        IF v_tema IS NOT NULL THEN
            INSERT INTO mail.tema_asignaciones (email_id, tema_id, posicion, metodo, confianza, similitud, version)
            VALUES (NEW.id, v_tema, 1, 'regla_remitente', 'alta', NULL, 'regla-rem-v1')
            ON CONFLICT (email_id, tema_id) DO NOTHING;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        NULL;
    END;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS emails_sender_topic ON mail.emails;
CREATE TRIGGER emails_sender_topic AFTER INSERT ON mail.emails
    FOR EACH ROW EXECUTE FUNCTION mail.emails_sender_topic();

-- Guía de estudio: los correos con regla que el prefiltro descartó pasan a pendientes de p_version (motivo
-- regla_remitente); guia-estudio.js los reserva antes que el resto. Devuelve cuántos cambió.
CREATE OR REPLACE FUNCTION mail.sender_topic_estudio(p_version text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
    v_n int;
BEGIN
    IF coalesce(p_version, '') !~ '^[a-z0-9][a-z0-9._-]{0,39}$' THEN
        RAISE EXCEPTION 'sender_topic_estudio: version no valida' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(787033);
    UPDATE mail.study_extractions x
       SET status = 'pendiente', prompt_version = p_version, motivo = 'regla_remitente', attempts = 0, last_error = NULL,
           result = NULL, updated_at = now()
      FROM mail.sender_topic_correos() c
     WHERE x.email_id = c.email_id AND x.status = 'descartado' AND x.motivo <> 'excluido';
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END;
$$;

REVOKE ALL ON mail.sender_topic_rules FROM PUBLIC;
REVOKE ALL ON FUNCTION mail.sender_topic_quitar(), mail.sender_topic_rules_check(), mail.sender_topic_rule(mail.emails),
    mail.sender_topic_correos(), mail.taxonomy_labels(mail.emails), mail.sender_topic_aplicar(bigint),
    mail.emails_sender_topic(), mail.sender_topic_estudio(text) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_reader') THEN
        REVOKE ALL ON mail.sender_topic_rules FROM mail_reader;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_app') THEN
        GRANT SELECT ON mail.sender_topic_rules TO mail_app;
        GRANT EXECUTE ON FUNCTION mail.sender_topic_quitar(), mail.sender_topic_rule(mail.emails), mail.sender_topic_correos(),
            mail.taxonomy_labels(mail.emails), mail.taxonomy_labels_base(mail.emails), mail.sender_topic_estudio(text) TO mail_app;
    END IF;
END $$;
