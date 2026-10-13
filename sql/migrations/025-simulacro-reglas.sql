-- 025: simulacro, límite por ejecución y freno de las reglas de 03 (#670, decisiones del usuario del 13-oct). La
-- aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.settings guarda rules_mode ('activo', 'simulacro' o 'pausado'; 'activo' por defecto, como hasta ahora) y
--     rules_simulation_until (fin del simulacro). Solo el superusuario los cambia, con scripts/reglas-modo.ps1. mail_app
--     solo puede PAUSAR, con mail.pause_rules (el freno): nunca reactivar ni empezar o alargar un simulacro.
--   * mail.apply_rules_guarded(p) sustituye a mail.apply_rule_result en el nodo «Guardar resultado» de 03. Anota cada
--     resultado en mail.rule_log (etiquetas, reglas de las alertas sin su texto, acciones) y además:
--       - simulacro (hasta rules_simulation_until): no aplica nada, ni etiquetas, ni alertas, ni acciones;
--       - pausado: lo mismo, hasta que el usuario lo reactive;
--       - activo: lo aplica con mail.apply_rule_result. Como mucho 50 correos con acciones en el buzón por ejecución de
--         03 (al resto se le ponen las etiquetas y las alertas, sin acciones: 'limite'). El freno pasa a 'pausado', con
--         una sola alerta freno_reglas, si una cuenta supera 300 acciones de reglas en 24 h o si una regla tiene
--         acciones en más del 50 % de un lote de más de 20 correos. El correo que lo dispara tampoco se aplica.
--   * mail.apply_rule_result no cambia: la IA (apply_ai_result) y el resto la siguen usando igual.

\set ON_ERROR_STOP on

INSERT INTO mail.settings (key, value) VALUES ('rules_mode', 'activo') ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'mail.settings'::regclass AND conname = 'settings_rules_mode_check') THEN
        ALTER TABLE mail.settings ADD CONSTRAINT settings_rules_mode_check
            CHECK (key <> 'rules_mode' OR value IN ('activo', 'simulacro', 'pausado'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                    WHERE conrelid = 'mail.settings'::regclass AND conname = 'settings_rules_simulation_until_check') THEN
        ALTER TABLE mail.settings ADD CONSTRAINT settings_rules_simulation_until_check
            CHECK (key <> 'rules_simulation_until'
                   OR value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}(:[0-9]{2})?([+-][0-9]{2}(:?[0-9]{2})?|Z)$');
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS mail.rule_log (
    id            bigserial PRIMARY KEY,
    email_id      bigint NOT NULL REFERENCES mail.emails (id) ON DELETE CASCADE,
    provider      text NOT NULL,
    account       text NOT NULL,
    rule          text,
    mode          text NOT NULL CHECK (mode IN ('activo', 'limite', 'simulacro', 'pausado', 'freno')),
    batch         text,
    batch_size    int,
    tags          text[] NOT NULL DEFAULT '{}',
    notifications text[] NOT NULL DEFAULT '{}',
    actions       jsonb NOT NULL DEFAULT '[]',
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rule_log_batch_idx ON mail.rule_log (batch, rule) WHERE batch IS NOT NULL;
CREATE INDEX IF NOT EXISTS rule_log_created_idx ON mail.rule_log (created_at);
CREATE INDEX IF NOT EXISTS actions_rule_account_created_idx ON mail.actions (provider, account, created_at)
    WHERE source = 'rule';

-- Modo efectivo: un simulacro vencido cuenta como 'activo'; sin la fila, 'activo'.
CREATE OR REPLACE FUNCTION mail.rules_mode() RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT CASE
               WHEN m.value = 'pausado' THEN 'pausado'
               WHEN m.value = 'simulacro' AND (u.value IS NULL OR now() < u.value::timestamptz) THEN 'simulacro'
               ELSE 'activo'
           END
      FROM (SELECT 1) x
      LEFT JOIN mail.settings m ON m.key = 'rules_mode'
      LEFT JOIN mail.settings u ON u.key = 'rules_simulation_until';
$$;

-- El freno. SECURITY DEFINER porque mail_app no escribe en mail.settings; solo pasa a 'pausado' y deja una alerta.
CREATE OR REPLACE FUNCTION mail.pause_rules(p_email_id bigint, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(670025);
    IF mail.rules_mode() = 'pausado' THEN
        RETURN;
    END IF;
    INSERT INTO mail.settings (key, value) VALUES ('rules_mode', 'pausado')
    ON CONFLICT (key) DO UPDATE SET value = 'pausado', updated_at = now();
    INSERT INTO mail.notifications (email_id, rule, message)
    VALUES (p_email_id, 'freno_reglas',
            left(format('Reglas de 03 PAUSADAS por el freno automático: %s. Desde ahora 03 solo anota lo que haría, '
                        'sin etiquetas, alertas ni acciones. Revisa con .\scripts\reglas-modo.ps1 -Informe y reactívalas '
                        'con .\scripts\reglas-modo.ps1 -Activar.', coalesce(p_reason, '(sin motivo)')), 500));
END;
$$;

-- p: lo de mail.apply_rule_result más {rule, lote, lote_total} de «Construir acciones».
CREATE OR REPLACE FUNCTION mail.apply_rules_guarded(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_email   mail.emails%ROWTYPE;
    v_mode    text := mail.rules_mode();
    v_rule    text := nullif(p->>'rule', '');
    v_batch   text := nullif(p->>'lote', '');
    v_size    int := CASE WHEN p->>'lote_total' ~ '^[0-9]{1,6}$' THEN (p->>'lote_total')::int END;
    v_tags    jsonb := CASE WHEN jsonb_typeof(p->'tags') = 'array' THEN p->'tags' ELSE '[]'::jsonb END;
    v_notes   jsonb := CASE WHEN jsonb_typeof(p->'notifications') = 'array' THEN p->'notifications' ELSE '[]'::jsonb END;
    v_actions jsonb := CASE WHEN jsonb_typeof(p->'actions') = 'array' THEN p->'actions' ELSE '[]'::jsonb END;
    v_n       int;
    v_count   int;
    v_reason  text;
    v_result  jsonb;
BEGIN
    SELECT * INTO v_email FROM mail.emails WHERE id = (p->>'email_id')::bigint;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'email_id % no existe', p->>'email_id';
    END IF;
    v_n := jsonb_array_length(v_actions);

    IF v_mode = 'activo' AND v_n > 0 THEN
        SELECT count(*) INTO v_count
          FROM mail.actions a
         WHERE a.source = 'rule' AND a.provider = v_email.provider AND a.account = v_email.account
           AND a.created_at > now() - interval '24 hours';
        IF v_count + v_n > 300 THEN
            v_reason := format('%s acciones de reglas en 24 h en %s (tope 300)', v_count + v_n, v_email.account);
        ELSIF v_batch IS NOT NULL AND v_size > 20 THEN
            SELECT count(*) INTO v_count
              FROM mail.rule_log l
             WHERE l.batch = v_batch AND l.rule IS NOT DISTINCT FROM v_rule AND jsonb_array_length(l.actions) > 0;
            IF (v_count + 1) * 2 > v_size THEN
                v_reason := format('la regla %s tiene acciones en %s de los %s correos de un lote (más del 50 %%)',
                                   coalesce(v_rule, '(sin nombre)'), v_count + 1, v_size);
            END IF;
        END IF;
        IF v_reason IS NOT NULL THEN
            PERFORM mail.pause_rules(v_email.id, v_reason);
            v_mode := 'freno';
        END IF;
    END IF;

    IF v_mode = 'activo' AND v_n > 0 AND v_batch IS NOT NULL THEN
        SELECT count(DISTINCT l.email_id) INTO v_count
          FROM mail.rule_log l
         WHERE l.batch = v_batch AND l.mode = 'activo' AND jsonb_array_length(l.actions) > 0;
        IF v_count >= 50 THEN
            v_mode := 'limite';
        END IF;
    END IF;

    INSERT INTO mail.rule_log (email_id, provider, account, rule, mode, batch, batch_size, tags, notifications, actions)
    VALUES (v_email.id, v_email.provider, v_email.account, v_rule, v_mode, v_batch, v_size,
            ARRAY(SELECT jsonb_array_elements_text(v_tags)),
            ARRAY(SELECT coalesce(n->>'rule', '') FROM jsonb_array_elements(v_notes) n),
            v_actions);

    IF v_mode = 'activo' THEN
        v_result := mail.apply_rule_result(p);
    ELSIF v_mode = 'limite' THEN
        v_result := mail.apply_rule_result(p || jsonb_build_object('actions', '[]'::jsonb));
    ELSE
        v_result := jsonb_build_object('email_id', v_email.id, 'notifications', 0, 'actions', 0);
    END IF;
    RETURN v_result || jsonb_build_object('modo', v_mode);
END;
$$;

REVOKE ALL ON FUNCTION mail.rules_mode() FROM PUBLIC;
REVOKE ALL ON FUNCTION mail.pause_rules(bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mail.apply_rules_guarded(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.rules_mode(), mail.pause_rules(bigint, text), mail.apply_rules_guarded(jsonb) TO mail_app;
GRANT SELECT, INSERT ON mail.rule_log TO mail_app;
GRANT USAGE ON SEQUENCE mail.rule_log_id_seq TO mail_app;
