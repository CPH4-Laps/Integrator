#!/usr/bin/env node
// Prueba la consulta del nodo buscar_correos del workflow 06 (#224) en un Postgres efímero (docker run --rm,
// sin red) con sql/init.sql y 60 correos fake example.test, como mail_reader. No llama a ningún modelo.
// Uso (Windows, Docker Desktop): node tests/sql/probar-buscar-correos-06.js
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = 'postgres:17-alpine';
const NOMBRE = `mailhub-prueba-buscar-${crypto.randomBytes(4).toString('hex')}`;
const WORKFLOW = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '06-asistente-local-ollama.json'), 'utf8'));
const CONSULTA = WORKFLOW.nodes.find((n) => n.name === 'buscar_correos').parameters.query.trim().replace(/;$/, '');
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opciones });

function valor(sql, rol) {
  const r = docker(['exec', '-i', NOMBRE, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'n8n', '-d', 'n8n', '-At', '-f', '-'],
    { input: (rol ? `SET ROLE ${rol};\n` : '') + sql });
  if (r.status !== 0) throw new Error(`SQL falló (${rol || 'superusuario'}): ${sql.slice(0, 200)}\n${r.stderr}`);
  return (r.stdout || '').trim();
}

function arrancar() {
  const r = docker(['run', '-d', '--rm', '--name', NOMBRE, '--network', 'none',
    '-e', 'POSTGRES_USER=n8n', '-e', 'POSTGRES_PASSWORD=prueba-no-secreta', '-e', 'POSTGRES_DB=n8n',
    '-e', 'MAIL_APP_PASSWORD=prueba-no-secreta-app', '-e', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
    '-v', `${path.join(RAIZ, 'sql', 'init.sql')}:/docker-entrypoint-initdb.d/10-init.sql:ro`, IMAGEN]);
  if (r.status !== 0) throw new Error(`docker run falló: ${r.stderr}`);
  const limite = Date.now() + 90000;
  while (Date.now() < limite) {
    const logs = docker(['logs', NOMBRE]);
    if (/PostgreSQL init process complete/.test(`${logs.stdout}${logs.stderr}`)) {
      try { if (valor('SELECT 1;') === '1') return; } catch { /* aún arrancando */ }
    }
    dormir(1000);
  }
  throw new Error('Postgres efímero no arrancó en 90 s');
}

// 60 correos: fake.gmail 22 no leídos + 3 leídos, fake.outlook 5 (2 no leídos), fake.m365 30 leídos.
function semilla() {
  const correos = [];
  const hora = (i) => new Date(Date.UTC(2026, 9, 1, 8) + i * 3600e3).toISOString();
  let i = 0;
  for (let n = 1; n <= 22; n++) {
    correos.push({ provider: 'gmail', account: 'fake.gmail@example.test', message_id: `g-${n}`, subject: `Aviso fake ${n}`,
      from_addr: 'avisos@banco.example.test', from_name: 'Banco Fake', is_read: false, received_at: hora(i++) });
  }
  for (let n = 1; n <= 3; n++) {
    correos.push({ provider: 'gmail', account: 'fake.gmail@example.test', message_id: `g-leido-${n}`, subject: `Factura fake ${n}`,
      from_addr: 'facturacion@proveedor.example.test', from_name: 'Proveedor Fake', is_read: true, received_at: hora(i++) });
  }
  for (let n = 1; n <= 5; n++) {
    correos.push({ provider: 'outlook', account: 'fake.outlook@example.test', message_id: `o-${n}`, subject: `Factura fake outlook ${n}`,
      from_addr: 'cobros@proveedor.example.test', from_name: 'Proveedor Fake', is_read: n > 2, received_at: hora(i++) });
  }
  for (let n = 1; n <= 30; n++) {
    correos.push({ provider: 'outlook', account: 'fake.m365@example.test', account_kind: 'm365', message_id: `m-${n}`,
      subject: `Informe fake ${n}`, from_addr: 'informes@empresa.example.test', from_name: 'Empresa Fake', is_read: true, received_at: hora(i++) });
  }
  return correos.map((c) => `SELECT mail.upsert_email('${JSON.stringify(c)}');`).join('\n');
}

// Lo que manda el nodo: JSON.stringify de los $fromAI con sus valores por defecto.
const parametros = (p) => JSON.stringify({ q: '', account: '', from: '', unread_only: false, since: '', limit: 15, ...p });
const literal = (json) => `'${json.replace(/'/g, "''")}'::jsonb`;

function buscar(p) {
  const json = parametros(p);
  const resultado = JSON.parse(valor(`PREPARE buscar(jsonb) AS\n${CONSULTA};\nEXECUTE buscar(${literal(json)});`, 'mail_reader'));
  const filas = Number(valor(`PREPARE contar(jsonb) AS SELECT count(*) FROM (\n${CONSULTA}\n) t;\nEXECUTE contar(${literal(json)});`, 'mail_reader'));
  return { filas, resultado, json };
}

const idsFuncion = (json) => valor(`SELECT coalesce(string_agg(id::text, ',' ORDER BY received_at DESC), '') FROM mail.search_emails(${literal(json)});`, 'mail_reader');
const totalSinLimite = (json) => valor(`SELECT count(*) FROM mail.search_emails(${literal(JSON.stringify({ ...JSON.parse(json), limit: 50 }))});`, 'mail_reader');

function caso(texto, p, esperado) {
  const { filas, resultado: r, json } = buscar(p);
  const ids = r.correos.map((c) => c.id).join(',');
  ok(filas === 1 && r.total_coincidencias === esperado.total && r.devueltos === esperado.devueltos && r.correos.length === r.devueltos,
    `${texto}: total_coincidencias ${r.total_coincidencias}, devueltos ${r.devueltos}`, `esperado ${JSON.stringify(esperado)}; filas ${filas}`);
  ok(ids === idsFuncion(json), '  correos = mail.search_emails con los mismos parámetros, en el mismo orden', `${ids}\n${idsFuncion(json)}`);
  if (esperado.total <= 50) ok(String(r.total_coincidencias) === totalSinLimite(json), '  total_coincidencias = mail.search_emails con limit 50');
  return r;
}

function main() {
  console.log('## Los filtros de total_coincidencias son los de mail.search_emails');
  const init = fs.readFileSync(path.join(RAIZ, 'sql', 'init.sql'), 'utf8');
  const filtrosFuncion = init.match(/CREATE FUNCTION mail\.search_emails[\s\S]*?FROM mail\.emails e\s+(WHERE[\s\S]*?)\s+ORDER BY/)[1];
  const filtrosNodo = CONSULTA.match(/FROM mail\.emails e, f\s+(WHERE[\s\S]*?)\),\s+'devueltos'/)[1];
  const normalizar = (t) => t.replace(/\s+/g, ' ').trim();
  ok(normalizar(filtrosNodo) === normalizar(filtrosFuncion.replace(/\bp->>/g, 'f.p->>')),
    'el WHERE del recuento coincide con el de sql/init.sql (si cambia la función, esta prueba avisa)', `${normalizar(filtrosNodo)}\n${normalizar(filtrosFuncion)}`);

  console.log(`\nPostgres efímero ${IMAGEN} (${NOMBRE}, --network none) con sql/init.sql`);
  arrancar();
  valor(semilla(), 'mail_app');
  console.log(`Datos fake: ${valor('SELECT count(*) FROM mail.emails;')} correos en ${valor('SELECT count(*) FROM mail.accounts;')} cuentas`);

  console.log('\n## Consulta del nodo como mail_reader');
  const r = caso('22 no leídos en fake.gmail, limit 15 (el caso de #224)', { account: 'fake.gmail@example.test', unread_only: true }, { total: 22, devueltos: 15 });
  ok(r.correos[0].subject === 'Aviso fake 22' && r.correos[14].subject === 'Aviso fake 8', '  devuelve los 15 más recientes (Aviso fake 22 … 8)');
  ok(['id', 'account', 'from_addr', 'from_name', 'subject', 'snippet', 'received_at', 'is_read'].every((k) => k in r.correos[0]),
    '  cada correo conserva los campos de mail.search_emails');
  caso('cuenta en mayúsculas', { account: 'FAKE.GMAIL@example.test', unread_only: true }, { total: 22, devueltos: 15 });
  caso('todas las cuentas, limit 15', {}, { total: 60, devueltos: 15 });
  caso('limit 100 se recorta a 50; el total no', { limit: 100 }, { total: 60, devueltos: 50 });
  caso('limit 0 se sube a 1', { limit: 0 }, { total: 60, devueltos: 1 });
  caso('sin limit (null): 20 como mail.search_emails', { limit: null }, { total: 60, devueltos: 20 });
  caso('texto libre "factura"', { q: 'factura' }, { total: 8, devueltos: 8 });
  caso('remitente "proveedor", no leídos', { from: 'proveedor', unread_only: true }, { total: 2, devueltos: 2 });
  caso('desde una fecha', { since: '2026-10-03T14:00:00Z' }, { total: 6, devueltos: 6 });
  caso('cuenta inexistente', { account: 'nadie@example.test' }, { total: 0, devueltos: 0 });
  caso("texto con comillas y punto y coma (parámetro, no SQL)", { q: "o'brien'; DROP TABLE mail.emails; --" }, { total: 0, devueltos: 0 });
  ok(valor('SELECT count(*) FROM mail.emails;') === '60', '  mail.emails sigue con 60 correos');
}

try {
  main();
} catch (error) {
  fallos++;
  console.log(`FALLO ${error.message}`);
} finally {
  docker(['rm', '-f', NOMBRE]);
  console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
  process.exitCode = fallos ? 1 : 0;
}
