#!/usr/bin/env node
// Prueba de #337 (hallazgo 5): la consulta de la herramienta MCP crear_borrador_nuevo (workflows/05-servidor-mcp.json),
// tal cual esta en el workflow y como mail_reader, rechaza en las cuentas m365 los destinatarios de otro dominio y
// sigue encolando el resto; crear_borrador_respuesta sigue funcionando en m365. Con sql/init.sql, las migraciones y
// datos fake example.test. No toca el stack.
// Por defecto usa una base propia en el Postgres del entorno de pruebas compartido (#396, tests/lib/stack-prueba.js,
// sin n8n). Con --efimero levanta su Postgres efimero como antes (docker run --rm, sin red, datos en tmpfs).
// Uso (Windows, Docker Desktop): node tests/sql/probar-borrador-m365-05.js [--efimero]
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = require('./imagen-postgres')();
const NOMBRE = `mailhub-prueba-borrador-${crypto.randomBytes(4).toString('hex')}`;
const COMPARTIDO = !efimero();
let S = null;
// Contenedor con psql, superusuario y base: el Postgres efimero o, en modo compartido, la pasarela de la prueba.
let PG = { contenedor: NOMBRE, usuario: 'n8n', base: 'n8n' };
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opciones });

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

function psql(sql, rol) {
  return docker(['exec', '-i', PG.contenedor, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', PG.usuario, '-d', PG.base, '-At', '-f', '-'],
    { input: (rol ? `SET ROLE ${rol};\n` : '') + sql });
}

function valor(sql, rol) {
  const r = psql(sql, rol);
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
const consulta = (nombre) => workflow.nodes.find((n) => n.name === nombre).parameters.query.trim().replace(/;$/, '');
const NUEVO = consulta('crear_borrador_nuevo');
const RESPUESTA = consulta('crear_borrador_respuesta');
// Antes de #337, crear_borrador_nuevo llamaba a request_draft sin mas, igual que crear_borrador_respuesta. Desde la
// migracion 018 (#337) la regla de m365 tambien esta en request_draft; el hallazgo sin la 018 lo reproduce
// tests/sql/probar-seguridad-337.js.
const ANTERIOR = 'SELECT mail.request_draft($1::jsonb) AS resultado';

// Como el nodo Postgres de n8n: el parametro $1 llega como texto y la consulta lo convierte a jsonb.
function herramienta(sqlConsulta, parametros) {
  const r = psql(`PREPARE herramienta(text) AS ${sqlConsulta};\nEXECUTE herramienta($p$${JSON.stringify(parametros)}$p$);`, 'mail_reader');
  return r.status === 0 ? { resultado: JSON.parse(r.stdout.trim()) } : { error: r.stderr.trim() };
}
const acciones = () => Number(valor('SELECT count(*) FROM mail.actions;'));

const M365 = 'fake.m365@example.test';
const GMAIL = 'fake.gmail@example.test';

async function main() {
  if (COMPARTIDO) {
    S = await stackPrueba({ nombre: 'borrador-m365-05', n8n: false, agente: 'probar-borrador-m365-05', log: (x) => console.log(`   ${x}`) });
    PG = { contenedor: S.C.pg, usuario: 'prueba', base: S.base };
    console.log(`Entorno compartido mailhub-pruebas: base ${S.base} con sql/init.sql, sin n8n`);
  } else {
    console.log(`Postgres efimero ${IMAGEN} (${NOMBRE}, --network none, datos en tmpfs) con sql/init.sql`);
    arrancar();
  }
  const m = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', 'migrate.ps1'), '-Container', PG.contenedor, '-NoBackup'], { encoding: 'utf8' });
  ok(m.status === 0, `migraciones aplicadas con migrate.ps1: ${(m.stdout.match(/Aplicada \S+/g) || []).map((x) => x.slice(9)).join(', ')}`, `${m.stdout}${m.stderr}`);

  valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('outlook', '${M365}', 'm365'), ('gmail', '${GMAIL}', 'personal');`);
  valor(`SELECT mail.upsert_email($j$${JSON.stringify({ provider: 'outlook', account: M365, message_id: 'b337-1',
    received_at: '2026-10-01T10:00:00Z', subject: 'Consulta fake', from_addr: 'cliente@otra-empresa.example.test' })}$j$::jsonb);`, 'mail_app');
  const idCorreo = Number(valor("SELECT id FROM mail.emails WHERE message_id = 'b337-1';"));
  console.log(`\nConsulta de crear_borrador_nuevo en el workflow 05:\n      ${NUEVO.replace(/\n/g, '\n      ')}`);

  console.log('\n## m365 con destinatarios de otro dominio: se rechaza sin encolar nada');
  const rechazos = [
    ['un destinatario externo', { account: M365, to: ['cliente@otra-empresa.example.test'], subject: 'Hola', body: 'Texto fake' }],
    ['uno interno y otro externo', { account: M365, to: ['colega@example.test', 'cliente@otra-empresa.example.test'], subject: 'Hola', body: 'Texto fake' }],
    ['subdominio de la cuenta', { account: M365, to: ['alguien@sub.example.test'], subject: 'Hola', body: 'Texto fake' }],
    ['cuenta en mayusculas', { account: 'FAKE.M365@example.test', to: ['cliente@otra-empresa.example.test'], subject: 'Hola', body: 'Texto fake' }],
  ];
  for (const [nombre, p] of rechazos) {
    const antes = acciones();
    const r = herramienta(NUEVO, p);
    const res = r.resultado || {};
    ok(typeof res.error === 'string' && /m365/.test(res.error) && /@example\.test/.test(res.error) && res.action_id === undefined,
      `${nombre}: error claro y sin action_id`, JSON.stringify(r));
    ok(res.account === M365 && JSON.stringify(res.to) === JSON.stringify(p.to), `${nombre}: repite la cuenta y los destinatarios`, JSON.stringify(res));
    ok(acciones() === antes, `${nombre}: no se encola ninguna accion en mail.actions`);
  }
  const mensaje = (herramienta(NUEVO, rechazos[0][1]).resultado || {}).error;
  console.log(`      mensaje: ${mensaje}`);
  const antes = acciones();
  const viejo = herramienta(ANTERIOR, rechazos[0][1]);
  ok(!viejo.resultado && /m365/.test(viejo.error || '') && /@example\.test/.test(viejo.error || '') && acciones() === antes,
    'con la 018, la consulta anterior (solo request_draft) tambien rechaza el borrador externo desde m365 y no encola nada', JSON.stringify(viejo));

  console.log('\n## Lo que sigue funcionando');
  const interno = herramienta(NUEVO, { account: M365, to: ['colega@example.test', 'Otro.Colega@EXAMPLE.TEST'], subject: 'Interno', body: 'Texto fake' });
  ok(interno.resultado && Number.isInteger(interno.resultado.action_id) && interno.resultado.status === 'pending',
    'm365 con destinatarios de su dominio (sin distinguir mayusculas): encola el borrador', JSON.stringify(interno));
  ok(interno.resultado && interno.resultado.account === M365 && interno.resultado.to.length === 2 && interno.resultado.subject === 'Interno',
    'el resultado repite cuenta, destinatarios y asunto para confirmarlos', JSON.stringify(interno));
  const personal = herramienta(NUEVO, { account: GMAIL, to: ['cliente@otra-empresa.example.test'], subject: 'Hola', body: 'Texto fake' });
  ok(personal.resultado && Number.isInteger(personal.resultado.action_id), 'cuenta personal con destinatario externo: encola el borrador como antes', JSON.stringify(personal));
  const respuesta = herramienta(RESPUESTA, { reply_to_email_id: idCorreo, body: 'Respuesta fake' });
  ok(respuesta.resultado && Number.isInteger(respuesta.resultado.action_id) && respuesta.resultado.account === M365,
    'crear_borrador_respuesta en m365 a un remitente externo: encola draft_reply', JSON.stringify(respuesta));
  const tipos = valor("SELECT string_agg(action || ':' || account, ' ' ORDER BY id) FROM mail.actions WHERE source = 'mcp';");
  console.log(`      mail.actions: ${tipos}`);
  const invalido = herramienta(NUEVO, { account: M365, to: 'no-es-una-lista', subject: 'x', body: 'Texto fake' });
  ok(invalido.error && /to debe ser una lista/.test(invalido.error), 'to que no es una lista: sigue fallando la validacion de request_draft', JSON.stringify(invalido));
  const sinCuenta = herramienta(NUEVO, { account: 'nadie@example.test', to: ['colega@example.test'], subject: 'x', body: 'Texto fake' });
  ok(sinCuenta.error && /no existe/.test(sinCuenta.error), 'cuenta inexistente: sigue fallando la validacion de request_draft', JSON.stringify(sinCuenta));
}

(async () => {
  try {
    await main();
  } catch (error) {
    fallos++;
    console.log(`FALLO ${error.message}`);
  } finally {
    if (COMPARTIDO) {
      const r = S ? await S.limpiar() : { ok: true, quedan: [] };
      ok(r.ok, 'sin contenedores, red, base ni roles de la prueba en el entorno compartido (el entorno sigue en marcha)', r.quedan.join(', '));
    } else {
      const vols = (docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', NOMBRE]).stdout || '').trim().split(/\s+/).filter(Boolean);
      docker(['rm', '-f', '-v', NOMBRE]);
      const queda = docker(['ps', '-aq', '--filter', `name=^${NOMBRE}$`]).stdout.trim();
      ok(!queda && vols.length === 0, 'contenedor retirado con docker rm -f -v, sin volumenes (datos en tmpfs)', `queda: ${queda}; volumenes: ${vols.join(', ')}`);
    }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
