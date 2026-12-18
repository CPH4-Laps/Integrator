-- 068: cola de candidatos a papelera, interruptores desactivados y ejecucion bloqueada (#997).
-- La aplica scripts/migrate.ps1 como superusuario, en una transaccion y una sola vez; volver a ejecutarla no cambia nada.
--
-- Pedido del usuario (18-dic-2026): implementar el borrado SIN ejecutarlo, y revisar despues con IA.
-- Esta migracion NO implementa #670 (el ejecutor 04 no gana la accion trash).
--
--   * mail.settings.delete_mode = 'off' (tambien 'prueba' o 'activo'; solo el superusuario).
--   * mail.settings.delete_execution_lock = 'on': aunque alguien ponga el modo en activo, no se pasa a ejecutado.
--   * mail.accounts.delete_enabled = false en todas las cuentas (opt-in por cuenta).
--   * mail.delete_candidates: propuesto / revisado / aprobado / rechazado / ejecutado, con motivo, score,
--     revisado_por y revisado_en para la revision IA posterior. El trigger impide INSERT/UPDATE a ejecutado
--     mientras el candado este en on (valor por defecto).
--   * mail.delete_propose(limite, dry_run): por defecto dry_run = true, no inserta. Criterios: etiqueta local
--     candidato-papelera, mas de 30 dias, sin STARRED/bandera/anclado, sin banco/factura/seguridad, sin adjuntos,
--     no marcado ya como borrado en Gmail.
--   * mail.delete_ai_review_stub(): desactivado; no llama a ningun modelo.
--   * mail.delete_execute(id): siempre aborta en esta entrega. No inserta acciones ni llama a Gmail/Graph.
-- Outlook/M365: solo propuesta local; las carpetas siguen intocables (051). M365 nunca reenvia.
-- Deshacer: sql/deshacer/068-borrado-desactivado.sql

\set ON_ERROR_STOP on

INSERT INTO mail.settings (key, value) VALUES ('delete_mode', 'off') ON CONFLICT (key) DO NOTHING;
INSERT INTO mail.settings (key, value) VALUES ('delete_execution_lock', 'on') ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'mail.settings'::regclass AND conname = 'settings_delete_mode_check') THEN
        ALTER TABLE mail.settings ADD CONSTRAINT settings_delete_mode_check
            CHECK (key <> 'delete_mode' OR value IN ('off', 'prueba', 'activo'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'mail.settings'::regclass AND conname = 'settings_delete_execution_lock_check') THEN
        ALTER TABLE mail.settings ADD CONSTRAINT settings_delete_execution_lock_check
            CHECK (key <> 'delete_execution_lock' OR value IN ('on', 'off'));
    END IF;
END $$;

ALTER TABLE mail.accounts ADD COLUMN IF NOT EXISTS delete_enabled boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION mail.accounts_delete_enabled_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.delete_enabled IS DISTINCT FROM OLD.delete_enabled
       AND NOT coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user), false) THEN
        RAISE EXCEPTION 'solo el superusuario cambia delete_enabled';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS accounts_delete_enabled_guard ON mail.accounts;
CREATE TRIGGER accounts_delete_enabled_guard
    BEFORE UPDATE ON mail.accounts
    FOR EACH ROW EXECUTE FUNCTION mail.accounts_delete_enabled_guard();

CREATE TABLE IF NOT EXISTS mail.delete_candidates (
    id            bigserial PRIMARY KEY,
    email_id      bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    provider      text NOT NULL CHECK (provider IN ('gmail', 'outlook')),
    account       text NOT NULL,
    status        text NOT NULL DEFAULT 'propuesto'
                  CHECK (status IN ('propuesto', 'revisado', 'aprobado', 'rechazado', 'ejecutado')),
    motivo        text CHECK (motivo IS NULL OR length(motivo) BETWEEN 1 AND 500),
    score         numeric(4, 3) CHECK (score IS NULL OR (score >= 0 AND score <= 1)),
    revisado_por  text CHECK (revisado_por IS NULL OR length(revisado_por) BETWEEN 1 AND 80),
    revisado_en   timestamptz,
    proposed_at   timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (email_id)
);
CREATE INDEX IF NOT EXISTS delete_candidates_status_idx ON mail.delete_candidates (status, proposed_at);

CREATE OR REPLACE FUNCTION mail.delete_execution_locked() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, mail, pg_temp AS $$
    SELECT coalesce((SELECT s.value FROM mail.settings s WHERE s.key = 'delete_execution_lock'), 'on') <> 'off';
$$;

CREATE OR REPLACE FUNCTION mail.delete_mode() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, mail, pg_temp AS $$
    SELECT coalesce((SELECT s.value FROM mail.settings s WHERE s.key = 'delete_mode'), 'off');
$$;

CREATE OR REPLACE FUNCTION mail.delete_candidates_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' AND NEW.status <> 'propuesto' THEN
        RAISE EXCEPTION 'un candidato de borrado solo entra como propuesto';
    END IF;
    IF NEW.status = 'ejecutado' THEN
        RAISE EXCEPTION 'bloqueado: transicion a ejecutado prohibida mientras delete_execution_lock este activo (#997)';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF OLD.status = 'ejecutado' THEN
            RAISE EXCEPTION 'un candidato ejecutado no se modifica';
        END IF;
        IF NEW.status = 'aprobado' AND coalesce(NEW.revisado_por, '') !~ '^humano:' THEN
            RAISE EXCEPTION 'aprobar un candidato exige revisado_por humano:<quien>';
        END IF;
        NEW.updated_at := now();
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS delete_candidates_guard ON mail.delete_candidates;
CREATE TRIGGER delete_candidates_guard
    BEFORE INSERT OR UPDATE ON mail.delete_candidates
    FOR EACH ROW EXECUTE FUNCTION mail.delete_candidates_guard();

CREATE OR REPLACE FUNCTION mail.delete_protegido(p_email_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, mail, pg_temp AS $$
    SELECT coalesce((
        SELECT 'STARRED' = ANY (e.labels)
            OR e.tags && ARRAY['banco', 'factura', 'seguridad', 'sospechoso-banco']
            OR e.has_attachments
            OR (e.provider = 'outlook' AND (coalesce(e.flag_status IN ('flagged', 'complete'), false) OR coalesce(e.pinned, false)))
            OR EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id)
          FROM mail.emails e
         WHERE e.id = p_email_id), true);
$$;

CREATE OR REPLACE FUNCTION mail.delete_candidates_preview(p_limit int DEFAULT 50)
RETURNS TABLE (
    email_id bigint,
    provider text,
    account_id int,
    received_at timestamptz,
    from_domain text,
    motivo text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, mail, pg_temp AS $$
    SELECT e.id,
           e.provider,
           a.id,
           e.received_at,
           CASE WHEN position('@' IN coalesce(e.from_addr, '')) > 0
                THEN lower(split_part(e.from_addr, '@', 2))
                ELSE NULL END,
           'candidato-papelera, mas de 30 dias, sin protecciones locales'::text
      FROM mail.emails e
      JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
     WHERE 'candidato-papelera' = ANY (e.tags)
       AND e.received_at < now() - interval '30 days'
       AND NOT mail.delete_protegido(e.id)
       AND NOT EXISTS (SELECT 1 FROM mail.delete_candidates c
                        WHERE c.email_id = e.id AND c.status IN ('propuesto', 'revisado', 'aprobado', 'ejecutado'))
     ORDER BY e.received_at, e.id
     LIMIT least(greatest(coalesce(p_limit, 50), 1), 50);
$$;

CREATE OR REPLACE FUNCTION mail.delete_propose(p_limit int DEFAULT 50, p_dry_run boolean DEFAULT true)
RETURNS TABLE (
    email_id bigint,
    provider text,
    account_id int,
    received_at timestamptz,
    from_domain text,
    motivo text,
    dry_run boolean,
    candidate_id bigint
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, mail, pg_temp AS $$
#variable_conflict use_column
DECLARE
    r record;
    v_id bigint;
BEGIN
    FOR r IN SELECT * FROM mail.delete_candidates_preview(p_limit)
    LOOP
        v_id := NULL;
        IF NOT coalesce(p_dry_run, true) THEN
            INSERT INTO mail.delete_candidates (email_id, provider, account, status, motivo)
            SELECT e.id, e.provider, e.account, 'propuesto', r.motivo
              FROM mail.emails e
             WHERE e.id = r.email_id
            ON CONFLICT (email_id) DO NOTHING
            RETURNING id INTO v_id;
        END IF;
        email_id := r.email_id;
        provider := r.provider;
        account_id := r.account_id;
        received_at := r.received_at;
        from_domain := r.from_domain;
        motivo := r.motivo;
        dry_run := coalesce(p_dry_run, true);
        candidate_id := v_id;
        RETURN NEXT;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION mail.delete_ai_review_stub() RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT jsonb_build_object(
        'activo', false,
        'modelo', NULL,
        'motivo', 'revision IA pendiente; esta entrega no llama a Ollama ni a Gemini');
$$;

CREATE OR REPLACE FUNCTION mail.delete_human_decide(p_id bigint, p_decision text, p_quien text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, mail, pg_temp AS $$
DECLARE
    v_status text;
BEGIN
    IF p_decision NOT IN ('aprobado', 'rechazado') THEN
        RAISE EXCEPTION 'decision no valida';
    END IF;
    IF coalesce(p_quien, '') !~ '^humano:[A-Za-z0-9._-]{1,70}$' THEN
        RAISE EXCEPTION 'la decision humana exige revisado_por humano:<quien>';
    END IF;
    UPDATE mail.delete_candidates
       SET status = 'revisado',
           revisado_por = p_quien,
           revisado_en = now()
     WHERE id = p_id AND status IN ('propuesto', 'revisado');
    UPDATE mail.delete_candidates
       SET status = p_decision,
           revisado_por = p_quien,
           revisado_en = now()
     WHERE id = p_id AND status = 'revisado'
     RETURNING status INTO v_status;
    IF v_status IS NULL THEN
        RAISE EXCEPTION 'candidato inexistente o no decidible';
    END IF;
    RETURN v_status;
END;
$$;

CREATE OR REPLACE FUNCTION mail.delete_execute(p_id bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, mail, pg_temp AS $$
DECLARE
    v_row mail.delete_candidates%ROWTYPE;
    v_kind text;
    v_enabled boolean;
    v_motivo text;
BEGIN
    SELECT * INTO v_row FROM mail.delete_candidates WHERE id = p_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'ejecutado', false, 'motivo', 'candidato inexistente');
    END IF;

    IF mail.delete_mode() = 'off' THEN
        v_motivo := 'bloqueado: delete_mode=off';
    ELSIF mail.delete_execution_locked() THEN
        v_motivo := 'bloqueado: delete_execution_lock=on';
    ELSIF mail.delete_mode() <> 'activo' THEN
        v_motivo := 'bloqueado: delete_mode no esta en activo';
    ELSE
        SELECT a.kind, a.delete_enabled INTO v_kind, v_enabled
          FROM mail.accounts a
         WHERE a.provider = v_row.provider AND a.address = v_row.account;
        IF NOT coalesce(v_enabled, false) THEN
            v_motivo := 'bloqueado: delete_enabled=false en la cuenta';
        ELSIF v_row.status <> 'aprobado' OR coalesce(v_row.revisado_por, '') !~ '^humano:' THEN
            v_motivo := 'bloqueado: falta aprobacion humana';
        ELSIF v_row.provider = 'outlook' THEN
            v_motivo := 'bloqueado: Outlook solo categorias; las carpetas no se tocan (051)';
        ELSIF v_kind = 'm365' THEN
            v_motivo := 'bloqueado: cuenta m365; no se borra ni se reenvia en esta entrega';
        ELSE
            -- Codigo de ejecucion presente y bloqueado: no hay POST /trash, ni DELETE, ni INSERT en mail.actions.
            v_motivo := 'bloqueado: esta entrega no ejecuta el borrado; pendiente revision IA y aprobacion (#997)';
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'ok', false,
        'ejecutado', false,
        'candidate_id', v_row.id,
        'status', v_row.status,
        'motivo', v_motivo);
END;
$$;

CREATE OR REPLACE FUNCTION mail.delete_estado() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, mail, pg_temp AS $$
    SELECT jsonb_build_object(
        'delete_mode', mail.delete_mode(),
        'delete_execution_lock', CASE WHEN mail.delete_execution_locked() THEN 'on' ELSE 'off' END,
        'candidatos', (SELECT count(*) FROM mail.delete_candidates),
        'propuestos', (SELECT count(*) FROM mail.delete_candidates WHERE status = 'propuesto'),
        'ejecutados', (SELECT count(*) FROM mail.delete_candidates WHERE status = 'ejecutado'),
        'ia', mail.delete_ai_review_stub());
$$;

REVOKE ALL ON mail.delete_candidates FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON mail.delete_candidates FROM mail_app, mail_reader;
GRANT SELECT ON mail.delete_candidates TO mail_app, mail_reader;
GRANT USAGE ON SEQUENCE mail.delete_candidates_id_seq TO mail_app;

REVOKE ALL ON FUNCTION mail.delete_execution_locked(), mail.delete_mode(), mail.delete_protegido(bigint),
    mail.delete_candidates_preview(int), mail.delete_propose(int, boolean), mail.delete_ai_review_stub(),
    mail.delete_human_decide(bigint, text, text), mail.delete_execute(bigint), mail.delete_estado(),
    mail.accounts_delete_enabled_guard(), mail.delete_candidates_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.delete_execution_locked(), mail.delete_mode(), mail.delete_protegido(bigint),
    mail.delete_candidates_preview(int), mail.delete_propose(int, boolean), mail.delete_ai_review_stub(),
    mail.delete_execute(bigint), mail.delete_estado() TO mail_app;
GRANT EXECUTE ON FUNCTION mail.delete_estado(), mail.delete_ai_review_stub(), mail.delete_candidates_preview(int),
    mail.delete_mode(), mail.delete_execution_locked() TO mail_reader;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mail_ai') THEN
        REVOKE ALL ON mail.delete_candidates FROM mail_ai;
        REVOKE ALL ON FUNCTION mail.delete_propose(int, boolean), mail.delete_execute(bigint),
            mail.delete_human_decide(bigint, text, text) FROM mail_ai;
    END IF;
END $$;
