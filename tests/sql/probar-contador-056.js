#!/usr/bin/env node
// Comprueba la migración 056 (#955): panel.contador() para el contador total de correos de la pestaña Estado. Base
// efímera del entorno compartido con init.sql y todas las migraciones; todo dentro de una transacción que se deshace
// (ROLLBACK), con dos cuentas sintéticas (example.test) y sin ningún correo. Nunca toca el stack real.
//   node tests/sql/probar-contador-056.js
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
  const db = await E.crearBase('contador-056', { migraciones: 'todas' });
  const reader = db.roles.mail_reader.usuario;
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '056-panel-contador';") === '1', '056 aplicada');
    const sql = `\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, ok boolean, detalle text);
GRANT ALL ON chk TO mail_panel;
GRANT USAGE ON SEQUENCE chk_n_seq TO mail_panel;
CREATE TEMP TABLE r (j jsonb);
GRANT ALL ON r TO mail_panel;
INSERT INTO mail.accounts (provider, address, kind) VALUES ('outlook', 'contador.b@example.test', 'personal'),
                                                          ('gmail', 'contador.a@example.test', 'personal');
INSERT INTO chk (nombre, ok, detalle) SELECT 'SECURITY DEFINER con search_path fijo',
  p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'], p.proconfig::text
  FROM pg_proc p WHERE p.oid = 'panel.contador()'::regprocedure;
INSERT INTO chk (nombre, ok, detalle) SELECT 'PUBLIC y mail_reader no la ejecutan; mail_panel sí',
  has_function_privilege('mail_panel', 'panel.contador()', 'EXECUTE')
  AND NOT has_function_privilege('${reader}', 'panel.contador()', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = 'panel.contador()'::regprocedure AND x.grantee = 0), NULL;
SET LOCAL ROLE mail_panel;
INSERT INTO r SELECT panel.contador();
INSERT INTO chk (nombre, ok, detalle) SELECT 'sin correos: total, 24 h, histórico, borrados y sin cuenta a 0',
  (j->>'total')::int = 0 AND (j->>'ingeridos_24h')::int = 0 AND (j->>'historico_pendiente')::int = 0
  AND (j->>'borrados_en_gmail')::int = 0 AND (j->>'sin_cuenta')::int = 0, j::text FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'una fila por cuenta, por id, con solo id, proveedor y números (borrados solo en gmail)',
  jsonb_array_length(j->'por_cuenta') = 2
  AND (j->'por_cuenta'->0->>'id')::int < (j->'por_cuenta'->1->>'id')::int
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j->'por_cuenta') c
                   WHERE (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(c) k)
                         <> ARRAY['borrados_en_gmail', 'correos', 'historico_pendiente', 'id', 'proveedor']
                      OR (c->>'correos')::int <> 0
                      OR (c->>'proveedor' = 'gmail') <> (c->'borrados_en_gmail' <> 'null'::jsonb)), j::text FROM r;
INSERT INTO chk (nombre, ok, detalle) SELECT 'ninguna dirección en la respuesta', j::text !~ '@', NULL FROM r;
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
    ok(await db.valor('SELECT count(*) FROM mail.accounts;') === '0', 'ROLLBACK: no quedan las cuentas sintéticas');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
