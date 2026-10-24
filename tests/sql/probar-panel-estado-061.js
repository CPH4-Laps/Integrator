#!/usr/bin/env node
// Comprueba la migración 061 (#970): panel.estado() sin mail.label_plan() y panel.etiquetas_plan(cuenta) con los mismos
// números que el plan. Base efímera del entorno compartido con init.sql y todas las migraciones; todo dentro de una
// transacción que se deshace (ROLLBACK), con una cuenta Gmail sintética (example.test) y dos correos inventados. Nunca
// toca el stack real.
//   node tests/sql/probar-panel-estado-061.js
'use strict';

const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('panel-estado-061', { migraciones: 'todas' });
  const reader = db.roles.mail_reader.usuario;
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '061-panel-estado-sin-plan';") === '1', '061 aplicada');
    const sql = `\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, ok boolean, detalle text);
GRANT ALL ON chk TO mail_panel;
GRANT USAGE ON SEQUENCE chk_n_seq TO mail_panel;
CREATE TEMP TABLE r (j jsonb, plan jsonb, otra jsonb);
GRANT ALL ON r TO mail_panel;
INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'plan.a@example.test', 'personal');
INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at, ingested_at)
VALUES ('gmail', 'plan.a@example.test', 'plan-061-1', 'boletin@proveedor.example.test', 'Boletin semanal ficticio',
        'Correo fake de la prueba 061 (example.test).', now() - interval '2 days', now() - interval '2 days'),
       ('gmail', 'plan.a@example.test', 'plan-061-2', 'avisos@tienda.example.test', 'Aviso ficticio',
        'Correo fake de la prueba 061 (example.test).', now() - interval '3 days', now() - interval '3 days');
CREATE TEMP TABLE esperado AS
SELECT count(*) FILTER (WHERE cardinality(p.agregar) > 0) AS encolar, count(*) FILTER (WHERE cardinality(p.quitar) > 0) AS quitar
  FROM mail.label_plan('gmail', 'plan.a@example.test') p;
GRANT SELECT ON esperado TO mail_panel;
INSERT INTO chk (nombre, ok, detalle) SELECT 'panel.estado() ya no llama a mail.label_plan',
  p.prosrc !~ 'label_plan', NULL FROM pg_proc p WHERE p.oid = 'panel.estado()'::regprocedure;
INSERT INTO chk (nombre, ok, detalle) SELECT 'etiquetas_plan: SECURITY DEFINER con search_path fijo',
  p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'], p.proconfig::text
  FROM pg_proc p WHERE p.oid = 'panel.etiquetas_plan(int)'::regprocedure;
INSERT INTO chk (nombre, ok, detalle) SELECT 'etiquetas_plan: PUBLIC y mail_reader no la ejecutan; mail_panel sí',
  has_function_privilege('mail_panel', 'panel.etiquetas_plan(int)', 'EXECUTE')
  AND NOT has_function_privilege('${reader}', 'panel.etiquetas_plan(int)', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = 'panel.etiquetas_plan(int)'::regprocedure AND x.grantee = 0), NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_panel con statement_timeout de 60 s',
  r.rolconfig @> ARRAY['statement_timeout=60s'], r.rolconfig::text FROM pg_roles r WHERE r.rolname = 'mail_panel';
SET LOCAL ROLE mail_panel;
INSERT INTO r SELECT panel.estado(), panel.etiquetas_plan((SELECT (c->>'id')::int FROM jsonb_array_elements(panel.estado()->'cuentas') c LIMIT 1)),
                     panel.etiquetas_plan(-1);
INSERT INTO chk (nombre, ok, detalle) SELECT 'panel.estado(): etiquetas de la cuenta sin por encolar ni por quitar y con el resto',
  c->'etiquetas' ?& ARRAY['pendientes', 'hechas', 'con_error', 'correos_etiquetados', 'usadas_24h', 'tope_24h']
  AND NOT c->'etiquetas' ?| ARRAY['por_encolar', 'por_quitar'], (c->'etiquetas')::text
  FROM r, jsonb_array_elements(r.j->'cuentas') c;
INSERT INTO chk (nombre, ok, detalle) SELECT 'etiquetas_plan: mismos números que mail.label_plan y solo id y números',
  (r.plan->>'por_encolar')::bigint = e.encolar AND (r.plan->>'por_quitar')::bigint = e.quitar
  AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(r.plan) k) = ARRAY['id', 'por_encolar', 'por_quitar'],
  r.plan::text || ' esperado ' || e.encolar || '/' || e.quitar FROM r, esperado e;
INSERT INTO chk (nombre, ok, detalle) SELECT 'etiquetas_plan: hay algo que encolar con los correos sintéticos', (r.plan->>'por_encolar')::int > 0, r.plan::text FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'etiquetas_plan de una cuenta que no existe: NULL', r.otra IS NULL, r.otra::text FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'ninguna dirección en el plan', r.plan::text !~ '@', NULL FROM r;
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
    ok(await db.valor('SELECT count(*) FROM mail.accounts;') === '0', 'ROLLBACK: no quedan la cuenta ni los correos sintéticos');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
