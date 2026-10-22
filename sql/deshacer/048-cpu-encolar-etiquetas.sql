-- Deshace sql/migrations/048-cpu-encolar-etiquetas.sql (#889). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve a la pasada completa en cada llamada a mail.enqueue_gmail_labels y a las definiciones
-- anteriores de mail.gmail_label_plan, mail.taxonomy_domain_in, mail.sender_rule_label y obs.ia (mismo resultado,
-- más CPU).
BEGIN;
DO $$
BEGIN
    IF to_regprocedure('mail.enqueue_gmail_labels_pasada(integer)') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS mail.enqueue_gmail_labels(integer);
        ALTER FUNCTION mail.enqueue_gmail_labels_pasada(integer) RENAME TO enqueue_gmail_labels;
    END IF;
END $$;
REVOKE ALL ON FUNCTION mail.enqueue_gmail_labels(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.enqueue_gmail_labels(integer) TO mail_app;
DELETE FROM mail.batch_runs WHERE name = 'encolar_etiquetas';
DELETE FROM mail.settings WHERE key = 'gmail_labels_min_interval_s';
ALTER TABLE mail.settings DROP CONSTRAINT IF EXISTS settings_gmail_labels_min_interval_s_check;

CREATE OR REPLACE FUNCTION mail.gmail_label_plan(p_account text)
RETURNS TABLE(email_id bigint, received_at timestamp with time zone, agregar text[], quitar text[])
LANGUAGE sql STABLE AS $$
    WITH e AS (
        SELECT x.* FROM mail.emails x
         WHERE x.provider = 'gmail' AND x.account = p_account
           AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = x.id)
           AND NOT EXISTS (SELECT 1 FROM mail.actions a
                            WHERE a.email_id = x.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas'
                              AND (a.status IN ('pending', 'running') OR (a.status = 'error' AND a.attempts < 3)))
           AND (SELECT count(*) FROM mail.actions a
                 WHERE a.email_id = x.id AND a.action = 'add_labels' AND a.rule = 'mailhub-etiquetas' AND a.status = 'error'
                   AND a.attempts >= 3 AND a.updated_at > now() - interval '24 hours') < 3
    ), w AS (
        SELECT e.id, e.received_at, mail.taxonomy_labels(e) AS quiere,
               coalesce((SELECT array_agg(g.name) FROM mail.gmail_label_applied g WHERE g.email_id = e.id), '{}') AS tiene
          FROM e
    )
    SELECT w.id, w.received_at,
           ARRAY(SELECT q FROM unnest(w.quiere) q WHERE q <> ALL (w.tiene) ORDER BY q),
           ARRAY(SELECT h FROM unnest(w.tiene) h WHERE h <> ALL (w.quiere) ORDER BY h)
      FROM w
     WHERE w.quiere IS NOT NULL AND NOT (w.quiere <@ w.tiene AND w.tiene <@ w.quiere);
$$;

CREATE OR REPLACE FUNCTION mail.taxonomy_domain_in(p_domain text, p_grupo text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT p_domain <> '' AND EXISTS (SELECT 1 FROM mail.taxonomy_domains d
                                       WHERE d.grupo = p_grupo AND (p_domain = d.domain OR right(p_domain, length(d.domain) + 1) = '.' || d.domain));
$$;

CREATE OR REPLACE FUNCTION mail.sender_rule_label(e mail.emails) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT r.label
      FROM mail.sender_rules r JOIN mail.accounts a ON a.id = r.account_id
     WHERE r.estado = 'activa' AND a.provider = e.provider AND a.address = e.account
       AND mail.sender_rule_match(mail.email_domain(e.from_addr), r.domain)
     ORDER BY length(r.domain) DESC, CASE r.origen WHEN 'manual' THEN 0 WHEN 'dominio' THEN 1 ELSE 2 END
     LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION obs.ia()
RETURNS TABLE (cola text, pendientes bigint, en_curso bigint, con_error bigint, hechos_1h bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT 'intereses',
           (SELECT count(*) FROM mail.emails e
             WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results r WHERE r.email_id = e.id)),
           count(*) FILTER (WHERE r.status = 'en_curso'),
           count(*) FILTER (WHERE r.status = 'error'),
           count(*) FILTER (WHERE r.status <> 'en_curso' AND r.updated_at > now() - interval '1 hour')
      FROM mail.interest_results r
    UNION ALL
    SELECT 'taxonomia',
           (SELECT count(*) FROM mail.emails e WHERE mail.taxonomy_labels(e) IS NULL),
           count(*) FILTER (WHERE r.status = 'en_curso'),
           count(*) FILTER (WHERE r.status = 'error'),
           count(*) FILTER (WHERE r.status IN ('clasificado', 'error') AND r.updated_at > now() - interval '1 hour')
      FROM mail.taxonomy_results r
    UNION ALL
    SELECT 'embeddings', (SELECT count(*) FROM mail.embedding_pending('qwen3-embedding:0.6b')), NULL, NULL, NULL;
$$;
-- panel.estado se queda con el filtro de 6 h de la 048: da el mismo número (la de 047 se vuelve a crear con
-- psql -f de su tramo si hiciera falta).

DELETE FROM mail.schema_migrations WHERE version = '048-cpu-encolar-etiquetas';
COMMIT;
