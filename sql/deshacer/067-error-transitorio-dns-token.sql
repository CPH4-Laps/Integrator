-- Deshace 067: vuelve error_transitorio y accion_reintentable a la definicion de 045 (#993).
\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.error_transitorio(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') ~* ('(^HTTP (401|408|429|5[0-9][0-9])\M|status code (401|408|429|5[0-9][0-9])\M'
                                     '|rate ?limit|quota|backenderror|too many requests|time ?out|timed out|etimedout'
                                     '|econnreset|econnrefused|econnaborted|eai_again|enotfound|epipe|socket hang up'
                                     '|closed unexpectedly|connection (closed|terminated|reset|refused)|network|unavailable'
                                     '|temporar|no disponible|no responde|needs to be reconnected|invalid_grant|unauthori[sz]ed'
                                     '|token (expired|has been expired|revoked))')
       AND coalesce(p_error, '') !~* '(^HTTP 404|borrado en Gmail|bloquead|desactivad|invalid label)';
$$;

CREATE OR REPLACE FUNCTION mail.accion_reintentable(p_rule text, p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_action IN ('mark_read', 'archive', 'add_labels') AND NOT mail.is_label_action(p_rule, p_action), false);
$$;

REVOKE ALL ON FUNCTION mail.error_transitorio(text), mail.accion_reintentable(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.error_transitorio(text), mail.accion_reintentable(text, text) TO mail_app;

DELETE FROM mail.schema_migrations WHERE version = '067-error-transitorio-dns-token';
