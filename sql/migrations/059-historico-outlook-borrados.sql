-- 059: el histórico de Outlook da por borrado un id que Graph ya no tiene (#966). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * mail.history_failed(p): admite p.borrados, la lista de ids del histórico de Outlook para los que Graph respondió
--     404 al pedirlos (borrados o movidos a otra carpeta, que en Outlook les cambia el id). Pasan a «borrado» y no se
--     reintentan; desde la 045 en Gmail eso lo hace el barrido (gmail_sweep_finish), pero Outlook no tiene barrido y el
--     histórico se quedaba en «importando / reintento_ids» para siempre, sin la reconciliación de 6 h.
--   * Si solo llegan borrados (p.error vacío) no cuenta como fallo: ni errors_in_row ni espera de la cuenta.
--   * Sin cambios: la llamada de siempre ({provider, account, error, fallos, retry_after_s}) hace lo mismo que en la 049,
--     Gmail no usa p.borrados, un id con el correo ya guardado nunca pasa a «borrado» y ningún id vuelve a «omitido».
--   * Datos: ninguno. Los ids que hoy esperan su reintento de 6 h se marcan cuando el 00 de Outlook vuelva a pedirlos.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.history_failed(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
    v_provider text := coalesce(nullif(p->>'provider', ''), 'gmail');
    v_account  text := lower(btrim(coalesce(p->>'account', '')));
    v_hay_error boolean := nullif(btrim(coalesce(p->>'error', '')), '') IS NOT NULL;
    v_error    text := left(regexp_replace(regexp_replace(coalesce(p->>'error', 'sin mensaje'),
                                                          '[^[:space:]@<>"'']+@[^[:space:]@<>"'']+', '<direccion>', 'g'),
                                           '[[:space:]]+', ' ', 'g'), 200);
    v_retry    int := CASE WHEN p->>'retry_after_s' ~ '^[0-9]{1,5}$' THEN least((p->>'retry_after_s')::int, 3600) ELSE 0 END;
    v_borrados text[] := '{}';
    v_n        int;
    v_ids      int;
    v_b        int := 0;
BEGIN
    IF v_provider = 'outlook' AND jsonb_typeof(p->'borrados') = 'array' THEN
        SELECT coalesce(array_agg(DISTINCT x), '{}') INTO v_borrados
          FROM (SELECT jsonb_array_elements_text(p->'borrados') AS x LIMIT 20) b
         WHERE length(x) <= 512 AND x ~ '^[A-Za-z0-9_=+/-]+$';
    END IF;
    PERFORM pg_advisory_xact_lock(759026, hashtext(v_provider || '/' || v_account));
    IF NOT EXISTS (SELECT 1 FROM mail.history_import WHERE provider = v_provider AND account = v_account) THEN
        RAISE EXCEPTION 'history_failed: no hay importacion de esa cuenta';
    END IF;
    IF cardinality(v_borrados) > 0 THEN
        UPDATE mail.history_import_ids i SET state = 'borrado', retry_after = NULL, updated_at = now()
         WHERE i.provider = v_provider AND i.account = v_account AND i.message_id = ANY (v_borrados)
           AND i.state IN ('pendiente', 'pedido')
           AND NOT EXISTS (SELECT 1 FROM mail.emails e
                            WHERE e.provider = i.provider AND e.account = i.account AND e.message_id = i.message_id);
        GET DIAGNOSTICS v_b = ROW_COUNT;
    END IF;
    IF v_hay_error OR cardinality(v_borrados) = 0 THEN
        UPDATE mail.history_import
           SET errors_in_row = errors_in_row + 1,
               retry_after = now() + greatest(make_interval(mins => least(60, (2 ^ least(errors_in_row + 1, 6))::int)),
                                              make_interval(secs => v_retry)),
               last_error = v_error,
               last_error_at = now(),
               updated_at = now()
         WHERE provider = v_provider AND account = v_account
        RETURNING errors_in_row INTO v_n;
    ELSE
        SELECT errors_in_row INTO v_n FROM mail.history_import WHERE provider = v_provider AND account = v_account;
    END IF;
    UPDATE mail.history_import_ids i
       SET state = 'pendiente', retry_after = now() + mail.espera_reintento(i.tries), updated_at = now()
     WHERE i.provider = v_provider AND i.account = v_account AND i.state = 'pedido'
       AND NOT EXISTS (SELECT 1 FROM mail.emails e
                        WHERE e.provider = i.provider AND e.account = i.account AND e.message_id = i.message_id);
    GET DIAGNOSTICS v_ids = ROW_COUNT;
    RETURN jsonb_build_object('errores_seguidos', v_n, 'devueltos', v_ids, 'borrados', v_b);
END;
$$;
REVOKE ALL ON FUNCTION mail.history_failed(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.history_failed(jsonb) TO mail_app;
