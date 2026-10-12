-- 010: aviso de reenvíos retenidos más de 1 hora (HU #335, workflow 14 cada hora). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez. Necesita la 001 (mail.attachments_safe) y la 004
-- (notificaciones sin correo). No cambia mail.actions ni la función de aptitud: solo avisa.

\set ON_ERROR_STOP on

-- Último aviso de cada reenvío retenido, para no repetirlo antes de p_repeat_hours.
CREATE TABLE mail.held_forward_alerts (
    action_id  bigint PRIMARY KEY REFERENCES mail.actions (id) ON DELETE CASCADE,
    alerted_at timestamptz NOT NULL DEFAULT now()
);

-- Una alerta reenvios_retenidos por ejecución con los forward pending de más de p_min_age_min minutos de cuentas
-- activas cuyo correo no es apto según mail.attachments_safe (se llama por nombre: recoge sus versiones
-- posteriores) y que no se avisaron en las últimas p_repeat_hours horas. Lista como mucho p_max_list correos con
-- cuenta, id, fecha y asunto; nunca el cuerpo ni los adjuntos. email_id solo si todos son del mismo correo.
CREATE FUNCTION mail.alert_held_forwards(p_min_age_min int DEFAULT 60, p_repeat_hours int DEFAULT 24,
                                         p_max_list int DEFAULT 20)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_min    int := greatest(coalesce(p_min_age_min, 60), 1);
    v_repeat int := greatest(coalesce(p_repeat_hours, 24), 1);
    v_max    int := least(greatest(coalesce(p_max_list, 20), 1), 50);
    v_ids    bigint[];
    v_emails bigint[];
    v_total  int;
    v_age    text;
    v_lines  text;
    v_notif  bigint;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('mail.alert_held_forwards'));

    SELECT array_agg(a.id ORDER BY a.created_at, a.id), array_agg(DISTINCT a.email_id)
      INTO v_ids, v_emails
      FROM mail.actions a
      JOIN mail.accounts acc ON acc.provider = a.provider AND acc.address = a.account AND acc.enabled
      LEFT JOIN mail.held_forward_alerts h ON h.action_id = a.id
     WHERE a.action = 'forward'
       AND a.status = 'pending'
       AND a.email_id IS NOT NULL
       AND a.created_at < now() - make_interval(mins => v_min)
       AND (h.alerted_at IS NULL OR h.alerted_at < now() - make_interval(hours => v_repeat))
       AND NOT mail.attachments_safe(a.email_id);

    v_total := coalesce(cardinality(v_ids), 0);
    IF v_total = 0 THEN
        RETURN jsonb_build_object('held', 0, 'emails', 0, 'listed', 0, 'notification_id', NULL);
    END IF;

    v_age := CASE WHEN v_min % 60 = 0 THEN (v_min / 60) || ' h' ELSE v_min || ' min' END;

    SELECT string_agg(format('- %s · correo %s · desde %s · "%s"',
                             a.account, a.email_id,
                             to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"'),
                             left(regexp_replace(coalesce(e.subject, '(sin asunto)'), '\s+', ' ', 'g'), 80)),
                      E'\n' ORDER BY a.created_at, a.id)
      INTO v_lines
      FROM (SELECT x.id, x.account, x.email_id, x.created_at
              FROM mail.actions x
             WHERE x.id = ANY (v_ids)
             ORDER BY x.created_at, x.id
             LIMIT v_max) a
      JOIN mail.emails e ON e.id = a.email_id;

    INSERT INTO mail.notifications (email_id, rule, message)
    VALUES (CASE WHEN cardinality(v_emails) = 1 THEN v_emails[1] END, 'reenvios_retenidos',
            CASE WHEN v_total = 1
                 THEN format('Reenvío retenido más de %s: el correo tiene adjuntos sin veredicto limpio del antivirus y no se ha reenviado. Revisa el antivirus (09) y sus adjuntos.', v_age)
                 ELSE format('%s reenvíos retenidos más de %s: sus correos tienen adjuntos sin veredicto limpio del antivirus y no se han reenviado. Revisa el antivirus (09) y sus adjuntos.', v_total, v_age)
            END
            || E'\n' || v_lines
            || CASE WHEN v_total > v_max THEN format(E'\n... y %s más.', v_total - v_max) ELSE '' END)
    RETURNING id INTO v_notif;

    INSERT INTO mail.held_forward_alerts (action_id, alerted_at)
    SELECT unnest(v_ids), now()
    ON CONFLICT (action_id) DO UPDATE SET alerted_at = EXCLUDED.alerted_at;

    RETURN jsonb_build_object('held', v_total, 'emails', cardinality(v_emails), 'listed', least(v_total, v_max),
                              'notification_id', v_notif);
END;
$$;

REVOKE EXECUTE ON FUNCTION mail.alert_held_forwards(int, int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.alert_held_forwards(int, int, int) TO mail_app;
GRANT SELECT, INSERT, UPDATE ON mail.held_forward_alerts TO mail_app;
