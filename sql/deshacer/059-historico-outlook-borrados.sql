-- Deshace sql/migrations/059-historico-outlook-borrados.sql (#966). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve a la mail.history_failed(p) de 049 (sin p.borrados). Los ids que ya quedaron «borrado» siguen así.
BEGIN;
CREATE OR REPLACE FUNCTION mail.history_failed(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_provider text := coalesce(nullif(p->>'provider', ''), 'gmail');
    v_account  text := lower(btrim(coalesce(p->>'account', '')));
    v_error    text := left(regexp_replace(regexp_replace(coalesce(p->>'error', 'sin mensaje'),
                                                          '[^[:space:]@<>"'']+@[^[:space:]@<>"'']+', '<direccion>', 'g'),
                                           '[[:space:]]+', ' ', 'g'), 200);
    v_retry    int := CASE WHEN p->>'retry_after_s' ~ '^[0-9]{1,5}$' THEN least((p->>'retry_after_s')::int, 3600) ELSE 0 END;
    v_n        int;
    v_ids      int;
BEGIN
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    UPDATE mail.history_import
       SET errors_in_row = errors_in_row + 1,
           retry_after = now() + greatest(make_interval(mins => least(60, (2 ^ least(errors_in_row + 1, 6))::int)),
                                          make_interval(secs => v_retry)),
           last_error = v_error,
           last_error_at = now(),
           updated_at = now()
     WHERE provider = v_provider AND account = v_account
    RETURNING errors_in_row INTO v_n;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'history_failed: no hay importacion de esa cuenta';
    END IF;
    UPDATE mail.history_import_ids i
       SET state = 'pendiente', retry_after = now() + mail.espera_reintento(i.tries), updated_at = now()
     WHERE i.provider = v_provider AND i.account = v_account AND i.state = 'pedido'
       AND NOT EXISTS (SELECT 1 FROM mail.emails e
                        WHERE e.provider = i.provider AND e.account = i.account AND e.message_id = i.message_id);
    GET DIAGNOSTICS v_ids = ROW_COUNT;
    RETURN jsonb_build_object('errores_seguidos', v_n, 'devueltos', v_ids);
END;
$$;
REVOKE ALL ON FUNCTION mail.history_failed(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.history_failed(jsonb) TO mail_app;
DELETE FROM mail.schema_migrations WHERE version = '059-historico-outlook-borrados';
COMMIT;
