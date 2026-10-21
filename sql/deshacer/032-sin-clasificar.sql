-- Deshace sql/migrations/032-sin-clasificar.sql (#784). No lo aplica migrate.ps1: se ejecuta a mano, como superusuario.
-- ANTES importa un 00 generado sin la salida sin-clasificar de 03. Vuelven gmail_label_tags y gmail_labels_missing de
-- la 030 y enqueue_gmail_labels de la 029. Se quita la etiqueta local sin-clasificar; las boletin puestas por
-- mail.classify_untagged se quedan, y las mailhub/... ya puestas en Gmail también (mailhub no quita etiquetas).
BEGIN;
CREATE OR REPLACE FUNCTION mail.gmail_label_tags() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT ARRAY['factura', 'boletin', 'sospechoso-banco', 'seguridad', 'banco', 'banco-posible',
                 'candidato-papelera', 'redes', 'apps', 'promocion',
                 'ia:curso-gratis', 'ia:herramienta-gratis', 'ia:webinar-vencido', 'ia:webinar-grabado', 'ia:webinar-proximo'];
$$;

CREATE OR REPLACE FUNCTION mail.gmail_labels_missing(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, nombres text[])
LANGUAGE sql STABLE AS $$
    SELECT e.id, e.received_at, d.nombres
      FROM mail.emails e
     CROSS JOIN LATERAL (
         SELECT coalesce(array_agg(x.n ORDER BY x.n), '{}') AS nombres
           FROM (SELECT DISTINCT 'mailhub/' || regexp_replace(t, '^ia:', '') AS n
                   FROM unnest(e.tags) t WHERE t = ANY (mail.gmail_label_tags())) x
          WHERE NOT EXISTS (
                SELECT 1 FROM mail.actions a
                 WHERE a.email_id = e.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                   AND a.payload->'labelNames' ? x.n
                   AND NOT (a.status = 'error' AND a.attempts >= 3 AND mail.gmail_label_retry_error(a.last_error)))
     ) d
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.tags && mail.gmail_label_tags()
       AND cardinality(d.nombres) > 0;
$$;

CREATE OR REPLACE FUNCTION mail.enqueue_gmail_labels(p_limit int DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_limit     int := least(greatest(coalesce(p_limit, 20), 0), 50);
    v_mode      text := mail.rules_mode();
    v_cap       int := mail.gmail_labels_daily_cap();
    v_acc       text;
    v_used      int;
    v_budget    int;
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
           AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action);
        v_budget := least(v_limit, v_cap - v_used);

        SELECT count(*) INTO v_pend FROM mail.gmail_labels_missing(v_acc);
        IF v_pend = 0 THEN
            v_motivo := 'al_dia';
        ELSIF v_budget <= 0 THEN
            v_motivo := 'tope_etiquetas_24h';
        ELSIF EXISTS (SELECT 1 FROM mail.actions a
                       WHERE a.provider = 'gmail' AND a.account = v_acc AND a.rule = 'mailhub-etiquetas'
                         AND a.status = 'error' AND a.updated_at > now() - interval '10 minutes'
                         AND mail.gmail_label_retry_error(a.last_error)
                         AND coalesce(a.last_error, '') !~* 'invalid label') THEN
            v_motivo := 'backoff_api';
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
        v_cuentas := v_cuentas || jsonb_build_object('encoladas', v_n, 'motivo', v_motivo, 'pendientes', v_pend - v_added,
                                                     'usadas_24h', v_used + v_n, 'tope_24h', v_cap);
    END LOOP;
    RETURN jsonb_build_object('encoladas', v_total, 'cuentas', v_cuentas);
END;
$$;

DROP TRIGGER IF EXISTS emails_drop_unclassified ON mail.emails;
DROP FUNCTION mail.emails_drop_unclassified();
DROP FUNCTION mail.classify_untagged();
DROP FUNCTION mail.gmail_labels_to_remove(text);
DROP FUNCTION mail.classification_tags();
UPDATE mail.emails SET tags = array_remove(tags, 'sin-clasificar'), updated_at = now() WHERE 'sin-clasificar' = ANY (tags);
DELETE FROM mail.schema_migrations WHERE version = '032-sin-clasificar';
COMMIT;
