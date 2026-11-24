#!/usr/bin/env node
// QA #967: aplicar la 059 por segunda vez (con COMMIT) no cambia nada. Base efímera del entorno compartido, sin datos.
// Uso, desde la raíz del repo: node evidencias/966/20261023-qa-059-dos-veces.js
'use strict';

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const E = require(path.join(RAIZ, 'tests', 'lib', 'entorno-compartido'));
const MIG = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', '059-historico-outlook-borrados.sql'), 'utf8');
const HUELLA = `
SELECT md5(pg_get_functiondef('mail.history_failed(jsonb)'::regprocedure)) || '|' ||
       coalesce((SELECT proacl::text FROM pg_proc WHERE oid = 'mail.history_failed(jsonb)'::regprocedure), '-') || '|' ||
       (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'mail' AND p.proname = 'history_failed') || '|' ||
       (SELECT count(*) FROM mail.schema_migrations) || '|' ||
       (SELECT count(*) FROM mail.schema_migrations WHERE version = '059-historico-outlook-borrados') || '|' ||
       (SELECT md5(string_agg(c.relname || ':' || c.relkind::text, ',' ORDER BY c.relname)) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'mail') || '|' ||
       (SELECT md5(string_agg(pg_get_constraintdef(k.oid), ',' ORDER BY k.conname)) FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
         WHERE c.relname IN ('history_import', 'history_import_ids') AND c.relnamespace = 'mail'::regnamespace) || '|' ||
       has_function_privilege('mail_app', 'mail.history_failed(jsonb)', 'EXECUTE') || '|' ||
       has_function_privilege('mail_reader', 'mail.history_failed(jsonb)', 'EXECUTE');`;

(async () => {
  let fallos = 0;
  const ok = (c, t, d) => { if (!c) fallos++; console.log(`${c ? 'ok   ' : 'FALLO'} ${t}${d ? ` (${d})` : ''}`); };
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('qa-059-dos', { migraciones: 'todas' });
  try {
    const antes = (await db.valor(HUELLA)).trim();
    ok(antes.split('|')[4] === '1', 'la 059 queda aplicada una vez con init.sql y todas las migraciones', antes);
    await db.valor(`BEGIN;\n${MIG}\nCOMMIT;\n`);
    const despues = (await db.valor(HUELLA)).trim();
    ok(despues === antes, 'aplicarla otra vez (COMMIT) deja igual función, permisos, migraciones, tablas y restricciones', despues);
    ok(antes.endsWith('|true|false'), 'mail_app puede ejecutar mail.history_failed y mail_reader no');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLO(S)` : 'Todo correcto');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(String(e?.message ?? e).split('\n')[0]); process.exitCode = 1; });
