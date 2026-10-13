#!/usr/bin/env node
// Prueba del workflow 09 (antivirus de adjuntos, #48; caída del antivirus sin gastar intentos, #200; conexión
// cortada por clamav-rest, #231) y de la
// migración 004 (C6, #51) en un proyecto efímero
// (mailhub-prueba-09-<hex>) levantado desde el docker-compose.yml real con perfil av y sin puertos publicados:
// Postgres con las migraciones aplicadas por scripts/migrate.ps1, n8n con 09 importado y ClamAV con su propio
// volumen de firmas. Al terminar elimina contenedores, redes y volúmenes del proyecto. No toca el stack.
// Los adjuntos (EICAR incluido) se generan dentro del contenedor de n8n; nunca en el disco de Windows.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido, n8n propio con turno, clamd compartido y un clamav-rest propio; "clamd parado" para el proxy de clamd de
// la prueba. Con --efimero levanta el proyecto efímero completo como antes.
// Uso (Windows, Docker Desktop): node tests/av/probar-09.js [--efimero] [--semilla <volumen de firmas>] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');
// Esta prueba reenvía: activa los reenvíos (D35, #659) como haría el usuario con scripts/reenvios.ps1 -Activar.
const REENVIOS = require('../lib/reenvios');
const { esperarPublicacion } = require('../lib/publicacion-n8n');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const WORKFLOW = path.join(RAIZ, 'workflows', '09-antivirus-adjuntos.json');
const PROYECTO = `mailhub-prueba-09-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-09-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = {
  pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1`, clamd: `${PROYECTO}-clamd-1`,
  rest: `${PROYECTO}-clamav-rest-1`, freshclam: `${PROYECTO}-freshclam-1`,
};
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const ID09 = 'mhAntivirusAdj09';
const DIR = '/home/node/.n8n-files/prueba-09';
const CUENTA = 'prueba.av@example.test';
const VACIO = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SEMILLA = argumento('--semilla');
const SALIDA = argumento('--salida');

let fallos = 0;
const lineas = [];
function log(texto = '') {
  const limpio = String(texto).split(TMP).join('<tmp>').split(RAIZ).join('<repo>');
  lineas.push(limpio);
  console.log(limpio);
}
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const segundos = (t) => ((Date.now() - t) / 1000).toFixed(1);

function ejecutar(cmd, args, { entrada, tiempo = 0 } = {}) {
  return new Promise((resolver) => {
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: tiempo, windowsHide: true },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, opciones) => ejecutar('docker', args, opciones);
const compose = (args, opciones) => docker(['compose', '--project-directory', RAIZ, '-f', COMPOSE, '-f', OVERRIDE,
  '--env-file', ENV, '-p', PROYECTO, '--profile', 'av', ...args], opciones);

async function salud(contenedor) {
  const r = await docker(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', contenedor]);
  return r.status === 0 ? r.out.trim() : 'ausente';
}
async function esperarSalud(contenedores, maxMs = 180000) {
  const t = Date.now();
  const pendientes = new Set(contenedores);
  while (pendientes.size && Date.now() - t < maxMs) {
    for (const c of [...pendientes]) if ((await salud(c)) === 'healthy') pendientes.delete(c);
    if (pendientes.size) await dormir(1000);
  }
  return { ok: pendientes.size === 0, s: segundos(t), faltan: [...pendientes] };
}

// SQL con psql dentro del contenedor (socket local). Usuario: superusuario de la prueba o mail_app / mail_reader.
async function sql(texto, usuario = 'prueba') {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', S ? S.usuario(usuario) : usuario, '-d', DB], { entrada: texto });
  return { ok: r.status === 0, out: r.out.trim(), err: r.err.trim() };
}
async function valor(texto, usuario) {
  const r = await sql(texto, usuario);
  if (!r.ok) throw new Error(`SQL (${usuario || 'prueba'}): ${r.err}\n${texto}`);
  return r.out;
}
const filas = async (texto, usuario) => {
  const out = await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, usuario);
  return JSON.parse(out);
};
const lit = (obj) => `$j$${JSON.stringify(obj)}$j$::jsonb`;

let secuencia = 0;
async function correo(clave, conAdjuntos = true) {
  secuencia++;
  return Number(await valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', 'prueba-09-${secuencia}-${clave}', 'proveedor@example.test', 'Prueba 09 ${clave}',
            'Correo fake de la prueba del antivirus (example.test).', ${conAdjuntos}, now()) RETURNING id;`));
}
async function accion(emailId, tipo, extra = '') {
  const payload = tipo === 'forward' ? `'{"to": "destino@example.test"}'` : tipo === 'add_labels' ? `'{"labels": ["prueba-09"]}'` : `'{}'`;
  return Number(await valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source${extra ? ', status, attempts, updated_at' : ''})
    VALUES ('gmail', '${CUENTA}', ${emailId ?? 'NULL'}, '${tipo}', ${payload}, 'manual'${extra}) RETURNING id;`));
}
async function registrar(emailId, adjuntos) {
  return JSON.parse(await valor(`SELECT mail.register_attachments(${lit({ email_id: emailId, attachments: adjuntos })});`, 'mail_app'));
}
const reclamarAcciones = async () => (await filas('SELECT id, action FROM mail.claim_actions(100)', 'mail_app')).map((a) => a.id);
const adjunto = async (emailId, parte = 0) => (await filas(`SELECT id, status, status_reason, av_engine, av_signature, av_scanned_at, attempts, last_error, storage_path
  FROM mail.attachments WHERE email_id = ${emailId} AND part_index = ${parte}`))[0];

async function ejecutar09() {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${ID09}`, '--rawOutput'], { tiempo: 900000 });
  const ms = Date.now() - t;
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-600));
  return { ms, datos, error, runData: datos?.data?.resultData?.runData ?? {} };
}
// Importa sobre 09 una copia modificada (mismo id); restaurar09 vuelve a importar la del repo.
async function importarCopia(nombre, cambiar) {
  const wf = JSON.parse(fs.readFileSync(WORKFLOW, 'utf8'));
  cambiar((n) => wf.nodes.find((x) => x.name === n));
  const copia = path.join(TMP, `${nombre}.json`);
  fs.writeFileSync(copia, JSON.stringify(wf));
  await docker(['cp', copia, `${C.n8n}:/tmp/${nombre}.json`]);
  const r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/tmp/${nombre}.json`]);
  if (r.status !== 0) throw new Error(`import de ${nombre}: ${r.err}`);
}
const restaurar09 = () => docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/import/workflows/09-antivirus-adjuntos.json']);
const regM = (nombre) => ({ part_index: 0, filename: nombre, size_bytes: M[nombre].bytes, sha256: M[nombre].sha256, storage_path: M[nombre].storage_path });
const tamanos = async () => {
  const r = await docker(['exec', C.n8n, 'sh', '-c', `cd ${DIR} && stat -c '%s %n' *`]);
  return Object.fromEntries(r.out.trim().split('\n').filter(Boolean).map((l) => { const [s, n] = l.split(' '); return [n, Number(s)]; }));
};

const E = {};
let M = {};
let MOTOR = null;
let edadFirmasDias = null;

const pasos = {
  async preparar() {
    log(`# Prueba del workflow 09 y la migracion 004 (#48): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    if (COMPARTIDO) return;
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const config = await compose(['config', '--format', 'json']);
    const servicios = JSON.parse(config.out).services;
    const publicados = Object.entries(servicios).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(config.status === 0 && publicados.length === 0, 'proyecto sin puertos publicados (postgres y n8n con ports: !reset [])', publicados.join(', '));
    if (SEMILLA) {
      const imagen = servicios.clamd.image;
      const vol = `${PROYECTO}_clam_db`;
      await docker(['volume', 'create', '--label', `com.docker.compose.project=${PROYECTO}`, '--label', 'com.docker.compose.volume=clam_db', vol]);
      const r = await docker(['run', '--rm', '-v', `${SEMILLA}:/de:ro`, '-v', `${vol}:/a`, '--entrypoint', 'cp', imagen, '-a', '/de/.', '/a/']);
      ok(r.status === 0, `firmas copiadas de ${SEMILLA} (sin descarga)`, r.err);
    }
  },

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios; clamd de mailhub-pruebas con clamav-rest propio (proxy de clamd parable)');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-09', servicios: ['clamav'], parables: ['clamd', 'clamav-rest'], semilla: SEMILLA, log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C);
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      ok(await valor('SELECT 1;') === '1', 'postgres responde');
      return;
    }
    log('\n## Arranque (postgres, n8n, freshclam, clamd, clamav-rest)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '1200'], { tiempo: 1300000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
    const m = await valor("SELECT 1;");
    ok(m === '1', 'postgres responde');
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 001-adjuntos/.test(r.out) && /Aplicada 004-antivirus-reenvios/.test(r.out),
      'aplica 001-adjuntos y 004-antivirus-reenvios', r.out.trim());
    await valor(REENVIOS.ACTIVAR);
    const versiones = (await valor("SELECT string_agg(version, ',' ORDER BY version) FROM mail.schema_migrations;")).split(',');
    ok(versiones.includes('001-adjuntos') && versiones.includes('004-antivirus-reenvios'),
      `mail.schema_migrations incluye 001-adjuntos y 004-antivirus-reenvios: ${versiones.join(',')}`);
    await valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal'),
      ('outlook', 'equipo@empresa.example.test', 'm365');`);
  },

  async sqlC6() {
    log('\n## C6 (#51): claim_actions retiene reenvios con adjuntos registrados sin veredicto limpio; el resto igual');
    const sin = await correo('c6-sin-adjuntos', false);
    const pend = await correo('c6-adjunto-pendiente');
    const noReg = await correo('c6-adjuntos-sin-registrar');
    await registrar(pend, [{ part_index: 0, filename: 'factura.pdf', size_bytes: 10, sha256: 'a'.repeat(64), storage_path: 'c6/factura.pdf' }]);
    const ids = {
      fwdSin: await accion(sin, 'forward'), lblSin: await accion(sin, 'add_labels'),
      fwdPend: await accion(pend, 'forward'), lblPend: await accion(pend, 'add_labels'), leido: await accion(pend, 'mark_read'),
      archivar: await accion(pend, 'archive'), borrador: await accion(pend, 'draft_reply'), nuevo: await accion(null, 'draft_new'),
      fwdNoReg: await accion(noReg, 'forward'),
      fwdReintento: await accion(pend, 'forward', ", 'error', 1, now() - interval '10 minutes'"),
      lblReintento: await accion(pend, 'add_labels', ", 'error', 1, now() - interval '10 minutes'"),
    };
    const reclamadas = new Set(await reclamarAcciones());
    const esperadas = ['fwdSin', 'lblSin', 'lblPend', 'leido', 'archivar', 'borrador', 'nuevo', 'lblReintento', 'fwdNoReg'];
    const retenidas = ['fwdPend', 'fwdReintento'];
    ok(esperadas.every((k) => reclamadas.has(ids[k])), 'se reclaman igual: etiquetas, leido, archivar, borradores, draft_new, reintento de etiquetas y forward sin adjuntos',
      esperadas.filter((k) => !reclamadas.has(ids[k])).join(', '));
    ok(reclamadas.has(ids.fwdNoReg), '004 aplicada y sin 08: el forward de un correo con has_attachments y sin filas de adjuntos sale como antes');
    ok(retenidas.every((k) => !reclamadas.has(ids[k])), 'no se reclaman: forward con un adjunto registrado en pending ni su reintento',
      retenidas.filter((k) => reclamadas.has(ids[k])).join(', '));
    ok(reclamadas.size === esperadas.length, `exactamente ${esperadas.length} acciones reclamadas`, String(reclamadas.size));

    const def = await valor("SELECT pg_get_functiondef('mail.claim_actions(int)'::regprocedure);");
    ok(/a\.action <> 'forward' OR NOT EXISTS/.test(def) && /RETURNS TABLE\(id bigint, provider text, account text, action text, payload jsonb, email jsonb\)/.test(def.replace(/\s+/g, ' ')),
      'misma firma de retorno (el JSON de 04 no cambia) y filtro C6 en el WHERE');
    ok(await valor("SELECT has_function_privilege('mail_app', 'mail.claim_actions(int)', 'EXECUTE');") === 't', 'mail_app conserva EXECUTE sobre claim_actions');
    await valor('DELETE FROM mail.emails WHERE id IN (' + [sin, pend, noReg].join(',') + "); DELETE FROM mail.actions WHERE action = 'draft_new';");
  },

  async sqlFunciones() {
    log('\n## Funciones nuevas de la 004 y guardas de la 001');
    const hace = (dias) => new Date(Date.now() - dias * 86400000).toISOString();
    const comprobar = (p) => valor(`SELECT mail.check_av_signatures(${lit(p)});`, 'mail_app').then(JSON.parse);
    let r = await comprobar({ av_engine: 'ClamAV 1.5.4/1/fake', db_date: hace(1), max_age_days: 3 });
    ok(r.stale === false && r.alerted === false, 'firmas de hace 1 dia con limite 3: sin alerta', JSON.stringify(r));
    r = await comprobar({ av_engine: 'ClamAV 1.5.4/1/fake', db_date: hace(5), max_age_days: 3 });
    ok(r.stale === true && r.alerted === true, 'firmas de hace 5 dias: alerta antivirus_firmas_desactualizadas', JSON.stringify(r));
    r = await comprobar({ av_engine: 'ClamAV 1.5.4/1/fake', db_date: 'no es fecha', max_age_days: 3 });
    ok(r.stale === true && r.alerted === false, 'fecha ilegible cuenta como desactualizada, pero no repite la alerta en 24 h', JSON.stringify(r));
    ok(await valor("SELECT count(*) || ' ' || count(*) FILTER (WHERE email_id IS NULL) FROM mail.notifications WHERE rule = 'antivirus_firmas_desactualizadas';") === '1 1',
      'una sola alerta, sin correo asociado (email_id NULL)');
    const fuera = await sql(`SELECT mail.check_av_signatures(${lit({ db_date: hace(1), max_age_days: 99 })});`, 'mail_app');
    ok(!fuera.ok && /entre 0 y 30/.test(fuera.err), 'max_age_days fuera de rango: error', fuera.err);
    const lector = await sql(`SELECT mail.check_av_signatures(${lit({})}), mail.reuse_clean_scan(1), mail.attachment_neutralized(1);`, 'mail_reader');
    ok(!lector.ok && /permission denied/.test(lector.err), 'mail_reader no ejecuta las funciones nuevas', lector.err);
    await valor("DELETE FROM mail.notifications WHERE rule = 'antivirus_firmas_desactualizadas';");

    // Deduplicación: A limpio; B (mismo sha256) reutiliza el veredicto y copia av_scanned_at; C, con el escaneo
    // de A de hace 25 h, ya no reutiliza (ni a través de B).
    const e = await correo('dedupe-sql');
    const sha = 'b'.repeat(64);
    await registrar(e, [0, 1, 2].map((p) => ({ part_index: p, filename: `d${p}.bin`, size_bytes: 20, sha256: sha, storage_path: `sql/d${p}.bin` })));
    const id = async (p) => (await adjunto(e, p)).id;
    const [a, b2, c] = [await id(0), await id(1), await id(2)];
    await valor(`UPDATE mail.attachments SET status = 'error' WHERE id = ${c};`);
    await filas("SELECT id FROM mail.claim_attachments('pending', 'scanning', 10)", 'mail_app');
    await valor(`SELECT mail.finish_attachment(${lit({ id: a, status: 'clean', av_engine: 'ClamAV prueba' })});`, 'mail_app');
    ok(await valor(`SELECT mail.reuse_clean_scan(${b2});`, 'mail_app') === 't', 'reuse_clean_scan: B pasa a clean sin escanear');
    const [fa, fb] = [await adjunto(e, 0), await adjunto(e, 1)];
    ok(fb.status === 'clean' && fb.status_reason === 'dedupe_24h' && fb.av_scanned_at === fa.av_scanned_at && fb.av_engine === 'ClamAV prueba',
      'B: clean/dedupe_24h con el av_scanned_at y av_engine de A', JSON.stringify(fb));
    await valor(`UPDATE mail.attachments SET av_scanned_at = now() - interval '25 hours' WHERE id IN (${a}, ${b2});
                 UPDATE mail.attachments SET status = 'pending' WHERE id = ${c};`);
    await filas("SELECT id FROM mail.claim_attachments('pending', 'scanning', 10)", 'mail_app');
    ok(await valor(`SELECT mail.reuse_clean_scan(${c});`, 'mail_app') === 'f', 'C: el escaneo de referencia tiene 25 h -> no reutiliza (encadenar no alarga la ventana)');
    ok(await valor(`SELECT mail.reuse_clean_scan(${a});`, 'mail_app') === 'f', 'reuse_clean_scan sobre un adjunto que no esta en scanning: false');

    const sinVeredicto = await sql(`UPDATE mail.attachments SET status = 'clean' WHERE id = ${c};`, 'mail_app');
    ok(!sinVeredicto.ok && /scanning -> clean no permitida sin veredicto/.test(sinVeredicto.err),
      'scanning -> clean directo sin veredicto, rechazado por el trigger (019, #337): 09 cierra con finish_scan', sinVeredicto.err);
    const e2 = await correo('guarda-sql');
    await registrar(e2, [{ part_index: 0, filename: 'g.bin', size_bytes: 1, sha256: 'c'.repeat(64), storage_path: 'sql/g.bin' }]);
    const g = (await adjunto(e2)).id;
    const guarda = await sql(`UPDATE mail.attachments SET status = 'clean' WHERE id = ${g};`, 'mail_app');
    ok(!guarda.ok && /sin veredicto del antivirus/.test(guarda.err), 'trigger de la 001: pending -> clean sin veredicto, rechazado', guarda.err);

    await filas("SELECT id FROM mail.claim_attachments('pending', 'scanning', 10)", 'mail_app');
    await valor(`SELECT mail.finish_attachment(${lit({ id: g, status: 'infected', av_signature: 'Prueba.Firma' })});`, 'mail_app');
    ok(await valor(`SELECT mail.attachment_neutralized(${g});`, 'mail_app') === 't'
      && await valor(`SELECT storage_path IS NULL FROM mail.attachments WHERE id = ${g};`) === 't', 'attachment_neutralized: infected -> storage_path NULL');
    ok(await valor(`SELECT mail.attachment_neutralized(${g}), mail.attachment_neutralized(${a});`, 'mail_app') === 'f|f',
      'attachment_neutralized: no repite y no toca adjuntos limpios');

    // Caída del antivirus: espera creciente, alerta como mucho una por hora y cierre "deferred" sin gastar intentos.
    const espera = () => valor('SELECT mail.av_wait_state();', 'mail_app').then(JSON.parse);
    const informar = (p) => valor(`SELECT mail.av_report(${lit({ base_min: 5, max_min: 60, ...p })});`, 'mail_app').then(JSON.parse);
    const minutos = async () => Number(await valor('SELECT round(extract(epoch FROM retry_after - now()) / 60) FROM mail.av_service;'));
    const alertasCaida = async () => Number(await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'antivirus_no_disponible';"));
    ok((await espera()).wait === false, 'av_wait_state con el antivirus disponible: wait false');
    const esperas = [];
    for (let n = 1; n <= 6; n++) {
      if (n === 4) await valor("UPDATE mail.av_service SET last_alert_at = now() - interval '61 minutes';");
      const rep = await informar({ ok: false, error: `prueba caida ${n}` });
      esperas.push(await minutos());
      if (n === 1) ok(rep.available === false && rep.failures === 1 && rep.alerted === true, 'primer fallo: caido, failures 1 y alerta', JSON.stringify(rep));
      const w = await espera();
      if (n === 1) ok(w.wait === true && w.alerted === false, 'dentro de la espera: wait true y sin repetir la alerta', JSON.stringify(w));
      await valor("UPDATE mail.av_service SET retry_after = now() - interval '1 second';");
    }
    ok(esperas.join(',') === '5,10,20,40,60,60', 'espera creciente entre comprobaciones: 5, 10, 20, 40, 60 y 60 min (tope)', esperas.join(','));
    ok(await alertasCaida() === 2, 'alertas antivirus_no_disponible: una al caer y otra pasada una hora (no una por fallo)', String(await alertasCaida()));
    await valor("UPDATE mail.av_service SET retry_after = now() + interval '30 minutes', last_alert_at = now() - interval '61 minutes';");
    const w2 = await espera();
    ok(w2.wait === true && w2.alerted === true && await alertasCaida() === 3, 'en espera y pasada una hora: av_wait_state repite la alerta', JSON.stringify(w2));
    const vuelve = await informar({ ok: true });
    ok(vuelve.available === true && vuelve.was_down === true && (await espera()).wait === false
      && await valor('SELECT failures || coalesce(down_since::text, \'-\') FROM mail.av_service;') === '0-', 'av_report ok: vuelve a disponible y reinicia los fallos');
    const malos = await sql(`SELECT mail.av_report(${lit({ ok: false, base_min: 0, max_min: 60 })});`, 'mail_app');
    ok(!malos.ok && /base_min entre 1 y 60/.test(malos.err), 'av_report: base_min fuera de rango, error', malos.err);

    const e3 = await correo('aplazado-sql');
    await registrar(e3, [0, 1].map((p) => ({ part_index: p, filename: `p${p}.bin`, size_bytes: 5, sha256: `${p}`.repeat(64), storage_path: `sql/p${p}.bin` })));
    const [p0, p1] = [(await adjunto(e3, 0)).id, (await adjunto(e3, 1)).id];
    await filas("SELECT id FROM mail.claim_attachments('pending', 'scanning', 10)", 'mail_app');
    for (const p of [p0, p1]) {
      await valor(`SELECT mail.finish_scan(${lit({ id: p, status: 'deferred', outage: true, error: 'antivirus no disponible: prueba', base_min: 5, max_min: 60 })});`, 'mail_app');
    }
    const [d0, d1] = [await adjunto(e3, 0), await adjunto(e3, 1)];
    ok(d0.status === 'pending' && d0.attempts === 0 && d1.attempts === 0 && /prueba/.test(d0.last_error), 'finish_scan deferred: vuelve a pending sin gastar el intento', JSON.stringify(d0));
    ok(await valor('SELECT failures FROM mail.av_service;') === '1', 'dos adjuntos aplazados en el mismo lote cuentan un solo fallo del antivirus');
    const fuera2 = await sql(`SELECT mail.finish_scan(${lit({ id: p0, status: 'deferred', error: 'x' })});`, 'mail_app');
    ok(!fuera2.ok && /no está en scanning/.test(fuera2.err), 'finish_scan deferred de un adjunto que no esta en scanning: error', fuera2.err);
    await informar({ ok: true });
    await filas("SELECT id FROM mail.claim_attachments('pending', 'scanning', 10)", 'mail_app');
    await valor(`SELECT mail.finish_scan(${lit({ id: p0, status: 'deferred', outage: false, error: 'carrera' })});`, 'mail_app');
    await valor(`SELECT mail.finish_scan(${lit({ id: p1, status: 'pending', error: 'fallo del archivo' })});`, 'mail_app');
    const [r0, r1] = [await adjunto(e3, 0), await adjunto(e3, 1)];
    ok(r0.attempts === 0 && r1.status === 'pending' && r1.attempts === 1 && await valor('SELECT down_since IS NULL FROM mail.av_service;') === 't',
      'deferred sin outage no marca caida; cualquier otro status va a finish_attachment y gasta el intento', `${r0.attempts} ${r1.status} ${r1.attempts}`);
    const lector2 = await sql('SELECT mail.av_wait_state();', 'mail_reader');
    ok(!lector2.ok && /permission denied/.test(lector2.err), 'mail_reader no ejecuta av_wait_state', lector2.err);
    await valor(`DELETE FROM mail.emails WHERE id IN (${e}, ${e2}, ${e3}); DELETE FROM mail.notifications;`);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app, workflow 09 y adjuntos fake (dentro del contenedor)');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', '/home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-09.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-09.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-09.json']);
    r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/import/workflows/09-antivirus-adjuntos.json']);
    ok(r.status === 0, `workflow ${ID09} importado del repo`, r.status ? r.err : '');
    r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${ID09}`]);
    ok(r.status === 0, `${ID09} publicado como en bootstrap.ps1 (sub-workflow de 13)`, r.status ? r.err || r.out : '');
    const publicacion = await esperarPublicacion((q) => valor(q), [ID09]).then(() => '', (e) => e.message);
    ok(!publicacion, `${ID09} publicado para el nodo Execute Workflow (#656)`, publicacion);

    await docker(['exec', C.n8n, 'mkdir', '-p', '/tmp/t/tests/av', '/tmp/t/scripts/fake-mail']);
    for (const [local, remoto] of [['tests/av/macros.js', 'tests/av/macros.js'], ['tests/av/archivos-09.js', 'tests/av/archivos-09.js'],
      ['tests/av/proxy-corte.js', 'tests/av/proxy-corte.js'],
      ['scripts/fake-mail/binarios.js', 'scripts/fake-mail/binarios.js'], ['scripts/fake-mail/eicar.js', 'scripts/fake-mail/eicar.js']]) {
      await docker(['cp', path.join(RAIZ, local), `${C.n8n}:/tmp/t/${remoto}`]);
    }
    r = await docker(['exec', '-u', 'node', C.n8n, 'node', '/tmp/t/tests/av/archivos-09.js', DIR, 'prueba-09']);
    M = r.status === 0 ? JSON.parse(r.out) : {};
    ok(r.status === 0 && Object.keys(M).length === 19, `19 adjuntos fake generados en el contenedor (${DIR})`, r.err);
    ok(M['vacio.txt']?.bytes === 0 && M['vacio.txt']?.sha256 === VACIO && M['grande.bin']?.bytes > 25 * 1024 * 1024
      && M['limpio.pdf']?.sha256 === M['limpio-copia.pdf']?.sha256, 'manifiesto: vacio de 0 bytes, grande > 25 MiB, copia con el mismo sha256');
  },

  async primeraEjecucion() {
    log('\n## Ejecucion 1: veredictos, alertas, neutralizacion y reenvios');
    const reg = (nombre, parte = 0, extra = {}) => ({ part_index: parte, filename: nombre, declared_mime: 'application/octet-stream',
      size_bytes: M[nombre].bytes, sha256: M[nombre].sha256, storage_path: M[nombre].storage_path, ...extra });
    for (const [clave, adjuntos] of Object.entries({
      limpio: [reg('limpio.pdf')], eicar: [reg('eicar.com')], eicarZip: [reg('eicar.zip')],
      cifrados: [reg('cifrado.zip'), reg('cifrado.pdf', 1)], macros: [reg('macros.docm')], vacio: [reg('vacio.txt')],
      grande: [reg('grande.bin')], integridad: [reg('integridad.txt', 0, { sha256: 'd'.repeat(64) })],
      sinBinario: [reg('limpio.pdf', 0, { storage_path: 'prueba-09/no-existe.pdf' }), reg('limpio.pdf', 1, { storage_path: 'prueba-09/con espacio.pdf' }),
        reg('limpio.pdf', 2, { storage_path: null })],
      reenvio: [reg('reenvio.txt')],
      // Mismo archivo que otro correo (08 nombra el archivo por sha256): mismo contenido y mismo veredicto.
      eicarCompartido: [reg('eicar.com')], limpioCompartido: [reg('limpio.pdf')],
    })) {
      E[clave] = await correo(clave);
      await registrar(E[clave], adjuntos);
    }
    const fwdLimpio = await accion(E.reenvio, 'forward');
    const lblLimpio = await accion(E.reenvio, 'add_labels');
    const fwdEicar = await accion(E.eicar, 'forward');
    let reclamadas = await reclamarAcciones();
    ok(reclamadas.length === 1 && reclamadas[0] === lblLimpio, 'antes de 09: solo se reclama la etiqueta; los dos forward quedan retenidos (C6)', JSON.stringify(reclamadas));
    await valor(`UPDATE mail.actions SET status = 'done' WHERE id = ${lblLimpio};`);

    const r = await ejecutar09();
    ok(!r.error, `09 termina sin error en ${(r.ms / 1000).toFixed(1)} s (15 adjuntos, uno de 26 MiB)`, r.error || '');
    const v = await filas('SELECT version FROM (SELECT DISTINCT av_engine AS version FROM mail.attachments WHERE av_engine IS NOT NULL) x');
    MOTOR = v.length === 1 ? v[0].version : null;
    ok(/^ClamAV \d+\.\d+\.\d+\/\d+\/\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/.test(MOTOR || ''), `av_engine (motor/base/fecha): ${MOTOR}`);
    const m = /\/\w{3} (\w{3}) +(\d+) (\d\d):(\d\d):(\d\d) (\d{4})$/.exec(MOTOR || '');
    if (m) edadFirmasDias = (Date.now() - Date.parse(`${m[1]} ${m[2]} ${m[6]} ${m[3]}:${m[4]}:${m[5]} UTC`)) / 86400000;

    const espera = async (clave, parte, status, reason, firma, texto) => {
      const f = await adjunto(E[clave], parte);
      const bien = f && f.status === status && (reason === undefined || f.status_reason === reason)
        && (firma === undefined || (firma === null ? f.av_signature === null : firma.test(f.av_signature || '')));
      ok(bien, texto, JSON.stringify({ status: f?.status, reason: f?.status_reason, firma: f?.av_signature, error: f?.last_error, intentos: f?.attempts }));
      return f;
    };
    const limpio = await espera('limpio', 0, 'clean', null, null, 'PDF limpio -> clean');
    ok(limpio.av_engine === MOTOR && limpio.av_scanned_at, 'PDF limpio con av_engine y av_scanned_at');
    await espera('eicar', 0, 'infected', 'firma', /Eicar/i, 'EICAR suelto -> infected con av_signature');
    await espera('eicarZip', 0, 'infected', 'firma', /Eicar/i, 'EICAR dentro de ZIP -> infected con av_signature');
    await espera('cifrados', 0, 'unscannable', 'encrypted', /^Heuristics\.Encrypted\.Zip$/, 'ZIP cifrado -> unscannable/encrypted');
    await espera('cifrados', 1, 'unscannable', 'encrypted', /^Heuristics\.Encrypted\.PDF$/, 'PDF cifrado -> unscannable/encrypted');
    await espera('macros', 0, 'infected', 'macros', /^Heuristics\.OLE2\.ContainsMacros/, 'DOCX con macros fake -> infected/macros (D6)');
    await espera('vacio', 0, 'clean', 'empty', null, 'archivo de 0 bytes -> clean/empty sin consultar al antivirus');
    await espera('grande', 0, 'unscannable', 'too_large', undefined, 'archivo de 26 MiB -> unscannable/too_large (413)');
    await espera('integridad', 0, 'error', 'integridad', undefined, 'sha256 distinto del registrado -> error/integridad');
    await espera('sinBinario', 0, 'error', 'sin_binario', undefined, 'archivo inexistente -> error/sin_binario');
    await espera('sinBinario', 1, 'error', 'sin_binario', undefined, 'storage_path con espacio (no pasa el filtro) -> error/sin_binario');
    await espera('sinBinario', 2, 'error', 'sin_binario', undefined, 'storage_path NULL -> error/sin_binario');
    ok(await valor("SELECT count(*) FROM mail.attachments WHERE status = 'scanning';") === '0', 'ningun adjunto queda en scanning');

    const alertas = await filas("SELECT email_id, message FROM mail.notifications WHERE rule = 'antivirus' ORDER BY id");
    const conAlerta = new Set(alertas.map((a) => Number(a.email_id)));
    ok(['eicar', 'eicarZip', 'cifrados', 'macros', 'grande', 'eicarCompartido'].every((k) => conAlerta.has(E[k])) && alertas.length === 7,
      '7 alertas antivirus: 2 EICAR (archivo compartido), EICAR en ZIP, 2 cifrados, macros y el de 26 MiB', alertas.map((a) => a.message).join(' | '));
    ok(!['limpio', 'vacio', 'reenvio', 'limpioCompartido'].some((k) => conAlerta.has(E[k])), 'sin alerta para los limpios');

    const t = await tamanos();
    ok(t['eicar.com'] === 0 && t['eicar.zip'] === 0 && t['macros.docm'] === 0, 'binarios infectados sobrescritos con 0 bytes (D15)', JSON.stringify(t));
    ok(t['cifrado.zip'] > 0 && t['cifrado.pdf'] > 0 && t['limpio.pdf'] > 0 && t['grande.bin'] > 0, 'no escaneables y limpios conservan el binario');
    const compartidos = await filas(`SELECT email_id, status, storage_path FROM mail.attachments WHERE email_id IN (${E.eicar}, ${E.eicarCompartido}, ${E.limpio}, ${E.limpioCompartido}) ORDER BY email_id`);
    const de = (k) => compartidos.find((f) => Number(f.email_id) === E[k]);
    ok(de('eicar').status === 'infected' && de('eicarCompartido').status === 'infected' && !de('eicar').storage_path && !de('eicarCompartido').storage_path
      && t['eicar.com'] === 0, 'archivo compartido infectado: los dos adjuntos infected, neutralizados y el archivo a 0 bytes', JSON.stringify(compartidos));
    ok(de('limpio').status === 'clean' && de('limpioCompartido').status === 'clean' && de('limpioCompartido').storage_path === M['limpio.pdf'].storage_path
      && t['limpio.pdf'] === M['limpio.pdf'].bytes, 'archivo compartido limpio: los dos clean y el archivo intacto');
    ok(await valor(`SELECT string_agg(DISTINCT coalesce(storage_path, 'NULL'), ',') FROM mail.attachments WHERE status = 'infected';`) === 'NULL',
      'infected: storage_path NULL tras neutralizar');
    const inicio = (nodo) => Math.min(...(r.runData[nodo] || []).map((x) => x.startTime));
    const fin = (nodo) => Math.max(...(r.runData[nodo] || []).map((x) => x.startTime + x.executionTime));
    ok(inicio('Por neutralizar') >= fin('Cerrar adjunto'), 'orden v1: la rama de neutralizacion empieza despues del ultimo Cerrar adjunto',
      `cerrar termina ${fin('Cerrar adjunto')}, neutralizar empieza ${inicio('Por neutralizar')}`);
    const escaneos = (r.runData.Escanear || []).reduce((s, x) => s + (x.data?.main?.[0]?.length || 0), 0);
    ok(escaneos === 10, `10 peticiones a clamav-rest (15 adjuntos - vacio - integridad - 3 sin binario)`, String(escaneos));

    const fi = (await filas(`SELECT status, attempts, last_error FROM mail.actions WHERE id = ${fwdEicar}`))[0];
    ok(fi.status === 'error' && fi.attempts === 99 && fi.last_error === 'bloqueado por antivirus', 'forward del correo con EICAR -> error: bloqueado por antivirus', JSON.stringify(fi));
    reclamadas = await reclamarAcciones();
    ok(reclamadas.length === 1 && reclamadas[0] === fwdLimpio, 'tras 09: se reclama el forward del correo limpio y no el bloqueado', JSON.stringify(reclamadas));
    const wf = fs.readFileSync(WORKFLOW, 'utf8');
    ok(!/tika/i.test(wf) && /"batchSize": 1/.test(wf), '09 no llama a Tika y escanea de uno en uno (batchSize 1)');
  },

  async deduplicacion() {
    log('\n## Ejecucion 2: deduplicacion (mismo sha256 limpio hace < 24 h)');
    E.dup = await correo('dup');
    await registrar(E.dup, [regM('limpio-copia.pdf')]);
    const r = await ejecutar09();
    ok(!r.error, '09 termina sin error', r.error || '');
    // Referencia: el escaneo limpio más reciente de ese sha256 (limpio.pdf está en dos correos).
    const ultimo = await valor(`SELECT max(av_scanned_at) FROM mail.attachments WHERE email_id IN (${E.limpio}, ${E.limpioCompartido});`);
    const dup = await adjunto(E.dup);
    ok(dup.status === 'clean' && dup.status_reason === 'dedupe_24h' && Date.parse(dup.av_scanned_at) === Date.parse(ultimo) && dup.av_engine === MOTOR,
      'mismo sha256 limpio hace < 24 h -> clean/dedupe_24h sin reescanear, con el av_scanned_at del ultimo escaneo', JSON.stringify(dup));
    ok(!r.runData.Escanear, 'ninguna peticion de escaneo (Escanear no se ejecuta)');
  },

  async caida() {
    log('\n## Ejecuciones 3-12: antivirus caido mas tiempo del que antes agotaba los 5 intentos');
    log('   (el paso del tiempo se simula adelantando mail.av_service.retry_after; no se toca ningun adjunto a mano)');
    E.caido = await correo('caido');
    E.eicarCaida = await correo('eicar-caida');
    await registrar(E.caido, [regM('caido.txt')]);
    await registrar(E.eicarCaida, [regM('eicar-caida.zip')]);
    const vencer = () => valor("UPDATE mail.av_service SET retry_after = now() - interval '1 second' WHERE down_since IS NOT NULL;");
    const servicio = async () => (await filas('SELECT failures, down_since IS NOT NULL AS caido, round(extract(epoch FROM retry_after - now()) / 60)::int AS min, last_error FROM mail.av_service'))[0];
    const alertas = async () => Number(await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'antivirus_no_disponible';"));
    await docker(['stop', '-t', '5', C.clamd]);
    const esperas = [];
    for (let n = 1; n <= 7; n++) {
      if (n === 4) await docker(['stop', '-t', '5', C.rest]);
      if (n === 6) await valor("UPDATE mail.av_service SET last_alert_at = now() - interval '61 minutes';");
      await vencer();
      const r = await ejecutar09();
      const s = await servicio();
      esperas.push(s.min);
      const [f, g] = [await adjunto(E.caido), await adjunto(E.eicarCaida)];
      ok(!r.error && s.failures === n && !r.runData['Reservar adjuntos'] && f.status === 'pending' && f.attempts === 0 && g.status === 'pending' && g.attempts === 0,
        `ejecucion ${n} (${n < 4 ? 'clamd parado' : 'clamd y clamav-rest parados'}): no reserva nada, los adjuntos siguen pending con 0 intentos`,
        `fallos del antivirus ${s.failures}: ${s.last_error}; adjuntos ${f.status}/${f.attempts} y ${g.status}/${g.attempts}`);
    }
    ok(esperas.join(',') === '5,10,20,40,60,60,60', 'espera creciente entre comprobaciones: 5, 10, 20, 40 y 60 min (tope)', esperas.join(','));
    ok(await alertas() === 2, 'alerta antivirus_no_disponible al caer y otra pasada una hora (no una por ejecucion)',
      (await filas("SELECT message FROM mail.notifications WHERE rule = 'antivirus_no_disponible' ORDER BY id")).map((a) => a.message).join(' | '));
    ok(await valor(`SELECT count(*) FROM mail.attachments WHERE email_id IN (${E.caido}, ${E.eicarCaida}) AND (status <> 'pending' OR av_scanned_at IS NOT NULL);`) === '0',
      'nunca error, clean ni veredicto con el antivirus caido');
    let r = await ejecutar09();
    ok(!r.error && r.runData['Estado del antivirus'] && !r.runData['Versión del antivirus'], 'dentro de la espera: ni siquiera consulta clamav-rest');

    await docker(['start', C.clamd]);
    await docker(['start', C.rest]);
    const vuelta = await esperarSalud([C.clamd, C.rest], 300000);
    ok(vuelta.ok, `clamd y clamav-rest vuelven a healthy (${vuelta.s} s)`, vuelta.faltan.join(', '));
    await vencer();
    r = await ejecutar09();
    const s = await servicio();
    const [f, g] = [await adjunto(E.caido), await adjunto(E.eicarCaida)];
    ok(!r.error && !s.caido && s.failures === 0, 'pasada la espera: el antivirus responde y vuelve a disponible', JSON.stringify(s));
    ok(f.status === 'clean' && f.attempts === 1, 'el adjunto limpio termina clean (1 intento, el bueno)', JSON.stringify(f));
    ok(g.status === 'infected' && /Eicar/i.test(g.av_signature || '') && g.attempts === 1 && !g.storage_path, 'el EICAR en ZIP termina infected y neutralizado', JSON.stringify(g));
  },

  async fallosAMitad() {
    log('\n## Fallo al escanear con el antivirus respondiendo (cuenta para el limite) y sin respuesta (caida, no cuenta)');
    E.control = await correo('control');
    await registrar(E.control, [regM('control.txt')]);
    await importarCopia('09-escaneo-sin-respuesta', (nodo) => { nodo('Escanear').parameters.url = 'http://clamav-rest:9/api/v1/scan'; });
    for (let n = 1; n <= 5; n++) {
      const r = await ejecutar09();
      const c = await adjunto(E.control);
      const bien = n < 5 ? c.status === 'pending' : c.status === 'error' && c.status_reason === 'escaneo_fallido';
      ok(!r.error && bien && c.attempts === n && /escaneo fallido con el antivirus disponible/.test(c.last_error || ''),
        `intento ${n}: escaneo sin respuesta y version OK -> ${n < 5 ? 'pending' : 'error/escaneo_fallido'}`, `${c.status}/${c.status_reason}, intentos ${c.attempts}: ${c.last_error}`);
    }
    ok(await valor('SELECT down_since IS NULL FROM mail.av_service;') === 't', 'un fallo atribuible al archivo no marca el antivirus caido');

    E.mitad = await correo('mitad');
    await registrar(E.mitad, [regM('mitad.txt')]);
    await importarCopia('09-cae-a-mitad', (nodo) => {
      nodo('Escanear').parameters.url = 'http://clamav-rest:9/api/v1/scan';
      nodo('Comprobar de nuevo').parameters.url = 'http://clamav-rest:9/api/v1/version';
    });
    let r = await ejecutar09();
    let m = await adjunto(E.mitad);
    ok(!r.error && m.status === 'pending' && m.attempts === 0 && /antivirus no disponible/.test(m.last_error || '')
      && await valor('SELECT failures FROM mail.av_service WHERE down_since IS NOT NULL;') === '1',
      'cae entre la version y el escaneo: vuelve a pending sin gastar el intento y marca el antivirus caido', JSON.stringify(m));
    await restaurar09();
    await valor("UPDATE mail.av_service SET retry_after = now() - interval '1 second';");
    r = await ejecutar09();
    m = await adjunto(E.mitad);
    ok(!r.error && m.status === 'clean' && m.attempts === 1 && await valor('SELECT down_since IS NULL FROM mail.av_service;') === 't',
      'con el antivirus de vuelta: clean al primer intento que cuenta', JSON.stringify(m));
    await valor("DELETE FROM mail.notifications WHERE rule = 'antivirus_no_disponible';");
  },

  async conexionCortada() {
    log('\n## Conexion cortada por clamav-rest (#231): un reintento por una conexion nueva, sin gastar el intento');
    const wf = JSON.parse(fs.readFileSync(WORKFLOW, 'utf8'));
    const http = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest');
    ok(http.length === 4 && http.every((n) => n.parameters.headerParameters?.parameters?.some((h) => h.name === 'Connection' && h.value === 'close')),
      `las ${http.length} llamadas a clamav-rest van con Connection: close (no reutilizan conexiones)`, http.map((n) => n.name).join(', '));
    const LOG = '/tmp/proxy-corte.log';
    // Sin sh -c: pkill -f también coincidiría con la línea de órdenes de ese sh y lo mataría antes del rm.
    const pararProxy = async () => {
      await docker(['exec', C.n8n, 'pkill', '-f', 'proxy-corte.js']);
      await docker(['exec', C.n8n, 'rm', '-f', LOG]);
    };
    // proxy-corte.js corta con un RST las <cortes> primeras peticiones POST nada más llegar sus cabeceras.
    const conProxy = async (cortes, nombre) => {
      await pararProxy();
      await docker(['exec', '-d', '-u', 'node', C.n8n, 'node', '/tmp/t/tests/av/proxy-corte.js', '8181', 'clamav-rest', '8080', String(cortes), LOG, '600']);
      for (let i = 0; i < 40 && !/escuchando/.test((await docker(['exec', C.n8n, 'cat', LOG])).out); i++) await dormir(250);
      await importarCopia(nombre, (nodo) => { for (const n of ['Escanear', 'Reintentar escaneo']) nodo(n).parameters.url = 'http://127.0.0.1:8181/api/v1/scan'; });
    };
    const conexiones = async () => (await docker(['exec', C.n8n, 'cat', LOG])).out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.n);
    const errorDe = (r, nodo) => JSON.stringify(r.runData[nodo]?.[0]?.data?.main?.[0]?.[0]?.json?.error ?? '').slice(0, 200);

    E.cortado = await correo('cortado');
    await registrar(E.cortado, [regM('cortado.txt')]);
    await conProxy(1, '09-corta-una-vez');
    let r = await ejecutar09();
    let c = await adjunto(E.cortado);
    let cx = await conexiones();
    ok(/EPIPE|ECONNRESET|socket hang up/i.test(errorDe(r, 'Escanear')), 'reproducido: el primer envio falla como en #231', errorDe(r, 'Escanear'));
    ok(!r.error && c.status === 'clean' && c.attempts === 1 && !c.last_error,
      'cortada una vez: clean por la conexion nueva, con 1 intento (el de la reserva) y sin error', JSON.stringify(c));
    ok(cx.length === 2 && cx[0].cortada && !cx[1].cortada && cx.every((x) => x.metodo === 'POST' && /^close$/i.test(x.connection || '')),
      'dos conexiones: la primera cortada y la segunda nueva, las dos con Connection: close', JSON.stringify(cx));
    ok((r.runData['Reintentar escaneo']?.[0]?.data?.main?.[0] || []).length === 1, 'Reintentar escaneo envia solo el archivo cortado');

    E.cortadoDos = await correo('cortado-dos');
    await registrar(E.cortadoDos, [regM('cortado-dos.txt')]);
    await conProxy(2, '09-corta-dos-veces');
    r = await ejecutar09();
    c = await adjunto(E.cortadoDos);
    cx = await conexiones();
    ok(!r.error && c.status === 'pending' && c.attempts === 1 && /escaneo fallido con el antivirus disponible: .*(EPIPE|ECONNRESET|socket hang up)/i.test(c.last_error || ''),
      'cortada tambien la conexion nueva: con la version respondiendo cuenta como fallo del archivo (pending, intento 1)', JSON.stringify(c));
    ok(cx.length === 2 && cx.every((x) => x.cortada), 'un solo reintento por ejecucion (dos envios, sin bucles)', JSON.stringify(cx));
    await pararProxy();
    await restaurar09();
    r = await ejecutar09();
    c = await adjunto(E.cortadoDos);
    ok(!r.error && c.status === 'clean' && c.attempts === 2, 'en la siguiente ejecucion, sin cortes: clean en el segundo intento', JSON.stringify(c));

    log('   secuencia real de #231 contra clamav-rest: 24 MiB y justo despues partes.zip, en la misma ejecucion');
    E.secuencia = await correo('secuencia');
    await registrar(E.secuencia, [regM('grande-24mib.bin'), { ...regM('partes.zip'), part_index: 1 }]);
    r = await ejecutar09();
    const [g, p] = [await adjunto(E.secuencia, 0), await adjunto(E.secuencia, 1)];
    ok(!r.error && g.status === 'clean' && g.attempts === 1, '24 MiB aleatorios -> clean', JSON.stringify(g));
    ok(p.status === 'unscannable' && p.status_reason === 'limits_exceeded' && /^Heuristics\.Limits\.Exceeded\.MaxScanSize$/.test(p.av_signature || '') && p.attempts === 1,
      'partes.zip justo despues -> unscannable/limits_exceeded (MaxScanSize), sin EPIPE', JSON.stringify(p));
    ok(!r.runData['Reintentar escaneo'], 'con Connection: close no hizo falta reintentar', errorDe(r, 'Escanear'));
  },

  async firmasDesactualizadas() {
    log('\n## Firmas desactualizadas (simulado con firmas_max_dias = 0)');
    const antes = Number(await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'antivirus_firmas_desactualizadas';"));
    const esperadoAntes = edadFirmasDias !== null && edadFirmasDias > 3 ? 1 : 0;
    ok(antes === esperadoAntes, `con firmas de ${edadFirmasDias?.toFixed(2)} dias y limite 3, alertas previas: ${antes}`);
    const wf = JSON.parse(fs.readFileSync(WORKFLOW, 'utf8'));
    const cfg = wf.nodes.find((n) => n.name === 'Config');
    ok(/firmas_max_dias: 3,/.test(cfg.parameters.jsCode), 'Config de 09: firmas_max_dias 3');
    cfg.parameters.jsCode = cfg.parameters.jsCode.replace('firmas_max_dias: 3,', 'firmas_max_dias: 0,');
    const copia = path.join(TMP, '09-firmas-0.json');
    fs.writeFileSync(copia, JSON.stringify(wf));
    await docker(['cp', copia, `${C.n8n}:/tmp/09-firmas-0.json`]);
    await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/09-firmas-0.json']);
    let r = await ejecutar09();
    const tras1 = await filas("SELECT email_id, message FROM mail.notifications WHERE rule = 'antivirus_firmas_desactualizadas'");
    ok(!r.error && tras1.length === Math.max(1, antes) && tras1.every((a) => a.email_id === null),
      'alerta antivirus_firmas_desactualizadas (sin correo asociado)', tras1.map((a) => a.message).join(' | '));
    r = await ejecutar09();
    ok(!r.error && Number(await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'antivirus_firmas_desactualizadas';")) === tras1.length,
      'segunda ejecucion: no repite la alerta en 24 h');
    await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/import/workflows/09-antivirus-adjuntos.json']);
  },
};

async function limpiar() {
  log('\n## Limpieza');
  if (COMPARTIDO) {
    const r = S ? await S.limpiar() : { ok: true, quedan: [] };
    ok(r.ok, 'sin contenedores, red ni base de la prueba en el entorno compartido (el entorno sigue en marcha)', r.quedan.join(', '));
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }
  const down = await compose(['down', '--remove-orphans', '--timeout', '10'], { tiempo: 300000 });
  const vols = (await docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`])).out.split('\n').filter(Boolean);
  for (const v of vols) await docker(['volume', 'rm', v]);
  const quedan = [
    ...(await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
  ].filter(Boolean);
  ok(down.status === 0 && quedan.length === 0, `sin contenedores, redes ni volumenes de ${PROYECTO} (${vols.length} volumenes borrados)`, quedan.join(', '));
  fs.rmSync(TMP, { recursive: true, force: true });
}

async function main() {
  const t = Date.now();
  let interrumpido = false;
  process.on('SIGINT', () => { interrumpido = true; log('Interrumpido: limpiando...'); });
  try {
    for (const [nombre, paso] of Object.entries(pasos)) {
      if (interrumpido) break;
      try { await paso(); } catch (error) {
        ok(false, `paso ${nombre}`, error.stack || error);
        if (['preparar', 'levantar', 'migrar', 'prepararN8n'].includes(nombre)) break;
      }
    }
  } finally {
    await limpiar();
  }
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${segundos(t)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos === 0 ? 0 : 1);
}

if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status !== 0) {
  console.error('Docker no responde');
  process.exit(1);
}
main();
