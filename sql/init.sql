-- Se ejecuta una sola vez, cuando el volumen de Postgres está vacío (docker-entrypoint-initdb.d).
-- Para reaplicarlo: docker compose down -v (borra TODOS los datos, incluidas las credenciales de n8n).

\set ON_ERROR_STOP on
\getenv mail_app_password MAIL_APP_PASSWORD
\getenv mail_reader_password MAIL_READER_PASSWORD

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE ROLE mail_app LOGIN PASSWORD :'mail_app_password';
CREATE ROLE mail_reader LOGIN PASSWORD :'mail_reader_password';

CREATE SCHEMA mail;
REVOKE ALL ON SCHEMA mail FROM PUBLIC;
GRANT USAGE ON SCHEMA mail TO mail_app, mail_reader;

-- ---------------------------------------------------------------------------
-- Tablas
-- ---------------------------------------------------------------------------

CREATE TABLE mail.accounts (
    id           serial PRIMARY KEY,
    provider     text NOT NULL CHECK (provider IN ('gmail', 'outlook')),
    address      text NOT NULL CHECK (address = lower(address)),
    kind         text NOT NULL DEFAULT 'personal' CHECK (kind IN ('personal', 'm365')),
    display_name text,
    enabled      boolean NOT NULL DEFAULT true,
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (provider, address)
);

CREATE TABLE mail.emails (
    id                  bigserial PRIMARY KEY,
    provider            text NOT NULL,
    account             text NOT NULL,
    message_id          text NOT NULL,
    internet_message_id text,
    thread_id           text,
    from_addr           text,
    from_name           text,
    to_addrs            text[] NOT NULL DEFAULT '{}',
    cc_addrs            text[] NOT NULL DEFAULT '{}',
    subject             text,
    snippet             text,
    body_text           text,
    has_attachments     boolean NOT NULL DEFAULT false,
    is_read             boolean,
    labels              text[] NOT NULL DEFAULT '{}',
    tags                text[] NOT NULL DEFAULT '{}',
    received_at         timestamptz NOT NULL,
    ingested_at         timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    raw                 jsonb,
    search              tsvector GENERATED ALWAYS AS (
        to_tsvector('simple',
            coalesce(subject, '') || ' ' || coalesce(from_name, '') || ' ' ||
            coalesce(from_addr, '') || ' ' || coalesce(body_text, snippet, ''))
    ) STORED,
    UNIQUE (provider, account, message_id),
    FOREIGN KEY (provider, account) REFERENCES mail.accounts (provider, address)
);

CREATE INDEX emails_received_idx ON mail.emails (received_at DESC);
CREATE INDEX emails_account_received_idx ON mail.emails (account, received_at DESC);
CREATE INDEX emails_search_idx ON mail.emails USING gin (search);
CREATE INDEX emails_from_trgm_idx ON mail.emails USING gin (from_addr gin_trgm_ops);
CREATE INDEX emails_subject_trgm_idx ON mail.emails USING gin (subject gin_trgm_ops);
CREATE INDEX emails_tags_idx ON mail.emails USING gin (tags);

CREATE TABLE mail.notifications (
    id         bigserial PRIMARY KEY,
    email_id   bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    rule       text NOT NULL,
    message    text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    seen_at    timestamptz
);

CREATE INDEX notifications_unseen_idx ON mail.notifications (created_at DESC) WHERE seen_at IS NULL;

-- Cola de acciones sobre el buzón de origen. La consume el workflow "04 Ejecutor de acciones",
-- que es el único que necesita un nodo con credencial por cuenta.
CREATE TABLE mail.actions (
    id          bigserial PRIMARY KEY,
    provider    text NOT NULL,
    account     text NOT NULL,
    email_id    bigint REFERENCES mail.emails (id) ON DELETE CASCADE,
    action      text NOT NULL CHECK (action IN
                    ('mark_read', 'archive', 'add_labels', 'forward', 'draft_reply', 'draft_new')),
    payload     jsonb NOT NULL DEFAULT '{}',
    source      text NOT NULL CHECK (source IN ('rule', 'mcp', 'manual')),
    rule        text,
    status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'error')),
    attempts    int NOT NULL DEFAULT 0,
    last_error  text,
    result      jsonb,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    executed_at timestamptz,
    FOREIGN KEY (provider, account) REFERENCES mail.accounts (provider, address),
    CHECK (action = 'draft_new' OR email_id IS NOT NULL)
);

CREATE INDEX actions_pending_idx ON mail.actions (id) WHERE status IN ('pending', 'running', 'error');

-- Resúmenes generados con el modelo local (workflow "06 Asistente local (Ollama)").
CREATE TABLE mail.digests (
    id           bigserial PRIMARY KEY,
    period_start timestamptz NOT NULL,
    period_end   timestamptz NOT NULL,
    emails       int NOT NULL,
    summary      text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Funciones de escritura (rol mail_app)
-- ---------------------------------------------------------------------------

-- p: correo normalizado por "02 Normalizar y guardar".
CREATE FUNCTION mail.upsert_email(p jsonb)
RETURNS TABLE (email_id bigint, inserted boolean)
LANGUAGE sql AS $$
    INSERT INTO mail.accounts (provider, address, kind)
    VALUES (p->>'provider', lower(p->>'account'), coalesce(p->>'account_kind', 'personal'))
    ON CONFLICT (provider, address) DO NOTHING;

    INSERT INTO mail.emails AS e (
        provider, account, message_id, internet_message_id, thread_id,
        from_addr, from_name, to_addrs, cc_addrs, subject, snippet, body_text,
        has_attachments, is_read, labels, received_at, raw)
    VALUES (
        p->>'provider',
        lower(p->>'account'),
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
    RETURNING e.id, (e.xmax = 0);
$$;

-- p: {email_id, tags[], notifications[{rule,message}], actions[{action,payload,rule}]}
CREATE FUNCTION mail.apply_rule_result(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_email mail.emails%ROWTYPE;
    v_actions int := 0;
    v_notifications int := 0;
BEGIN
    SELECT * INTO v_email FROM mail.emails WHERE id = (p->>'email_id')::bigint;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'email_id % no existe', p->>'email_id';
    END IF;

    IF jsonb_array_length(coalesce(p->'tags', '[]')) > 0 THEN
        UPDATE mail.emails
           SET tags = ARRAY(SELECT DISTINCT unnest(tags || ARRAY(SELECT jsonb_array_elements_text(p->'tags')))),
               updated_at = now()
         WHERE id = v_email.id;
    END IF;

    INSERT INTO mail.notifications (email_id, rule, message)
    SELECT v_email.id, n->>'rule', n->>'message'
      FROM jsonb_array_elements(coalesce(p->'notifications', '[]')) n;
    GET DIAGNOSTICS v_notifications = ROW_COUNT;

    INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
    SELECT v_email.provider, v_email.account, v_email.id, a->>'action',
           coalesce(a->'payload', '{}'), 'rule', a->>'rule'
      FROM jsonb_array_elements(coalesce(p->'actions', '[]')) a;
    GET DIAGNOSTICS v_actions = ROW_COUNT;

    RETURN jsonb_build_object('email_id', v_email.id, 'notifications', v_notifications, 'actions', v_actions);
END;
$$;

-- Reserva acciones pendientes (y reintenta errores hasta 3 veces) sin pisarse entre ejecuciones.
CREATE FUNCTION mail.claim_actions(p_limit int DEFAULT 20)
RETURNS TABLE (id bigint, provider text, account text, action text, payload jsonb, email jsonb)
LANGUAGE sql AS $$
    WITH picked AS (
        SELECT a.id
          FROM mail.actions a
          JOIN mail.accounts acc ON acc.provider = a.provider AND acc.address = a.account AND acc.enabled
         WHERE a.status = 'pending'
            OR (a.status = 'error' AND a.attempts < 3 AND a.updated_at < now() - interval '5 minutes')
            OR (a.status = 'running' AND a.updated_at < now() - interval '15 minutes')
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
$$;

-- p: {id, ok, error?, result?}
CREATE FUNCTION mail.finish_action(p jsonb)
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
$$;

-- ---------------------------------------------------------------------------
-- Funciones de lectura para el agente (rol mail_reader)
-- ---------------------------------------------------------------------------

-- p: {q?, account?, from?, tag?, unread_only?, since?, until?, limit?}
CREATE FUNCTION mail.search_emails(p jsonb)
RETURNS TABLE (
    id bigint, provider text, account text, from_addr text, from_name text, subject text,
    snippet text, received_at timestamptz, is_read boolean, has_attachments boolean,
    labels text[], tags text[])
LANGUAGE sql STABLE AS $$
    SELECT e.id, e.provider, e.account, e.from_addr, e.from_name, e.subject,
           left(coalesce(e.snippet, e.body_text), 300), e.received_at, e.is_read, e.has_attachments,
           e.labels, e.tags
      FROM mail.emails e
     WHERE (nullif(p->>'q', '') IS NULL
            OR e.search @@ websearch_to_tsquery('simple', p->>'q')
            OR e.subject ILIKE '%' || (p->>'q') || '%'
            OR e.from_addr ILIKE '%' || (p->>'q') || '%')
       AND (nullif(p->>'account', '') IS NULL OR e.account = lower(p->>'account'))
       AND (nullif(p->>'from', '') IS NULL OR e.from_addr ILIKE '%' || (p->>'from') || '%'
            OR e.from_name ILIKE '%' || (p->>'from') || '%')
       AND (nullif(p->>'tag', '') IS NULL OR e.tags @> ARRAY[p->>'tag'])
       AND (coalesce((p->>'unread_only')::boolean, false) = false OR e.is_read IS NOT TRUE)
       AND (nullif(p->>'since', '') IS NULL OR e.received_at >= (p->>'since')::timestamptz)
       AND (nullif(p->>'until', '') IS NULL OR e.received_at < (p->>'until')::timestamptz)
     ORDER BY e.received_at DESC
     LIMIT least(greatest(coalesce((p->>'limit')::int, 20), 1), 50);
$$;

-- p: {id}
CREATE FUNCTION mail.get_email(p jsonb)
RETURNS TABLE (
    id bigint, provider text, account text, thread_id text, from_addr text, from_name text,
    to_addrs text[], cc_addrs text[], subject text, body_text text, received_at timestamptz,
    is_read boolean, has_attachments boolean, labels text[], tags text[])
LANGUAGE sql STABLE AS $$
    SELECT e.id, e.provider, e.account, e.thread_id, e.from_addr, e.from_name, e.to_addrs, e.cc_addrs,
           e.subject, coalesce(e.body_text, e.snippet), e.received_at, e.is_read, e.has_attachments,
           e.labels, e.tags
      FROM mail.emails e
     WHERE e.id = (p->>'id')::bigint;
$$;

CREATE FUNCTION mail.list_accounts()
RETURNS TABLE (provider text, address text, kind text, enabled boolean, emails bigint, last_received timestamptz)
LANGUAGE sql STABLE AS $$
    SELECT a.provider, a.address, a.kind, a.enabled, count(e.id), max(e.received_at)
      FROM mail.accounts a
      LEFT JOIN mail.emails e ON e.provider = a.provider AND e.account = a.address
     GROUP BY a.id
     ORDER BY a.provider, a.address;
$$;

-- Única escritura permitida al agente: encolar un BORRADOR (nunca un envío).
-- p: {reply_to_email_id, body}  o  {account, to[], subject, body}
CREATE FUNCTION mail.request_draft(p jsonb)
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

    INSERT INTO mail.actions (provider, account, action, payload, source)
    VALUES (v_account.provider, v_account.address, 'draft_new',
            jsonb_build_object('to', p->'to', 'subject', left(coalesce(p->>'subject', ''), 500), 'body', v_body),
            'mcp')
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('action_id', v_id, 'status', 'pending', 'account', v_account.address);
END;
$$;

-- ---------------------------------------------------------------------------
-- Permisos
-- ---------------------------------------------------------------------------

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA mail FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA mail TO mail_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA mail TO mail_app;
GRANT EXECUTE ON FUNCTION
    mail.upsert_email(jsonb), mail.apply_rule_result(jsonb),
    mail.claim_actions(int), mail.finish_action(jsonb)
    TO mail_app;

-- request_draft corre con los privilegios de mail_app, no del superusuario que lo crea.
ALTER FUNCTION mail.request_draft(jsonb) OWNER TO mail_app;

GRANT SELECT ON mail.accounts, mail.emails, mail.notifications, mail.actions, mail.digests TO mail_reader;
GRANT EXECUTE ON FUNCTION
    mail.search_emails(jsonb), mail.get_email(jsonb), mail.list_accounts(), mail.request_draft(jsonb)
    TO mail_reader;
