#!/usr/bin/env node
// Comprueba la migración 055 (#953) sin datos de correo: una base efímera del entorno compartido con init.sql y todas
// las migraciones de la rama, y cuentas inventadas (example.test) dentro de una transacción que se deshace (ROLLBACK).
// El ajuste temporal de mail.gmail_labels_cap_temp vale para gmail y outlook; caducado o sin ajuste, el global.
// Nunca toca el stack real.
//   scripts\turno-prueba.ps1 -- node tests/sql/probar-tope-temporal-055.js
'use strict';

const fs = require('fs');
const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

const RAIZ = path.resolve(__dirname, '..', '..');
const GMAIL = 'cuenta.sintetica953@example.test';
const OUTLOOK = 'outlook.sintetica953@example.test';
const AMBAS = 'ambas.sintetica953@example.test';
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

const topes = String.raw`
\set ON_ERROR_STOP 1
BEGIN;
INSERT INTO mail.accounts (provider, address, kind) VALUES
  ('gmail', '${GMAIL}', 'personal'), ('outlook', '${OUTLOOK}', 'personal'),
  ('gmail', '${AMBAS}', 'personal'), ('outlook', '${AMBAS}', 'personal');
SELECT 'sin_ajuste|' || mail.gmail_labels_daily_cap('${GMAIL}') || '|' || mail.gmail_labels_daily_cap('${OUTLOOK}');
INSERT INTO mail.gmail_labels_cap_temp (account_id, cap, hasta, motivo)
SELECT a.id, CASE a.provider WHEN 'gmail' THEN 8000 ELSE 9000 END, now() + interval '2 days', '#953'
  FROM mail.accounts a WHERE a.address IN ('${GMAIL}', '${OUTLOOK}');
INSERT INTO mail.gmail_labels_cap_temp (account_id, cap, hasta, motivo)
SELECT a.id, CASE a.provider WHEN 'gmail' THEN 7000 ELSE 6000 END, now() + interval '1 day', '#953'
  FROM mail.accounts a WHERE a.address = '${AMBAS}';
SELECT 'vigente|' || mail.gmail_labels_daily_cap('${GMAIL}') || '|' || mail.gmail_labels_daily_cap('${OUTLOOK}') || '|' || mail.gmail_labels_daily_cap('${AMBAS}');
SET ROLE mail_app;
SELECT 'mail_app|' || mail.gmail_labels_daily_cap('${OUTLOOK}');
RESET ROLE;
UPDATE mail.gmail_labels_cap_temp t SET created_at = now() - interval '3 days', hasta = now() - interval '1 minute'
  FROM mail.accounts a WHERE a.id = t.account_id AND a.address = '${OUTLOOK}';
SELECT 'caducado|' || mail.gmail_labels_daily_cap('${GMAIL}') || '|' || mail.gmail_labels_daily_cap('${OUTLOOK}');
UPDATE mail.settings SET value = '2500' WHERE key = 'gmail_labels_daily_cap';
SELECT 'global|' || mail.gmail_labels_daily_cap('${OUTLOOK}') || '|' || mail.gmail_labels_daily_cap('otra.sintetica953@example.test');
ROLLBACK;
`;

const campos = (salida, clave) => ((String(salida).match(new RegExp(`^${clave}\\|(.*)$`, 'm')) || [])[1] || '').split('|');

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('tope-055', { migraciones: 'todas' });
  try {
    const v = (sql, rol) => db.valor(sql, rol);
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '055-tope-temporal-outlook';") === '1', '055 aplicada con init.sql y 001-054');

    const s = await v(topes);
    ok(campos(s, 'sin_ajuste').join() === '3000,3000', 'sin ajuste: el global (3000) en gmail y outlook', campos(s, 'sin_ajuste').join());
    ok(campos(s, 'vigente').join() === '8000,9000,6000', 'con ajuste vigente: el suyo en gmail y outlook; la misma dirección en los dos, el menor',
      campos(s, 'vigente').join());
    ok(campos(s, 'mail_app')[0] === '9000', 'mail_app lo lee (SECURITY DEFINER)', campos(s, 'mail_app').join());
    ok(campos(s, 'caducado').join() === '8000,3000', 'caducado el de outlook: vuelve al global; el de gmail sigue', campos(s, 'caducado').join());
    ok(campos(s, 'global').join() === '2500,2500', 'sin ajuste vigente sigue al global de mail.settings', campos(s, 'global').join());
    ok(await v(`SELECT count(*) FROM mail.accounts WHERE address LIKE '%sintetica953@example.test';`) === '0', 'ROLLBACK: no queda nada de las cuentas sintéticas');

    const error = await v("SELECT has_table_privilege('mail_app', 'mail.gmail_labels_cap_temp', 'INSERT,UPDATE,SELECT')::text || '|' || has_table_privilege('mail_reader', 'mail.gmail_labels_cap_temp', 'SELECT')::text;");
    ok(error === 'false|false', 'mail_app y mail_reader siguen sin permisos sobre los ajustes', error);

    const leer = (...p) => fs.readFileSync(path.join(RAIZ, 'sql', ...p), 'utf8');
    await v(leer('deshacer', '055-tope-temporal-outlook.sql'));
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '055-tope-temporal-outlook';") === '0'
      && /provider = 'gmail'/.test(await v("SELECT pg_get_functiondef('mail.gmail_labels_daily_cap(text)'::regprocedure);")),
    'el deshacer vuelve a la de la 042 y quita la fila de schema_migrations');
    const mig = leer('migrations', '055-tope-temporal-outlook.sql');
    await v(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('055-tope-temporal-outlook');\n${mig}\nCOMMIT;\n`);
    await v(`BEGIN;\n${mig}\nROLLBACK;\n`);
    ok(/provider IN \('gmail', 'outlook'\)/.test(await v("SELECT pg_get_functiondef('mail.gmail_labels_daily_cap(text)'::regprocedure);")),
      'la 055 se vuelve a aplicar y aplicarla otra vez no falla (idempotente)');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
