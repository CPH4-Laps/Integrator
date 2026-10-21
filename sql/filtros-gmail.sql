-- Datos para los filtros nativos de Gmail de una cuenta (#798): la lee scripts\filtros-gmail.ps1 con -v cuenta_id=<id>,
-- en una transacción READ ONLY, y la salida (dominios del buzón real) va a un temporal que se borra: nunca al repo.
-- Filas: tipo|etiqueta|valor|correos|total
--   dominio: dominio de remitente con al menos 3 correos y un 90 % de ellos con esa etiqueta de la taxonomía (035).
--   grupo:   dominios públicos de mail.taxonomy_domains, con su grupo en «etiqueta».
--   propio:  dominio de la propia cuenta (nunca se usa como criterio).
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '120s';
WITH c AS (
    SELECT a.provider, a.address FROM mail.accounts a WHERE a.id = :cuenta_id AND a.provider = 'gmail'
), e AS (
    SELECT x.id, mail.email_domain(x.from_addr) AS d, mail.taxonomy_labels(x) AS etiquetas
      FROM mail.emails x JOIN c ON c.provider = x.provider AND c.address = x.account
     WHERE NOT EXISTS (SELECT 1 FROM mail.gmail_deleted g WHERE g.email_id = x.id)
), l AS (
    SELECT e.d, t AS etiqueta FROM e CROSS JOIN LATERAL unnest(e.etiquetas) t WHERE e.d <> ''
), tot AS (
    SELECT e.d, count(*) AS n FROM e WHERE e.d <> '' GROUP BY e.d
), agg AS (
    SELECT l.d, l.etiqueta, count(*) AS n FROM l GROUP BY l.d, l.etiqueta
)
SELECT 'dominio', agg.etiqueta, agg.d, agg.n, tot.n
  FROM agg JOIN tot ON tot.d = agg.d
 WHERE agg.n >= 3 AND agg.n >= 0.9 * tot.n
   AND agg.etiqueta IN (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia' AND m.auto)
   AND agg.etiqueta !~ '^01 '
   AND agg.etiqueta NOT IN ('10 ARCHIVO Y CONTROL/Sin clasificar', '10 ARCHIVO Y CONTROL/Candidato a papelera',
                            '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente', '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars',
                            '03 EDUCACIÓN/Cursos gratis')
UNION ALL
SELECT 'grupo', g.grupo, g.domain, 0, 0 FROM mail.taxonomy_domains g
UNION ALL
SELECT 'propio', '', mail.email_domain(c.address), 0, 0 FROM c
ORDER BY 1, 2, 3;
ROLLBACK;
