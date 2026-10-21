-- 028: las etiquetas locales de las reglas de 03 se reflejan en Gmail como etiquetas mailhub/<etiqueta> (#769). La
-- aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.enqueue_gmail_labels(p_limit) la llama el tramo 04 cada minuto, antes de reservar acciones. Por cada cuenta
--     de Gmail activa encola, como mucho p_limit por llamada y de los correos más recientes a los más antiguos, una
--     acción add_labels (regla 'mailhub-etiquetas') con los ids de Gmail de las etiquetas mailhub/<etiqueta> que le
--     faltan al correo. Solo etiquetas de mail.gmail_label_tags(): nunca archiva, marca leído, borra, mueve a la
--     papelera ni reenvía. candidato-papelera es solo una etiqueta.
--   * Idempotente: un nombre ya encolado para un correo (en cualquier estado) no se vuelve a encolar, salvo que su
--     acción agotara los reintentos con «Invalid label» (el usuario borró la etiqueta en Gmail).
--   * Gmail pide ids, no nombres. Si falta alguno: primero sync_labels (lee las etiquetas de Gmail) y luego
--     create_label (crea las que no existan, también la padre «mailhub»). finish_action guarda en mail.gmail_labels
--     solo los ids de las etiquetas mailhub; nunca los nombres de las etiquetas propias del usuario.
--   * Freno de #670: son acciones de reglas (source 'rule') y cuentan para el tope de 300 en 24 h. Se encola como
--     mucho hasta 260 en 24 h por cuenta (40 de reserva para el correo nuevo), y hasta 140 mientras el histórico de la
--     cuenta (026) no ha terminado, para que mail.history_step no se quede esperando por tope_24h. Con las reglas en
--     pausa o simulacro no se encola nada.
--   * Solo Gmail: las cuentas de Outlook y m365 no cambian; la política M365 (009) y D35 (023) siguen igual.

\set ON_ERROR_STOP on

ALTER TABLE mail.actions DROP CONSTRAINT IF EXISTS actions_action_check;
ALTER TABLE mail.actions ADD CONSTRAINT actions_action_check CHECK (action IN
    ('mark_read', 'archive', 'add_labels', 'forward', 'draft_reply', 'draft_new', 'sync_labels', 'create_label'));
ALTER TABLE mail.actions DROP CONSTRAINT IF EXISTS actions_check;
ALTER TABLE mail.actions ADD CONSTRAINT actions_check
    CHECK (action IN ('draft_new', 'sync_labels', 'create_label') OR email_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS actions_mailhub_labels_idx ON mail.actions (email_id)
    WHERE action = 'add_labels' AND rule = 'mailhub-etiquetas';

CREATE TABLE IF NOT EXISTS mail.gmail_labels (
    provider   text NOT NULL DEFAULT 'gmail' CHECK (provider = 'gmail'),
    account    text NOT NULL,
    name       text NOT NULL CHECK (name = 'mailhub' OR name ~ '^mailhub/[a-z0-9-]{1,40}$'),
    label_id   text NOT NULL CHECK (label_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, account, name),
    FOREIGN KEY (provider, account) REFERENCES mail.accounts (provider, address) ON DELETE CASCADE
);

-- Etiquetas locales de las reglas de 03 que se reflejan en Gmail. 'reenviado' no: mailhub no reenvía (D35).
CREATE OR REPLACE FUNCTION mail.gmail_label_tags() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT ARRAY['factura', 'boletin', 'sospechoso-banco', 'seguridad', 'banco', 'banco-posible',
                 'candidato-papelera', 'redes', 'apps', 'promocion'];
$$;

-- Nombres mailhub/<etiqueta> que le faltan a cada correo de una cuenta: los de sus etiquetas de reglas menos los ya
-- encolados (en cualquier estado, salvo los que agotaron los reintentos con «Invalid label»).
CREATE OR REPLACE FUNCTION mail.gmail_labels_missing(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, nombres text[])
LANGUAGE sql STABLE AS $$
    SELECT e.id, e.received_at, d.nombres
      FROM mail.emails e
     CROSS JOIN LATERAL (
         SELECT coalesce(array_agg(x.n ORDER BY x.n), '{}') AS nombres
           FROM (SELECT DISTINCT 'mailhub/' || t AS n FROM unnest(e.tags) t WHERE t = ANY (mail.gmail_label_tags())) x
          WHERE NOT EXISTS (
                SELECT 1 FROM mail.actions a
                 WHERE a.email_id = e.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                   AND a.payload->'labelNames' ? x.n
                   AND NOT (a.status = 'error' AND a.attempts >= 3 AND coalesce(a.last_error, '') ~* 'invalid label'))
     ) d
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.tags && mail.gmail_label_tags()
       AND cardinality(d.nombres) > 0;
$$;

CREATE OR REPLACE FUNCTION mail.enqueue_gmail_labels(p_limit int DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_limit     int := least(greatest(coalesce(p_limit, 20), 0), 50);
    v_mode      text := mail.rules_mode();
    v_acc       text;
    v_used      int;
    v_budget    int;
    v_hist      boolean;
    v_unmapped  text[];
    v_admin     boolean;
    v_n         int;
    v_pend      int;
    v_added     int;
    v_total     int := 0;
    v_cuentas   jsonb := '[]'::jsonb;
    v_motivo    text;
BEGIN
    IF v_mode <> 'activo' THEN
        RETURN jsonb_build_object('encoladas', 0, 'motivo', 'reglas_' || v_mode);
    END IF;
    PERFORM pg_advisory_xact_lock(769028);

    FOR v_acc IN SELECT a.address FROM mail.accounts a WHERE a.provider = 'gmail' AND a.enabled ORDER BY a.address LOOP
        v_motivo := NULL;
        v_n := 0;
        v_added := 0;
        SELECT count(*) INTO v_used
          FROM mail.actions a
         WHERE a.source = 'rule' AND a.provider = 'gmail' AND a.account = v_acc
           AND a.created_at > now() - interval '24 hours';
        v_hist := EXISTS (SELECT 1 FROM mail.history_import h
                           WHERE h.provider = 'gmail' AND h.account = v_acc AND h.state <> 'terminado');
        v_budget := least(v_limit, (CASE WHEN v_hist THEN 140 ELSE 260 END) - v_used);

        SELECT count(*) INTO v_pend FROM mail.gmail_labels_missing(v_acc);
        IF v_pend = 0 THEN
            v_motivo := 'al_dia';
        ELSIF v_budget <= 0 THEN
            v_motivo := 'tope_24h';
        ELSE
            SELECT coalesce(array_agg(DISTINCT n ORDER BY n), '{}') INTO v_unmapped
              FROM (SELECT unnest(f.nombres) AS n FROM mail.gmail_labels_missing(v_acc) f UNION SELECT 'mailhub') x
             WHERE NOT EXISTS (SELECT 1 FROM mail.gmail_labels g
                                WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = x.n);
            IF cardinality(v_unmapped) > 0 THEN
                v_admin := EXISTS (SELECT 1 FROM mail.actions a
                                    WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action IN ('sync_labels', 'create_label')
                                      AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3)));
                IF v_admin THEN
                    v_motivo := 'esperando_etiquetas';
                ELSIF NOT EXISTS (SELECT 1 FROM mail.actions a
                                   WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'sync_labels'
                                     AND a.status = 'done' AND a.executed_at > now() - interval '30 minutes') THEN
                    INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                    VALUES ('gmail', v_acc, 'sync_labels', '{}', 'rule', 'mailhub-etiquetas');
                    v_n := 1;
                    v_motivo := 'leyendo_etiquetas';
                ELSE
                    -- La padre primero (orden por id en claim_actions); sin repetir un create_label que falló en la
                    -- última hora (409: ya existe; la siguiente sync_labels trae su id).
                    INSERT INTO mail.actions (provider, account, action, payload, source, rule)
                    SELECT 'gmail', v_acc, 'create_label', jsonb_build_object('name', n), 'rule', 'mailhub-etiquetas'
                      FROM unnest(v_unmapped) n
                     WHERE NOT EXISTS (SELECT 1 FROM mail.actions a
                                        WHERE a.provider = 'gmail' AND a.account = v_acc AND a.action = 'create_label'
                                          AND a.payload->>'name' = n AND a.status = 'error'
                                          AND a.created_at > now() - interval '1 hour')
                     ORDER BY n <> 'mailhub', n
                     LIMIT v_budget;
                    GET DIAGNOSTICS v_n = ROW_COUNT;
                    v_motivo := CASE WHEN v_n > 0 THEN 'creando_etiquetas' ELSE 'esperando_etiquetas' END;
                END IF;
                v_budget := v_budget - v_n;
            END IF;

            -- Correos con todos sus ids conocidos, del más reciente al más antiguo.
            IF v_budget > 0 THEN
                INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
                SELECT 'gmail', v_acc, f.email_id, 'add_labels',
                       jsonb_build_object('labelIds', ids.ids, 'labelNames', to_jsonb(f.nombres)), 'rule', 'mailhub-etiquetas'
                  FROM mail.gmail_labels_missing(v_acc) f
                  CROSS JOIN LATERAL (
                      SELECT array_agg(g.label_id ORDER BY g.name) AS ids, count(*) AS n
                        FROM mail.gmail_labels g
                       WHERE g.provider = 'gmail' AND g.account = v_acc AND g.name = ANY (f.nombres)
                  ) ids
                 WHERE ids.n = cardinality(f.nombres)
                 ORDER BY f.received_at DESC, f.email_id DESC
                 LIMIT v_budget;
                GET DIAGNOSTICS v_added = ROW_COUNT;
                v_n := v_n + v_added;
                IF v_added > 0 THEN
                    v_motivo := 'etiquetando';
                END IF;
            END IF;
        END IF;
        v_total := v_total + v_n;
        v_cuentas := v_cuentas || jsonb_build_object('encoladas', v_n, 'motivo', v_motivo, 'pendientes', v_pend - v_added);
    END LOOP;
    RETURN jsonb_build_object('encoladas', v_total, 'cuentas', v_cuentas);
END;
$$;

-- La de init.sql, y además: sync_labels y create_label guardan los ids de las etiquetas mailhub (sync_labels también
-- olvida las que ya no están en Gmail), y un add_labels de mailhub que falla con «Invalid label» olvida sus ids.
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

    DELETE FROM mail.gmail_labels g
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean AND a.action = 'sync_labels' AND a.provider = 'gmail'
       AND jsonb_typeof(p->'result'->'labels') = 'array'
       AND g.provider = a.provider AND g.account = a.account
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p->'result'->'labels') l WHERE l->>'name' = g.name);

    INSERT INTO mail.gmail_labels (provider, account, name, label_id)
    SELECT DISTINCT ON (l->>'name') a.provider, a.account, l->>'name', l->>'id'
      FROM mail.actions a
     CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p->'result'->'labels') = 'array'
                                                  THEN p->'result'->'labels' ELSE '[]'::jsonb END) l
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean
       AND a.action IN ('sync_labels', 'create_label') AND a.provider = 'gmail'
       AND ((l->>'name') = 'mailhub' OR (l->>'name') ~ '^mailhub/[a-z0-9-]{1,40}$')
       AND (l->>'id') ~ '^[A-Za-z0-9_-]{1,64}$'
       AND (a.action = 'sync_labels' OR (l->>'name') = a.payload->>'name')
    ON CONFLICT (provider, account, name) DO UPDATE SET label_id = EXCLUDED.label_id, updated_at = now();

    DELETE FROM mail.gmail_labels g
     USING mail.actions a
     WHERE a.id = (p->>'id')::bigint AND NOT coalesce((p->>'ok')::boolean, false)
       AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.provider = 'gmail'
       AND coalesce(p->>'error', '') ~* 'invalid label'
       AND g.provider = a.provider AND g.account = a.account
       AND g.label_id IN (SELECT jsonb_array_elements_text(a.payload->'labelIds'));
$$;

REVOKE ALL ON FUNCTION mail.gmail_label_tags() FROM PUBLIC;
REVOKE ALL ON FUNCTION mail.gmail_labels_missing(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mail.enqueue_gmail_labels(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.gmail_label_tags(), mail.gmail_labels_missing(text), mail.enqueue_gmail_labels(int) TO mail_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON mail.gmail_labels TO mail_app;
