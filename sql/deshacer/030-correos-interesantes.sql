-- Deshace sql/migrations/030-correos-interesantes.sql (#774). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. ANTES importa un 00 sin el tramo 16 (o despublica 16): sin estas funciones, 16 falla cada 3 min.
-- Las etiquetas ia:* que ya están en los correos y las mailhub/... ya puestas en Gmail se quedan. Vuelven
-- gmail_label_tags, gmail_label_retry_error y gmail_labels_missing de la 028/029.
BEGIN;
CREATE OR REPLACE FUNCTION mail.gmail_label_tags() RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT ARRAY['factura', 'boletin', 'sospechoso-banco', 'seguridad', 'banco', 'banco-posible',
                 'candidato-papelera', 'redes', 'apps', 'promocion'];
$$;
CREATE OR REPLACE FUNCTION mail.gmail_label_retry_error(p_error text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_error, '') ~* '(invalid label|^HTTP (429|5[0-9][0-9])\M|ratelimitexceeded|quota|backenderror)';
$$;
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
                   AND NOT (a.status = 'error' AND a.attempts >= 3 AND mail.gmail_label_retry_error(a.last_error)))
     ) d
     WHERE e.provider = 'gmail' AND e.account = p_account AND e.tags && mail.gmail_label_tags()
       AND cardinality(d.nombres) > 0;
$$;
DROP FUNCTION mail.interest_refresh();
DROP FUNCTION mail.finish_interest(jsonb);
DROP FUNCTION mail.interest_tags(jsonb, date, boolean, date);
DROP FUNCTION mail.claim_interest(jsonb);
DROP FUNCTION mail.interest_excluded(text[]);
DROP FUNCTION mail.interest_prefilter(text, text);
DROP TABLE mail.interest_results;
DELETE FROM mail.batch_runs WHERE name = 'interesantes';
DELETE FROM mail.schema_migrations WHERE version = '030-correos-interesantes';
COMMIT;
