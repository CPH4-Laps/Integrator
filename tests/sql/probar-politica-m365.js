#!/usr/bin/env node
// Prueba de la política M365 (#333): migración 009, 02, 03 y 04. Stack efímero propio (Postgres 17 con sql/init.sql y
// scripts/migrate.ps1, y n8n 2.42.6) en una red interna sin salida ni puertos publicados, solo con datos fake
// example.test. Al terminar borra sus contenedores (docker rm -f -v) y su red; no toca el stack de docker compose.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia (init.sql, sin
// migraciones) en el Postgres compartido y n8n propio con turno (#611). Con --efimero levanta su stack propio como antes.
// Uso (Windows, Docker Desktop):
//   node tests/sql/probar-politica-m365.js [--efimero] [--salida <archivo.txt>] [--sin-n8n] [--migraciones-extra <carpeta> [--extra-antes]]
// --migraciones-extra añade migraciones de otra rama (p. ej. la 007 y la 008 de los PR en vuelo, que redefinen
// claim_actions) y comprueba que la política sigue: aplicadas después de la 009 (por defecto) o con las demás (--extra-antes).
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');
const REENVIOS = require('../lib/reenvios');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPARTIDO = !efimero();
const IMAGEN = COMPARTIDO ? null : require('./imagen-postgres')();
const RED = `mailhub-prueba-m365-${crypto.randomBytes(3).toString('hex')}`;
const C = { pg: `${RED}-postgres`, n8n: `${RED}-n8n` };
let S = null;
let DB = 'prueba';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-m365-'));
const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');
const EXTRA = argumento('--migraciones-extra');
const EXTRA_ANTES = process.argv.includes('--extra-antes');
const SIN_N8N = process.argv.includes('--sin-n8n');
const MOTIVO = 'bloqueado: política M365 (el correo de cuentas m365 nunca se reenvía)';
const CUERPO = 'CUERPO-FAKE-333 no debe aparecer en las alertas';
const ID = { w02: 'mhNormalizarGua2', w03: 'mhReglasCorreo03', w08: 'mhAdjGuardar0008', w90: 'mhPruebaSinCta90',
  w92: 'mhCargaFake00092', arnes: 'mhPrueba333Arnes', w04: 'mhPrueba04M365xx' };

let fallos = 0;
const lineas = [];
function log(texto = '') {
  const limpio = String(texto).split(TMP).join('<tmp>').split(RAIZ).join('<repo>');
  lineas.push(limpio);
  console.log(limpio);
}
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle !== undefined && detalle !== '' ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const docker = (args, opciones = {}) => {
  const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opciones });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
};

function psql(sql, rol) {
  const r = docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', DB, '-f', '-'],
    { input: (rol ? `SET ROLE ${rol};\n` : '') + sql });
  return { ok: r.status === 0, out: r.out, err: r.err };
}
function valor(sql, rol) {
  const r = psql(sql, rol);
  if (!r.ok) throw new Error(`SQL (${rol || 'superusuario'}): ${r.err}\n${sql}`);
  return r.out;
}
const filas = (sql, rol) => JSON.parse(valor(`SELECT coalesce(json_agg(x), '[]') FROM (${sql}) x;`, rol));
function esperaError(texto, sql, rol, patron) {
  const r = psql(sql, rol);
  ok(!r.ok && patron.test(r.err), texto, r.ok ? `sin error; salida: ${r.out}` : r.err);
}
function migrate(...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
    '-Container', C.pg, '-NoBackup', ...args], { encoding: 'utf8', timeout: 300000 });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

// --- Datos fake ----------------------------------------------------------------------------------------------------
const lit = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
let secuencia = 0;
function correo(provider, account, kind, extra = {}) {
  secuencia++;
  const p = { provider, account, message_id: `m365-${secuencia}`, subject: `Extracto fake ${secuencia}`,
    from_addr: 'alertas@banco.example.test', body_text: CUERPO, received_at: '2026-10-01T10:00:00Z', ...extra };
  if (kind !== undefined) p.account_kind = kind;
  return p;
}
const upsert = (p, rol = 'mail_app') => Number(valor(`SELECT email_id FROM mail.upsert_email(${lit(p)});`, rol));
const reenviar = (emailId) => valor(`SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${emailId},
  'actions', '[{"action":"forward","payload":{"to":["contabilidad@example.test"]},"rule":"prueba-333"}]'::jsonb));`, 'mail_app');
const forwards = (cuenta) => filas(`SELECT id, status, attempts, last_error FROM mail.actions
  WHERE account = '${cuenta}' AND action = 'forward' ORDER BY id`);
const kind = (cuenta, rol = 'mail_reader') => valor(`SELECT string_agg(kind, ',') FROM mail.accounts WHERE address = '${cuenta}';`, rol);
// Alertas por cuenta (cambio de tipo, discrepancias) y alertas por acción (forward cerrado por el trigger o por 04).
const alertas = (cuenta) => filas(`SELECT n.message FROM mail.notifications n JOIN mail.emails e ON e.id = n.email_id
  WHERE n.rule = 'politica_m365' AND e.account = '${cuenta}' AND n.message NOT LIKE 'Reenvío BLOQUEADO%' ORDER BY n.id`);
const alertasAccion = (id) => filas(`SELECT n.message FROM mail.notifications n
  WHERE n.rule = 'politica_m365' AND n.message LIKE 'Reenvío BLOQUEADO%acción ${Number(id)} (%' ORDER BY n.id`);
function tipoCuenta(...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'tipo-cuenta.ps1'),
    '-Container', C.pg, ...args], { encoding: 'utf8', timeout: 300000 });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
// Reclama como 04 y deja lo reclamado otra vez en pending: cada comprobación ve la misma cola.
function reclamar() {
  const ids = filas('SELECT id FROM mail.claim_actions(100)', 'mail_app').map((x) => Number(x.id));
  if (ids.length) valor(`UPDATE mail.actions SET status = 'pending', attempts = 0 WHERE id IN (${ids.join(',')});`);
  return ids;
}
const cancelado = (f) => f.status === 'error' && f.attempts >= 99 && f.last_error === MOTIVO;
// Forward de una cuenta m365 insertado como superusuario con el trigger desactivado (como si fallara esa barrera).
const colar = (cuenta, emailId) => Number(valor(`ALTER TABLE mail.actions DISABLE TRIGGER actions_m365_guard;
  INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
  VALUES ('outlook', '${cuenta}', ${emailId}, 'forward', '{"to":["fuera@example.test"]}', 'manual') RETURNING id;
  ALTER TABLE mail.actions ENABLE TRIGGER actions_m365_guard;`).split('\n').find((l) => /^\d+$/.test(l)));

// --- Arranque y limpieza -------------------------------------------------------------------------------------------
function arrancarPostgres() {
  let r = docker(['network', 'create', '--internal', RED]);
  if (r.status !== 0) throw new Error(`docker network create: ${r.err}`);
  r = docker(['run', '-d', '--name', C.pg, '--network', RED, '--network-alias', 'postgres',
    '-e', 'POSTGRES_USER=prueba', '-e', 'POSTGRES_PASSWORD=prueba-no-secreta', '-e', 'POSTGRES_DB=prueba',
    '-e', 'MAIL_APP_PASSWORD=prueba-no-secreta-app', '-e', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
    '-v', `${path.join(RAIZ, 'sql', 'init.sql')}:/docker-entrypoint-initdb.d/10-init.sql:ro`, IMAGEN]);
  if (r.status !== 0) throw new Error(`docker run postgres: ${r.err}`);
  const limite = Date.now() + 120000;
  while (Date.now() < limite) {
    const logs = docker(['logs', C.pg]);
    if (/PostgreSQL init process complete/.test(`${logs.out}${logs.err}`) && psql('SELECT 1;').out === '1') return;
    dormir(1000);
  }
  throw new Error('Postgres efímero no arrancó en 120 s');
}

function arrancarN8n() {
  const r = docker(['run', '-d', '--name', C.n8n, '--network', RED,
    '-e', 'DB_TYPE=postgresdb', '-e', 'DB_POSTGRESDB_HOST=postgres', '-e', 'DB_POSTGRESDB_PORT=5432',
    '-e', 'DB_POSTGRESDB_DATABASE=prueba', '-e', 'DB_POSTGRESDB_USER=prueba', '-e', 'DB_POSTGRESDB_PASSWORD=prueba-no-secreta',
    '-e', `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, '-e', 'N8N_DIAGNOSTICS_ENABLED=false', '-e', 'N8N_VERSION_NOTIFICATIONS_ENABLED=false',
    '-e', 'N8N_PERSONALIZATION_ENABLED=false', '-e', 'GENERIC_TIMEZONE=America/Bogota', '-e', 'TZ=America/Bogota',
    'docker.n8n.io/n8nio/n8n:2.42.6']);
  if (r.status !== 0) throw new Error(`docker run n8n: ${r.err}`);
  const limite = Date.now() + 420000;
  while (Date.now() < limite) {
    const logs = docker(['logs', C.n8n]);
    if (/n8n ready on|Editor is now accessible/.test(`${logs.out}${logs.err}`)) return;
    if (docker(['inspect', '-f', '{{.State.Running}}', C.n8n]).out !== 'true') throw new Error(`n8n se detuvo: ${logs.err.slice(-800)}`);
    dormir(3000);
  }
  throw new Error('n8n efímero no arrancó en 420 s');
}

const retirados = [];
async function limpiar() {
  if (COMPARTIDO) {
    log('\n## Limpieza');
    const r = S ? await S.limpiar() : { ok: true, quedan: [] };
    ok(r.ok, 'sin contenedores, redes, base ni roles de la prueba en el entorno compartido (el entorno sigue en marcha)', r.quedan.join(', '));
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }
  log('\n## Limpieza (docker rm -f -v y docker network rm)');
  for (const nombre of [C.n8n, C.pg]) {
    if (docker(['inspect', nombre]).status !== 0) continue;
    const vols = docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', nombre]).out.split(/\s+/).filter(Boolean);
    docker(['rm', '-f', '-v', nombre]);
    retirados.push(...vols);
  }
  docker(['network', 'rm', RED]);
  const quedan = [
    ...docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${RED}`]).out.split('\n'),
    ...retirados.filter((v) => docker(['volume', 'inspect', v]).status === 0),
    ...docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${RED}`]).out.split('\n'),
  ].filter(Boolean);
  ok(quedan.length === 0, `sin contenedores, volúmenes anónimos ni red de la prueba (${retirados.length} volúmenes anónimos borrados)`, quedan.join(', '));
  fs.rmSync(TMP, { recursive: true, force: true });
}

// --- n8n -------------------------------------------------------------------------------------------------------------
function n8n(args) { return docker(['exec', C.n8n, 'n8n', ...args], { timeout: 900000 }); }
function importar(nombre, w) {
  const archivo = path.join(TMP, nombre);
  fs.writeFileSync(archivo, JSON.stringify(w));
  docker(['cp', archivo, `${C.n8n}:/tmp/${nombre}`]);
  const r = n8n(['import:workflow', `--input=/tmp/${nombre}`]);
  docker(['exec', C.n8n, 'rm', '-f', `/tmp/${nombre}`]);
  if (r.status !== 0) throw new Error(`import ${nombre}: ${r.err}`);
}
function ejecutar(id) {
  const r = docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { timeout: 900000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (r.status === 0 && datos ? null : `${r.out}\n${r.err}`.trim().slice(-1500));
  const runData = datos?.data?.resultData?.runData ?? {};
  const salida = (nodo) => (runData[nodo]?.[0]?.data?.main ?? []).flat().map((x) => x.json);
  return { error, runData, salida };
}
const repo = (archivo) => JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8'));

// 90 con otros correos y sin el paso que desactiva las cuentas demo.
function arnes(correos) {
  const w = repo('90-prueba-sin-cuentas.json');
  w.id = ID.arnes;
  w.name = 'zz Prueba politica M365 (#333)';
  w.nodes = w.nodes.filter((n) => n.name !== 'Desactivar cuentas demo');
  w.nodes.find((n) => n.name === 'Correos de ejemplo').parameters.jsCode = `return ${JSON.stringify(correos)}.map((json) => ({ json }));`;
  delete w.connections['Normalizar y guardar'];
  return w;
}
const ahora = Date.now();
const gmail = (cuenta, k, n) => ({ _account: cuenta, _provider: 'gmail', ...(k === undefined ? {} : { _account_kind: k }),
  id: `m365-gmail-${n}`, threadId: `m365-hilo-${n}`, labelIds: ['INBOX', 'UNREAD'], subject: `Extracto de octubre ${n}`,
  from: 'Banco <alertas@banco.example.test>', to: cuenta, date: new Date(ahora - n * 60000).toISOString(), text: CUERPO,
  messageId: `<m365-${n}@banco.example.test>` });
const outlook = (cuenta, k, n) => ({ _account: cuenta, _provider: 'outlook', ...(k === undefined ? {} : { _account_kind: k }),
  id: `AAMk-m365-${n}`, internetMessageId: `<m365-${n}@banco.example.test>`, conversationId: `m365-conv-${n}`,
  subject: `Extracto de octubre ${n}`, bodyPreview: 'Extracto fake', body: { contentType: 'text', content: CUERPO },
  from: { emailAddress: { name: 'Banco', address: 'alertas@banco.example.test' } },
  toRecipients: [{ emailAddress: { name: 'Fake', address: cuenta } }], receivedDateTime: new Date(ahora - n * 60000).toISOString(),
  isRead: false, hasAttachments: false, categories: [] });

// 04 sin el disparador programado y con la salida de la cuenta M365 apuntando a una cuenta fake. simulado: id de una
// acción que se entrega a "Construir petición" sin pasar por claim_actions (como si fallaran las barreras de la base).
function w04(simulado) {
  const w = repo('04-ejecutor-acciones.json');
  w.id = ID.w04;
  w.name = 'zz Prueba 04 politica M365 (#333)';
  w.nodes = w.nodes.filter((n) => !['n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.stickyNote'].includes(n.type));
  delete w.connections['Cada minuto'];
  const sw = w.nodes.find((n) => n.name === 'Por cuenta');
  sw.parameters.rules.values.find((v) => v.outputKey === 'tu@empresa.com').conditions.conditions[0].rightValue = CTA.m365;
  if (simulado) {
    const q = w.nodes.find((n) => n.name === 'Reservar acciones').parameters;
    const nueva = q.query.replace('mail.claim_actions(20) c', `(SELECT a.id, a.provider, a.account, a.action, a.payload,
      jsonb_build_object('id', e.id, 'message_id', e.message_id, 'subject', e.subject, 'from_addr', e.from_addr,
        'body_text', e.body_text, 'received_at', e.received_at) AS email
      FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id WHERE a.id = ${simulado}) c`);
    if (nueva === q.query) throw new Error('04: no se encontró mail.claim_actions(20) c en Reservar acciones');
    q.query = nueva;
  }
  return w;
}
const CTA = { gmail: 'fake.gmail333@example.test', outlook: 'fake.outlook333@example.test', m365: 'fake.m365333@example.test',
  cambio: 'fake.cambio333@example.test' };

// --- Pasos -----------------------------------------------------------------------------------------------------------
const E = {};
const pasos = {
  async arrancar() {
    if (COMPARTIDO) {
      log('# Prueba de la politica M365 (#333): entorno compartido mailhub-pruebas');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'politica-m365', n8n: !SIN_N8N, agente: 'probar-politica-m365', log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C);
      ok(true, `base ${DB} con sql/init.sql y sin migraciones en el Postgres compartido${SIN_N8N ? '' : ', y n8n propio'} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
      return;
    }
    log(`# Prueba de la politica M365 (#333): red interna ${RED}`);
    arrancarPostgres();
    ok(true, `Postgres efimero ${IMAGEN} con sql/init.sql, en red interna y sin puertos publicados`);
  },

  semilla() {
    log('\n## Antes de la 009 (como hoy en develop)');
    E.gmail = upsert(correo('gmail', 'fake.gmail@example.test', 'personal'));
    E.fGmail = (reenviar(E.gmail), forwards('fake.gmail@example.test')[0].id);
    E.outlook = upsert(correo('outlook', 'fake.outlook@example.test', 'personal'));
    reenviar(E.outlook);
    // El fallo de #333: la cuenta M365 entró como personal (01 sin _account_kind) y ya tiene reenvíos en cola.
    E.m365 = upsert(correo('outlook', 'fake.m365@example.test', undefined));
    reenviar(E.m365);
    reenviar(E.m365);
    valor(`UPDATE mail.actions SET status = 'error', attempts = 1, last_error = 'HTTP 503 fake'
            WHERE id = (SELECT max(id) FROM mail.actions WHERE account = 'fake.m365@example.test');`);
    ok(kind('fake.m365@example.test') === 'personal', 'sin account_kind, upsert_email de init.sql guarda la cuenta como personal (el fallo)');
    // Un forward de una cuenta m365 encolado a mano antes de la migración (CP-56-07).
    E.antigua = upsert(correo('outlook', 'fake.m365.antigua@example.test', 'm365'));
    valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
           VALUES ('outlook', 'fake.m365.antigua@example.test', ${E.antigua}, 'forward', '{"to":["fuera@example.test"]}', 'manual');`, 'mail_app');
    ok(forwards('fake.m365.antigua@example.test').length === 1, 'antes de la 009, mail_app puede encolar un forward de una cuenta m365');
  },

  migrar() {
    log('\n## Migraciones con scripts/migrate.ps1');
    // La 023 (D35) cierra los forward en cola si los reenvíos están desactivados. Esta prueba es de la 009: los activa
    // antes de aplicar la 023, para que los forward de la semilla lleguen vivos a las comprobaciones de la política.
    const copiar = (dir, filtro) => {
      fs.mkdirSync(dir);
      for (const d of [path.join(RAIZ, 'sql', 'migrations'), ...(EXTRA && EXTRA_ANTES ? [EXTRA] : [])]) {
        for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.sql') && filtro(x))) fs.copyFileSync(path.join(d, f), path.join(dir, f));
      }
      return dir;
    };
    const sin023 = copiar(path.join(TMP, 'migraciones-sin-023'), (f) => !f.startsWith('023-'));
    const todas = copiar(path.join(TMP, 'migraciones-todas'), () => true);
    if (EXTRA && EXTRA_ANTES) log(`Con las migraciones extra antes de la 009: ${fs.readdirSync(todas).join(', ')}`);
    let r = migrate('-MigrationsDir', sin023);
    ok(r.status === 0 && /Aplicada 009-politica-m365/.test(r.out), 'aplica las pendientes, la 009 incluida', r.out);
    log(r.out.split(/\r?\n/).filter((l) => /^Aplicada|^Migraciones/.test(l)).map((l) => `      > ${l}`).join('\n'));
    valor(REENVIOS.ACTIVAR);
    r = migrate('-MigrationsDir', todas);
    ok(r.status === 0 && /Aplicada 023-reenvios-desactivados/.test(r.out) && forwards('fake.gmail@example.test')[0]?.status === 'pending',
      'con los reenvíos activados (D35), la 023 no cierra los forward de la semilla', r.out);
  },

  existentes() {
    log('\n## Forward de una cuenta m365 que ya estaba en la cola (criterio 5)');
    const [f] = forwards('fake.m365.antigua@example.test');
    ok(cancelado(f), 'la 009 lo deja en error, attempts 99 y motivo de politica M365', JSON.stringify(f));
    const a = alertas('fake.m365.antigua@example.test');
    ok(a.length === 1 && /migración 009/.test(a[0].message) && !a[0].message.includes(CUERPO) && alertasAccion(f.id).length === 0,
      'una alerta politica_m365 para la cuenta (sin el cuerpo) y ninguna por accion repetida', JSON.stringify(a));
    const ids = reclamar();
    ok(!ids.includes(Number(f.id)) && cancelado(forwards('fake.m365.antigua@example.test')[0]), 'claim_actions no lo reclama y sigue en error con el motivo M365');
    ok(ids.includes(Number(E.fGmail)), 'el forward de la cuenta personal de Gmail sí se reclama (sin regresión)');
  },

  ingesta() {
    log('\n## Tipo de cuenta validado en cada ingesta (criterios 2 y 3)');
    const antes = forwards('fake.m365@example.test');
    ok(antes.length === 2 && antes[0].status === 'pending' && antes[1].status === 'error' && antes[1].attempts === 1,
      'fake.m365@example.test guardada como personal con un forward pending y otro en error reintentable', JSON.stringify(antes));
    upsert(correo('outlook', 'fake.m365@example.test', 'm365'));
    ok(kind('fake.m365@example.test') === 'm365', 'entra un correo con account_kind m365: kind pasa a m365 (leido con mail_reader)');
    const despues = forwards('fake.m365@example.test');
    ok(despues.length === 2 && despues.every(cancelado), 'sus dos forward quedan cancelados (error, attempts 99, motivo M365)', JSON.stringify(despues));
    const a = alertas('fake.m365@example.test');
    ok(a.length === 1 && /pasó de personal a m365/.test(a[0].message) && /2 reenvío/.test(a[0].message) && !a[0].message.includes(CUERPO),
      'una sola alerta politica_m365 para la cuenta, sin cuerpo ni adjuntos', JSON.stringify(a));
    const ids = reclamar();
    ok(!despues.some((f) => ids.includes(Number(f.id))), 'claim_actions ya no los reclama');
    upsert(correo('outlook', 'fake.m365@example.test', 'm365'));
    ok(alertas('fake.m365@example.test').length === 1, 'otra ingesta con m365 no repite la alerta');
  },

  repeticion() {
    log('\n## Idempotencia y permisos');
    const antes = valor('SELECT count(*) FROM mail.notifications;');
    const archivo = '/tmp/009-otra-vez.sql';
    docker(['cp', path.join(RAIZ, 'sql', 'migrations', '009-politica-m365.sql'), `${C.pg}:${archivo}`]);
    const r = docker(['exec', C.pg, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', DB, '-1', '-f', archivo]);
    docker(['exec', C.pg, 'rm', '-f', archivo]);
    ok(r.status === 0 && valor('SELECT count(*) FROM mail.notifications;') === antes, 'la 009 se puede ejecutar otra vez sin errores ni alertas nuevas', r.err);
    const m = migrate();
    ok(m.status === 0 && /ninguna pendiente/.test(m.out), 'migrate.ps1 no la reaplica', m.out);
    ok(valor(`SELECT bool_or(has_function_privilege('public', f, 'EXECUTE')) FROM unnest(ARRAY['mail.m365_forward_reason()',
      'mail.actions_m365_guard()', 'mail.actions_m365_close()', 'mail.cancel_m365_forwards(text,text,text)', 'mail.alert_m365_forward(bigint,text,text,bigint)',
      'mail.accounts_kind_guard()', 'mail.accounts_kind_changed()']) f;`) === 'f',
    'PUBLIC no ejecuta ninguna funcion nueva');
    esperaError('mail_reader no puede cancelar reenvios', "SELECT mail.cancel_m365_forwards('gmail', 'fake.gmail@example.test', 'x');", 'mail_reader', /permission denied/);
    ok(valor("SELECT column_default IS NULL FROM information_schema.columns WHERE table_schema = 'mail' AND table_name = 'accounts' AND column_name = 'kind';") === 't',
      'mail.accounts.kind ya no tiene valor por defecto');
    esperaError('un INSERT en mail.accounts sin kind falla (no queda como personal)',
      "INSERT INTO mail.accounts (provider, address) VALUES ('gmail', 'fake.sinkind@example.test');", 'mail_app', /null value in column "kind"/);
  },

  baseRechaza() {
    log('\n## La base no admite un forward de una cuenta m365 (criterio 4)');
    const n = forwards('fake.m365@example.test').length;
    esperaError('INSERT directo con mail_app: error que nombra la politica M365', `INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
      VALUES ('outlook', 'fake.m365@example.test', ${E.m365}, 'forward', '{"to":["fuera@example.test"]}', 'manual');`, 'mail_app', /Política M365/);
    esperaError('apply_rule_result (como 03) con un forward: mismo error', `SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${E.m365},
      'actions', '[{"action":"forward","payload":{"to":["fuera@example.test"]},"rule":"x"}]'::jsonb));`, 'mail_app', /Política M365/);
    ok(forwards('fake.m365@example.test').length === n, 'y no queda ninguna fila nueva');
    const id = forwards('fake.m365@example.test')[0].id;
    valor(`UPDATE mail.actions SET status = 'pending', attempts = 0, last_error = NULL WHERE id = ${id};`, 'mail_app');
    ok(cancelado(forwards('fake.m365@example.test')[0]), 'volver a poner en pending un forward cancelado no sirve: sigue en error con el motivo M365');
    const mark = valor(`INSERT INTO mail.actions (provider, account, email_id, action, source) VALUES ('outlook', 'fake.m365@example.test', ${E.m365}, 'mark_read', 'manual') RETURNING id;`, 'mail_app');
    valor(`UPDATE mail.actions SET action = 'forward', payload = '{"to":["fuera@example.test"]}' WHERE id = ${mark};`, 'mail_app');
    const f = filas(`SELECT status, attempts, last_error FROM mail.actions WHERE id = ${mark}`)[0];
    ok(cancelado(f), 'convertir un mark_read de m365 en forward: queda en error con el motivo M365', JSON.stringify(f));
    esperaError('un forward de la cuenta personal sobre un correo de la cuenta m365: rechazado', `INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
      VALUES ('gmail', 'fake.gmail@example.test', ${E.m365}, 'forward', '{"to":["fuera@example.test"]}', 'manual');`, 'mail_app', /Política M365/);

    // Sin el trigger (superusuario), como si fallara la barrera: claim_actions tampoco lo entrega.
    E.simulado = colar('fake.m365@example.test', E.m365);
    const ids = reclamar();
    const s = filas(`SELECT status, attempts, last_error FROM mail.actions WHERE id = ${E.simulado}`)[0];
    ok(!ids.includes(E.simulado) && cancelado(s), 'un forward m365 colado con el trigger desactivado: claim_actions no lo entrega y queda en error, sin reintentos y con el motivo M365', JSON.stringify(s));
    E.convertido = Number(mark);
  },

  alertaPorAccion() {
    log('\n## Una sola alerta por accion bloqueada');
    reclamar();
    reclamar();
    const a = alertasAccion(E.simulado);
    ok(a.length === 1 && /acción \d+ \(forward de fake\.m365@example\.test, outlook\)/.test(a[0].message) && !a[0].message.includes(CUERPO),
      'el forward colado: una alerta con el numero de la accion y sin cuerpo, aunque claim_actions vuelva a pasar', JSON.stringify(a));
    ok(alertasAccion(E.convertido).length === 1, 'el mark_read convertido en forward: una alerta');
    const id = forwards('fake.m365@example.test')[0].id;
    ok(alertasAccion(id).length === 0, 'un forward que la cancelacion por cuenta ya cerro no genera alerta por accion (ya tiene la de la cuenta)');

    // 04 lo cierra con su propia comprobacion aunque la base no vea la cuenta como m365 (cuenta sin tipo personal en 04).
    reenviar(E.outlook);
    const f = forwards('fake.outlook@example.test').pop();
    for (let i = 0; i < 2; i++) {
      valor(`SELECT mail.finish_action(${lit({ id: Number(f.id), ok: false, error: MOTIVO })});`, 'mail_app');
    }
    const g = forwards('fake.outlook@example.test').pop();
    ok(cancelado(g) && alertasAccion(f.id).length === 1, '04 lo cierra con el motivo M365 (dos veces): attempts 99, sin reintentos y una alerta',
      `${JSON.stringify(g)} ${JSON.stringify(alertasAccion(f.id))}`);
  },

  viaDocumentada() {
    log('\n## Cambio de tipo por la via documentada y rebajas');
    const e = upsert(correo('outlook', 'fake.cambio@example.test', 'personal'));
    reenviar(e);
    valor("UPDATE mail.accounts SET kind = 'm365' WHERE address = 'fake.cambio@example.test';");
    ok(cancelado(forwards('fake.cambio@example.test')[0]) && alertas('fake.cambio@example.test').length === 1,
      "UPDATE kind = 'm365' (superusuario): cancela su forward y deja una alerta", JSON.stringify(alertas('fake.cambio@example.test')));
    esperaError("mail_app no puede rebajar una cuenta m365 a personal", "UPDATE mail.accounts SET kind = 'personal' WHERE address = 'fake.m365@example.test';",
      'mail_app', /solo el superusuario/);
    upsert(correo('outlook', 'fake.m365@example.test', 'personal'));
    upsert(correo('outlook', 'fake.m365@example.test', 'personal'));
    const a = alertas('fake.m365@example.test');
    ok(kind('fake.m365@example.test') === 'm365' && a.length === 2 && /la marca personal pero está guardada como m365/.test(a[1].message),
      'una ingesta con personal no la rebaja (fail-closed) y alerta una vez de la discrepancia', JSON.stringify(a));
    valor("UPDATE mail.accounts SET kind = 'personal' WHERE address = 'fake.cambio@example.test';");
    ok(kind('fake.cambio@example.test') === 'personal', 'el superusuario sí puede rebajarla');
  },

  script() {
    log('\n## scripts/tipo-cuenta.ps1');
    let r = tipoCuenta();
    ok(r.status === 0 && /outlook\s+fake\.m365@example\.test\s+m365/.test(r.out) && /gmail\s+fake\.gmail@example\.test\s+personal/.test(r.out),
      'sin parametros lista las cuentas y su tipo', r.out);
    r = tipoCuenta('-Cuenta', 'fake.m365@example.test', '-Tipo', 'personal');
    ok(r.status !== 0 && /-Confirmar/.test(r.out) && kind('fake.m365@example.test') === 'm365', 'rebajar sin -Confirmar: falla y no cambia nada', r.out);
    const n = alertas('fake.cambio@example.test').length;
    r = tipoCuenta('-Cuenta', 'Fake.Cambio@example.test', '-Tipo', 'm365');
    ok(r.status === 0 && kind('fake.cambio@example.test') === 'm365' && alertas('fake.cambio@example.test').length === n + 1,
      '-Tipo m365 la sube (direccion sin distinguir mayusculas) con la alerta de la cuenta', r.out);
    r = tipoCuenta('-Cuenta', 'fake.cambio@example.test', '-Tipo', 'personal', '-Confirmar');
    ok(r.status === 0 && kind('fake.cambio@example.test') === 'personal' && cancelado(forwards('fake.cambio@example.test')[0]),
      '-Tipo personal -Confirmar la rebaja como superusuario y el forward cancelado sigue cancelado', r.out);
    r = tipoCuenta('-Cuenta', "x'; DROP TABLE mail.accounts; --@example.test", '-Tipo', 'm365');
    ok(r.status !== 0 && /no valida/.test(r.out) && valor("SELECT to_regclass('mail.accounts') IS NOT NULL;") === 't', 'rechaza una direccion no valida', r.out);
    r = tipoCuenta('-Cuenta', 'fake.noexiste@example.test', '-Tipo', 'm365');
    ok(r.status !== 0 && /No existe la cuenta/.test(r.out), 'una cuenta que no existe: falla', r.out);
  },

  sinTipo() {
    log('\n## account_kind ausente o desconocido en upsert_email');
    upsert(correo('gmail', 'fake.sintipo@example.test', undefined));
    upsert(correo('gmail', 'fake.sintipo@example.test', undefined));
    const a = alertas('fake.sintipo@example.test');
    ok(kind('fake.sintipo@example.test') === 'm365' && a.length === 1 && /sin account_kind/.test(a[0].message),
      'cuenta nueva sin account_kind: se guarda como m365 (no reenvia) con una alerta', JSON.stringify(a));
    upsert(correo('gmail', 'fake.gmail@example.test', undefined));
    ok(kind('fake.gmail@example.test') === 'personal' && alertas('fake.gmail@example.test').length === 1,
      'cuenta existente sin account_kind: conserva su tipo y alerta');
    const n = valor("SELECT count(*) FROM mail.emails WHERE account = 'fake.gmail@example.test';");
    esperaError("account_kind 'empresa': error que pide personal o m365", `SELECT * FROM mail.upsert_email(${lit(correo('gmail', 'fake.gmail@example.test', 'empresa'))});`,
      'mail_app', /account_kind no válido/);
    ok(valor("SELECT count(*) FROM mail.emails WHERE account = 'fake.gmail@example.test';") === n, 'y no guarda el correo');
  },

  extra() {
    if (!EXTRA || EXTRA_ANTES) return;
    log('\n## Migraciones extra aplicadas despues de la 009 (redefinen claim_actions)');
    const dir = path.join(TMP, 'migraciones');
    fs.mkdirSync(dir);
    for (const d of [path.join(RAIZ, 'sql', 'migrations'), EXTRA]) {
      for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.sql'))) fs.copyFileSync(path.join(d, f), path.join(dir, f));
    }
    const r = migrate('-MigrationsDir', dir);
    ok(r.status === 0 && /Aplicada/.test(r.out), `aplica ${fs.readdirSync(EXTRA).join(', ')} despues de la 009`, r.out);
    log(r.out.split(/\r?\n/).filter((l) => /^Aplicada/.test(l)).map((l) => `      > ${l}`).join('\n'));
    esperaError('sigue sin admitir un forward m365', `INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
      VALUES ('outlook', 'fake.m365@example.test', ${E.m365}, 'forward', '{"to":["fuera@example.test"]}', 'manual');`, 'mail_app', /Política M365/);
    const colado = colar('fake.m365@example.test', E.m365);
    const ids = reclamar();
    ok(!ids.includes(colado) && cancelado(forwards('fake.m365@example.test').find((x) => Number(x.id) === colado)) && alertasAccion(colado).length === 1
      && ids.includes(Number(E.fGmail)), 'la nueva claim_actions no entrega un forward m365 colado (queda en error con una alerta) y si el de Gmail personal');
  },

  arrancarN8n() {
    if (SIN_N8N) return;
    log(`\n## n8n ${COMPARTIDO ? 'de la prueba' : 'efimero'}: credencial de mail_app y workflows del repo`);
    if (!COMPARTIDO) arrancarN8n();
    docker(['exec', '-u', 'root', C.n8n, 'sh', '-c', 'mkdir -p /home/node/.n8n-files && chown node:node /home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    docker(['cp', creds, `${C.n8n}:/tmp/creds-333.json`]);
    let r = n8n(['import:credentials', '--input=/tmp/creds-333.json']);
    docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-333.json']);
    if (r.status !== 0) throw new Error(`import:credentials: ${r.err}`);
    for (const archivo of ['02-normalizar-y-guardar.json', '03-reglas.json', '08-guardar-adjuntos.json', '90-prueba-sin-cuentas.json', '92-cargar-correos-fake.json']) {
      importar(archivo, archivo === '03-reglas.json' ? REENVIOS.reglasConReenvio(repo(archivo)) : repo(archivo));
    }
    const errores = [];
    for (const id of [ID.w02, ID.w03, ID.w08]) {
      r = n8n(['publish:workflow', `--id=${id}`]);
      if (r.status !== 0) errores.push(`${id}: ${r.err}`);
    }
    ok(errores.length === 0, '02, 08, 90 y 92 importados del repo y 03 con reenvio-ejemplo reenviando (D35, reenvíos activados); 02, 03 y 08 publicados',
      errores.join('\n'));
  },

  n8nIngesta() {
    if (SIN_N8N) return;
    log('\n## 02 y 03 en n8n: cuentas personales, m365 y cambio de tipo');
    importar('arnes.json', arnes([gmail(CTA.gmail, 'personal', 1), outlook(CTA.outlook, 'personal', 2), outlook(CTA.m365, 'm365', 3),
      outlook(CTA.cambio, 'personal', 4)]));
    let r = ejecutar(ID.arnes);
    ok(!r.error, 'ejecucion sin errores', r.error);
    const f = (c) => forwards(c).filter((x) => x.status === 'pending').length;
    ok(f(CTA.gmail) === 1 && f(CTA.outlook) === 1 && f(CTA.cambio) === 1, 'reenvio-ejemplo: Gmail y Outlook personal encolan su forward');
    ok(forwards(CTA.m365).length === 0, 'la cuenta m365 no encola ningun forward');

    importar('arnes.json', arnes([outlook(CTA.cambio, 'm365', 5)]));
    r = ejecutar(ID.arnes);
    const a = alertas(CTA.cambio);
    ok(!r.error && kind(CTA.cambio) === 'm365' && forwards(CTA.cambio).length === 1 && forwards(CTA.cambio).every(cancelado) && a.length === 1,
      '01 corrige _account_kind a m365: en la siguiente ingesta kind pasa a m365, su forward se cancela, hay una alerta y el correo nuevo no se reenvia',
      `${r.error || ''} kind=${kind(CTA.cambio)} forwards=${JSON.stringify(forwards(CTA.cambio))} alertas=${JSON.stringify(a)}`);

    for (const [texto, k] of [['sin _account_kind', undefined], ["con _account_kind = 'empresa'", 'empresa']]) {
      importar('arnes.json', arnes([gmail(CTA.gmail, k, 6)]));
      r = ejecutar(ID.arnes);
      const n = valor(`SELECT count(*) FROM mail.emails WHERE message_id = 'm365-gmail-6';`);
      ok(/Falta _account_kind \(personal o m365\)/.test(r.error || '') && n === '0', `02 ${texto}: falla pidiendo _account_kind y no guarda nada`, `${r.error} filas=${n}`);
    }
  },

  n8n04() {
    if (SIN_N8N) return;
    log('\n## 04: un forward m365 que se salta la base (criterio 6)');
    E.colado = colar(CTA.m365, Number(valor(`SELECT max(id) FROM mail.emails WHERE account = '${CTA.m365}';`)));
    importar('04.json', w04(E.colado));
    let r = ejecutar(ID.w04);
    const p = r.salida('Construir petición');
    ok(p.length === 1 && p[0].error === MOTIVO && !p[0].request, 'Construir petición no construye la peticion: error con el motivo M365', JSON.stringify(p));
    const http = Object.keys(r.runData).filter((n) => n.startsWith('HTTP:'));
    ok(Object.keys(r.runData).length > 0 && http.length === 0, `ningun nodo HTTP se ejecuta (nodos: ${Object.keys(r.runData).join(', ')})`, r.error);
    const f = filas(`SELECT status, attempts, last_error FROM mail.actions WHERE id = ${E.colado}`)[0];
    ok(cancelado(f), 'la accion termina en error, sin reintentos (attempts 99) y con el motivo M365', JSON.stringify(f));
    r = ejecutar(ID.w04);
    ok(alertasAccion(E.colado).length === 1, 'una sola alerta politica_m365 para la accion, aunque 04 vuelva a pasar', JSON.stringify(alertasAccion(E.colado)));

    log('\n## 04 con la cola real: Gmail y Outlook personal siguen reenviando');
    importar('04.json', w04(null));
    r = ejecutar(ID.w04);
    const reqs = r.salida('Construir petición').filter((x) => x.action === 'forward');
    const por = (c) => reqs.find((x) => x.account === c);
    ok(por(CTA.gmail)?.request?.url?.endsWith('/messages/send') && por(CTA.outlook)?.request?.url?.endsWith('/forward'),
      'Construir petición prepara el reenvio de Gmail (messages/send) y de Outlook (/forward) personales', JSON.stringify(reqs.map((x) => ({ account: x.account, error: x.error, url: x.request?.url }))));
    ok(!reqs.some((x) => [CTA.m365, CTA.cambio].includes(x.account)) && !Object.keys(r.runData).some((n) => n.startsWith('HTTP:')),
      'ningun forward de cuentas m365 llega a 04 y no se ejecuta ningun nodo HTTP (las cuentas fake no tienen nodo: terminan en "sin nodo HTTP")');
    const s = filas(`SELECT status, attempts, last_error FROM mail.actions WHERE id = ${E.simulado}`)[0];
    ok(cancelado(s) && alertasAccion(E.simulado).length === 1, 'el forward colado de la parte SQL sigue en error y con una sola alerta',
      `${JSON.stringify(s)} ${JSON.stringify(alertasAccion(E.simulado))}`);
  },

  n8n90y92() {
    if (SIN_N8N) return;
    log('\n## 90 Prueba sin cuentas');
    let r = ejecutar(ID.w90);
    const demo = filas(`SELECT c.address, c.kind, count(a.id) FILTER (WHERE a.action = 'forward')::int AS forward
      FROM mail.accounts c LEFT JOIN mail.actions a ON a.provider = c.provider AND a.account = c.address
      WHERE c.address LIKE 'demo.%@example.test' GROUP BY c.address, c.kind ORDER BY c.address`);
    const d = Object.fromEntries(demo.map((x) => [x.address, x]));
    ok(!r.error && d['demo.gmail@example.test']?.forward === 1 && d['demo.m365@example.test']?.kind === 'm365' && d['demo.m365@example.test']?.forward === 0,
      '90 en verde: demo.gmail (personal) reenvia el extracto del banco y demo.m365 no', `${r.error || ''} ${JSON.stringify(demo)}`);

    log('\n## 92 Cargar correos fake (escenario M365-FWD-01 y manifiesto)');
    const fwdM365 = `SELECT count(*)::int AS total,
        count(*) FILTER (WHERE a.status <> 'error' OR a.attempts < 99 OR a.last_error IS DISTINCT FROM mail.m365_forward_reason())::int AS vivos
      FROM mail.actions a JOIN mail.accounts c ON c.provider = a.provider AND c.address = a.account
      WHERE c.kind = 'm365' AND a.action = 'forward'`;
    const antes = filas(fwdM365)[0];
    r = ejecutar(ID.w92);
    const comprobar = r.salida('Comprobar')[0] ?? {};
    const despues = filas(fwdM365)[0];
    ok(!r.error && Number(comprobar.forward_m365) === antes.total && despues.vivos === 0 && Number(comprobar.acciones_done) === 0,
      `92 en verde: no encola ningun forward m365 (los ${antes.total} de los pasos anteriores siguen bloqueados): ${JSON.stringify(comprobar)}`,
      `${r.error || ''} antes ${JSON.stringify(antes)} despues ${JSON.stringify(despues)}`);
    const manifiesto = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'manifiesto.json'), 'utf8'));
    const bd = filas(`SELECT e.account, e.message_id, e.tags,
        (SELECT coalesce(json_agg(json_build_object('action', a.action, 'payload', a.payload) ORDER BY a.id), '[]') FROM mail.actions a WHERE a.email_id = e.id) AS acciones
      FROM mail.emails e WHERE e.account IN ('fake.gmail@example.test', 'fake.outlook@example.test', 'fake.m365@example.test') AND e.message_id NOT LIKE 'm365-%'`);
    const malos = [];
    for (const esc of manifiesto.escenarios.filter((x) => x.esperado.filas > 0)) {
      const c = bd.find((x) => x.account === esc.cuenta && x.message_id === esc.message_id);
      const esperado = JSON.stringify(esc.esperado.acciones.map((a) => ({ action: a.action, payload: a.payload || {} })));
      if (!c || JSON.stringify(c.acciones.map((a) => ({ action: a.action, payload: a.payload || {} }))) !== esperado
        || JSON.stringify([...c.tags].sort()) !== JSON.stringify([...esc.esperado.tags].sort())) malos.push(esc.id);
    }
    ok(malos.length === 0, `acciones y etiquetas de los ${manifiesto.escenarios.filter((x) => x.esperado.filas > 0).length} escenarios con filas como en el manifiesto`, malos.join(', '));
    const fwd = manifiesto.escenarios.find((x) => x.id === 'M365-FWD-01');
    const c = bd.find((x) => x.message_id === fwd.message_id);
    ok(c && c.tags.includes('reenviado') && !c.acciones.some((a) => a.action === 'forward'), 'M365-FWD-01: regla reenvio-ejemplo aplicada (etiqueta reenviado) sin forward');
  },
};

async function main() {
  const t = Date.now();
  try {
    for (const [nombre, paso] of Object.entries(pasos)) {
      try { await paso(); } catch (error) {
        ok(false, `paso ${nombre}`, error.stack || error);
        if (['arrancar', 'semilla', 'migrar', 'arrancarN8n'].includes(nombre)) break;
      }
    }
  } finally {
    await limpiar();
  }
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos === 0 ? 0 : 1);
}

if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status !== 0) {
  console.error('Docker no responde');
  process.exit(1);
}
main();
