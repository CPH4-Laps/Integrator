-- 069: API local de solo lectura mailhub-brain v1 (third-brain). La aplica scripts/migrate.ps1 como
-- superusuario, en una transaccion y una sola vez; volver a ejecutarla no cambia nada.
--
--   * Rol mail_brain: el del servicio HTTP en 127.0.0.1:5690. Sin LOGIN al crearlo (scripts\brain.ps1
--     -Preparar pone la clave). No hereda de mail_reader (ese rol ve cuerpos y puede encolar borradores)
--     ni de mail_app. Sin SELECT sobre mail.emails ni ninguna otra tabla: solo EXECUTE de las funciones
--     de este archivo.
--   * Esquema brain, funciones SECURITY DEFINER, search_path fijo, sin SQL dinamico. Cuentas como #id y
--     direccion enmascarada. Los listados no devuelven body_text, raw ni HTML.
--   * brain.mensaje_cuerpo solo lo llama el servicio si body_enabled=true (apagado por defecto).
--   * brain.delete_candidatos: si existe mail.delete_candidates (068) la lee; si no, deriva el pool de
--     etiquetas y taxonomia. executable siempre false. No escribe. No aplica 068.
-- Deshacer: sql/deshacer/069-brain-api.sql

\set ON_ERROR_STOP on

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_brain') THEN
        CREATE ROLE mail_brain NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
    END IF;
END $$;
ALTER ROLE mail_brain SET statement_timeout = '15s';
ALTER ROLE mail_brain SET lock_timeout = '3s';
ALTER ROLE mail_brain SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE mail_brain SET default_transaction_read_only = on;

CREATE SCHEMA IF NOT EXISTS brain;
REVOKE ALL ON SCHEMA brain FROM PUBLIC;
GRANT USAGE ON SCHEMA brain TO mail_brain;

CREATE OR REPLACE FUNCTION brain.iso(p timestamptz) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE WHEN p IS NULL THEN NULL
                ELSE to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END;
$$;

CREATE OR REPLACE FUNCTION brain.enmascarar(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE WHEN p IS NULL THEN NULL
                WHEN position('@' IN p) < 2 THEN '***'
                ELSE left(p, 1) || '***@' || split_part(p, '@', 2) END;
$$;

CREATE OR REPLACE FUNCTION brain.dominio(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE WHEN p IS NULL OR position('@' IN p) < 2 THEN NULL
                ELSE lower(split_part(p, '@', 2)) END;
$$;

CREATE OR REPLACE FUNCTION brain.en_buzon(p_id bigint) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = p_id);
$$;

CREATE OR REPLACE FUNCTION brain.destacado(e mail.emails) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce('STARRED' = ANY (e.labels), false)
        OR coalesce(e.flag_status, '') = 'flagged'
        OR coalesce(e.pinned, false)
        OR coalesce(e.raw->'flag'->>'flagStatus', '') = 'flagged';
$$;

CREATE OR REPLACE FUNCTION brain.taxonomia_de(e mail.emails) RETURNS text[]
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce(mail.taxonomy_labels(e), '{}');
$$;

CREATE OR REPLACE FUNCTION brain.mensaje_json(e mail.emails, p_cuenta int) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
        'id', e.id,
        'account_id', p_cuenta,
        'provider', e.provider,
        'from_addr', e.from_addr,
        'from_name', e.from_name,
        'from_domain', brain.dominio(e.from_addr),
        'subject', e.subject,
        'snippet', left(coalesce(e.snippet, ''), 300),
        'received_at', brain.iso(e.received_at),
        'is_read', e.is_read,
        'starred', brain.destacado(e),
        'in_mailbox', brain.en_buzon(e.id),
        'has_attachments', e.has_attachments,
        'tags', to_jsonb(e.tags),
        'taxonomy', to_jsonb(brain.taxonomia_de(e)),
        'untrusted', true);
$$;

CREATE OR REPLACE FUNCTION brain.meta() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_tax text := 'tax-v4';
    v_int text := 'int-v4';
    v_del text := 'off';
BEGIN
    IF to_regprocedure('mail.taxonomy_version()') IS NOT NULL THEN
        v_tax := mail.taxonomy_version();
    END IF;
    IF to_regprocedure('mail.interest_version()') IS NOT NULL THEN
        v_int := mail.interest_version();
    END IF;
    IF to_regprocedure('mail.delete_mode()') IS NOT NULL THEN
        v_del := mail.delete_mode();
    ELSE
        v_del := coalesce((SELECT s.value FROM mail.settings s WHERE s.key = 'delete_mode'), 'off');
    END IF;
    RETURN jsonb_build_object(
        'service', 'mailhub-brain',
        'version', 'v1',
        'taxonomy_version', v_tax,
        'interest_version', v_int,
        'body_enabled', false,
        'delete_mode', v_del,
        'delete_enabled', false,
        'scopes_default', jsonb_build_array('brain.meta', 'brain.messages'),
        'generated_at', brain.iso(now()));
END;
$$;

CREATE OR REPLACE FUNCTION brain.accounts() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
        'accounts', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'id', a.id,
                       'provider', a.provider,
                       'kind', a.kind,
                       'address', brain.enmascarar(a.address),
                       'enabled', a.enabled,
                       'emails', (SELECT count(*) FROM mail.emails e
                                   WHERE e.provider = a.provider AND e.account = a.address),
                       'last_received', brain.iso((SELECT max(e.received_at) FROM mail.emails e
                                                    WHERE e.provider = a.provider AND e.account = a.address)))
                   ORDER BY a.id)
              FROM mail.accounts a), '[]'::jsonb));
$$;

CREATE OR REPLACE FUNCTION brain.taxonomy() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
        'version', CASE WHEN to_regprocedure('mail.taxonomy_version()') IS NOT NULL
                        THEN mail.taxonomy_version() ELSE 'tax-v4' END,
        'labels', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'name', m.name,
                       'category', left(m.name, 2),
                       'auto', m.auto,
                       'orden', m.orden) ORDER BY m.orden)
              FROM mail.gmail_managed_labels m
             WHERE m.kind = 'taxonomia'), '[]'::jsonb));
$$;

CREATE OR REPLACE FUNCTION brain.messages(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_limite     int := 25;
    v_cuenta     int;
    v_tax        text := nullif(btrim(coalesce(p->>'taxonomy', '')), '');
    v_tag        text := nullif(btrim(coalesce(p->>'tag', '')), '');
    v_interest   text := nullif(btrim(coalesce(p->>'interest', '')), '');
    v_q          text := nullif(btrim(coalesce(p->>'q', '')), '');
    v_since      timestamptz;
    v_until      timestamptz;
    v_unread     boolean := false;
    v_starred    boolean;
    v_in_mailbox boolean;
    v_cur_at     timestamptz;
    v_cur_id     bigint;
    v_filas      jsonb;
    v_n          int;
    v_last       jsonb;
BEGIN
    IF p->>'limit' ~ '^[0-9]{1,2}$' THEN
        v_limite := least(greatest((p->>'limit')::int, 1), 50);
    END IF;
    IF nullif(p->>'account_id', '') IS NOT NULL THEN
        IF p->>'account_id' !~ '^[0-9]{1,9}$' THEN
            RAISE EXCEPTION 'brain: account_id no valido' USING ERRCODE = '22023';
        END IF;
        v_cuenta := (p->>'account_id')::int;
    END IF;
    IF v_tax IS NOT NULL AND length(v_tax) > 120 THEN
        RAISE EXCEPTION 'brain: taxonomy demasiado largo' USING ERRCODE = '22023';
    END IF;
    IF v_tag IS NOT NULL AND length(v_tag) > 80 THEN
        RAISE EXCEPTION 'brain: tag demasiado largo' USING ERRCODE = '22023';
    END IF;
    IF v_interest IS NOT NULL AND length(v_interest) > 80 THEN
        RAISE EXCEPTION 'brain: interest demasiado largo' USING ERRCODE = '22023';
    END IF;
    IF v_q IS NOT NULL AND length(v_q) > 200 THEN
        RAISE EXCEPTION 'brain: q demasiado largo' USING ERRCODE = '22023';
    END IF;
    IF nullif(p->>'since', '') IS NOT NULL THEN
        BEGIN
            v_since := (p->>'since')::timestamptz;
        EXCEPTION WHEN others THEN
            RAISE EXCEPTION 'brain: since no es ISO 8601' USING ERRCODE = '22023';
        END;
    END IF;
    IF nullif(p->>'until', '') IS NOT NULL THEN
        BEGIN
            v_until := (p->>'until')::timestamptz;
        EXCEPTION WHEN others THEN
            RAISE EXCEPTION 'brain: until no es ISO 8601' USING ERRCODE = '22023';
        END;
    END IF;
    IF p->>'unread' IN ('true', '1') THEN v_unread := true;
    ELSIF p->>'unread' IN ('false', '0', '') OR p->>'unread' IS NULL THEN v_unread := false;
    ELSE RAISE EXCEPTION 'brain: unread debe ser true o false' USING ERRCODE = '22023';
    END IF;
    IF p->>'starred' IN ('true', '1') THEN v_starred := true;
    ELSIF p->>'starred' IN ('false', '0') THEN v_starred := false;
    ELSIF p->>'starred' IS NULL OR p->>'starred' = '' THEN v_starred := NULL;
    ELSE RAISE EXCEPTION 'brain: starred debe ser true o false' USING ERRCODE = '22023';
    END IF;
    IF p->>'in_mailbox' IN ('true', '1') THEN v_in_mailbox := true;
    ELSIF p->>'in_mailbox' IN ('false', '0') THEN v_in_mailbox := false;
    ELSIF p->>'in_mailbox' IS NULL OR p->>'in_mailbox' = '' THEN v_in_mailbox := NULL;
    ELSE RAISE EXCEPTION 'brain: in_mailbox debe ser true o false' USING ERRCODE = '22023';
    END IF;
    IF nullif(p->>'cursor_id', '') IS NOT NULL THEN
        IF p->>'cursor_id' !~ '^[0-9]{1,18}$' THEN
            RAISE EXCEPTION 'brain: cursor no valido' USING ERRCODE = '22023';
        END IF;
        v_cur_id := (p->>'cursor_id')::bigint;
        BEGIN
            v_cur_at := (p->>'cursor_received_at')::timestamptz;
        EXCEPTION WHEN others THEN
            RAISE EXCEPTION 'brain: cursor no valido' USING ERRCODE = '22023';
        END;
    END IF;

    SELECT coalesce(jsonb_agg(brain.mensaje_json(e, a.id) ORDER BY e.received_at DESC, e.id DESC), '[]'::jsonb),
           count(*)
      INTO v_filas, v_n
      FROM (
            SELECT e.*
              FROM mail.emails e
              JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
             WHERE (v_cuenta IS NULL OR a.id = v_cuenta)
               AND (v_tax IS NULL OR v_tax = ANY (brain.taxonomia_de(e))
                    OR EXISTS (SELECT 1 FROM unnest(brain.taxonomia_de(e)) t WHERE t = v_tax OR t LIKE v_tax || '/%'))
               AND (v_tag IS NULL OR e.tags @> ARRAY[v_tag])
               AND (v_interest IS NULL
                    OR e.tags @> ARRAY[v_interest]
                    OR EXISTS (SELECT 1 FROM mail.interest_results r
                                WHERE r.email_id = e.id AND r.tags @> ARRAY[v_interest]))
               AND (v_since IS NULL OR e.received_at >= v_since)
               AND (v_until IS NULL OR e.received_at < v_until)
               AND (NOT v_unread OR e.is_read IS NOT TRUE)
               AND (v_starred IS NULL OR brain.destacado(e) = v_starred)
               AND (v_in_mailbox IS NULL OR brain.en_buzon(e.id) = v_in_mailbox)
               AND (v_q IS NULL
                    OR e.search @@ websearch_to_tsquery('simple', v_q)
                    OR e.subject ILIKE '%' || v_q || '%'
                    OR e.from_addr ILIKE '%' || v_q || '%')
               AND (v_cur_id IS NULL OR (e.received_at, e.id) < (v_cur_at, v_cur_id))
             ORDER BY e.received_at DESC, e.id DESC
             LIMIT v_limite + 1
           ) e
      JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account;

    IF v_n > v_limite THEN
        v_last := v_filas -> (v_limite - 1);
        v_filas := (SELECT coalesce(jsonb_agg(x ORDER BY (x->>'received_at') DESC, (x->>'id')::bigint DESC), '[]'::jsonb)
                      FROM jsonb_array_elements(v_filas) WITH ORDINALITY AS t(x, n)
                     WHERE n <= v_limite);
        RETURN jsonb_build_object(
            'messages', v_filas,
            'next_cursor', jsonb_build_object(
                'received_at', v_last->>'received_at',
                'id', (v_last->>'id')::bigint),
            'limit', v_limite);
    END IF;
    RETURN jsonb_build_object('messages', v_filas, 'next_cursor', NULL, 'limit', v_limite);
END;
$$;

CREATE OR REPLACE FUNCTION brain.message(p_id bigint) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v jsonb;
BEGIN
    SELECT brain.mensaje_json(e, a.id) || jsonb_build_object(
               'thread_id', e.thread_id,
               'to_addrs', to_jsonb(e.to_addrs),
               'cc_addrs', to_jsonb(e.cc_addrs),
               'labels', to_jsonb(e.labels),
               'ingested_at', brain.iso(e.ingested_at),
               'updated_at', brain.iso(e.updated_at))
      INTO v
      FROM mail.emails e
      JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
     WHERE e.id = p_id;
    RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION brain.mensaje_cuerpo(p_id bigint) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v jsonb;
BEGIN
    SELECT jsonb_build_object(
               'id', e.id,
               'account_id', a.id,
               'body_text', left(coalesce(e.body_text, e.snippet, ''), 200000),
               'truncated', length(coalesce(e.body_text, e.snippet, '')) > 200000,
               'untrusted', true)
      INTO v
      FROM mail.emails e
      JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
     WHERE e.id = p_id;
    RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION brain.interest(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_limite int := 25;
    v_cuenta int;
    v_tag    text := nullif(btrim(coalesce(p->>'interest', p->>'tag', '')), '');
    v_cur_id bigint;
    v_filas  jsonb;
    v_n      int;
    v_last   jsonb;
BEGIN
    IF p->>'limit' ~ '^[0-9]{1,2}$' THEN
        v_limite := least(greatest((p->>'limit')::int, 1), 50);
    END IF;
    IF nullif(p->>'account_id', '') IS NOT NULL THEN
        IF p->>'account_id' !~ '^[0-9]{1,9}$' THEN
            RAISE EXCEPTION 'brain: account_id no valido' USING ERRCODE = '22023';
        END IF;
        v_cuenta := (p->>'account_id')::int;
    END IF;
    IF nullif(p->>'cursor_id', '') IS NOT NULL THEN
        IF p->>'cursor_id' !~ '^[0-9]{1,18}$' THEN
            RAISE EXCEPTION 'brain: cursor no valido' USING ERRCODE = '22023';
        END IF;
        v_cur_id := (p->>'cursor_id')::bigint;
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
               'id', e.id,
               'account_id', a.id,
               'from_domain', brain.dominio(e.from_addr),
               'subject', e.subject,
               'snippet', left(coalesce(e.snippet, ''), 300),
               'received_at', brain.iso(e.received_at),
               'interest_tags', to_jsonb(r.tags),
               'status', r.status,
               'event_date', r.event_date,
               'untrusted', true) ORDER BY e.received_at DESC, e.id DESC), '[]'::jsonb),
           count(*)
      INTO v_filas, v_n
      FROM (
            SELECT e.id, e.from_addr, e.subject, e.snippet, e.received_at, e.provider, e.account,
                   r.tags, r.status, r.event_date
              FROM mail.interest_results r
              JOIN mail.emails e ON e.id = r.email_id
              JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
             WHERE r.status = 'clasificado'
               AND cardinality(r.tags) > 0
               AND (v_cuenta IS NULL OR a.id = v_cuenta)
               AND (v_tag IS NULL OR r.tags @> ARRAY[v_tag] OR e.tags @> ARRAY[v_tag])
               AND (v_cur_id IS NULL OR e.id < v_cur_id)
             ORDER BY e.received_at DESC, e.id DESC
             LIMIT v_limite + 1
           ) x
      JOIN mail.emails e ON e.id = x.id
      JOIN mail.interest_results r ON r.email_id = e.id
      JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account;

    IF v_n > v_limite THEN
        v_last := v_filas -> (v_limite - 1);
        v_filas := (SELECT coalesce(jsonb_agg(x ORDER BY (x->>'received_at') DESC, (x->>'id')::bigint DESC), '[]'::jsonb)
                      FROM jsonb_array_elements(v_filas) WITH ORDINALITY AS t(x, n)
                     WHERE n <= v_limite);
        RETURN jsonb_build_object(
            'items', v_filas,
            'next_cursor', jsonb_build_object('id', (v_last->>'id')::bigint),
            'limit', v_limite);
    END IF;
    RETURN jsonb_build_object('items', v_filas, 'next_cursor', NULL, 'limit', v_limite);
END;
$$;

CREATE OR REPLACE FUNCTION brain.delete_candidatos(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_limite   int := 25;
    v_decision text := coalesce(nullif(btrim(coalesce(p->>'decision', '')), ''), 'pool');
    v_cuenta   int;
    v_cur_id   bigint;
    v_filas    jsonb;
    v_n        int;
    v_last     jsonb;
    v_fuente   text := 'derivado';
BEGIN
    IF v_decision NOT IN ('pool', 'pendiente', 'borrable', 'se_queda', 'dudoso') THEN
        RAISE EXCEPTION 'brain: decision no valida' USING ERRCODE = '22023';
    END IF;
    IF p->>'limit' ~ '^[0-9]{1,2}$' THEN
        v_limite := least(greatest((p->>'limit')::int, 1), 50);
    END IF;
    IF nullif(p->>'account_id', '') IS NOT NULL THEN
        IF p->>'account_id' !~ '^[0-9]{1,9}$' THEN
            RAISE EXCEPTION 'brain: account_id no valido' USING ERRCODE = '22023';
        END IF;
        v_cuenta := (p->>'account_id')::int;
    END IF;
    IF nullif(p->>'cursor_id', '') IS NOT NULL THEN
        IF p->>'cursor_id' !~ '^[0-9]{1,18}$' THEN
            RAISE EXCEPTION 'brain: cursor no valido' USING ERRCODE = '22023';
        END IF;
        v_cur_id := (p->>'cursor_id')::bigint;
    END IF;

    IF to_regclass('mail.delete_candidates') IS NOT NULL THEN
        v_fuente := 'tabla';
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                   'id', e.id,
                   'account_id', a.id,
                   'from_domain', brain.dominio(e.from_addr),
                   'subject', e.subject,
                   'received_at', brain.iso(e.received_at),
                   'decision', CASE c.status
                       WHEN 'propuesto' THEN 'pendiente'
                       WHEN 'revisado' THEN 'dudoso'
                       WHEN 'aprobado' THEN 'borrable'
                       WHEN 'rechazado' THEN 'se_queda'
                       ELSE 'pendiente' END,
                   'motivo', c.motivo,
                   'taxonomy', to_jsonb(brain.taxonomia_de(e)),
                   'executable', false,
                   'untrusted', true) ORDER BY e.id DESC), '[]'::jsonb),
               count(*)
          INTO v_filas, v_n
          FROM (
                SELECT c.email_id, c.status, c.motivo
                  FROM mail.delete_candidates c
                  JOIN mail.emails e ON e.id = c.email_id
                  JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
                 WHERE (v_cuenta IS NULL OR a.id = v_cuenta)
                   AND (v_cur_id IS NULL OR e.id < v_cur_id)
                   AND (v_decision = 'pool'
                        OR (v_decision = 'pendiente' AND c.status = 'propuesto')
                        OR (v_decision = 'dudoso' AND c.status = 'revisado')
                        OR (v_decision = 'borrable' AND c.status = 'aprobado')
                        OR (v_decision = 'se_queda' AND c.status = 'rechazado'))
                 ORDER BY e.id DESC
                 LIMIT v_limite + 1
               ) c
          JOIN mail.emails e ON e.id = c.email_id
          JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account;
    ELSE
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                   'id', e.id,
                   'account_id', a.id,
                   'from_domain', brain.dominio(e.from_addr),
                   'subject', e.subject,
                   'received_at', brain.iso(e.received_at),
                   'decision', 'pendiente',
                   'motivo', 'pool derivado de etiquetas y taxonomia; 068 no aplicada',
                   'taxonomy', to_jsonb(brain.taxonomia_de(e)),
                   'executable', false,
                   'untrusted', true) ORDER BY e.id DESC), '[]'::jsonb),
               count(*)
          INTO v_filas, v_n
          FROM (
                SELECT e.id
                  FROM mail.emails e
                  JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
                 WHERE e.provider = 'gmail'
                   AND brain.en_buzon(e.id)
                   AND NOT brain.destacado(e)
                   AND (v_cuenta IS NULL OR a.id = v_cuenta)
                   AND (v_cur_id IS NULL OR e.id < v_cur_id)
                   AND (e.tags && ARRAY['candidato-papelera']
                        OR EXISTS (SELECT 1 FROM mail.gmail_label_applied g
                                    WHERE g.email_id = e.id
                                      AND g.name IN ('10 ARCHIVO Y CONTROL/Candidato a papelera',
                                                     '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'))
                        OR EXISTS (SELECT 1 FROM mail.taxonomy_results t
                                    WHERE t.email_id = e.id
                                      AND t.labels && ARRAY['10 ARCHIVO Y CONTROL/Candidato a papelera',
                                                            '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones']))
                 ORDER BY e.id DESC
                 LIMIT v_limite + 1
               ) x
          JOIN mail.emails e ON e.id = x.id
          JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account;
    END IF;

    IF v_n > v_limite THEN
        v_last := v_filas -> (v_limite - 1);
        v_filas := (SELECT coalesce(jsonb_agg(x ORDER BY (x->>'id')::bigint DESC), '[]'::jsonb)
                      FROM jsonb_array_elements(v_filas) WITH ORDINALITY AS t(x, n)
                     WHERE n <= v_limite);
        RETURN jsonb_build_object(
            'candidates', v_filas,
            'next_cursor', jsonb_build_object('id', (v_last->>'id')::bigint),
            'limit', v_limite,
            'source', v_fuente,
            'executable', false,
            'delete_mode', 'off');
    END IF;
    RETURN jsonb_build_object(
        'candidates', coalesce(v_filas, '[]'::jsonb),
        'next_cursor', NULL,
        'limit', v_limite,
        'source', v_fuente,
        'executable', false,
        'delete_mode', 'off');
END;
$$;

CREATE OR REPLACE FUNCTION brain.pipeline() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
        'taxonomy', jsonb_build_object(
            'version', CASE WHEN to_regprocedure('mail.taxonomy_version()') IS NOT NULL
                            THEN mail.taxonomy_version() ELSE NULL END,
            'clasificados', (SELECT count(*) FROM mail.taxonomy_results r WHERE r.status = 'clasificado'),
            'en_curso', (SELECT count(*) FROM mail.taxonomy_results r WHERE r.status = 'en_curso'),
            'error', (SELECT count(*) FROM mail.taxonomy_results r WHERE r.status = 'error'),
            'sin_candidato', (SELECT count(*) FROM mail.taxonomy_results r WHERE r.status = 'sin_candidato')),
        'interest', jsonb_build_object(
            'version', CASE WHEN to_regprocedure('mail.interest_version()') IS NOT NULL
                            THEN mail.interest_version() ELSE NULL END,
            'clasificados', (SELECT count(*) FROM mail.interest_results r WHERE r.status = 'clasificado'),
            'en_curso', (SELECT count(*) FROM mail.interest_results r WHERE r.status = 'en_curso'),
            'error', (SELECT count(*) FROM mail.interest_results r WHERE r.status = 'error'),
            'sin_candidato', (SELECT count(*) FROM mail.interest_results r WHERE r.status = 'sin_candidato')),
        'generated_at', brain.iso(now()));
$$;

CREATE OR REPLACE FUNCTION brain.queues() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
        'leases', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'name', b.name,
                       'lease_until', brain.iso(b.lease_until),
                       'held', b.lease_until > now(),
                       'last_started', brain.iso(b.last_started),
                       'last_finished', brain.iso(b.last_finished)) ORDER BY b.name)
              FROM mail.batch_runs b), '[]'::jsonb),
        'actions_pending', (SELECT count(*) FROM mail.actions a WHERE a.status IN ('pending', 'running')),
        'actions_error', (SELECT count(*) FROM mail.actions a WHERE a.status = 'error'),
        'history', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'account_id', a.id,
                       'state', h.state,
                       'pending_ids', (SELECT count(*) FROM mail.history_import_ids i
                                        WHERE i.provider = h.provider AND i.account = h.account
                                          AND i.state IN ('pendiente', 'pedido'))) ORDER BY a.id)
              FROM mail.history_import h
              JOIN mail.accounts a ON a.provider = h.provider AND a.address = h.account), '[]'::jsonb),
        'generated_at', brain.iso(now()));
$$;

CREATE OR REPLACE FUNCTION brain.caps() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
        'accounts', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
                       'account_id', a.id,
                       'provider', a.provider,
                       'labels_24h', CASE WHEN a.provider IN ('gmail', 'outlook') THEN (
                           SELECT count(*) FROM mail.actions x
                            WHERE x.provider = a.provider AND x.account = a.address AND x.source = 'rule'
                              AND x.created_at > now() - interval '24 hours'
                              AND mail.is_label_action(x.rule, x.action)) ELSE NULL END,
                       'labels_cap', CASE WHEN a.provider IN ('gmail', 'outlook')
                                          THEN mail.gmail_labels_daily_cap(a.address) ELSE NULL END,
                       'rules_24h', mail.rule_actions_24h(a.provider, a.address),
                       'rules_cap', 300) ORDER BY a.id)
              FROM mail.accounts a), '[]'::jsonb),
        'generated_at', brain.iso(now()));
$$;

REVOKE ALL ON FUNCTION
    brain.iso(timestamptz), brain.enmascarar(text), brain.dominio(text), brain.en_buzon(bigint),
    brain.destacado(mail.emails), brain.taxonomia_de(mail.emails), brain.mensaje_json(mail.emails, int),
    brain.meta(), brain.accounts(), brain.taxonomy(), brain.messages(jsonb), brain.message(bigint),
    brain.mensaje_cuerpo(bigint), brain.interest(jsonb), brain.delete_candidatos(jsonb),
    brain.pipeline(), brain.queues(), brain.caps()
    FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
    brain.meta(), brain.accounts(), brain.taxonomy(), brain.messages(jsonb), brain.message(bigint),
    brain.mensaje_cuerpo(bigint), brain.interest(jsonb), brain.delete_candidatos(jsonb),
    brain.pipeline(), brain.queues(), brain.caps()
    TO mail_brain;
