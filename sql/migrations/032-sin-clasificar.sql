-- 032: todo correo importado acaba con una etiqueta mailhub/... en Gmail (#784, petición del usuario del 21-oct). La
-- aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * 03 (workflow): la regla «boletines» también casa con List-Unsubscribe o List-Id, y el correo que no casa con
--     ninguna regla (salida de reserva del Switch) recibe la etiqueta local 'sin-clasificar'. Los destacados o con
--     bandera siguen ignorados (marcados-por-usuario).
--   * 'sin-clasificar' se refleja como mailhub/sin-clasificar (028/029: solo añadir etiquetas, tope 3000/24 h), pero no
--     antes de que 16 (030) termine con el correo o pasen 6 h desde que se guardó: así no se pone y se quita enseguida.
--   * mail.emails_drop_unclassified (disparador): si el correo recibe una etiqueta de clasificación (otra regla o la IA),
--     quita solo la etiqueta local 'sin-clasificar'. Si mailhub/sin-clasificar ya estaba puesta en Gmail,
--     mail.enqueue_gmail_labels encola un add_labels sin etiquetas que añadir y con removeLabelIds de esa sola etiqueta
--     (04 no quita ninguna otra). Cuenta para el tope de etiquetas de 029, no para el freno de 300.
--   * mail.classify_untagged(): lo ya guardado sin ninguna etiqueta de clasificación recibe 'boletin' (mismas condiciones
--     que 03) o 'sin-clasificar'. Se ejecuta una vez al final de esta migración; también a mano (psql, superusuario).
--   * Sigue igual: nunca archivar, marcar leído, papelera ni reenviar; D35, modo estricto, freno 300/24 h, regla del
--     50 % y política M365.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.gmail_label_tags() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT ARRAY['factura', 'boletin', 'sospechoso-banco', 'seguridad', 'banco', 'banco-posible',
                 'candidato-papelera', 'redes', 'apps', 'promocion',
                 'ia:curso-gratis', 'ia:herramienta-gratis', 'ia:webinar-vencido', 'ia:webinar-grabado', 'ia:webinar-proximo',
                 'sin-clasificar'];
$$;

-- Etiquetas que clasifican un correo: todas las que se reflejan en Gmail salvo 'sin-clasificar'.
CREATE OR REPLACE FUNCTION mail.classification_tags() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT array_remove(mail.gmail_label_tags(), 'sin-clasificar');
$$;

CREATE OR REPLACE FUNCTION mail.emails_drop_unclassified() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = mail, pg_catalog AS $$
BEGIN
    IF 'sin-clasificar' = ANY (NEW.tags) AND NEW.tags && mail.classification_tags() THEN
        NEW.tags := array_remove(NEW.tags, 'sin-clasificar');
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS emails_drop_unclassified ON mail.emails;
CREATE TRIGGER emails_drop_unclassified BEFORE INSERT OR UPDATE OF tags ON mail.emails
    FOR EACH ROW EXECUTE FUNCTION mail.emails_drop_unclassified();

-- La de 030, y mailhub/sin-clasificar solo cuando 16 terminó con el correo o se guardó hace más de 6 h.
CREATE OR REPLACE FUNCTION mail.gmail_labels_missing(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, nombres text[])
LANGUAGE sql STABLE AS $$
    SELECT e.id, e.received_at, d.nombres
      FROM mail.emails e
     CROSS JOIN LATERAL (
         SELECT coalesce(array_agg(x.n ORDER BY x.n), '{}') AS nombres
           FROM (SELECT DISTINCT 'mailhub/' || regexp_replace(t, '^ia:', '') AS n
                   FROM unnest(e.tags) t
                  WHERE t = ANY (mail.gmail_label_tags())
                    AND (t <> 'sin-clasificar' OR e.ingested_at < now() - interval '6 hours'
                         OR EXISTS (SELECT 1 FROM mail.interest_results r
                                     WHERE r.email_id = e.id
                                       AND (r.status IN ('sin_candidato', 'clasificado')
                                            OR (r.status = 'error' AND r.attempts >= 3))))) x
          WHERE NOT EXISTS (
                SELECT 1 FROM mail.actions a
                 WHERE a.email_id = e.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                   AND a.payload->'labelNames' ? x.n
                   AND NOT (a.status = 'error' AND a.attempts >= 3 AND mail.gmail_label_retry_error(a.last_error)))
     ) d
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.tags && mail.gmail_label_tags()
       AND cardinality(d.nombres) > 0;
$$;

-- Correos que ya no tienen 'sin-clasificar' y cuya última acción sobre mailhub/sin-clasificar es haberla puesto (hecha)
-- o haberla quitado sin éxito por un error de la API o de la credencial: hay que quitarla en Gmail.
CREATE OR REPLACE FUNCTION mail.gmail_labels_to_remove(p_account text)
RETURNS TABLE (email_id bigint, received_at timestamptz, label_id text)
LANGUAGE sql STABLE AS $$
    SELECT e.id, e.received_at, g.label_id
      FROM (SELECT DISTINCT ON (a.email_id) a.email_id, a.payload ? 'removeLabelNames' AS quitar, a.status, a.attempts,
                   a.last_error
              FROM mail.actions a
             WHERE a.provider = 'gmail' AND a.account = p_account AND a.action = 'add_labels'
               AND a.rule = 'mailhub-etiquetas'
               AND (a.payload->'labelNames' ? 'mailhub/sin-clasificar' OR a.payload->'removeLabelNames' ? 'mailhub/sin-clasificar')
             ORDER BY a.email_id, a.id DESC) u
      JOIN mail.emails e ON e.id = u.email_id
      JOIN mail.gmail_labels g ON g.provider = 'gmail' AND g.account = p_account AND g.name = 'mailhub/sin-clasificar'
     WHERE NOT ('sin-clasificar' = ANY (e.tags))
       AND ((NOT u.quitar AND u.status = 'done')
            OR (u.quitar AND u.status = 'error' AND u.attempts >= 3 AND mail.gmail_label_retry_error(u.last_error)
                AND coalesce(u.last_error, '') !~* 'invalid label'));
$$;

-- La de 029, y además quita mailhub/sin-clasificar de los correos ya clasificados (mail.gmail_labels_to_remove).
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
    v_removed   int;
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
        v_removed := 0;
        SELECT count(*) INTO v_used
          FROM mail.actions a
         WHERE a.source = 'rule' AND a.provider = 'gmail' AND a.account = v_acc
           AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action);
        v_budget := least(v_limit, v_cap - v_used);

        SELECT (SELECT count(*) FROM mail.gmail_labels_missing(v_acc)) + (SELECT count(*) FROM mail.gmail_labels_to_remove(v_acc))
          INTO v_pend;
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
                v_budget := v_budget - v_added;
            END IF;

            -- Quitar mailhub/sin-clasificar de los ya clasificados: sin nada que añadir, solo esa etiqueta.
            IF v_budget > 0 THEN
                INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
                SELECT 'gmail', v_acc, q.email_id, 'add_labels',
                       jsonb_build_object('labelIds', '[]'::jsonb, 'labelNames', '[]'::jsonb,
                                          'removeLabelIds', jsonb_build_array(q.label_id),
                                          'removeLabelNames', jsonb_build_array('mailhub/sin-clasificar')),
                       'rule', 'mailhub-etiquetas'
                  FROM mail.gmail_labels_to_remove(v_acc) q
                 ORDER BY q.received_at DESC, q.email_id DESC
                 LIMIT v_budget;
                GET DIAGNOSTICS v_removed = ROW_COUNT;
                v_n := v_n + v_removed;
            END IF;
            IF v_added + v_removed > 0 THEN
                v_motivo := 'etiquetando';
            END IF;
        END IF;
        v_total := v_total + v_n;
        v_cuentas := v_cuentas || jsonb_build_object('encoladas', v_n, 'motivo', v_motivo,
                                                     'pendientes', v_pend - v_added - v_removed,
                                                     'usadas_24h', v_used + v_n, 'tope_24h', v_cap);
    END LOOP;
    RETURN jsonb_build_object('encoladas', v_total, 'cuentas', v_cuentas);
END;
$$;

-- Lo ya guardado sin ninguna etiqueta de clasificación, con las condiciones de 03: 'boletin' si tiene List-Unsubscribe
-- o List-Id o el remitente es de boletín; si no, 'sin-clasificar'. Se saltan los destacados o con bandera y los que
-- casaron con otra regla en simulacro o pausa (los evalúa 03 al reactivar). Devuelve cuántos de cada.
CREATE OR REPLACE FUNCTION mail.classify_untagged() RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_boletin int;
    v_sin     int;
BEGIN
    WITH s AS (
        SELECT e.id,
               coalesce(e.raw->'headers'->>'list-unsubscribe', '') <> '' OR coalesce(e.raw->'headers'->>'list-id', '') <> ''
               OR lower(coalesce(e.from_addr, '')) ~ '(newsletter|noreply|no-reply)' AS boletin
          FROM mail.emails e
         WHERE NOT coalesce(e.tags && mail.gmail_label_tags(), false)
           AND NOT coalesce('STARRED' = ANY (e.labels), false)
           AND coalesce(e.raw->'flag'->>'flagStatus', '') <> 'flagged'
           AND NOT EXISTS (SELECT 1 FROM mail.rule_log l
                            WHERE l.email_id = e.id AND l.rule IS NOT NULL AND l.rule NOT IN ('boletines', 'sin-clasificar'))
    ), u AS (
        UPDATE mail.emails e
           SET tags = ARRAY(SELECT DISTINCT unnest(coalesce(e.tags, '{}')
                                                   || ARRAY[CASE WHEN s.boletin THEN 'boletin' ELSE 'sin-clasificar' END])),
               updated_at = now()
          FROM s
         WHERE e.id = s.id
        RETURNING s.boletin
    )
    SELECT count(*) FILTER (WHERE boletin), count(*) FILTER (WHERE NOT boletin) INTO v_boletin, v_sin FROM u;
    RETURN jsonb_build_object('boletin', v_boletin, 'sin_clasificar', v_sin);
END;
$$;

REVOKE ALL ON FUNCTION mail.classification_tags(), mail.emails_drop_unclassified(), mail.gmail_labels_to_remove(text),
    mail.classify_untagged() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.classification_tags(), mail.gmail_labels_to_remove(text) TO mail_app;

SELECT mail.classify_untagged() AS reclasificados;
