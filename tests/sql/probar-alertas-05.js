#!/usr/bin/env node
// Prueba de #199: la consulta de la herramienta MCP alertas_recientes (workflows/05-servidor-mcp.json), tal cual
// esta en el workflow y como mail_reader, en un Postgres efimero (docker run --rm, sin red, datos en tmpfs) con
// sql/init.sql, las migraciones y datos fake example.test. Compara con la consulta anterior (JOIN en lugar de
// LEFT JOIN). No toca el stack de docker compose ni sus volumenes.
// Uso (Windows, Docker Desktop): node tests/sql/probar-alertas-05.js
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = require('./imagen-postgres')();
const NOMBRE = `mailhub-prueba-alertas-${crypto.randomBytes(4).toString('hex')}`;
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opciones });

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

function valor(sql, rol) {
  const r = docker(['exec', '-i', NOMBRE, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'n8n', '-d', 'n8n', '-At', '-f', '-'],
    { input: (rol ? `SET ROLE ${rol};\n` : '') + sql });
  if (r.status !== 0) throw new Error(`SQL fallo: ${sql}\n${r.stderr}`);
  return r.stdout.trim();
}

function arrancar() {
  const r = docker(['run', '-d', '--rm', '--name', NOMBRE, '--network', 'none', '--tmpfs', '/var/lib/postgresql/data',
    '-e', 'POSTGRES_USER=n8n', '-e', 'POSTGRES_PASSWORD=prueba-no-secreta', '-e', 'POSTGRES_DB=n8n',
    '-e', 'MAIL_APP_PASSWORD=prueba-no-secreta-app', '-e', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
    '-v', `${path.join(RAIZ, 'sql', 'init.sql')}:/docker-entrypoint-initdb.d/10-init.sql:ro`, IMAGEN]);
  if (r.status !== 0) throw new Error(`docker run fallo: ${r.stderr}`);
  const limite = Date.now() + 90000;
  while (Date.now() < limite) {
    const logs = docker(['logs', NOMBRE]);
    if (/PostgreSQL init process complete/.test(`${logs.stdout}${logs.stderr}`) && docker(['exec', NOMBRE, 'pg_isready', '-U', 'n8n']).status === 0) return;
    dormir(1000);
  }
  throw new Error('Postgres efimero no arranco en 90 s');
}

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

function main() {
  console.log(`Postgres efimero ${IMAGEN} (${NOMBRE}, --network none, datos en tmpfs) con sql/init.sql`);
  arrancar();
  const m = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', 'migrate.ps1'), '-Container', NOMBRE, '-NoBackup'], { encoding: 'utf8' });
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

try {
  main();
} catch (error) {
  fallos++;
  console.log(`FALLO ${error.message}`);
} finally {
  const vols = (docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', NOMBRE]).stdout || '').trim().split(/\s+/).filter(Boolean);
  docker(['rm', '-f', '-v', NOMBRE]);
  const queda = docker(['ps', '-aq', '--filter', `name=^${NOMBRE}$`]).stdout.trim();
  ok(!queda && vols.length === 0, `contenedor retirado con docker rm -f -v, sin volumenes (datos en tmpfs)`, `queda: ${queda}; volumenes: ${vols.join(', ')}`);
  console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
  process.exitCode = fallos ? 1 : 0;
}
