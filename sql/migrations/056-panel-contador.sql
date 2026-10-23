-- 056: contador total de correos en la pestaña Estado del panel (#955, petición del usuario del 23-oct, 13:21). La
-- aplica scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
-- Solo añade una función: no redefine panel.estado().
--
--   * panel.contador(): total de filas de mail.emails (todas las cuentas), correos por cuenta (#id y proveedor, sin
--     dirección: el panel la toma ya enmascarada de panel.estado()), correos sin cuenta, ingeridos en 24 h, histórico
--     pendiente total (ids en estado pendiente o pedido) y borrados en Gmail conservados en local. Solo números.
--     Son count(*) y GROUP BY sobre tablas de unas decenas de miles de filas; el panel la llama dentro de la caché de
--     60 s de /api/estado.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION panel.contador() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    WITH por_cuenta AS (
        SELECT e.provider, e.account, count(*) AS n
          FROM mail.emails e
         GROUP BY e.provider, e.account
    ), borrados AS (
        SELECT e.provider, e.account, count(*) AS n
          FROM mail.gmail_deleted d JOIN mail.emails e ON e.id = d.email_id
         GROUP BY e.provider, e.account
    ), historico AS (
        SELECT i.provider, i.account, count(*) AS n
          FROM mail.history_import_ids i
         WHERE i.state IN ('pendiente', 'pedido')
         GROUP BY i.provider, i.account
    ), cuentas AS (
        SELECT a.id, a.provider, coalesce(p.n, 0) AS correos,
               CASE WHEN a.provider = 'gmail' THEN coalesce(b.n, 0) END AS borrados_en_gmail,
               coalesce(h.n, 0) AS historico_pendiente
          FROM mail.accounts a
          LEFT JOIN por_cuenta p ON p.provider = a.provider AND p.account = a.address
          LEFT JOIN borrados b ON b.provider = a.provider AND b.account = a.address
          LEFT JOIN historico h ON h.provider = a.provider AND h.account = a.address
    )
    SELECT jsonb_build_object(
        'generado', now(),
        'total', (SELECT coalesce(sum(p.n), 0) FROM por_cuenta p)::bigint,
        'sin_cuenta', (SELECT coalesce(sum(p.n), 0) FROM por_cuenta p
                        WHERE NOT EXISTS (SELECT 1 FROM mail.accounts a WHERE a.provider = p.provider AND a.address = p.account))::bigint,
        'ingeridos_24h', (SELECT count(*) FROM mail.emails e WHERE e.ingested_at > now() - interval '24 hours'),
        'historico_pendiente', (SELECT coalesce(sum(h.n), 0) FROM historico h)::bigint,
        'borrados_en_gmail', (SELECT coalesce(sum(b.n), 0) FROM borrados b WHERE b.provider = 'gmail')::bigint,
        'por_cuenta', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                     'id', c.id, 'proveedor', c.provider, 'correos', c.correos,
                                     'borrados_en_gmail', c.borrados_en_gmail, 'historico_pendiente', c.historico_pendiente)
                                     ORDER BY c.id)
                                  FROM cuentas c), '[]'::jsonb));
$$;

REVOKE ALL ON FUNCTION panel.contador() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel.contador() TO mail_panel;
