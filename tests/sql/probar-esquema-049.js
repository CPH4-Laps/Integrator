#!/usr/bin/env node
// Comprueba la migración 049 (#893) sin datos de correo: una base efímera del entorno compartido con init.sql y todas
// las migraciones de la rama, y solo consultas de esquema y de funciones sobre tablas vacías. Nunca toca el stack real.
//   node tests/sql/probar-esquema-049.js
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
  const db = await E.crearBase('esquema-049', { migraciones: 'todas' });
  try {
    const v = (sql, rol) => db.valor(sql, rol);
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '049-outlook-todo-en-uno';") === '1', '049 aplicada con init.sql y 001-048');
    ok(/provider = ANY \(ARRAY\['gmail'::text, 'outlook'::text\]\)/.test(await v("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'history_import_provider_check';")),
      'history_import admite gmail y outlook');
    ok(await v("SELECT count(*) FROM pg_constraint WHERE conrelid = 'mail.history_import'::regclass AND contype = 'c';") === '2',
      'history_import: sin el CHECK de 026 repetido (proveedor y estado)');
    ok(await v("SELECT count(*) FROM mail.gmail_managed_labels WHERE kind = 'taxonomia' AND outlook_color IS NULL;") === '0',
      'toda la taxonomía tiene color de Outlook');
    ok(await v("SELECT count(*) FROM mail.gmail_managed_labels WHERE kind = 'antigua' AND outlook_color IS NOT NULL;") === '0',
      'las antiguas mailhub/* no son categorías de Outlook');
    ok(await v("SELECT outlook_color FROM mail.gmail_managed_labels WHERE name = '02 TRABAJO/Proyectos';") === 'preset7',
      'las subcategorías llevan el color de su categoría (02 -> preset7)');
    ok(await v("SELECT mail.enqueue_outlook_categories('nadie@seco.invalid', 20)->>'motivo';", 'mail_app') !== '',
      'mail_app puede llamar a enqueue_outlook_categories (sin cuenta: no encola nada)');
    ok(await v("SELECT count(*) FROM mail.actions;") === '0', 'sin cuenta no se encola ninguna acción');
    ok(await v("SELECT count(*) FROM mail.label_plan('outlook', 'nadie@seco.invalid');", 'mail_app') === '0', 'label_plan de outlook sobre una base vacía');
    ok(await v("SELECT count(*) FROM mail.label_plan('gmail', 'nadie@seco.invalid');", 'mail_app') === '0', 'label_plan de gmail sobre una base vacía');
    ok(await v("SELECT mail.action_gone('no está en Outlook (HTTP 404: movido de carpeta o borrado)') AND mail.action_gone('borrado en Gmail (HTTP 404)');") === 't',
      'action_gone: los 404 de Gmail y de Outlook no gastan freno ni tope');
    ok(await v("SELECT jsonb_typeof(panel.estado()->'cuentas');") === 'array', 'panel.estado() sigue funcionando');
    ok(Number(await v('SELECT count(*) FROM obs.cuentas();')) === 0, 'obs.cuentas() sigue funcionando');
    ok(Number(await v('SELECT count(*) FROM obs.invariantes();')) > 10, 'obs.invariantes() sigue funcionando');
    ok(await v("SELECT has_table_privilege('mail_app', 'mail.outlook_categories', 'INSERT') AND NOT has_table_privilege('mail_reader', 'mail.outlook_categories', 'SELECT');") === 't',
      'outlook_categories: escribe mail_app y mail_reader no la ve');
    // 051 (#902): sin {1,512}, que Postgres no admite (como mucho 255): + y length() <= 512.
    ok(/length\(message_id\) <= 512/.test(await v("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'history_import_ids_message_id_check';")),
      'history_import_ids acepta los ids de Graph');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
