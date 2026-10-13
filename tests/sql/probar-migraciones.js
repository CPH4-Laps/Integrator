#!/usr/bin/env node
// Prueba scripts/migrate.ps1 y sql/migrations en un Postgres efímero (docker run --rm, sin red), con
// sql/init.sql y datos fake example.test. No toca el stack de docker compose ni sus volúmenes.
// Uso (Windows, Docker Desktop): node tests/sql/probar-migraciones.js
'use strict';

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = require('./imagen-postgres')();
let NOMBRE = `mailhub-prueba-mig-${crypto.randomBytes(4).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-mig-'));
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sha = (c) => c.repeat(64);
const MIGRACIONES = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => f.endsWith('.sql')).map((f) => f.slice(0, -4)).sort();

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

function docker(args, opciones = {}) {
  return spawnSync('docker', args, { encoding: 'utf8', ...opciones });
}

const argsPsql = (tuplas) => ['exec', '-i', NOMBRE, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'n8n', '-d', 'n8n',
  ...(tuplas ? ['-At'] : []), '-f', '-'];
const conRol = (sql, rol) => (rol ? `SET ROLE ${rol};\n` : '') + sql;

function psql(sql, rol) {
  const r = docker(argsPsql(true), { input: conRol(sql, rol) });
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

function ps(script, ...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', script), '-Container', NOMBRE, ...args], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
const migrate = (...args) => ps('migrate.ps1', ...args);

// Dos sesiones a la vez; cada una devuelve su resultado y lo que tardó (la que espera el bloqueo tarda más).
function carrera(sql) {
  const uno = () => new Promise((resolve) => {
    const inicio = Date.now();
    const p = spawn('docker', argsPsql(true));
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => resolve(`${out.split(/\r?\n/).filter((l) => l === 't' || l === 'f').join('')} en ${Date.now() - inicio} ms`));
    p.stdin.end(conRol(sql, 'mail_app'));
  });
  return Promise.all([uno(), uno()]);
}

// docker rm -f sin -v deja el volumen anónimo de /var/lib/postgresql/data (#284): se anotan los volúmenes del
// contenedor, se borra con -v y se quita lo que quede (si el autoborrado de --rm gana la carrera).
const retirados = [];
function retirar(nombre) {
  const montajes = (docker(['inspect', '-f', '{{range .Mounts}}{{.Type}}={{.Name}} {{end}}', nombre]).stdout || '').trim().split(/\s+/);
  const vols = montajes.filter((m) => m.startsWith('volume=')).map((m) => m.slice('volume='.length)).filter(Boolean);
  docker(['rm', '-f', '-v', nombre]);
  for (const v of vols) if (docker(['volume', 'inspect', v]).status === 0) docker(['volume', 'rm', '-f', v]);
  retirados.push({ nombre, vols, quedan: [...(docker(['ps', '-aq', '--filter', `name=^${nombre}$`]).stdout || '').trim().split(/\s+/).filter(Boolean),
    ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0)] });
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

const SEMILLA = `
SELECT mail.upsert_email('{"provider":"gmail","account":"fake.gmail@example.test","message_id":"mig-1","subject":"Factura fake 1","from_addr":"facturacion@proveedor.example.test","has_attachments":true,"received_at":"2026-10-01T10:00:00Z"}');
SELECT mail.upsert_email('{"provider":"outlook","account":"fake.outlook@example.test","message_id":"mig-2","subject":"Factura fake 2","from_addr":"cobros@proveedor.example.test","has_attachments":true,"received_at":"2026-10-01T11:00:00Z"}');
SELECT mail.upsert_email('{"provider":"gmail","account":"fake.gmail@example.test","message_id":"mig-3","subject":"Sin adjuntos","from_addr":"hola@amigos.example.test","received_at":"2026-10-01T12:00:00Z"}');
SELECT mail.upsert_email('{"provider":"outlook","account":"fake.m365@example.test","account_kind":"m365","message_id":"mig-4","subject":"Informe fake","from_addr":"informes@empresa.example.test","has_attachments":true,"received_at":"2026-10-01T13:00:00Z"}');
SELECT mail.upsert_email('{"provider":"gmail","account":"fake.gmail@example.test","message_id":"mig-5","subject":"Adjuntos sin registrar","from_addr":"envios@proveedor.example.test","has_attachments":true,"received_at":"2026-10-01T14:00:00Z"}');
SELECT mail.upsert_email('{"provider":"gmail","account":"fake.gmail@example.test","message_id":"mig-7","subject":"Albaran fake","from_addr":"envios@proveedor.example.test","has_attachments":true,"received_at":"2026-10-01T16:00:00Z"}');
SELECT mail.apply_rule_result(jsonb_build_object('email_id', (SELECT id FROM mail.emails WHERE message_id = 'mig-1'),
       'notifications', '[{"rule":"facturas","message":"Factura fake"}]'::jsonb,
       'actions', '[{"action":"forward","payload":{"to":["contabilidad@example.test"]},"rule":"prueba"},{"action":"mark_read","rule":"prueba"}]'::jsonb));
SELECT mail.apply_rule_result(jsonb_build_object('email_id', (SELECT id FROM mail.emails WHERE message_id = 'mig-2'),
       'actions', '[{"action":"forward","payload":{"to":["contabilidad@example.test"]},"rule":"prueba"}]'::jsonb));
`;
const CONTEOS = `SELECT (SELECT count(*) FROM mail.accounts) || ' cuentas, ' || (SELECT count(*) FROM mail.emails) || ' correos, ' ||
  (SELECT count(*) FROM mail.actions) || ' acciones, ' || (SELECT count(*) FROM mail.notifications) || ' notificaciones';`;
const id = (mid) => `(SELECT id FROM mail.emails WHERE message_id = '${mid}')`;
const reg = (mid, adjuntos) => `SELECT mail.register_attachments(jsonb_build_object('email_id', ${id(mid)}, 'attachments', '${JSON.stringify(adjuntos)}'::jsonb));`;
const adj = (mid, parte) => `(SELECT a.id FROM mail.attachments a WHERE a.email_id = ${id(mid)} AND a.part_index = ${parte})`;
const fin = (mid, parte, extra) => `SELECT mail.finish_attachment(jsonb_build_object('id', ${adj(mid, parte)}) || '${JSON.stringify(extra)}'::jsonb);`;
const accion = (mid) => `SELECT status || ' | ' || coalesce(last_error, '') FROM mail.actions WHERE email_id = ${id(mid)} AND action = 'forward';`;

async function main() {
  console.log(`Postgres efímero ${IMAGEN} (${NOMBRE}, --network none) con sql/init.sql`);
  arrancar();
  valor(SEMILLA, 'mail_app');
  const antes = valor(CONTEOS);
  console.log(`Datos fake antes de migrar: ${antes}`);

  console.log('\n## Mecanismo de migraciones (scripts/migrate.ps1)');
  let r = migrate('-List');
  ok(r.status === 0 && /pendiente\s+001-adjuntos/.test(r.out), '-List muestra 001-adjuntos pendiente', r.out);

  const rotas = path.join(TMP, 'rotas');
  fs.mkdirSync(rotas);
  fs.writeFileSync(path.join(rotas, '000-rota.sql'), 'CREATE TABLE mail.prueba_rota (id int);\nSELECT 1 / 0;\n');
  r = migrate('-MigrationsDir', rotas, '-NoBackup');
  ok(r.status !== 0 && /Fallo la migracion 000-rota/.test(r.out), 'una migración que falla corta la ejecución', r.out);
  ok(valor("SELECT to_regclass('mail.prueba_rota') IS NULL AND NOT EXISTS (SELECT 1 FROM mail.schema_migrations);") === 't',
    'y se deshace entera: ni mail.prueba_rota ni fila en mail.schema_migrations');

  fs.writeFileSync(path.join(rotas, '000-rota.sql'), 'SELECT 1;\n');
  fs.writeFileSync(path.join(rotas, '000-Mal.sql'), 'SELECT 1;\n');
  r = migrate('-MigrationsDir', rotas, '-List');
  ok(r.status !== 0 && /no valido: 000-Mal\.sql/.test(r.out), 'rechaza nombres que no siguen NNN-slug.sql', r.out);

  const copias = path.join(TMP, 'backups');
  r = migrate('-BackupDir', copias);
  console.log(r.out.split(/\r?\n/).map((l) => `      > ${l}`).join('\n'));
  ok(r.status === 0 && /Aplicada 001-adjuntos/.test(r.out), 'aplica 001-adjuntos sobre una base con datos fake', r.out);
  const dumps = fs.existsSync(copias) ? fs.readdirSync(copias) : [];
  const dump = dumps.length === 1 ? fs.readFileSync(path.join(copias, dumps[0])) : Buffer.alloc(0);
  ok(dumps.length === 1 && /^mailhub-\d{8}-\d{6}-antes-de-001-adjuntos\.sql$/.test(dumps[0]) && dump.subarray(0, 2).toString() === '--',
    `copia de seguridad previa (scripts/backup.ps1, SQL UTF-8): ${dumps.join(', ')} (${dump.length} bytes)`);
  const despues = valor(CONTEOS);
  ok(despues === antes, `sin perder filas: ${despues}`);
  const objetos = valor(`SELECT string_agg(o, ', ' ORDER BY o) FROM (VALUES
      (to_regclass('mail.attachments')::text), (to_regclass('mail.batch_runs')::text), (to_regclass('mail.schema_migrations')::text),
      (to_regprocedure('mail.try_lease(text,int)')::text), (to_regprocedure('mail.claim_attachments(text,text,int)')::text),
      (to_regprocedure('mail.finish_attachment(jsonb)')::text), (to_regprocedure('mail.attachments_safe(bigint)')::text),
      (to_regprocedure('mail.register_attachments(jsonb)')::text)) v(o) WHERE o IS NOT NULL;`);
  ok(objetos.split(', ').length === 8, `objetos creados: ${objetos}`);

  r = migrate('-BackupDir', copias);
  ok(r.status === 0 && r.out.includes(`ninguna pendiente (${MIGRACIONES.length} aplicadas)`), 'segunda ejecución: no reaplica nada', r.out);
  ok(valor("SELECT count(*) || ' ' || string_agg(version, ',' ORDER BY version) FROM mail.schema_migrations;") === `${MIGRACIONES.length} ${MIGRACIONES.join(',')}`
    && fs.readdirSync(copias).length === 1, `mail.schema_migrations tiene una fila por migración (${MIGRACIONES.join(', ')}) y no se hizo otra copia`);
  r = migrate('-List');
  ok(r.status === 0 && /aplicada\s+001-adjuntos/.test(r.out), '-List muestra 001-adjuntos aplicada', r.out);

  console.log('\n## Registro de adjuntos (mail_app)');
  const pdf = { part_index: 0, filename: 'factura-fake.pdf', declared_mime: 'application/pdf', detected_mime: 'application/pdf',
    size_bytes: 1024, sha256: sha('a'), storage_path: `adjuntos/${sha('a')}` };
  const pixel = { part_index: 1, filename: 'pixel.gif', is_inline: true, size_bytes: 43, sha256: sha('b'), status: 'skipped', reason: 'tracking_pixel' };
  ok(valor(reg('mig-1', [pdf, pixel]), 'mail_app') === '{"alerts": 0, "email_id": 1, "inserted": 2}', 'registra un PDF pending y un píxel skipped');
  ok(valor(reg('mig-1', [pdf, pixel]), 'mail_app').includes('"inserted": 0'), 'registrar otra vez el mismo correo no duplica (idempotente)');
  const disfrazado = { part_index: 0, filename: 'factura.pdf', declared_mime: 'application/pdf', detected_mime: 'application/x-msdownload',
    size_bytes: 2048, sha256: sha('c'), status: 'blocked', reason: 'mime_mismatch' };
  ok(valor(reg('mig-2', [disfrazado]), 'mail_app').includes('"alerts": 1'), 'un adjunto blocked genera una alerta');
  ok(valor(`SELECT message FROM mail.notifications WHERE rule = 'antivirus' AND email_id = ${id('mig-2')};`) === 'Adjunto BLOQUEADO, extensión engañosa: factura.pdf (mime_mismatch)',
    'texto de la alerta: extensión engañosa');
  ok(valor(accion('mig-2')) === 'error | bloqueado por antivirus', 'y el forward pendiente de ese correo pasa a error');
  esperaError('registrar un adjunto como clean falla', reg('mig-3', [{ ...pdf, sha256: sha('d'), status: 'clean' }]), 'mail_app', /no permitida/);
  esperaError('storage_path con ".." falla', reg('mig-3', [{ ...pdf, sha256: sha('d'), storage_path: '../../etc/passwd' }]), 'mail_app', /attachments_storage_path_check/);
  esperaError('sha256 no hexadecimal falla', reg('mig-3', [{ ...pdf, sha256: 'x'.repeat(64) }]), 'mail_app', /attachments_sha256_check/);
  esperaError('correo inexistente falla', `SELECT mail.register_attachments('{"email_id": 999999, "attachments": []}');`, 'mail_app', /no existe/);

  console.log('\n## Transiciones (criterio 3) y antivirus (criterio 7)');
  ok(valor(`SELECT string_agg(part_index || ':' || status, ',') FROM mail.claim_attachments('pending', 'scanning');`, 'mail_app') === '0:scanning',
    "claim_attachments('pending','scanning') reserva el PDF");
  esperaError("finish_attachment scanning -> extracted falla con «transición no permitida»", fin('mig-1', 0, { status: 'extracted' }), 'mail_app', /transición scanning -> extracted no permitida/);
  valor(fin('mig-1', 0, { status: 'infected', av_engine: 'ClamAV 1.5.4/fake', av_signature: 'Firma.Fake.Prueba' }), 'mail_app');
  ok(valor(`SELECT status || ' | ' || av_signature || ' | ' || (av_scanned_at IS NOT NULL) FROM mail.attachments WHERE id = ${adj('mig-1', 0)};`) === 'infected | Firma.Fake.Prueba | true',
    'finish_attachment infected guarda la firma y la fecha de escaneo');
  ok(valor(`SELECT message FROM mail.notifications WHERE rule = 'antivirus' AND email_id = ${id('mig-1')};`) === 'Adjunto EN CUARENTENA: factura-fake.pdf (Firma.Fake.Prueba)',
    "hay una alerta 'antivirus'");
  ok(valor(accion('mig-1')) === 'error | bloqueado por antivirus', "el forward pendiente pasa a error con 'bloqueado por antivirus'");
  ok(valor(`SELECT status FROM mail.actions WHERE email_id = ${id('mig-1')} AND action = 'mark_read';`) === 'pending', 'las demás acciones del correo no cambian');
  esperaError('infected -> clean por finish_attachment falla', fin('mig-1', 0, { status: 'clean' }), 'mail_app', /no permitida/);
  esperaError('infected -> clean con UPDATE directo también falla (trigger)', `UPDATE mail.attachments SET status = 'clean' WHERE id = ${adj('mig-1', 0)};`, 'mail_app', /infected -> clean no permitida/);
  esperaError('blocked -> pending con UPDATE directo falla (trigger)', `UPDATE mail.attachments SET status = 'pending' WHERE id = ${adj('mig-2', 0)};`, 'mail_app', /blocked -> pending no permitida/);
  esperaError("claim_attachments('pending','clean') falla", "SELECT * FROM mail.claim_attachments('pending', 'clean');", 'mail_app', /no permitida/);

  console.log('\n## Atascados (criterio 5)');
  valor(reg('mig-4', [{ ...pdf, sha256: sha('e') }, { ...pdf, part_index: 1, filename: 'anexo-fake.pdf', sha256: sha('f') }]), 'mail_app');
  valor("SELECT count(*) FROM mail.claim_attachments('pending', 'scanning');", 'mail_app');
  valor(`UPDATE mail.attachments SET updated_at = now() - interval '31 minutes' WHERE id = ${adj('mig-4', 0)};
         UPDATE mail.attachments SET updated_at = now() - interval '29 minutes' WHERE id = ${adj('mig-4', 1)};`, 'mail_app');
  ok(valor("SELECT string_agg(filename || ' intento ' || attempts, ',') FROM mail.claim_attachments('pending', 'scanning');", 'mail_app') === 'factura-fake.pdf intento 2',
    'un scanning de hace 31 min se recupera; el de hace 29 min no');
  esperaError('pending -> clean con UPDATE directo falla (sin veredicto)', reg('mig-7', [{ ...pdf, sha256: sha('9') }]) +
    `\nUPDATE mail.attachments SET status = 'clean' WHERE id = ${adj('mig-7', 0)};`, 'mail_app', /pending -> clean no permitida sin veredicto/);

  console.log('\n## Ciclo limpio y attachments_safe');
  valor(fin('mig-4', 0, { status: 'clean', av_engine: 'ClamAV 1.5.4/fake' }), 'mail_app');
  ok(valor("SELECT string_agg(filename, ',') FROM mail.claim_attachments('clean', 'extracting');", 'mail_app') === 'factura-fake.pdf', "claim_attachments('clean','extracting')");
  valor(fin('mig-4', 0, { status: 'extracted', extraction_method: 'tika', extracted_text: 'Texto fake', pages: 1 }), 'mail_app');
  const seguro = (mid) => valor(`SELECT mail.attachments_safe(${id(mid)});`, 'mail_app');
  ok(seguro('mig-3') === 't', 'attachments_safe: correo sin adjuntos -> true');
  valor(reg('mig-3', [{ part_index: 0, filename: 'foto.jpg', is_inline: true, size_bytes: 50000, sha256: sha('7') }]), 'mail_app');
  ok(seguro('mig-3') === 'f', 'attachments_safe: imagen inline sin veredicto (has_attachments = false) -> false');
  ok(seguro('mig-1') === 'f', 'attachments_safe: con un adjunto infected -> false');
  ok(seguro('mig-4') === 'f', 'attachments_safe: con un adjunto aún en scanning -> false');
  ok(seguro('mig-5') === 'f', 'attachments_safe: has_attachments sin adjuntos registrados -> false');
  valor(fin('mig-4', 1, { status: 'clean' }), 'mail_app');
  ok(seguro('mig-4') === 't', 'attachments_safe: todos clean/extracted -> true');
  ok(valor('SELECT mail.attachments_safe(999999);', 'mail_app') === 'f', 'attachments_safe: correo inexistente -> false');

  console.log('\n## try_lease (criterio 4)');
  ok(valor("SELECT mail.try_lease('prueba', 20);", 'mail_app') === 't' && valor("SELECT mail.try_lease('prueba', 20);", 'mail_app') === 'f',
    'secuencial: la primera llamada gana y la segunda no');
  esperaError('minutos fuera de rango falla', "SELECT mail.try_lease('prueba', 0);", 'mail_app', /minutos entre 1 y 240/);
  const SQL_CARRERA = "BEGIN;\nSELECT mail.try_lease('orquestador', 20);\nSELECT pg_sleep(1.5);\nCOMMIT;\n";
  const ganadores = (rs) => rs.map((x) => x[0]).sort().join(',');
  let rs = await carrera(SQL_CARRERA);
  ok(ganadores(rs) === 'f,t', `dos llamadas simultáneas (lease nuevo): ${rs.join(', ')}`);
  valor("UPDATE mail.batch_runs SET lease_until = now() - interval '1 minute' WHERE name = 'orquestador';", 'mail_app');
  rs = await carrera(SQL_CARRERA);
  ok(ganadores(rs) === 'f,t', `dos llamadas simultáneas (lease vencido): ${rs.join(', ')}`);

  console.log('\n## Permisos (criterio 6)');
  esperaError('mail_reader no lee storage_path', 'SELECT storage_path FROM mail.attachments;', 'mail_reader', /permission denied/);
  esperaError('mail_reader no lee extracted_text', 'SELECT extracted_text FROM mail.attachments;', 'mail_reader', /permission denied/);
  esperaError('mail_reader no puede SELECT *', 'SELECT * FROM mail.attachments;', 'mail_reader', /permission denied/);
  ok(valor("SELECT count(*) FROM (SELECT id, email_id, filename, detected_mime, size_bytes, is_inline, status, status_reason, av_signature, pages, extraction_method, created_at FROM mail.attachments) t;", 'mail_reader') === '7',
    'mail_reader sí lee los metadatos (7 adjuntos)');
  esperaError('mail_reader no ejecuta finish_attachment', `SELECT mail.finish_attachment('{"id": 1, "status": "clean"}');`, 'mail_reader', /permission denied for function/);
  esperaError('mail_app no lee mail.schema_migrations', 'SELECT * FROM mail.schema_migrations;', 'mail_app', /permission denied/);
  ok(valor(`SELECT bool_or(has_function_privilege('public', f, 'EXECUTE')) FROM unnest(ARRAY['mail.try_lease(text,int)',
      'mail.register_attachments(jsonb)', 'mail.claim_attachments(text,text,int)', 'mail.finish_attachment(jsonb)',
      'mail.attachments_safe(bigint)', 'mail.attachments_guard()', 'mail.check_av_signatures(jsonb)', 'mail.reuse_clean_scan(bigint)',
      'mail.attachment_neutralized(bigint)', 'mail.av_outage_alert()', 'mail.av_wait_state()', 'mail.av_report(jsonb)',
      'mail.finish_scan(jsonb)']) f;`) === 'f', 'PUBLIC no puede ejecutar ninguna función nueva (001 y 004)');
  esperaError('mail_reader no lee mail.av_service', 'SELECT * FROM mail.av_service;', 'mail_reader', /permission denied/);

  console.log('\n## Inline filtradas: antivirus antes de reenviar (#291, migración 007)');
  const correoFwd = (mid, asunto) => valor(`SELECT mail.upsert_email('${JSON.stringify({ provider: 'gmail', account: 'fake.gmail@example.test', message_id: mid,
      subject: asunto, from_addr: 'boletin@tienda.example.test', has_attachments: true, received_at: '2026-10-02T10:00:00Z' })}');
    SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${id(mid)},
      'actions', '[{"action":"forward","payload":{"to":["contabilidad@example.test"]},"rule":"prueba"}]'::jsonb));`, 'mail_app');
  const fwd = (mid) => valor(`SELECT id FROM mail.actions WHERE email_id = ${id(mid)} AND action = 'forward';`);
  // Lo que reclamaría 04 con el modo estricto apagado y encendido, sin reclamarlo de verdad (ROLLBACK).
  const reclamables = (estricto) => valor(`BEGIN;
    ${estricto ? "INSERT INTO mail.settings (key, value) VALUES ('attachments_pipeline', 'on') ON CONFLICT (key) DO UPDATE SET value = 'on';"
    : "DELETE FROM mail.settings WHERE key = 'attachments_pipeline';"}
    SET LOCAL ROLE mail_app;
    SELECT coalesce(string_agg(c.id::text, ',' ORDER BY c.id), '') FROM mail.claim_actions(100) c;
    ROLLBACK;`).split(',');
  const sale = (mid) => [false, true].map((estricto) => reclamables(estricto).includes(fwd(mid))).join();
  const aScanning = (mid, parte) => valor(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${adj(mid, parte)};`);
  const estadoFila = (mid, parte) => valor(`SELECT status || '/' || coalesce(status_reason, '') || ' av=' || (av_scanned_at IS NOT NULL) || ' motor=' || (av_engine IS NOT NULL)
    || ' binario=' || (storage_path IS NOT NULL) FROM mail.attachments WHERE id = ${adj(mid, parte)};`);
  const reutiliza = (mid, parte) => valor(`SELECT mail.reuse_clean_scan(${adj(mid, parte)});`, 'mail_app');
  const neutraliza = (mid, parte) => valor(`SELECT mail.attachment_neutralized(${adj(mid, parte)});`, 'mail_app');
  const inl = (parte, letra, reason) => ({ part_index: parte, filename: `inline-${parte}.png`, declared_mime: 'image/png', detected_mime: 'image/png',
    is_inline: true, size_bytes: 100, sha256: sha(letra), storage_path: `adjuntos/${sha(letra)}`, reason });
  const normal = (parte, letra) => ({ part_index: parte, filename: `logo-${parte}.png`, declared_mime: 'image/png', size_bytes: 100,
    sha256: sha(letra), storage_path: `adjuntos/${sha(letra)}` });
  const LIMPIO = { status: 'clean', av_engine: 'ClamAV 1.5.4/fake' };

  correoFwd('mig-8', 'Boletin fake con pixel e icono');
  valor(reg('mig-8', [inl(0, '1', 'tracking_pixel'), inl(1, '2', 'icon')]), 'mail_app');
  ok(estadoFila('mig-8', 0) === 'pending/tracking_pixel av=false motor=false binario=true', 'el píxel se registra pending con su motivo y su binario', estadoFila('mig-8', 0));
  ok(sale('mig-8') === 'false,false' && seguro('mig-8') === 'f',
    'forward con inline filtradas sin escanear: no se reclama (modo estricto apagado y encendido) y attachments_safe -> false', sale('mig-8'));
  aScanning('mig-8', 0);
  valor(fin('mig-8', 0, LIMPIO), 'mail_app');
  ok(estadoFila('mig-8', 0) === 'skipped/tracking_pixel av=true motor=true binario=true', 'escaneado limpio -> skipped/tracking_pixel con av_scanned_at y av_engine, no clean', estadoFila('mig-8', 0));
  aScanning('mig-8', 1);
  valor(fin('mig-8', 1, { status: 'pending', error: 'reintento fake' }), 'mail_app');
  ok(estadoFila('mig-8', 1) === 'pending/icon av=false motor=false binario=true', 'un reintento (scanning -> pending) conserva el motivo icon', estadoFila('mig-8', 1));
  aScanning('mig-8', 1);
  valor(fin('mig-8', 1, LIMPIO), 'mail_app');
  ok(estadoFila('mig-8', 1) === 'skipped/icon av=true motor=true binario=true', 'y el siguiente escaneo limpio lo deja skipped/icon', estadoFila('mig-8', 1));
  ok(sale('mig-8') === 'true,true' && seguro('mig-8') === 't', 'con veredicto limpio: el forward se reclama (apagado y encendido) y attachments_safe -> true', sale('mig-8'));
  esperaError('una inline ya skipped no vuelve a clean', fin('mig-8', 0, LIMPIO), 'mail_app', /transición skipped -> clean no permitida/);
  ok(neutraliza('mig-8', 0) === 't' && estadoFila('mig-8', 0).endsWith('binario=false'), 'attachment_neutralized anota el binario vaciado de una inline filtrada ya escaneada (D8)');

  correoFwd('mig-9', 'Boletin fake con pixel infectado');
  valor(reg('mig-9', [inl(0, '3', 'tracking_pixel')]), 'mail_app');
  aScanning('mig-9', 0);
  valor(fin('mig-9', 0, { status: 'infected', av_engine: 'ClamAV 1.5.4/fake', av_signature: 'Firma.Fake.Inline' }), 'mail_app');
  ok(estadoFila('mig-9', 0).startsWith('infected/') && valor(accion('mig-9')) === 'error | bloqueado por antivirus'
    && valor(`SELECT count(*) FROM mail.notifications WHERE rule = 'antivirus' AND email_id = ${id('mig-9')};`) === '1',
    'inline filtrada infectada: infected, alerta antivirus y forward bloqueado, como cualquier adjunto', `${estadoFila('mig-9', 0)} | ${valor(accion('mig-9'))}`);

  correoFwd('mig-10', 'Logo repetido fake');
  valor(reg('mig-10', [normal(0, '4'), inl(1, '4', 'repeated_logo'), normal(2, '4')]), 'mail_app');
  aScanning('mig-10', 0);
  valor(fin('mig-10', 0, LIMPIO), 'mail_app');
  aScanning('mig-10', 1);
  aScanning('mig-10', 2);
  ok(reutiliza('mig-10', 1) === 't' && estadoFila('mig-10', 1) === 'skipped/repeated_logo av=true motor=true binario=true'
    && valor(`SELECT count(DISTINCT av_scanned_at) FROM mail.attachments WHERE email_id = ${id('mig-10')} AND part_index IN (0, 1);`) === '1',
    'logo repetido con un escaneo limpio < 24 h: skipped/repeated_logo con av_scanned_at copiado, no clean/dedupe_24h', estadoFila('mig-10', 1));
  ok(reutiliza('mig-10', 2) === 't' && estadoFila('mig-10', 2) === 'clean/dedupe_24h av=true motor=true binario=true',
    'un adjunto no filtrado con el mismo sha256: clean/dedupe_24h, como antes', estadoFila('mig-10', 2));

  correoFwd('mig-11', 'Pixel antiguo fake');
  valor(reg('mig-11', [{ ...inl(0, '5', 'tracking_pixel'), storage_path: null, status: 'skipped' }]), 'mail_app');
  ok(sale('mig-11') === 'false,false' && seguro('mig-11') === 'f',
    'skipped sin av_scanned_at (como lo dejaba 08 antes de #291): el forward no se reclama (apagado y encendido) y attachments_safe -> false', sale('mig-11'));
  ok(valor(`SELECT count(*) FROM mail.attachments a JOIN mail.actions x ON x.email_id = a.email_id AND x.action = 'forward' AND x.status IN ('pending', 'running')
      WHERE a.status = 'skipped' AND a.av_scanned_at IS NULL AND x.id IN (SELECT c.id FROM mail.claim_actions(100) c);`, 'mail_app') === '0',
    'la consulta de CP-48-10 ampliada (forward reclamado con un skipped sin av_scanned_at) no devuelve filas');
  valor(`UPDATE mail.actions SET status = 'pending', attempts = 0 WHERE status = 'running';`);
  ok(neutraliza('mig-11', 0) === 'f', 'attachment_neutralized no toca un skipped sin veredicto');
  valor(`SELECT mail.upsert_email('{"provider":"gmail","account":"fake.gmail@example.test","message_id":"mig-12","subject":"Mismo pixel fake","from_addr":"boletin@tienda.example.test","has_attachments":true,"received_at":"2026-10-02T11:00:00Z"}');`, 'mail_app');
  valor(reg('mig-12', [normal(0, '5')]), 'mail_app');
  aScanning('mig-12', 0);
  ok(reutiliza('mig-12', 0) === 'f' && estadoFila('mig-12', 0).startsWith('scanning/'), 'un skipped sin av_scanned_at no sirve de origen para reutilizar el veredicto', estadoFila('mig-12', 0));
  valor(fin('mig-12', 0, LIMPIO), 'mail_app');

  correoFwd('mig-13', 'ZIP fake');
  valor(reg('mig-13', [{ ...normal(0, '6'), filename: 'paquete.zip', declared_mime: 'application/zip' }]), 'mail_app');
  aScanning('mig-13', 0);
  valor(fin('mig-13', 0, LIMPIO), 'mail_app');
  valor(`UPDATE mail.attachments SET status = 'extracting' WHERE id = ${adj('mig-13', 0)};`);
  valor(fin('mig-13', 0, { status: 'skipped', reason: 'archive' }), 'mail_app');
  ok(estadoFila('mig-13', 0) === 'skipped/archive av=true motor=true binario=true' && sale('mig-13') === 'true,true',
    'skipped de la extracción (archive), que ya pasó el antivirus: el forward se reclama como antes (apagado y encendido)', `${estadoFila('mig-13', 0)} ${sale('mig-13')}`);
  ok(neutraliza('mig-13', 0) === 'f', 'attachment_neutralized no vacía un skipped de la extracción');

  const FUNCIONES_007 = `ARRAY['mail.inline_filter_reason(text)', 'mail.attachment_forwardable(text,timestamptz)', 'mail.finish_attachment(jsonb)',
    'mail.reuse_clean_scan(bigint)', 'mail.attachment_neutralized(bigint)', 'mail.attachments_safe(bigint)', 'mail.claim_actions(int)']`;
  ok(valor(`SELECT bool_or(has_function_privilege('public', f, 'EXECUTE')) || ' ' || bool_or(has_function_privilege('mail_reader', f, 'EXECUTE'))
      || ' ' || bool_and(has_function_privilege('mail_app', f, 'EXECUTE')) FROM unnest(${FUNCIONES_007}) f;`) === 'false false true',
    'funciones de la 007: las ejecuta mail_app; ni PUBLIC ni mail_reader');
  valor(`DELETE FROM mail.actions WHERE email_id IN (${['mig-8', 'mig-10', 'mig-11', 'mig-13'].map(id).join(', ')});`);

  console.log('\n## Inline de Outlook que Graph no devolvió (#127, migración 008)');
  const correoSoloInline = (mid) => valor(`SELECT mail.upsert_email('${JSON.stringify({ provider: 'gmail', account: 'fake.gmail@example.test', message_id: mid,
      subject: `Solo inline fake ${mid}`, from_addr: 'boletin@tienda.example.test', has_attachments: false, received_at: '2026-10-04T10:00:00Z' })}');
    SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${id(mid)},
      'actions', '[{"action":"forward","payload":{"to":["contabilidad@example.test"]},"rule":"prueba"}]'::jsonb));`, 'mail_app');
  const anunciar = (mid, faltan, partes = 0) => `SELECT mail.register_attachments(jsonb_build_object('email_id', ${id(mid)}, 'parts', ${partes},
    'inline_missing', ${faltan}, 'attachments', '[]'::jsonb));`;
  const alertasInline = (mid) => valor(`SELECT count(*) FROM mail.notifications WHERE rule = 'inline_sin_obtener' AND email_id = ${id(mid)};`);
  const faltan = (mid) => valor(`SELECT inline_missing FROM mail.attachment_parts WHERE email_id = ${id(mid)};`);
  correoSoloInline('mig-30');
  correoSoloInline('mig-31');
  ok(sale('mig-30') === 'true,true', 'antes de anunciar nada, el forward de un correo sin adjuntos se reclama (apagado y encendido)', sale('mig-30'));
  valor(anunciar('mig-30', 2), 'mail_app');
  ok(faltan('mig-30') === '2' && alertasInline('mig-30') === '1' && sale('mig-30') === 'false,false' && seguro('mig-30') === 'f',
    'con 2 inline sin obtener: una alerta inline_sin_obtener, el forward no se reclama (apagado y encendido) y attachments_safe -> false', `${faltan('mig-30')} ${alertasInline('mig-30')} ${sale('mig-30')}`);
  ok(/Reenvío RETENIDO: "Solo inline fake mig-30" tiene 2 imagen\(es\) inline que no se pudieron obtener de Outlook/.test(
    valor(`SELECT message FROM mail.notifications WHERE rule = 'inline_sin_obtener' AND email_id = ${id('mig-30')};`)), 'la alerta explica qué falta');
  valor(anunciar('mig-30', 1), 'mail_app');
  valor(anunciar('mig-30', 0), 'mail_app');
  ok(faltan('mig-30') === '2' && alertasInline('mig-30') === '1' && sale('mig-30') === 'false,false',
    'anunciar otra vez (1 o 0) no baja el número ni repite la alerta, y el forward sigue retenido', `${faltan('mig-30')} ${alertasInline('mig-30')}`);
  valor(anunciar('mig-31', 0, 1), 'mail_app');
  ok(faltan('mig-31') === '0' && alertasInline('mig-31') === '0', 'inline_missing 0: sin alerta', faltan('mig-31'));
  esperaError('inline_missing fuera de rango falla', anunciar('mig-31', 101), 'mail_app', /inline_missing debe estar entre 0 y 100/);
  correoSoloInline('mig-32');
  rs = await carrera(`BEGIN;\n${anunciar('mig-32', 1)}\nSELECT pg_sleep(1);\nCOMMIT;\n`);
  ok(alertasInline('mig-32') === '1', `dos anuncios simultáneos del mismo correo: una sola alerta (sesiones ${rs.map((r) => r.trim()).join(' y ')})`, alertasInline('mig-32'));
  const FUNCIONES_008 = "ARRAY['mail.inline_missing(bigint)', 'mail.register_attachments(jsonb)', 'mail.attachments_safe(bigint)', 'mail.claim_actions(int)']";
  ok(valor(`SELECT bool_or(has_function_privilege('public', f, 'EXECUTE')) || ' ' || bool_or(has_function_privilege('mail_reader', f, 'EXECUTE'))
      || ' ' || bool_and(has_function_privilege('mail_app', f, 'EXECUTE')) FROM unnest(${FUNCIONES_008}) f;`) === 'false false true',
    'funciones de la 008: las ejecuta mail_app; ni PUBLIC ni mail_reader');
  esperaError('mail_reader no lee mail.attachment_parts', 'SELECT inline_missing FROM mail.attachment_parts;', 'mail_reader', /permission denied/);
  valor(`DELETE FROM mail.actions WHERE email_id IN (${['mig-30', 'mig-31', 'mig-32'].map(id).join(', ')});`);

  console.log('\n## mail_reader lee mail.batch_runs (012, #366)');
  // Lote de 13 terminado con datos fake, escrito como lo hace 13 con mail_app.
  const STATS = { '08': { rondas: 1, pedidos: 3, parada: 'sin_pendientes', pendientes: 0 }, '09': { rondas: 1, pedidos: 3, parada: 'sin_pendientes', pendientes: 0, clean: 2, infected: 1 } };
  ok(valor("SELECT mail.try_lease('orquestador_lotes', 20);", 'mail_app') === 't', 'mail_app toma el lease de orquestador_lotes');
  valor(`UPDATE mail.batch_runs SET last_finished = now(), last_stats = '${JSON.stringify(STATS)}'::jsonb, lease_until = now()
         WHERE name = 'orquestador_lotes';`, 'mail_app');
  const README = fs.readFileSync(path.join(RAIZ, 'README.md'), 'utf8');
  const consulta = (/psql -U mail_reader -d n8n -c "(SELECT last_started, last_finished, last_stats FROM mail\.batch_runs WHERE name = 'orquestador_lotes';)"/.exec(README) || [])[1];
  ok(Boolean(consulta), 'el README da la consulta de last_stats con el rol mail_reader');
  const lote = psql(`SELECT json_agg(x) FROM (${(consulta || 'SELECT 1').replace(/;$/, '')}) x;`, 'mail_reader');
  const fila = lote.status === 0 ? (JSON.parse(lote.out) || [])[0] : null;
  const canonico = (v) => (v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${k}:${canonico(v[k])}`).join(',')}}` : JSON.stringify(v));
  ok(fila && fila.last_started && fila.last_finished && canonico(fila.last_stats) === canonico(STATS),
    'mail_reader ejecuta la consulta del README: last_started, last_finished y last_stats del lote', lote.err || lote.out);
  const LEASE = "SELECT lease_until::text || ' ' || coalesce(last_finished::text, '') FROM mail.batch_runs WHERE name = 'orquestador_lotes';";
  const leaseAntes = valor(LEASE);
  esperaError('mail_reader no inserta en mail.batch_runs', "INSERT INTO mail.batch_runs (name) VALUES ('intruso');", 'mail_reader', /permission denied/);
  esperaError('mail_reader no modifica mail.batch_runs', "UPDATE mail.batch_runs SET lease_until = now() + interval '1 day';", 'mail_reader', /permission denied/);
  esperaError('mail_reader no borra de mail.batch_runs', 'DELETE FROM mail.batch_runs;', 'mail_reader', /permission denied/);
  esperaError('mail_reader no toma el lease (try_lease)', "SELECT mail.try_lease('orquestador_lotes', 20);", 'mail_reader', /permission denied/);
  ok(valor(LEASE) === leaseAntes && valor("SELECT count(*) FROM mail.batch_runs WHERE name = 'intruso';") === '0',
    'el lease y last_finished no cambian y no hay filas nuevas', `${leaseAntes} -> ${valor(LEASE)}`);
  const PERMISOS = `SELECT string_agg(grantee || ':' || privilege_type, ',' ORDER BY grantee, privilege_type)
    FROM information_schema.role_table_grants WHERE table_schema = 'mail' AND table_name = 'batch_runs' AND grantee IN ('mail_app', 'mail_reader');`;
  const permisos = valor(PERMISOS);
  ok(permisos === 'mail_app:INSERT,mail_app:SELECT,mail_app:UPDATE,mail_reader:SELECT', `permisos sobre mail.batch_runs: ${permisos}`);
  valor("DELETE FROM mail.schema_migrations WHERE version = '012-lector-batch-runs';");
  r = migrate('-NoBackup');
  ok(r.status === 0 && /Aplicada 012-lector-batch-runs/.test(r.out), 'la 012 aplicada por segunda vez con migrate.ps1 no falla', r.out);
  ok(valor(PERMISOS) === permisos && valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '012-lector-batch-runs';") === '1',
    'y los permisos son los mismos (idempotente), con una sola fila en mail.schema_migrations');

  console.log('\n## Regresión de lo existente');
  valor(`SELECT mail.upsert_email('{"provider":"gmail","account":"demo.gmail@example.test","account_kind":"personal","message_id":"mig-6","subject":"Demo","from_addr":"demo@proveedor.example.test","received_at":"2026-10-01T15:00:00Z"}');
         SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${id('mig-6')}, 'tags', '["factura"]'::jsonb));`, 'mail_app');
  ok(valor("SELECT count(*) FROM mail.claim_actions(20);", 'mail_app') === '1', 'claim_actions sigue igual (solo el mark_read; los forward bloqueados no salen)');
  ok(valor(`SELECT subject FROM mail.search_emails('{"q":"Demo"}');`, 'mail_reader') === 'Demo', 'search_emails (mail_reader) sigue funcionando');

  console.log('\n## Restaurar la copia previa (scripts/restore.ps1)');
  const restaurar = ps('restore.ps1', '-Path', path.join(copias, dumps[0]), '-Force');
  ok(restaurar.status === 0 && /Restaurada/.test(restaurar.out), 'restore.ps1 sin errores', restaurar.out);
  // mail.schema_migrations ya existía (vacía) en la copia: la creó el intento con la migración rota.
  ok(valor(CONTEOS) === antes && valor("SELECT to_regclass('mail.attachments') IS NULL AND NOT EXISTS (SELECT 1 FROM mail.schema_migrations);") === 't',
    `la base vuelve a como estaba antes de migrar: ${valor(CONTEOS)}, sin mail.attachments ni migraciones registradas`);
  r = migrate('-NoBackup');
  ok(r.status === 0 && /Aplicada 001-adjuntos/.test(r.out), 'y se puede volver a migrar', r.out);

  console.log('\n## Instalación nueva (volumen vacío, como bootstrap.ps1 tras init.sql)');
  retirar(NOMBRE);
  NOMBRE = `mailhub-prueba-mig-${crypto.randomBytes(4).toString('hex')}`;
  arrancar();
  const copiasNueva = path.join(TMP, 'backups-nueva');
  const anteriores = path.join(TMP, 'antes-de-007');
  fs.mkdirSync(anteriores);
  for (const m of MIGRACIONES.filter((m) => m < '007')) fs.copyFileSync(path.join(RAIZ, 'sql', 'migrations', `${m}.sql`), path.join(anteriores, `${m}.sql`));
  r = migrate('-MigrationsDir', anteriores, '-BackupDir', copiasNueva);
  ok(r.status === 0 && /Aplicada 001-adjuntos/.test(r.out) && !/Copia de seguridad/.test(r.out) && !fs.existsSync(copiasNueva),
    'aplica 001-adjuntos sin copia de seguridad (bandeja vacía)', r.out);

  console.log('\n## La 007 con inline skipped sin veredicto ya existentes (#291)');
  const correo007 = (mid, acciones) => valor(`SELECT mail.upsert_email('${JSON.stringify({ provider: 'gmail', account: 'fake.gmail@example.test', message_id: mid,
      subject: `Boletin fake ${mid}`, from_addr: 'boletin@tienda.example.test', has_attachments: true, received_at: '2026-10-03T10:00:00Z' })}');
    SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${id(mid)}, 'actions', '${JSON.stringify(acciones)}'::jsonb));`, 'mail_app');
  const FWD = { action: 'forward', payload: { to: ['contabilidad@example.test'] }, rule: 'prueba' };
  const viejo = (parte, letra) => ({ part_index: parte, filename: 'pixel.gif', is_inline: true, size_bytes: 43, sha256: sha(letra), status: 'skipped', reason: 'tracking_pixel' });
  correo007('mig-20', [FWD, { action: 'mark_read', rule: 'prueba' }]);
  valor(reg('mig-20', [viejo(0, '1'), { ...viejo(1, '2'), reason: 'icon' }]), 'mail_app');
  correo007('mig-21', [FWD]);
  valor(reg('mig-21', [viejo(0, '3')]), 'mail_app');
  valor(`UPDATE mail.actions SET status = 'error', attempts = 1, last_error = 'fallo fake del proveedor' WHERE email_id = ${id('mig-21')};`);
  correo007('mig-22', [FWD]);
  valor(reg('mig-22', [viejo(0, '4')]), 'mail_app');
  valor(`UPDATE mail.actions SET status = 'error', attempts = 99, last_error = 'bloqueado por antivirus' WHERE email_id = ${id('mig-22')};`);
  correo007('mig-23', [FWD]);
  valor(reg('mig-23', [{ part_index: 0, filename: 'paquete.zip', size_bytes: 100, sha256: sha('5'), storage_path: `adjuntos/${sha('5')}` }]), 'mail_app');
  valor(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${adj('mig-23', 0)};`);
  valor(fin('mig-23', 0, { status: 'clean', av_engine: 'ClamAV 1.5.4/fake' }), 'mail_app');
  valor(`UPDATE mail.attachments SET status = 'extracting' WHERE id = ${adj('mig-23', 0)};`);
  valor(fin('mig-23', 0, { status: 'skipped', reason: 'archive' }), 'mail_app');
  const estado007 = () => valor(`SELECT string_agg(e.message_id || ':' || x.action || '=' || x.status || '/' || x.attempts || '/' || coalesce(x.last_error, ''), ' ; '
      ORDER BY e.message_id, x.action) FROM mail.actions x JOIN mail.emails e ON e.id = x.email_id WHERE e.message_id LIKE 'mig-2%';`);
  const alertas007 = () => valor("SELECT count(*) || ' ' || coalesce(string_agg(DISTINCT e.message_id, ',' ORDER BY e.message_id), '') FROM mail.notifications n JOIN mail.emails e ON e.id = n.email_id WHERE n.message LIKE '%se descartaron sin pasar por el antivirus%';");
  r = migrate('-NoBackup');
  ok(r.status === 0 && /Aplicada 007-/.test(r.out), 'aplica la 007 sobre una base con inline skipped sin veredicto', r.out);
  const BLOQUEO_007 = 'bloqueado: adjuntos inline sin escanear';
  const tras007 = estado007();
  ok(tras007 === [`mig-20:forward=error/99/${BLOQUEO_007}`, 'mig-20:mark_read=pending/0/', `mig-21:forward=error/99/${BLOQUEO_007}`,
    'mig-22:forward=error/99/bloqueado por antivirus', 'mig-23:forward=pending/0/'].join(' ; '),
    'los forward pendientes (o en error reintentable) de esos correos pasan a error (fail-closed); el ya bloqueado, el mark_read y el del skipped de la extracción no cambian', tras007);
  ok(alertas007() === '2 mig-20,mig-21', 'una alerta antivirus por correo bloqueado que explica que hay adjuntos sin escanear', alertas007());
  valor(fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', MIGRACIONES.find((m) => m.startsWith('007-')) + '.sql'), 'utf8'));
  ok(estado007() === tras007 && alertas007() === '2 mig-20,mig-21', 'la 007 es idempotente: aplicarla otra vez no cambia nada ni repite alertas');
  ok(valor("SELECT string_agg(version, ',' ORDER BY version) FROM mail.schema_migrations;") === MIGRACIONES.join(','), 'quedan registradas en mail.schema_migrations');
}

main()
  .catch((error) => { fallos++; console.log(`FALLO ${error.message}`); })
  .finally(() => {
    retirar(NOMBRE);
    const quedan = retirados.flatMap((r) => r.quedan);
    ok(quedan.length === 0 && retirados.every((r) => r.vols.length === 1),
      `sin contenedores ni volúmenes de la prueba (${retirados.length} contenedores y ${retirados.flatMap((r) => r.vols).length} volúmenes anónimos borrados)`,
      `quedan: ${quedan.join(', ')}; volúmenes: ${JSON.stringify(retirados)}`);
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
    process.exitCode = fallos ? 1 : 0;
  });
