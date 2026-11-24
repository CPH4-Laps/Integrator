-- 067: error_transitorio reconoce DNS, "Unable to sign without access token" y "connection cannot be established";
-- list_ids de mailhub-etiquetas se puede reintentar tras el 3.er intento si el error es transitorio (#993).
-- Sin esto, tras 3 fallos de red/OAuth las acciones list_ids quedan colgadas (attempts=3) aunque la red o la
-- credencial ya vayan bien; DNS y "access token" no entraban en el patron de 045.
-- Deshacer: sql/deshacer/067-error-transitorio-dns-token.sql

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.error_transitorio(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') ~* ('(^HTTP (401|408|429|5[0-9][0-9])\M|status code (401|408|429|5[0-9][0-9])\M'
                                     '|rate ?limit|quota|backenderror|too many requests|time ?out|timed out|etimedout'
                                     '|econnreset|econnrefused|econnaborted|eai_again|enotfound|epipe|socket hang up'
                                     '|closed unexpectedly|connection (closed|terminated|reset|refused|cannot be established)'
                                     '|cannot be established|dns( server)?|network|unavailable'
                                     '|temporar|no disponible|no responde|needs to be reconnected|invalid_grant|unauthori[sz]ed'
                                     '|unable to sign without access token|without access token'
                                     '|token (expired|has been expired|revoked))')
       AND coalesce(p_error, '') !~* '(^HTTP 404|borrado en Gmail|bloquead|desactivad|invalid label)';
$$;

-- list_ids es idempotente (pagina del barrido): se puede repetir. add_labels de mailhub-etiquetas sigue fuera
-- (el plan por estado las regenera).
CREATE OR REPLACE FUNCTION mail.accion_reintentable(p_rule text, p_action text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(
        p_action = 'list_ids'
        OR (p_action IN ('mark_read', 'archive', 'add_labels') AND NOT mail.is_label_action(p_rule, p_action)),
        false);
$$;

REVOKE ALL ON FUNCTION mail.error_transitorio(text), mail.accion_reintentable(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.error_transitorio(text), mail.accion_reintentable(text, text) TO mail_app;
GRANT EXECUTE ON FUNCTION mail.error_transitorio(text), mail.accion_reintentable(text, text) TO mail_reader;
