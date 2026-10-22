#!/usr/bin/env node
// Comprueba la migración 052 (#917) sin datos de correo: una base efímera del entorno compartido con init.sql y todas
// las migraciones de la rama, y las acciones sintéticas dentro de una transacción que se deshace (ROLLBACK) con una
// cuenta gmail inventada (example.test). Acciones sin correo (las que lo permiten) o sobre un correo mínimo sin asunto,
// remitente ni cuerpo. Nunca toca el stack real.
//   node tests/sql/probar-freno-052.js
'use strict';

const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

const CTA = 'cuenta.sintetica917@example.test';
const INTERNAS = ['add_labels', 'sync_labels', 'create_label', 'patch_label', 'check_label', 'delete_label', 'create_filter',
  'list_ids', 'check_marca'];
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

const script = String.raw`
\set ON_ERROR_STOP 1
BEGIN;
INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CTA}', 'personal');
INSERT INTO mail.emails (provider, account, message_id, received_at) VALUES ('gmail', '${CTA}', 'Sint917', now()) RETURNING id AS correo \gset
INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES
  ('gmail', '${CTA}', NULL, 'list_ids', '{}', 'rule', 'mailhub-etiquetas'),
  ('gmail', '${CTA}', NULL, 'list_ids', '{}', 'rule', 'mailhub-etiquetas'),
  ('gmail', '${CTA}', NULL, 'patch_label', '{}', 'rule', 'mailhub-etiquetas'),
  ('gmail', '${CTA}', NULL, 'check_label', '{}', 'rule', 'mailhub-etiquetas'),
  ('gmail', '${CTA}', NULL, 'sync_labels', '{}', 'rule', 'mailhub-etiquetas'),
  ('gmail', '${CTA}', :correo, 'add_labels', '{"labelNames": ["Sintetica"]}', 'rule', 'facturas'),
  ('gmail', '${CTA}', :correo, 'mark_read', '{}', 'rule', 'leer-ejemplo');
SELECT 'freno|' || mail.rule_actions_24h('gmail', '${CTA}');
ROLLBACK;
`;

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('freno-052', { migraciones: 'todas' });
  try {
    const v = (sql, rol) => db.valor(sql, rol);
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '052-acciones-internas-etiquetas';") === '1', '052 aplicada con init.sql y 001-051');
    const lista = INTERNAS.map((a) => `('${a}')`).join(', ');
    ok(await v(`SELECT bool_and(mail.is_label_action('mailhub-etiquetas', a)) FROM (VALUES ${lista}) t(a);`) === 't',
      'las 9 acciones internas de mailhub-etiquetas cuentan como de etiquetas (035 + check_marca de 051)');
    ok(await v(`SELECT bool_or(mail.is_label_action('facturas', a)) FROM (VALUES ${lista}) t(a);`) === 'f',
      'de otra regla no cuentan como de etiquetas');
    ok(await v("SELECT bool_or(mail.is_label_action('mailhub-etiquetas', a)) FROM (VALUES ('mark_read'), ('archive'), ('forward'), ('draft_reply'), ('draft_new')) t(a);") === 'f',
      'leer, archivar, reenviar y borradores nunca cuentan como de etiquetas');
    ok(await v("SELECT mail.is_label_action(NULL, 'list_ids') IS FALSE AND mail.is_label_action('mailhub-etiquetas', NULL) IS FALSE;") === 't',
      'con NULL devuelve false');
    const salida = String(await v(script));
    const freno = (salida.match(/freno\|(\d+)/) || [])[1];
    ok(freno === '2', 'freno de 24 h: list_ids, patch_label, check_label y sync_labels internos no gastan; add_labels de otra regla y mark_read sí', `freno = ${freno}`);
    ok(await v(`SELECT count(*) FROM mail.accounts WHERE address = '${CTA}';`) === '0', 'ROLLBACK: no queda nada de la cuenta sintética');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
