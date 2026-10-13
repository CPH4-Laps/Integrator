#!/usr/bin/env node
// Prueba sql/migrations/002-extracciones.sql (HU #73) en un Postgres efímero (docker run --rm, sin red) con
// sql/init.sql y datos fake example.test: mail.extractions, mail.v_montos, mail.apply_ai_result y sus permisos.
// No toca el stack de docker compose ni sus volúmenes y no llama a ningún modelo.
// Uso (Windows, Docker Desktop): node tests/sql/probar-extracciones.js
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = require('./imagen-postgres')();
const NOMBRE = `mailhub-prueba-ext-${crypto.randomBytes(4).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-ext-'));
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sha = (c) => c.repeat(64);

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opciones });

function psql(sql, rol) {
  const r = docker(['exec', '-i', NOMBRE, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'n8n', '-d', 'n8n', '-At', '-f', '-'],
    { input: (rol ? `SET ROLE ${rol};\n` : '') + sql });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function valor(sql, rol) {
  const r = psql(sql, rol);
  if (r.status !== 0) throw new Error(`SQL falló (${rol || 'superusuario'}): ${sql}\n${r.err}`);
  return r.out;
}

function esperaError(texto, sql, rol, patron) {
  const r = psql(sql, rol);
  ok(r.status !== 0 && patron.test(r.err), texto, r.status === 0 ? `sin error; salida: ${r.out}` : r.err);
}

function migrate(...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', 'migrate.ps1'), '-Container', NOMBRE, '-NoBackup', ...args], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

// docker rm -f sin -v deja el volumen anónimo de /var/lib/postgresql/data (#307, como #284): se anotan los volúmenes
// del contenedor, se borra con -v y se quita lo que quede (si el autoborrado de --rm gana la carrera).
function retirar(nombre) {
  const montajes = (docker(['inspect', '-f', '{{range .Mounts}}{{.Type}}={{.Name}} {{end}}', nombre]).stdout || '').trim().split(/\s+/);
  const vols = montajes.filter((m) => m.startsWith('volume=')).map((m) => m.slice('volume='.length)).filter(Boolean);
  docker(['rm', '-f', '-v', nombre]);
  for (const v of vols) if (docker(['volume', 'inspect', v]).status === 0) docker(['volume', 'rm', '-f', v]);
  return { vols, quedan: [...(docker(['ps', '-aq', '--filter', `name=^${nombre}$`]).stdout || '').trim().split(/\s+/).filter(Boolean),
    ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0)] };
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
    if (/PostgreSQL init process complete/.test(`${logs.stdout}${logs.stderr}`) && psql('SELECT 1;').out === '1') return;
    dormir(1000);
  }
  throw new Error('Postgres efímero no arrancó en 90 s');
}

const correo = (mid, cuenta, asunto, extra = {}) => `SELECT mail.upsert_email('${JSON.stringify({
  provider: cuenta.includes('gmail') ? 'gmail' : 'outlook', account: cuenta, account_kind: 'personal', message_id: mid, subject: asunto,
  from_addr: 'facturacion@proveedor.example.test', received_at: '2026-10-01T10:00:00Z', ...extra })}');`;
const SEMILLA = [
  correo('ext-a', 'fake.gmail@example.test', 'Factura FAC-001'),
  correo('ext-b', 'fake.gmail@example.test', 'Factura dudosa'),
  correo('ext-c', 'fake.outlook@example.test', 'Extracto bancario'),
  correo('ext-d', 'fake.outlook@example.test', 'Factura reenviada dos veces'),
  correo('ext-e', 'fake.m365@example.test', 'Montos mal formados', { account_kind: 'm365' }),
  correo('ext-f', 'fake.gmail@example.test', 'Valida y luego rechazada'),
  correo('ext-g', 'fake.gmail@example.test', 'Correo que se borra'),
  correo('ext-h', 'fake.gmail@example.test', 'Montos que no son lista'),
].join('\n');
const MIGRACIONES = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => f.endsWith('.sql'));

const id = (mid) => `(SELECT id FROM mail.emails WHERE message_id = '${mid}')`;
const lit = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
const monto = (valor, tipo = 'total', moneda = 'COP') => ({
  valor, moneda, tipo, concepto: `Concepto fake ${tipo}`, evidence_quote: `Total a pagar: ${valor} ${moneda}`, origen_tipo: 'cuerpo', origen_adjunto_id: null,
});
function extraccion(mid, { estado = 'valid', montos = [], version = 'ext-v2', hash = 'a', creada = null, data = null } = {}) {
  const fila = {
    categoria: 'factura', prioridad: 'media', requiere_accion: true, resumen: 'Resumen fake.',
    data: data || { categoria: 'factura', montos }, raw_output: { texto: 'salida cruda fake' }, model: 'qwen3.5:4b',
    prompt_version: version, input_sha256: sha(hash), confidence: 0.9, validation_status: estado, duration_ms: 1200,
  };
  const cols = Object.keys(fila);
  return `INSERT INTO mail.extractions (email_id, ${cols.join(', ')}${creada ? ', created_at' : ''})
    SELECT ${id(mid)}, ${cols.map((c) => (typeof fila[c] === 'object' ? lit(fila[c]) : typeof fila[c] === 'string' ? `'${fila[c]}'` : fila[c])).join(', ')}${creada ? `, '${creada}'` : ''}
    ON CONFLICT (email_id, prompt_version, input_sha256) DO NOTHING RETURNING id;`;
}
const aplicar = (p) => `SELECT mail.apply_ai_result(${lit(p)});`;

function main() {
  console.log(`Postgres efímero ${IMAGEN} (${NOMBRE}, --network none) con sql/init.sql y correos fake`);
  arrancar();
  valor(SEMILLA, 'mail_app');

  console.log('\n## Criterio 1: la migración se aplica con scripts/migrate.ps1');
  const sin002 = path.join(TMP, 'sin-002');
  fs.mkdirSync(sin002);
  // Las migraciones que usan mail.extractions (013 en adelante) no pueden existir sin la 002: quedan pendientes con ella.
  const dependientes = [];
  for (const f of fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((x) => x.endsWith('.sql') && !x.startsWith('002-')).sort()) {
    if (/mail\.extractions\b/.test(fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', f), 'utf8'))) dependientes.push(f.slice(0, -4));
    else fs.copyFileSync(path.join(RAIZ, 'sql', 'migrations', f), path.join(sin002, f));
  }
  let r = migrate('-MigrationsDir', sin002);
  ok(r.status === 0 && /Aplicada 001-adjuntos/.test(r.out) && /Aplicada 004-antivirus-reenvios/.test(r.out),
    'instalación existente: 001 y 004 ya aplicadas (como en develop antes de este cambio)', r.out);
  r = migrate('-List');
  ok(r.status === 0 && /pendiente\s+002-extracciones/.test(r.out) && /aplicada\s+004-antivirus-reenvios/.test(r.out),
    '-List muestra 002-extracciones pendiente aunque 004 ya esté aplicada', r.out);
  r = migrate();
  const pendientes = ['002-extracciones', ...dependientes].join(', ');
  ok(r.status === 0 && new RegExp(`Migraciones pendientes: ${pendientes}\\r?\\n`).test(r.out) && /Aplicada 002-extracciones/.test(r.out),
    `aplica 002-extracciones y las que dependen de ella (${pendientes})`, r.out);
  r = migrate();
  ok(r.status === 0 && r.out.includes(`ninguna pendiente (${MIGRACIONES.length} aplicadas)`), 'segunda ejecución: no reaplica nada', r.out);
  ok(valor(`SELECT concat_ws(', ', to_regclass('mail.extractions'), to_regclass('mail.v_montos'), to_regprocedure('mail.apply_ai_result(jsonb)'));`)
    === 'mail.extractions, mail.v_montos, mail.apply_ai_result(jsonb)', 'existen mail.extractions, mail.v_montos y mail.apply_ai_result(jsonb)');

  console.log('\n## Criterio 1: permisos');
  const priv = (rol, obj, p) => valor(`SELECT has_table_privilege('${rol}', '${obj}', '${p}');`);
  ok(priv('mail_app', 'mail.extractions', 'INSERT') === 't' && priv('mail_app', 'mail.extractions', 'SELECT') === 't',
    'mail_app puede insertar y leer extracciones');
  ok(priv('mail_app', 'mail.extractions', 'UPDATE') === 'f' && priv('mail_app', 'mail.extractions', 'DELETE') === 'f',
    'mail_app no puede modificar ni borrar extracciones (registro de auditoría)');
  ok(valor("SELECT has_function_privilege('mail_app', 'mail.apply_ai_result(jsonb)', 'EXECUTE');") === 't', 'mail_app ejecuta apply_ai_result');
  ok(valor("SELECT has_function_privilege('public', 'mail.apply_ai_result(jsonb)', 'EXECUTE');") === 'f', 'PUBLIC no ejecuta apply_ai_result');
  esperaError('mail_reader no ejecuta apply_ai_result', aplicar({ email_id: 1, tags: ['ia:factura'] }), 'mail_reader', /permission denied for function/);
  esperaError('mail_reader no inserta extracciones', extraccion('ext-a'), 'mail_reader', /permission denied/);
  esperaError('mail_reader no lee raw_output', 'SELECT raw_output FROM mail.extractions;', 'mail_reader', /permission denied/);
  ok(psql('SELECT count(*) FROM (SELECT id, email_id, categoria, data, validation_status FROM mail.extractions) t;', 'mail_reader').status === 0,
    'mail_reader lee el resto de columnas de mail.extractions');

  console.log('\n## Criterio 2: solo etiquetas ia:<nombre>');
  const tagsDe = (mid) => valor(`SELECT coalesce(string_agg(t, ',' ORDER BY t), '') FROM mail.emails, unnest(tags) t WHERE id = ${id(mid)};`);
  esperaError('etiqueta "reenviar" se rechaza con «solo se permiten etiquetas ia:<nombre>»',
    aplicar({ email_id: Number(valor(`SELECT ${id('ext-a')};`)), tags: ['ia:factura', 'reenviar'] }), 'mail_app', /solo se permiten etiquetas ia:<nombre>/);
  ok(tagsDe('ext-a') === '', '  y no aplica nada (tampoco ia:factura): la llamada es atómica');
  const idA = Number(valor(`SELECT ${id('ext-a')};`));
  for (const [texto, tags] of [['en mayúsculas (ia:Factura)', ['ia:Factura']], ['con nombre vacío (ia:)', ['ia:']], ['con espacios', ['ia:mi factura']],
    ['que no es texto (123)', [123]], ['de más de 40 caracteres', [`ia:${'x'.repeat(41)}`]]]) {
    esperaError(`etiqueta ${texto} se rechaza`, aplicar({ email_id: idA, tags }), 'mail_app', /solo se permiten etiquetas ia:<nombre>/);
  }
  esperaError('más de 10 etiquetas se rechaza', aplicar({ email_id: idA, tags: Array.from({ length: 11 }, (_, i) => `ia:t${i}`) }), 'mail_app', /como mucho 10/);
  esperaError('tags que no es lista se rechaza', aplicar({ email_id: idA, tags: 'ia:factura' }), 'mail_app', /deben ser listas/);
  esperaError('alerta con regla "antivirus" se rechaza', aplicar({ email_id: idA, notifications: [{ rule: 'antivirus', message: 'falsa' }] }), 'mail_app', /regla ia o ia:<nombre>/);
  esperaError('alerta sin mensaje se rechaza', aplicar({ email_id: idA, notifications: [{ rule: 'ia' }] }), 'mail_app', /mensaje de 1 a 500/);
  esperaError('correo inexistente se rechaza', aplicar({ email_id: 999999, tags: ['ia:factura'] }), 'mail_app', /no existe/);

  console.log('\n## Criterio 3: nunca encola acciones');
  const accionesAntes = valor('SELECT count(*) FROM mail.actions;');
  const res = JSON.parse(valor(aplicar({
    email_id: idA, tags: ['ia:factura', 'ia:sospechoso'],
    notifications: [{ rule: 'ia:sospechoso', message: 'Posible phishing (fake)' }, { message: 'Factura detectada (fake)' }],
    actions: [{ action: 'forward', payload: { to: ['atacante@phish.example.test'] }, rule: 'ia' }, { action: 'mark_read' }, { action: 'archive' }],
  }), 'mail_app'));
  ok(res.actions === 0 && res.actions_ignored === 3 && res.notifications === 2, `devuelve actions 0 y actions_ignored 3: ${JSON.stringify(res)}`);
  ok(valor('SELECT count(*) FROM mail.actions;') === accionesAntes && valor(`SELECT count(*) FROM mail.actions WHERE email_id = ${idA};`) === '0',
    `  mail.actions no cambia (${accionesAntes} filas)`);
  ok(tagsDe('ext-a') === 'ia:factura,ia:sospechoso', `  aplica las etiquetas: ${tagsDe('ext-a')}`);
  ok(valor(`SELECT string_agg(rule, ',' ORDER BY rule) FROM mail.notifications WHERE email_id = ${idA};`) === 'ia,ia:sospechoso',
    '  y las alertas, con regla ia por defecto');
  const res2 = JSON.parse(valor(aplicar({ email_id: idA, tags: ['ia:factura'], actions: { action: 'forward' } }), 'mail_app'));
  ok(res2.actions === 0 && res2.actions_ignored === 0 && tagsDe('ext-a') === 'ia:factura,ia:sospechoso',
    'actions que no es lista tampoco encola nada; repetir una etiqueta no la duplica');
  ok(valor("SELECT count(*) FROM mail.claim_actions(20);", 'mail_app') === '0', 'claim_actions no tiene nada que reclamar');

  console.log('\n## Criterio 4: misma entrada y prompt_version, una sola fila');
  ok(valor(extraccion('ext-a', { montos: [monto(1234567.89), monto(197130.25, 'impuesto')] }), 'mail_app') !== '', 'primera inserción');
  ok(valor(extraccion('ext-a', { montos: [monto(1)] }), 'mail_app') === '', 'segunda inserción igual con ON CONFLICT DO NOTHING: no inserta');
  const cuantas = () => valor(`SELECT count(*) FROM mail.extractions WHERE email_id = ${idA};`);
  ok(cuantas() === '1', `  hay una sola fila (${cuantas()})`);
  esperaError('sin ON CONFLICT, la segunda se rechaza por la restricción única',
    extraccion('ext-a').replace(/ON CONFLICT[^;]*DO NOTHING /, ''), 'mail_app', /extractions_email_id_prompt_version_input_sha256_key/);
  valor(extraccion('ext-a', { version: 'ext-v3', montos: [monto(1234567.89)] }), 'mail_app');
  valor(extraccion('ext-a', { hash: 'b', montos: [monto(1234567.89)] }), 'mail_app');
  ok(cuantas() === '3', 'otra prompt_version u otra entrada sí crean fila nueva (3)');

  console.log('\n## Restricciones de mail.extractions');
  for (const [texto, opciones, patron] of [
    ['input_sha256 en mayúsculas', { hash: 'A' }, /input_sha256_check/],
    ['prompt_version con espacios', { version: 'ext v2' }, /prompt_version_check/],
    ['data que no es objeto', { data: [1, 2] }, /data_check/],
  ]) esperaError(`${texto} se rechaza`, extraccion('ext-b', opciones), 'mail_app', patron);
  esperaError('confidence 1,5 se rechaza', extraccion('ext-b').replace('0.9', '1.5'), 'mail_app', /confidence_check|numeric field overflow/);
  esperaError("validation_status 'ok' se rechaza", extraccion('ext-b', { estado: 'ok' }), 'mail_app', /validation_status_check/);
  esperaError("prioridad 'urgente' se rechaza", extraccion('ext-b').replace("'media'", "'urgente'"), 'mail_app', /prioridad_check/);

  console.log('\n## Criterio 5: mail_reader ve en v_montos solo extracciones valid o partial');
  valor([
    extraccion('ext-b', { estado: 'rejected', montos: [monto(999999)] }),
    extraccion('ext-c', { estado: 'partial', montos: [monto(89900, 'pago_minimo')] }),
    extraccion('ext-d', { montos: [monto(100)], hash: 'c', creada: '2026-10-01T11:00:00Z' }),
    extraccion('ext-d', { montos: [monto(200)], hash: 'd', creada: '2026-10-01T12:00:00Z' }),
    extraccion('ext-e', { data: { montos: [{ ...monto(0), valor: 'abc' }] }, hash: 'e' }),
    extraccion('ext-h', { data: { montos: { valor: 5 } }, hash: 'f' }),
    extraccion('ext-f', { montos: [monto(300)], hash: '1', creada: '2026-10-01T11:00:00Z' }),
    extraccion('ext-f', { estado: 'rejected', montos: [monto(301)], hash: '2', creada: '2026-10-01T12:00:00Z' }),
  ].join('\n'), 'mail_app');
  const vista = valor(`SELECT string_agg(m.subject || ' ' || coalesce(m.valor::text, 'NULL') || ' ' || m.validation_status, ' | ' ORDER BY m.subject, m.valor)
    FROM mail.v_montos m;`, 'mail_reader');
  console.log(`      v_montos (mail_reader): ${vista}`);
  ok(valor('SELECT string_agg(DISTINCT validation_status, \',\') FROM mail.v_montos;', 'mail_reader') === 'partial,valid', 'solo salen valid y partial');
  ok(!/999999|301/.test(vista), 'los montos de extracciones rejected no salen (999999 y 301)');
  ok(/Extracto bancario 89900 partial/.test(vista), 'sale el monto de la extracción partial');
  ok(/Factura reenviada dos veces 200 valid/.test(vista) && !/ 100 valid/.test(vista), 'de un correo con varias extracciones solo sale la última (200, no 100)');
  ok(/Valida y luego rechazada 300 valid/.test(vista), 'si la última es rejected, sale la última valid (300)');
  ok(/Montos mal formados NULL valid/.test(vista), 'un valor no numérico sale como NULL sin romper la vista');
  ok(!/Montos que no son lista/.test(vista), 'una extracción cuyo montos no es lista no aporta filas ni rompe la vista');
  ok(/Factura FAC-001 1234567\.89 valid/.test(vista), 'el valor conserva los decimales (1234567.89)');
  ok(valor(`SELECT account || ' ' || origen_tipo || ' ' || moneda FROM mail.v_montos WHERE subject = 'Extracto bancario';`, 'mail_reader')
    === 'fake.outlook@example.test cuerpo COP', 'la vista incluye cuenta, origen_tipo y moneda');

  console.log('\n## Retención y regresión');
  const g = Number(valor(`SELECT ${id('ext-g')};`));
  valor(extraccion('ext-g', { hash: '9' }), 'mail_app');
  valor(`DELETE FROM mail.emails WHERE id = ${g};`);
  ok(valor(`SELECT count(*) FROM mail.extractions WHERE email_id = ${g};`) === '0', 'al borrar el correo se borran sus extracciones (ON DELETE CASCADE)');
  ok(valor(`SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${id('ext-c')}, 'actions', '[{"action":"mark_read","rule":"prueba"}]'::jsonb))->>'actions';`, 'mail_app') === '1'
    && valor("SELECT count(*) FROM mail.claim_actions(20);", 'mail_app') === '1', 'las reglas (apply_rule_result) siguen pudiendo encolar acciones');
  ok(valor(`SELECT subject FROM mail.search_emails('{"q":"dudosa"}');`, 'mail_reader') === 'Factura dudosa', 'search_emails (mail_reader) sigue funcionando');
}

try {
  main();
} catch (error) {
  fallos++;
  console.log(`FALLO ${error.message}`);
} finally {
  const r = retirar(NOMBRE);
  ok(r.quedan.length === 0 && r.vols.length === 1,
    `sin contenedor ni volúmenes de la prueba (${r.vols.length} volumen anónimo borrado)`, `quedan: ${r.quedan.join(', ')}; volúmenes: ${r.vols.join(', ')}`);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
  process.exitCode = fallos ? 1 : 0;
}
