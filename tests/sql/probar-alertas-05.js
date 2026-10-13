#!/usr/bin/env node
// Prueba de #199: la consulta de la herramienta MCP alertas_recientes (workflows/05-servidor-mcp.json), tal cual
// esta en el workflow y como mail_reader, sobre una base con sql/init.sql, las migraciones (migrate.ps1) y datos fake
// example.test. Compara con la consulta anterior (JOIN en lugar de LEFT JOIN). Por defecto usa una base propia en el
// Postgres compartido de mailhub-pruebas (#396); con --efimero, un Postgres propio en tmpfs (tests/sql/base-prueba.js).
// No toca el stack de docker compose ni sus volumenes.
// Uso (Windows, Docker Desktop): node tests/sql/probar-alertas-05.js [--efimero]
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
let fallos = 0;
let pg = null;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const valor = (sql, rol) => pg.valor(sql, rol);

const workflow = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '05-servidor-mcp.json'), 'utf8'));
const nodo = workflow.nodes.find((n) => n.name === 'alertas_recientes');
const CONSULTA = nodo.parameters.query.trim().replace(/;$/, '');
const ANTERIOR = CONSULTA.replace(/\bLEFT JOIN\b/, 'JOIN');
const filas = (consulta) => JSON.parse(valor(`SELECT coalesce(json_agg(t), '[]') FROM (${consulta}) t;`, 'mail_reader'));

const correo = (mid, cuenta, proveedor, asunto) => `SELECT mail.upsert_email($j$${JSON.stringify({
  provider: proveedor, account: cuenta, account_kind: 'personal', message_id: mid, received_at: '2026-10-01T10:00:00Z', subject: asunto,
  from_addr: 'facturacion@proveedor.example.test' })}$j$::jsonb);`;
const alerta = (mid, regla, mensaje) => `SELECT mail.apply_rule_result(jsonb_build_object('email_id',
  (SELECT id FROM mail.emails WHERE message_id = '${mid}'), 'tags', '[]'::jsonb,
  'notifications', jsonb_build_array(jsonb_build_object('rule', '${regla}', 'message', '${mensaje}')), 'actions', '[]'::jsonb));`;

async function main() {
  pg = await P.prepararBase('alertas-05');
  console.log(`${pg.descripcion}, con sql/init.sql`);
  const m = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', 'migrate.ps1'), '-Container', pg.contenedor, '-NoBackup'], { encoding: 'utf8' });
  ok(m.status === 0, `migraciones aplicadas con migrate.ps1: ${(m.stdout.match(/Aplicada \S+/g) || []).map((x) => x.slice(9)).join(', ')}`, `${m.stdout}${m.stderr}`);
  console.log(`\nConsulta de alertas_recientes en el workflow 05:\n      ${CONSULTA.replace(/\n/g, '\n      ')}`);

  valor(correo('al-1', 'fake.gmail@example.test', 'gmail', 'Factura fake 1'), 'mail_app');
  valor(alerta('al-1', 'facturas', 'Factura de proveedor.example.test'), 'mail_app');
  valor(correo('al-2', 'fake.outlook@example.test', 'outlook', 'Factura fake 2'), 'mail_app');
  valor(alerta('al-2', 'facturas', 'Factura de proveedor.example.test (Outlook)'), 'mail_app');
  const av = JSON.parse(valor(`SELECT mail.check_av_signatures('{"av_engine": "ClamAV fake 1.0", "db_date": "2026-09-01T00:00:00Z", "max_age_days": 3}');`, 'mail_app'));
  ok(av.alerted === true, 'mail.check_av_signatures (la funcion que llama 09) crea la alerta antivirus_firmas_desactualizadas');
  ok(valor("SELECT count(*) FROM mail.notifications WHERE email_id IS NULL AND rule = 'antivirus_firmas_desactualizadas';") === '1', 'la alerta tiene email_id NULL');

  const nuevas = filas(CONSULTA);
  const viejas = filas(ANTERIOR);
  console.log('\nResultado de alertas_recientes como mail_reader:');
  for (const f of nuevas) console.log(`      ${JSON.stringify({ rule: f.rule, email_id: f.email_id, account: f.account, message: f.message })}`);

  console.log('\n## Criterio 1: alerta sin correo');
  const sistema = nuevas.find((f) => f.rule === 'antivirus_firmas_desactualizadas');
  ok(Boolean(sistema), 'antivirus_firmas_desactualizadas aparece en alertas_recientes');
  ok(sistema && sistema.email_id === null && sistema.account === null, 'con email_id y account vacios (null)');
  ok(!viejas.some((f) => f.rule === 'antivirus_firmas_desactualizadas'), 'con la consulta anterior (JOIN) no aparecia: reproduce el bug');

  console.log('\n## Criterio 2: las alertas con correo salen igual que antes');
  const conCorreo = nuevas.filter((f) => f.email_id !== null);
  ok(conCorreo.length === 2 && JSON.stringify(conCorreo) === JSON.stringify(viejas),
    `las ${conCorreo.length} alertas de reglas son identicas (mismas columnas, valores y orden) a las de la consulta anterior`,
    `ahora: ${JSON.stringify(conCorreo)}\nantes: ${JSON.stringify(viejas)}`);
  ok(conCorreo.every((f) => /@example\.test$/.test(f.account)), 'y conservan su cuenta');
  ok(nuevas.length === 3 && Object.keys(nuevas[0]).join(',') === 'id,rule,message,created_at,email_id,account', 'mismas columnas que antes; total 3 alertas');
}

(async () => {
  try {
    await main();
  } catch (error) {
    fallos++;
    console.log(`FALLO ${error.message}`);
  } finally {
    if (pg) {
      const r = await pg.retirar();
      ok(r.quedan.length === 0, `sin restos de la prueba (${pg.modo === 'compartido' ? 'base y cliente borrados' : 'contenedor, volumenes y red borrados'})`, `quedan: ${r.quedan.join(', ')}`);
    }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
