#!/usr/bin/env node
// Prueba del workflow 10 (extracción de contenido con Tika, #60, #62, #63 y #341) y de la migración 006 en un proyecto
// efímero (mailhub-prueba-10-<hex>) levantado desde el docker-compose.yml real con los perfiles av y tika y sin
// puertos publicados: Postgres con las migraciones aplicadas por scripts/migrate.ps1, n8n con 09 y 10 publicados,
// ClamAV con su propio volumen de firmas y Tika en ai_net. Los adjuntos son los del manifiesto de fixtures
// (tests/fixtures/generados, se generan si faltan) más los de tests/av/archivos-09.js, que se generan dentro del
// contenedor de n8n (EICAR incluido; nunca en el disco de Windows). Primero pasa 09 y después 10, como en 13.
// Al terminar elimina contenedores, redes y volúmenes del proyecto. No toca el stack.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido, n8n propio con turno y el ClamAV y el Tika compartidos; "tika parado" para el proxy de tika de la prueba.
// Con --efimero levanta el proyecto efímero completo como antes.
// Uso (Windows, Docker Desktop): node tests/tika/probar-10.js [--efimero] [--semilla <volumen de firmas>] [--salida <archivo.txt>]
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
const WORKFLOW = path.join(RAIZ, 'workflows', '10-extraer-contenido.json');
const FIXTURES = path.join(RAIZ, 'tests', 'fixtures', 'generados', 'adjuntos');
const PROYECTO = `mailhub-prueba-10-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-10-'));
const CORRUPTOS = path.join(TMP, 'corruptos');
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1`, tika: `${PROYECTO}-tika-1` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
// Contenedor real de tika (límites y memoria); en modo compartido C.tika es el proxy que la prueba para.
const tikaReal = () => (S ? S.real.tika : C.tika);
const ID09 = 'mhAntivirusAdj09';
const ID10 = 'mhExtraerConte10';
const BASE = '/home/node/.n8n-files';
const CUENTA = 'prueba.tika@example.test';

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
  '--env-file', ENV, '-p', PROYECTO, '--profile', 'av', '--profile', 'tika', ...args], opciones);

async function salud(contenedor) {
  const r = await docker(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', contenedor]);
  return r.status === 0 ? r.out.trim() : 'ausente';
}
async function esperarSalud(contenedor, maxMs = 180000) {
  const t = Date.now();
  while (Date.now() - t < maxMs) {
    if ((await salud(contenedor)) === 'healthy') return { ok: true, s: segundos(t) };
    await dormir(1000);
  }
  return { ok: false, s: segundos(t) };
}

async function sql(texto, usuario = 'prueba') {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', S ? S.usuario(usuario) : usuario, '-d', DB], { entrada: texto });
  return { ok: r.status === 0, out: r.out.trim(), err: r.err.trim() };
}
async function valor(texto, usuario) {
  const r = await sql(texto, usuario);
  if (!r.ok) throw new Error(`SQL (${usuario || 'prueba'}): ${r.err}\n${texto}`);
  return r.out;
}
const filas = async (texto, usuario) => JSON.parse(await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, usuario));
const lit = (obj) => `$j$${JSON.stringify(obj)}$j$::jsonb`;

let secuencia = 0;
async function correo(clave) {
  secuencia++;
  return Number(await valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', 'prueba-10-${secuencia}-${clave}', 'proveedor@example.test', 'Prueba 10 ${clave}',
            'Correo fake de la prueba de extraccion (example.test).', true, now()) RETURNING id;`));
}
// Un correo por adjunto: E[clave] = id del adjunto.
const E = {};
async function registrar(clave, a) {
  const emailId = await correo(clave);
  await valor(`SELECT mail.register_attachments(${lit({ email_id: emailId, attachments: [{ part_index: 0, filename: a.filename,
    declared_mime: 'application/octet-stream', size_bytes: a.bytes, sha256: a.sha256, storage_path: a.storage_path }] })});`, 'mail_app');
  E[clave] = Number(await valor(`SELECT id FROM mail.attachments WHERE email_id = ${emailId} AND part_index = 0;`));
  return E[clave];
}
const adjunto = async (clave) => (await filas(`SELECT id, status, status_reason, extraction_method, extracted_text, pages, attempts, last_error
  FROM mail.attachments WHERE id = ${E[clave]}`))[0];

async function ejecutarWf(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 900000 });
  const ms = Date.now() - t;
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-600));
  return { ms, error, runData: datos?.data?.resultData?.runData ?? {} };
}
const items = (r, nodo) => (r.runData[nodo] || []).reduce((s, x) => s + (x.data?.main?.[0]?.length || 0), 0);
// Importa sobre 10 una copia modificada (mismo id); restaurar10 vuelve a importar la del repo.
async function importarCopia(nombre, cambiar) {
  const wf = JSON.parse(fs.readFileSync(WORKFLOW, 'utf8'));
  cambiar((n) => wf.nodes.find((x) => x.name === n));
  const copia = path.join(TMP, `${nombre}.json`);
  fs.writeFileSync(copia, JSON.stringify(wf));
  await docker(['cp', copia, `${C.n8n}:/tmp/${nombre}.json`]);
  const r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/tmp/${nombre}.json`]);
  if (r.status !== 0) throw new Error(`import de ${nombre}: ${r.err}`);
}
const restaurar10 = () => docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/import/workflows/10-extraer-contenido.json']);
const config = (cambio) => (n) => { const c = n('Config'); c.parameters.jsCode = cambio(c.parameters.jsCode); };

// Adjuntos del manifiesto de fixtures (los mismos bytes que generar.js) y de archivos-09.js (dentro del contenedor).
const F = {};
const fixture = (rel) => {
  const b = fs.readFileSync(path.join(FIXTURES, rel));
  return { filename: path.basename(rel), bytes: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex'), storage_path: `prueba-10/${rel}` };
};
let M = {};

const pasos = {
  async preparar() {
    log(`# Prueba del workflow 10 y la migracion 006 (#60): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    if (!fs.existsSync(path.join(FIXTURES, 'ADJ-PDF-01'))) {
      const g = spawnSync('node', [path.join(RAIZ, 'scripts', 'fake-mail', 'generar.js')], { cwd: RAIZ, encoding: 'utf8' });
      ok(g.status === 0, 'fixtures generados con scripts/fake-mail/generar.js', g.stderr);
    }
    Object.assign(F, {
      pdf: fixture('ADJ-PDF-01/factura-FE-2026-0101.pdf'),
      escaneado: fixture('ADJ-PDF-ESCANEADO-01/factura-FE-2026-0102-escaneada.pdf'),
      docx: fixture('ADJ-DOCX-01/cotizacion-COT-2026-031.docx'),
      xlsx: fixture('ADJ-XLSX-01/montos-octubre.xlsx'),
      ics: fixture('ADJ-ICS-01/cita-mantenimiento.ics'),
      zip: fixture('ADJ-ZIP-01/soportes.zip'),
      txt: fixture('ADJ-21-ADJUNTOS-01/nota-01.txt'),
      jpg: fixture('ADJ-RECIBO-01/recibo-0815.jpg'),
      png: fixture('ADJ-CID-NOMBRE-01/firma.png'),
      orden: fixture('ADJ-CID-NOMBRE-01/orden-compra-OC-2026-077.pdf'),
      dup: fixture('ADJ-DUP-01/factura-FE-2026-0101.pdf'),
    });
    ok(F.dup.sha256 === F.pdf.sha256 && F.orden.sha256 !== F.pdf.sha256, 'ADJ-DUP-01 tiene el mismo sha256 que ADJ-PDF-01; la orden de compra no');
    // PDF fake corrupto (#341): cabecera %PDF y cuerpo truncado dentro del arbol de paginas (Tika no lo abre) y otro
    // cortado antes de su unica pagina (Tika lo abre con 0 paginas). Salen de ADJ-PDF-01.
    const valido = fs.readFileSync(path.join(FIXTURES, 'ADJ-PDF-01/factura-FE-2026-0101.pdf'));
    fs.mkdirSync(CORRUPTOS);
    for (const [clave, nombre, corte] of [['corrupto', 'factura-corrupta.pdf', '/Count'], ['sinPaginas', 'factura-sin-paginas.pdf', '3 0 obj']]) {
      const b = valido.subarray(0, valido.indexOf(corte));
      fs.writeFileSync(path.join(CORRUPTOS, nombre), b);
      F[clave] = { filename: nombre, bytes: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex'), storage_path: `prueba-10/corruptos/${nombre}` };
    }
    ok(F.corrupto.bytes > 0 && F.sinPaginas.bytes > F.corrupto.bytes, `PDF corrupto (${F.corrupto.bytes} bytes) y sin paginas (${F.sinPaginas.bytes} bytes) generados de ADJ-PDF-01`);
    if (COMPARTIDO) return;
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const cfg = await compose(['config', '--format', 'json']);
    const servicios = JSON.parse(cfg.out).services;
    const publicados = Object.entries(servicios).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(cfg.status === 0 && publicados.length === 0 && servicios.tika, 'proyecto con tika y sin puertos publicados', publicados.join(', '));
    if (SEMILLA) {
      const vol = `${PROYECTO}_clam_db`;
      await docker(['volume', 'create', '--label', `com.docker.compose.project=${PROYECTO}`, '--label', 'com.docker.compose.volume=clam_db', vol]);
      const r = await docker(['run', '--rm', '-v', `${SEMILLA}:/de:ro`, '-v', `${vol}:/a`, '--entrypoint', 'cp', servicios.clamd.image, '-a', '/de/.', '/a/']);
      ok(r.status === 0, `firmas copiadas de ${SEMILLA} (sin descarga)`, r.err);
    }
  },

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios; ClamAV y Tika de mailhub-pruebas (proxy de tika parable)');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-10', servicios: ['clamav', 'tika'], parables: ['tika'], semilla: SEMILLA, log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C);
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      const lim = (await docker(['inspect', '-f', '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}', tikaReal()])).out.trim();
      ok(lim === '2684354560 2684354560', 'tika compartido limitado a 2,5 GiB de memoria sin swap', lim);
      return;
    }
    log('\n## Arranque (postgres, n8n, freshclam, clamd, clamav-rest, tika)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '1200'], { tiempo: 1300000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
    const lim = (await docker(['inspect', '-f', '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}', C.tika])).out.trim();
    ok(lim === '2684354560 2684354560', 'tika limitado a 2,5 GiB de memoria sin swap', lim);
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 006-extraccion-tika/.test(r.out), 'aplica 006-extraccion-tika', r.out.trim());
    await valor(REENVIOS.ACTIVAR);
    const v = await valor("SELECT string_agg(version, ',' ORDER BY version) FROM mail.schema_migrations;");
    ok(v.split(',').includes('006-extraccion-tika'), `mail.schema_migrations: ${v}`);
    const n = await valor("SELECT count(*) FROM pg_proc WHERE pronamespace = 'mail'::regnamespace AND proname IN ('claim_extraction', 'reuse_extraction', 'finish_extraction', 'extraction_outage_alert');");
    ok(n === '4', '006 crea claim_extraction, reuse_extraction, finish_extraction y extraction_outage_alert', n);
    const lector = await sql('SELECT count(*) FROM mail.claim_extraction(1);', 'mail_reader');
    ok(!lector.ok && /permission denied|permiso denegado/i.test(lector.err), 'mail_reader no puede reservar adjuntos para extraer', lector.err);
    await valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app, workflows 09 y 10 y adjuntos fake');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', BASE]);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-10.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-10.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-10.json']);
    for (const [id, archivo] of [[ID09, '09-antivirus-adjuntos.json'], [ID10, '10-extraer-contenido.json']]) {
      r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
      ok(r.status === 0, `workflow ${id} importado del repo`, r.status ? r.err : '');
      r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${id}`]);
      ok(r.status === 0, `${id} publicado como en bootstrap.ps1`, r.status ? r.err || r.out : '');
    }
    const publicacion = await esperarPublicacion((q) => valor(q), [ID09, ID10]).then(() => '', (e) => e.message);
    ok(!publicacion, `${ID09} y ${ID10} publicados para el nodo Execute Workflow (#656)`, publicacion);

    await docker(['exec', C.n8n, 'mkdir', '-p', `${BASE}/prueba-10`]);
    r = await docker(['cp', `${FIXTURES}${path.sep}.`, `${C.n8n}:${BASE}/prueba-10/`]);
    const rc = await docker(['cp', CORRUPTOS, `${C.n8n}:${BASE}/prueba-10/corruptos`]);
    await docker(['exec', '-u', 'root', C.n8n, 'chown', '-R', 'node:node', `${BASE}/prueba-10`]);
    const tc = (await docker(['exec', C.n8n, 'stat', '-c', '%s', `${BASE}/${F.corrupto.storage_path}`])).out.trim();
    ok(rc.status === 0 && Number(tc) === F.corrupto.bytes, `PDF corrupto y sin paginas copiados a ${BASE}/prueba-10/corruptos`, rc.err);
    const t = (await docker(['exec', C.n8n, 'stat', '-c', '%s', `${BASE}/${F.pdf.storage_path}`])).out.trim();
    ok(r.status === 0 && Number(t) === F.pdf.bytes, `fixtures del manifiesto copiados a ${BASE}/prueba-10`, r.err);

    await docker(['exec', C.n8n, 'mkdir', '-p', '/tmp/t/tests/av', '/tmp/t/scripts/fake-mail']);
    for (const rel of ['tests/av/macros.js', 'tests/av/archivos-09.js', 'scripts/fake-mail/binarios.js', 'scripts/fake-mail/eicar.js']) {
      await docker(['cp', path.join(RAIZ, rel), `${C.n8n}:/tmp/t/${rel}`]);
    }
    r = await docker(['exec', '-u', 'node', C.n8n, 'node', '/tmp/t/tests/av/archivos-09.js', `${BASE}/prueba-10-av`, 'prueba-10-av']);
    M = r.status === 0 ? JSON.parse(r.out) : {};
    ok(r.status === 0 && M['eicar.com'] && M['vacio.txt']?.bytes === 0, `EICAR y vacio.txt generados dentro del contenedor (${BASE}/prueba-10-av)`, r.err);
  },

  async primeraEjecucion() {
    log('\n## Ejecucion 1: 09 y despues 10 sobre los tipos del manifiesto');
    for (const k of ['pdf', 'escaneado', 'docx', 'xlsx', 'ics', 'zip', 'txt', 'jpg', 'png', 'corrupto', 'sinPaginas']) await registrar(k, F[k]);
    await registrar('eicar', { ...M['eicar.com'], filename: 'eicar.com' });
    await registrar('vacio', { ...M['vacio.txt'], filename: 'vacio.txt' });
    const r09 = await ejecutarWf(ID09);
    ok(!r09.error, `09 termina sin error en ${(r09.ms / 1000).toFixed(1)} s`, r09.error || '');
    const tras09 = await filas(`SELECT status, count(*)::int AS n FROM mail.attachments GROUP BY status ORDER BY status`);
    ok((await adjunto('eicar')).status === 'infected', 'EICAR -> infected por 09', JSON.stringify(tras09));
    await registrar('pendiente', F.orden);

    const r = await ejecutarWf(ID10);
    ok(!r.error, `10 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const disp = r.runData['Tika disponible']?.[0]?.data?.main?.[0]?.[0]?.json ?? {};
    ok(disp.tika === 'si' && /tika/i.test(disp.version || ''), `Tika disponible antes de reservar: ${disp.version}`, disp.error || '');
    const espera = async (clave, status, reason, texto, extra = () => true) => {
      const f = await adjunto(clave);
      ok(f && f.status === status && (reason === undefined || f.status_reason === reason) && extra(f), texto,
        JSON.stringify({ status: f?.status, reason: f?.status_reason, metodo: f?.extraction_method, paginas: f?.pages, intentos: f?.attempts, error: f?.last_error,
          texto: (f?.extracted_text || '').slice(0, 160) }));
      return f;
    };
    const pdf = await espera('pdf', 'extracted', null, 'PDF con texto -> extracted (tika, 1 pagina, total 2.499.000,00)',
      (f) => f.extraction_method === 'tika' && f.pages === 1 && f.extracted_text.includes('Total a pagar 2.499.000,00 COP'));
    log(`      texto del PDF (${pdf.extracted_text.length} caracteres):\n      ${pdf.extracted_text.split('\n').join('\n      ')}`);
    const docx = await espera('docx', 'extracted', null, 'DOCX -> extracted con la tabla en Markdown',
      (f) => f.extraction_method === 'tika' && f.extracted_text.includes('| Concepto | Cantidad | Valor (COP) |\n| --- | --- | --- |')
        && f.extracted_text.includes('| Total | | 5.712.000,00 |'));
    log(`      texto del DOCX:\n      ${docx.extracted_text.split('\n').join('\n      ')}`);
    const xlsx = await espera('xlsx', 'extracted', null, 'XLSX -> extracted con la hoja como encabezado y la tabla en Markdown',
      (f) => f.extraction_method === 'tika' && f.extracted_text.startsWith('# Montos') && f.extracted_text.includes('| Arriendo bodega ficticia | 2026-10-01 | 3500000 |'));
    log(`      texto del XLSX:\n      ${xlsx.extracted_text.split('\n').join('\n      ')}`);
    const ics = await espera('ics', 'extracted', null, 'ICS -> extracted (ics) con la fecha en America/Bogota y la original',
      (f) => f.extraction_method === 'ics' && f.extracted_text.includes('Inicio: 2026-10-20T10:00:00-05:00 (20261020T150000Z)'));
    log(`      texto del ICS:\n      ${ics.extracted_text.split('\n').join('\n      ')}`);
    await espera('escaneado', 'clean', 'pending_ocr', 'PDF escaneado -> clean/pending_ocr (para el OCR de la Fase 3), sin texto', (f) => f.pages === 1 && !f.extracted_text);
    await espera('corrupto', 'skipped', 'no_extraible', 'PDF corrupto (cabecera %PDF y cuerpo truncado) -> skipped/no_extraible con la excepcion de Tika, sin texto ni pending_ocr (#341)',
      (f) => f.extraction_method === 'tika' && !f.extracted_text && /Page tree root must be a dictionary/.test(f.last_error || ''));
    await espera('sinPaginas', 'skipped', 'no_extraible', 'PDF sin paginas -> skipped/no_extraible, sin texto ni pending_ocr (#341)',
      (f) => f.extraction_method === 'tika' && !f.extracted_text && f.last_error === 'el PDF no tiene páginas');
    const corruptos = `(SELECT email_id FROM mail.attachments WHERE id IN (${E.corrupto}, ${E.sinPaginas}))`;
    ok(await valor(`SELECT count(*) FROM mail.notifications WHERE email_id IN ${corruptos};`) === '0', 'los PDF corruptos no crean ninguna alerta (#341)');
    await valor(`SELECT mail.apply_rule_result(jsonb_build_object('email_id', e.id, 'actions',
      '[{"action":"forward","payload":{"to":["contabilidad@example.test"]},"rule":"prueba-341"}]'::jsonb)) FROM mail.emails e WHERE e.id IN ${corruptos};`, 'mail_app');
    const reclamados = await filas(`SELECT c.id FROM mail.claim_actions(100) c JOIN mail.actions a ON a.id = c.id
      WHERE a.email_id IN ${corruptos} AND a.action = 'forward'`, 'mail_app');
    ok(reclamados.length === 2, 'su correo no queda bloqueado: claim_actions entrega el reenvio de los dos (skipped es terminal) (#341)', JSON.stringify(reclamados));
    for (const { id } of reclamados) await valor(`SELECT mail.finish_action('{"id": ${id}, "ok": true}'::jsonb);`, 'mail_app');
    await espera('jpg', 'clean', 'pending_ocr', 'imagen JPEG -> clean/pending_ocr');
    await espera('png', 'clean', 'pending_ocr', 'imagen PNG -> clean/pending_ocr');
    await espera('zip', 'skipped', 'archive', 'ZIP -> skipped/archive');
    await espera('txt', 'skipped', 'unsupported', 'texto plano -> skipped/unsupported');
    await espera('vacio', 'skipped', 'empty', 'archivo de 0 bytes -> skipped/empty');
    await espera('eicar', 'infected', undefined, 'infected: 10 no lo toca', (f) => !f.extraction_method && f.attempts === 1);
    await espera('pendiente', 'pending', undefined, 'pending (sin veredicto de 09): 10 no lo toca', (f) => f.attempts === 0 && !f.extraction_method);
    ok(await valor("SELECT count(*) FROM mail.attachments WHERE status = 'extracting';") === '0', 'ningun adjunto queda en extracting');
    ok(items(r, 'Extraer con Tika') === 6, '6 peticiones a Tika (PDF, PDF escaneado, DOCX, XLSX y los dos PDF corruptos); el ICS se lee en n8n', String(items(r, 'Extraer con Tika')));

    const mem = (await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', tikaReal()])).out.trim();
    const usado = /^([\d.]+)\s*(KiB|MiB|GiB)/.exec(mem);
    const mib = usado ? Number(usado[1]) * { KiB: 1 / 1024, MiB: 1, GiB: 1024 }[usado[2]] : NaN;
    ok(mib < 2560, `memoria de tika tras extraer: ${mem}`);
  },

  async segundaEjecucion() {
    log('\n## Ejecucion 2 sin cambios: pending_ocr no se vuelve a reservar');
    const antes = await filas('SELECT id, status, status_reason, attempts, updated_at FROM mail.attachments ORDER BY id');
    const r = await ejecutarWf(ID10);
    ok(!r.error, `10 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const despues = await filas('SELECT id, status, status_reason, attempts, updated_at FROM mail.attachments ORDER BY id');
    ok(JSON.stringify(antes) === JSON.stringify(despues), 'ningun adjunto cambia (escaneado e imagenes siguen clean/pending_ocr y los PDF corruptos skipped, con los mismos intentos)');
    ok(items(r, 'Reservar adjuntos') === 0 && items(r, 'Extraer con Tika') === 0, 'no reserva nada ni llama a Tika',
      `reservados ${items(r, 'Reservar adjuntos')}, tika ${items(r, 'Extraer con Tika')}`);
  },

  // La orden de compra (pending en la ejecucion 1) pasa a clean con la 2.a pasada de 09. Se ejecuta 10 con una copia
  // que apunta Extraer con Tika a un host inexistente: los duplicados se reutilizan sin Tika y la orden vuelve a clean.
  async reutilizacionYCaida() {
    log('\n## Caida de Tika a mitad del lote (copia de 10 con un host inexistente en Extraer con Tika)');
    await registrar('dup', F.dup);
    await registrar('dupIcs', F.ics);
    E.orden = E.pendiente;
    const r09 = await ejecutarWf(ID09);
    ok(!r09.error, '09 termina sin error (la orden de compra pasa a clean)', r09.error || '');
    const antes = await adjunto('orden');
    await importarCopia('10-sin-tika', (n) => { n('Extraer con Tika').parameters.url = 'http://tika-no-existe:9998/rmeta/html'; });
    const r = await ejecutarWf(ID10);
    ok(!r.error, `10 (copia) termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const orden = await adjunto('orden');
    ok(antes.status === 'clean' && orden.status === 'clean' && orden.attempts === antes.attempts && /Tika no responde/.test(orden.last_error || ''),
      'orden de compra -> vuelve a clean sin gastar el intento (deferred) y con el error', JSON.stringify({ antes: antes.attempts, ...orden, extracted_text: undefined }));
    const [pdf, dup, ics, dupIcs] = await Promise.all(['pdf', 'dup', 'ics', 'dupIcs'].map(adjunto));
    ok(dup.status === 'extracted' && dup.status_reason === 'dedupe_sha256' && dup.extraction_method === 'tika' && dup.extracted_text === pdf.extracted_text
      && dup.pages === pdf.pages, 'PDF duplicado -> extracted/dedupe_sha256 con el mismo texto, metodo y paginas, sin Tika', JSON.stringify({ ...dup, extracted_text: undefined }));
    ok(dupIcs.status === 'extracted' && dupIcs.status_reason === 'dedupe_sha256' && dupIcs.extraction_method === 'ics' && dupIcs.extracted_text === ics.extracted_text,
      'ICS duplicado -> extracted/dedupe_sha256', JSON.stringify({ ...dupIcs, extracted_text: undefined }));
    ok(items(r, 'Reservar adjuntos') === 3 && items(r, 'Reutilizar texto') === 2 && items(r, 'Extraer con Tika') === 1,
      'reserva 3: reutiliza los 2 duplicados y solo la orden de compra va a Tika',
      `reservados ${items(r, 'Reservar adjuntos')}, reutilizados ${items(r, 'Reutilizar texto')}, tika ${items(r, 'Extraer con Tika')}`);

    log('\n## Limite de caracteres (copia de 10 con max_caracteres 300)');
    await importarCopia('10-corto', config((js) => js.replace('max_caracteres: 200000', 'max_caracteres: 300')));
    const r2 = await ejecutarWf(ID10);
    ok(!r2.error, '10 (copia) termina sin error', r2.error || '');
    const corta = await adjunto('orden');
    ok(corta.status === 'extracted' && corta.status_reason === 'truncado' && corta.extracted_text.length === 300 && corta.pages === 1,
      'orden de compra -> extracted/truncado con 300 caracteres', JSON.stringify({ ...corta, extracted_text: corta.extracted_text?.length }));
    const rr = await restaurar10();
    ok(rr.status === 0, '10 restaurado desde el repo', rr.err);
  },

  async tikaParado() {
    log('\n## Tika parado: no reserva, no gasta intentos y avisa una vez al dia');
    const stop = await docker(['stop', C.tika]);
    ok(stop.status === 0, 'tika detenido', stop.err);
    let r = await ejecutarWf(ID10);
    ok(!r.error && items(r, 'Reservar adjuntos') === 0, 'sin adjuntos por extraer: 10 no reserva', r.error || '');
    ok(await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'tika_no_disponible';") === '0', 'sin adjuntos por extraer no hay alerta');

    await registrar('caido', F.docx);
    const r09 = await ejecutarWf(ID09);
    ok(!r09.error, '09 termina sin error (DOCX de otro correo -> clean)', r09.error || '');
    const antes = await adjunto('caido');
    for (let n = 1; n <= 2; n++) {
      r = await ejecutarWf(ID10);
      ok(!r.error && items(r, 'Reservar adjuntos') === 0, `ejecucion ${n} con tika parado: termina sin error y no reserva`, r.error || '');
    }
    const caido = await adjunto('caido');
    ok(caido.status === 'clean' && caido.attempts === antes.attempts, 'el DOCX sigue clean con los mismos intentos', JSON.stringify(caido));
    const alertas = await filas("SELECT email_id, message FROM mail.notifications WHERE rule = 'tika_no_disponible'");
    ok(alertas.length === 1 && alertas[0].email_id === null, '1 sola alerta tika_no_disponible en dos ejecuciones', alertas.map((a) => a.message).join(' | '));

    const start = await docker(['start', C.tika]);
    const s = await esperarSalud(C.tika);
    ok(start.status === 0 && s.ok, `tika arrancado y healthy en ${s.s} s`, start.err);
    r = await ejecutarWf(ID10);
    ok(!r.error, '10 termina sin error con tika de vuelta', r.error || '');
    const fin = await adjunto('caido');
    ok(fin.status === 'extracted' && fin.status_reason === 'dedupe_sha256', 'con tika de vuelta el DOCX se extrae (mismo sha256: reutiliza)', JSON.stringify({ ...fin, extracted_text: undefined }));
    ok(await valor("SELECT count(*) FROM mail.attachments WHERE status = 'extracting';") === '0', 'ningun adjunto queda en extracting');
    const resumen = await filas("SELECT status, coalesce(status_reason, '') AS motivo, coalesce(extraction_method, '') AS metodo, count(*)::int AS n FROM mail.attachments GROUP BY 1, 2, 3 ORDER BY 1, 2, 3");
    log(`      estado final: ${resumen.map((x) => `${x.status}/${x.motivo || '-'}/${x.metodo || '-'}=${x.n}`).join(', ')}`);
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
