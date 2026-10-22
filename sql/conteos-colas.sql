-- Conteos de las colas de mailhub para vigilar que el buzon termine de importarse, clasificarse y etiquetarse (#773):
-- solo numeros, nunca direcciones, asuntos, remitentes, cuerpos ni ids de mensaje. Lo ejecuta el usuario de psql (como
-- sql/diagnostico-historico.sql) en una transaccion READ ONLY:
--   docker compose exec -T postgres sh -c 'psql -X -q -At -F "|" -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < sql/conteos-colas.sql
-- Columnas: cola|cuenta (#id)|valor. Las que tienen que llegar a 0: historico_pendiente, historico_en_curso,
-- etiquetas_por_encolar, etiquetas_por_quitar, correos_sin_etiqueta (quedan los destacados), antiguas_aplicadas,
-- antiguas_en_gmail, taxonomia_ia_esperando (035), acciones_pendientes, acciones_error_reintentables, lote13_* e
-- interes_pendiente.
-- Solo ASCII.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';
WITH c AS (SELECT a.id, a.provider, a.address FROM mail.accounts a WHERE a.enabled)
SELECT 'correos', '#' || c.id, count(e.id)::text FROM c LEFT JOIN mail.emails e ON e.provider = c.provider AND e.account = c.address GROUP BY c.id
UNION ALL
SELECT 'historico_estado', coalesce('#' || c.id, '?'), h.state || coalesce(' / ' || h.last_wait, '')
  FROM mail.history_import h LEFT JOIN c ON c.provider = h.provider AND c.address = h.account
UNION ALL
SELECT 'historico_' || CASE i.state WHEN 'pendiente' THEN 'pendiente' WHEN 'pedido' THEN 'en_curso' ELSE i.state END,
       coalesce('#' || c.id, '?'), count(*)::text
  FROM mail.history_import_ids i LEFT JOIN c ON c.provider = i.provider AND c.address = i.account GROUP BY 1, 2
UNION ALL
SELECT 'etiquetas_por_encolar', '#' || c.id, (SELECT count(*) FROM mail.gmail_labels_missing(c.address))::text
  FROM c WHERE c.provider = 'gmail'
UNION ALL
SELECT 'etiquetas_por_quitar', '#' || c.id, (SELECT count(*) FROM mail.gmail_labels_to_remove(c.address))::text
  FROM c WHERE c.provider = 'gmail'
UNION ALL
SELECT 'correos_sin_etiqueta', '#' || c.id, count(e.id)::text
  FROM c LEFT JOIN mail.emails e ON e.provider = c.provider AND e.account = c.address
       AND NOT EXISTS (SELECT 1 FROM mail.gmail_label_applied g WHERE g.email_id = e.id)
 GROUP BY c.id
UNION ALL
-- Taxonomia 01-10 (035): correos con alguna etiqueta de cada categoria en Gmail, antiguas mailhub/* aun puestas y aun
-- existentes en Gmail, y la cola de la IA del tramo 17 (taxonomia_ia_esperando: correos que esperan a la IA o a 16).
SELECT 'gmail_categoria_' || left(g.name, 2), '#' || c.id, count(DISTINCT g.email_id)::text
  FROM c JOIN mail.emails e ON e.provider = c.provider AND e.account = c.address
  JOIN mail.gmail_label_applied g ON g.email_id = e.id AND g.name ~ '^[0-9]{2} '
 GROUP BY 1, 2
UNION ALL
SELECT 'antiguas_aplicadas', '#' || c.id, count(g.email_id)::text
  FROM c LEFT JOIN mail.emails e ON e.provider = c.provider AND e.account = c.address
  LEFT JOIN mail.gmail_label_applied g ON g.email_id = e.id AND g.name ~ '^mailhub'
 GROUP BY c.id
UNION ALL
SELECT 'antiguas_en_gmail', '#' || c.id, count(g.name)::text
  FROM c LEFT JOIN mail.gmail_labels g ON g.provider = c.provider AND g.account = c.address AND g.name ~ '^mailhub'
 WHERE c.provider = 'gmail' GROUP BY c.id
UNION ALL
SELECT 'taxonomia_ia_' || r.status, '-', count(*)::text FROM mail.taxonomy_results r GROUP BY r.status
UNION ALL
SELECT 'taxonomia_ia_esperando', '#' || c.id, count(e.id)::text
  FROM c JOIN mail.emails e ON e.provider = c.provider AND e.account = c.address AND mail.taxonomy_labels(e) IS NULL
 GROUP BY c.id
UNION ALL
SELECT 'taxonomia_ia_seg_por_correo', '-', coalesce(round(avg(r.duration_ms) / 1000.0, 1)::text, '?') || ' s (' || count(*) || ' en 1 h)'
  FROM mail.taxonomy_results r WHERE r.status IN ('clasificado', 'error') AND r.updated_at > now() - interval '1 hour'
UNION ALL
SELECT 'acciones_' || CASE WHEN a.status IN ('pending', 'running') THEN 'pendientes'
                           WHEN a.status = 'error' AND a.attempts < 3 THEN 'error_reintentables'
                           WHEN a.status = 'error' THEN 'error_finales' ELSE a.status END
       || CASE WHEN a.rule = 'mailhub-etiquetas' THEN '_etiquetas' ELSE '_otras' END,
       coalesce('#' || c.id, '?'), count(*)::text
  FROM mail.actions a LEFT JOIN c ON c.provider = a.provider AND c.address = a.account GROUP BY 1, 2
UNION ALL
SELECT 'etiquetas_24h', '#' || c.id, count(a.id)::text || ' de ' || mail.gmail_labels_daily_cap(c.address)
  FROM c LEFT JOIN mail.actions a ON a.provider = c.provider AND a.account = c.address AND a.source = 'rule'
       AND a.created_at > now() - interval '24 hours' AND mail.is_label_action(a.rule, a.action)
 WHERE c.provider = 'gmail' GROUP BY c.id, c.address
UNION ALL
SELECT 'freno_24h', '#' || c.id, mail.rule_actions_24h(c.provider, c.address)::text || ' de 300' FROM c
UNION ALL
SELECT 'interes_' || r.status, '-', count(*)::text FROM mail.interest_results r GROUP BY r.status
UNION ALL
SELECT 'interes_sin_mirar', '-', count(*)::text FROM mail.emails e
 WHERE NOT EXISTS (SELECT 1 FROM mail.interest_results r WHERE r.email_id = e.id AND r.prompt_version = 'int-v2')
UNION ALL
SELECT 'interes_etiqueta_' || t, '-', count(*)::text FROM mail.emails e, unnest(e.tags) t WHERE t LIKE 'ia:%' GROUP BY t
UNION ALL
SELECT 'interes_seg_por_correo', '-', coalesce(round(avg(r.duration_ms) / 1000.0, 1)::text, '?') || ' s (' || count(*) || ' en 1 h)'
  FROM mail.interest_results r WHERE r.status IN ('clasificado', 'error') AND r.updated_at > now() - interval '1 hour'
UNION ALL
SELECT 'reglas_modo', '-', mail.rules_mode()
UNION ALL
SELECT 'lote13_adjuntos_' || a.status, '-', count(*)::text
  FROM mail.attachments a WHERE a.status IN ('pending', 'scanning', 'clean', 'extracting') GROUP BY a.status
UNION ALL
SELECT 'lote13_embeddings_pendientes', '-', (SELECT count(*) FROM mail.embedding_pending('qwen3-embedding:0.6b'))::text
UNION ALL
SELECT 'lote13_ultimo', '-', coalesce(to_char(b.last_finished AT TIME ZONE 'America/Bogota', 'HH24:MI') || ' ' || (b.last_stats->>'duracion_s') || ' s', '?')
  FROM mail.batch_runs b WHERE b.name = 'orquestador_lotes'
ORDER BY 1, 2;
ROLLBACK;
