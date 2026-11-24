#!/usr/bin/env node
// Comprueba la migración 064 (#980): panel.antivirus() para la tarjeta «Antivirus de adjuntos» y panel.totales() para
// los totales de todos los tiempos de la pestaña Estado. Base efímera del entorno compartido con init.sql y todas las
// migraciones; todo dentro de una transacción que se deshace (ROLLBACK), con tres cuentas sintéticas (example.test),
// 16 adjuntos fake en cada resultado posible, acciones, etiquetas y resultados de IA. Las filas se insertan con
// session_replication_role = replica para saltar los triggers (attachments_guard, política M365; solo en la prueba).
// Nunca toca el stack real.
//   node tests/sql/probar-panel-064.js
'use strict';

const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

const sha = (i) => i.toString(16).padStart(64, '0');

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('panel-064', { migraciones: 'todas' });
  const reader = db.roles.mail_reader.usuario;
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '064-panel-antivirus-totales';") === '1', '064 aplicada');
    // [n, cuenta, status, status_reason, attempts, escaneado, storage_path, hace_dias]
    const adjuntos = [
      [1, 'a', 'clean', null, 1, true, 'p1.bin', 0],
      [2, 'a', 'extracted', null, 2, true, 'p2.bin', 0],
      [3, 'a', 'error', 'ocr_fallido', 5, true, 'p3.bin', 0],
      [4, 'a', 'infected', 'firma', 1, true, 'virus.bin', 0],
      [5, 'a', 'infected', 'firma', 1, true, null, 0],
      [6, 'a', 'blocked', 'blocked_type', 0, false, null, 0],
      [7, 'a', 'unscannable', 'too_large', 0, false, 'grande.bin', 0],
      [8, 'a', 'pending', null, 0, false, 'p8.bin', 0],
      [9, 'a', 'scanning', null, 1, false, 'p9.bin', 0],
      [10, 'a', 'error', null, 1, false, 'p10.bin', 0],
      [11, 'a', 'error', null, 3, false, 'p11.bin', 0],
      [12, 'a', 'skipped', 'empty', 0, false, null, 0],
      [13, 'b', 'blocked', 'mime_mismatch', 0, false, null, 2],
      [14, 'b', 'unscannable', 'Raro Con Espacios', 0, false, null, 0],
      [15, 'b', 'clean', 'dedupe_24h', 1, true, 'p15.bin', 0],
      [16, 'a', 'infected', 'firma', 1, true, 'virus.bin', 0],
    ];
    const filas = adjuntos.map(([n, c, st, re, at, esc, sp, dias]) =>
      `((SELECT id FROM e WHERE m = '${c}'), ${n}, 'nombre-secreto-${n}.pdf', 100, '${sha(n)}', '${st}', ${re === null ? 'NULL' : `'${re}'`}, ` +
      `${at}, ${esc ? "now(), 'ClamAV prueba', " + (st === 'infected' ? "'Firma-Secreta-Fake'" : 'NULL') : 'NULL, NULL, NULL'}, ` +
      `${sp === null ? 'NULL' : `'${sp}'`}, now() - interval '${dias} days')`).join(',\n  ');
    const sql = `\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, ok boolean, detalle text);
GRANT ALL ON chk TO mail_panel;
GRANT USAGE ON SEQUENCE chk_n_seq TO mail_panel;
CREATE TEMP TABLE r (j jsonb);
GRANT ALL ON r TO mail_panel;
INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'antivirus.a@example.test', 'personal'),
                                                          ('outlook', 'antivirus.b@example.test', 'personal'),
                                                          ('gmail', 'antivirus.c@example.test', 'personal');
CREATE TEMP TABLE e AS
  WITH x AS (
    INSERT INTO mail.emails (provider, account, message_id, subject, from_addr, has_attachments, received_at, ingested_at)
    VALUES ('gmail', 'antivirus.a@example.test', 'av-a', 'Asunto secreto', 'remitente@example.test', true, now(), now()),
           ('outlook', 'antivirus.b@example.test', 'av-b', 'Asunto secreto', 'remitente@example.test', true, now(), now()),
           ('gmail', 'antivirus.a@example.test', 'av-a2', 'Asunto secreto', 'remitente@example.test', false, now() - interval '3 days', now() - interval '3 days')
    RETURNING id, message_id)
  SELECT id, substr(message_id, 4) AS m FROM x;
SET LOCAL session_replication_role = replica;
INSERT INTO mail.attachments (email_id, part_index, filename, size_bytes, sha256, status, status_reason, attempts,
                              av_scanned_at, av_engine, av_signature, storage_path, created_at)
VALUES
  ${filas};
INSERT INTO mail.actions (provider, account, email_id, action, source, rule, status, last_error, created_at, updated_at, executed_at)
SELECT 'gmail', 'antivirus.a@example.test', (SELECT id FROM e WHERE m = 'a'), v.accion, v.origen, v.regla, v.estado, v.error,
       now() - v.dias * interval '1 day', now() - v.dias * interval '1 day', CASE WHEN v.estado = 'done' THEN now() - v.dias * interval '1 day' END
  FROM (VALUES ('add_labels', 'rule', 'mailhub-etiquetas', 'done', NULL, 0),
               ('add_labels', 'rule', 'mailhub-etiquetas', 'done', NULL, 5),
               ('mark_read', 'rule', 'r-fake', 'done', NULL, 0),
               ('add_labels', 'rule', 'r-fake', 'pending', NULL, 3),
               ('archive', 'mcp', 'r-fake', 'error', 'fallo fake', 0),
               ('add_labels', 'rule', 'r-fake', 'error', 'borrado en Gmail (404)', 0)) v(accion, origen, regla, estado, error, dias);
INSERT INTO mail.gmail_deleted (email_id, origen, detected_at) SELECT id, '404', now() FROM e WHERE m = 'a';
INSERT INTO mail.gmail_label_applied (email_id, name, applied_at)
SELECT e.id, (SELECT name FROM mail.gmail_managed_labels ORDER BY name LIMIT 1), CASE WHEN e.m = 'a' THEN now() ELSE now() - interval '3 days' END
  FROM e WHERE e.m IN ('a', 'a2');
INSERT INTO mail.interest_results (email_id, prompt_version, status, updated_at)
SELECT id, 'int-fake', CASE m WHEN 'b' THEN 'error' ELSE 'clasificado' END, CASE m WHEN 'a2' THEN now() - interval '3 days' ELSE now() END FROM e;
INSERT INTO mail.taxonomy_results (email_id, prompt_version, status) SELECT id, 'tax-fake', 'clasificado' FROM e WHERE m = 'a';
SET LOCAL session_replication_role = origin;
INSERT INTO chk (nombre, ok, detalle) SELECT 'SECURITY DEFINER con search_path fijo',
  p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'], p.proconfig::text
  FROM pg_proc p WHERE p.oid = 'panel.antivirus()'::regprocedure;
INSERT INTO chk (nombre, ok, detalle) SELECT 'PUBLIC y mail_reader no la ejecutan; mail_panel sí',
  has_function_privilege('mail_panel', 'panel.antivirus()', 'EXECUTE')
  AND NOT has_function_privilege('${reader}', 'panel.antivirus()', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = 'panel.antivirus()'::regprocedure AND x.grantee = 0), NULL;
SET LOCAL ROLE mail_panel;
INSERT INTO r SELECT panel.antivirus();
INSERT INTO chk (nombre, ok, detalle) SELECT 'total: 16 adjuntos, 4 limpios, 3 con virus, 2 bloqueados, 2 no analizables, 2 pendientes, 1 en error, 1 agotado, 1 omitido',
  j->'total' = '{"adjuntos":16,"limpio":4,"infectado":3,"bloqueado":2,"no_analizable":2,"pendiente":2,"en_error":1,"agotado":1,"omitido":1}'::jsonb,
  j->>'total' FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'últimas 24 h: sin el bloqueado de hace 2 días',
  (j->'ultimas_24h'->>'adjuntos')::int = 15 AND (j->'ultimas_24h'->>'bloqueado')::int = 1 AND (j->'ultimas_24h'->>'infectado')::int = 3,
  j->>'ultimas_24h' FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'un error tras el veredicto limpio cuenta como limpio (falla la extracción, no el antivirus)',
  (j->'total'->>'limpio')::int = 4, NULL FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'fuera de la copia diaria: 3 adjuntos con binario (infectados y no analizable) en 2 archivos',
  j->'fuera_de_copia' = '{"adjuntos":3,"archivos":2}'::jsonb, j->>'fuera_de_copia' FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'motivos solo con códigos; uno raro sale como otro',
  j->'motivos' = '{"blocked:blocked_type":1,"blocked:mime_mismatch":1,"unscannable:too_large":1,"unscannable:otro":1}'::jsonb,
  j->>'motivos' FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'por cuenta: una fila por cuenta, por id, también la que no tiene adjuntos',
  jsonb_array_length(j->'por_cuenta') = 3
  AND (j->'por_cuenta'->0->>'adjuntos')::int = 13 AND (j->'por_cuenta'->0->>'infectado')::int = 3
  AND (j->'por_cuenta'->1->>'adjuntos')::int = 3 AND (j->'por_cuenta'->1->>'bloqueado')::int = 1 AND (j->'por_cuenta'->1->>'limpio')::int = 1
  AND (j->'por_cuenta'->2->>'adjuntos')::int = 0 AND j->'por_cuenta'->2->>'proveedor' = 'gmail'
  AND (j->'por_cuenta'->0->>'id')::int < (j->'por_cuenta'->1->>'id')::int, j->>'por_cuenta' FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'analizados en 24 h y último análisis',
  (j->>'analizados_24h')::int = 7 AND j->>'ultimo_analisis' IS NOT NULL, NULL FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'antivirus disponible sin fallos',
  j->'servicio'->>'disponible' = 'true' AND (j->'servicio'->>'fallos_seguidos')::int = 0, j->>'servicio' FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'ninguna dirección, nombre de archivo, firma, asunto ni ruta en la respuesta',
  j::text !~ '@' AND j::text !~* 'secret' AND j::text !~ '\\.bin' AND j::text !~ 'ClamAV', NULL FROM r;
RESET ROLE;
INSERT INTO chk (nombre, ok, detalle) SELECT 'totales: SECURITY DEFINER, search_path fijo y EXECUTE solo para mail_panel',
  p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
  AND has_function_privilege('mail_panel', 'panel.totales()', 'EXECUTE')
  AND NOT has_function_privilege('${reader}', 'panel.totales()', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0), p.proconfig::text
  FROM pg_proc p WHERE p.oid = 'panel.totales()'::regprocedure;
SET LOCAL ROLE mail_panel;
DELETE FROM r;
INSERT INTO r SELECT panel.totales();
INSERT INTO chk (nombre, ok, detalle) SELECT 'totales: cada métrica con su total de todos los tiempos y sus 24 h',
  j->'metricas' @> '{"correos":{"total":3,"ultimas_24h":2},"borrados_en_buzon":{"total":1,"ultimas_24h":1},
                     "etiquetas_puestas":{"total":2,"ultimas_24h":1},"correos_etiquetados":{"total":2,"ultimas_24h":1},
                     "acciones_reglas":{"total":5,"ultimas_24h":3},"acciones_hechas":{"total":3,"ultimas_24h":2},
                     "acciones_error":{"total":1,"ultimas_24h":1},
                     "ia_intereses":{"total":2,"ultimas_24h":1},"ia_intereses_error":{"total":1,"ultimas_24h":1},
                     "ia_taxonomia":{"total":1,"ultimas_24h":1},"ia_taxonomia_error":{"total":0,"ultimas_24h":0},
                     "embeddings":{"total":0,"ultimas_24h":0},"adjuntos_extraidos":{"total":1,"ultimas_24h":1},
                     "adjuntos_analizados":{"total":7,"ultimas_24h":7},"adjuntos_con_virus":{"total":3,"ultimas_24h":3}}'::jsonb,
  j->>'metricas' FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'totales por cuenta: por id, con la cuenta sin nada a 0 y sin dirección',
  jsonb_array_length(j->'por_cuenta') = 3
  AND j->'por_cuenta'->0 @> '{"proveedor":"gmail","correos":{"total":2,"ultimas_24h":1},"acciones_reglas":{"total":5,"ultimas_24h":3},"acciones_error":{"total":1,"ultimas_24h":1}}'::jsonb
  AND j->'por_cuenta'->1 @> '{"proveedor":"outlook","correos":{"total":1,"ultimas_24h":1},"etiquetas_puestas":{"total":0,"ultimas_24h":0}}'::jsonb
  AND j->'por_cuenta'->2 @> '{"correos":{"total":0,"ultimas_24h":0},"borrados_en_buzon":{"total":0,"ultimas_24h":0}}'::jsonb
  AND j::text !~ '@' AND j::text !~* 'secret', j->>'por_cuenta' FROM r;
RESET ROLE;
SELECT (CASE WHEN ok THEN 'ok' ELSE 'FALLO' END) || '|' || nombre || '|' || coalesce(detalle, '') FROM chk ORDER BY n;
ROLLBACK;
`;
    const res = await db.sql(sql);
    ok(res.ok, 'la transacción de prueba se ejecuta entera', res.err);
    for (const linea of res.out.split('\n').filter((l) => /^(ok|FALLO)\|/.test(l))) {
      const [estado, nombre, detalle] = linea.split('|');
      ok(estado === 'ok', nombre, detalle);
    }
    ok(await db.valor('SELECT count(*) FROM mail.attachments;') === '0', 'ROLLBACK: no quedan los adjuntos sintéticos');
    ok(await db.valor('SELECT count(*) FROM mail.accounts;') === '0', 'ROLLBACK: no quedan las cuentas sintéticas');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
