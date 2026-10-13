#!/usr/bin/env node
// Prueba del workflow 08 (guardar adjuntos, #44), de su encadenado con 09 y del tope común de 25 MiB exactos (#339)
// en un proyecto efímero
// (mailhub-prueba-08-<hex>) levantado desde el docker-compose.yml real con perfil av y sin puertos publicados:
// Postgres con las migraciones, n8n con 08 y 09 importados y publicados, y ClamAV con su propio volumen de firmas.
// Un workflow de prueba (no se guarda en workflows/) construye correos fake con sus binarios, como los dejará 02
// (#56), y llama a 08. Al terminar elimina contenedores, redes y volúmenes del proyecto. No toca el stack.
// Los adjuntos (EICAR incluido) se generan dentro del contenedor de n8n; nunca en el disco de Windows.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido, n8n propio con turno y el ClamAV compartido (el tope de 25 MiB se comprueba contra su clamav-rest).
// Con --efimero levanta el proyecto efímero completo como antes.
// Uso (Windows, Docker Desktop): node tests/av/probar-08.js [--efimero] [--semilla <volumen de firmas>] [--salida <archivo.txt>]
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
const WORKFLOW = path.join(RAIZ, 'workflows', '08-guardar-adjuntos.json');
const PROYECTO = `mailhub-prueba-08-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-08-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const ID08 = 'mhAdjGuardar0008';
const ID09 = 'mhAntivirusAdj09';
const ARNES = 'mhPrueba08Arnes1';
const FAKE = '/home/node/.n8n-files/fake-08';
const ADJ = '/home/node/.n8n-files';
const CUENTA = 'prueba.adjuntos@example.test';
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

let secuencia = 0;
async function correo(clave, remitente = 'proveedor@example.test') {
  secuencia++;
  return Number(await valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', 'prueba-08-${secuencia}-${clave}', '${remitente}', 'Prueba 08 ${clave}',
            'Correo fake de la prueba de adjuntos (example.test).', true, now()) RETURNING id;`));
}
async function reenvio(emailId) {
  return Number(await valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
    VALUES ('gmail', '${CUENTA}', ${emailId}, 'forward', '{"to": "destino@example.test"}', 'manual') RETURNING id;`));
}
const adjuntos = (emailId) => filas(`SELECT part_index, filename, declared_mime, detected_mime, size_bytes, sha256, is_inline, width_px, height_px,
  storage_path, status, status_reason, attempts FROM mail.attachments WHERE email_id = ${emailId} ORDER BY part_index`);
const enDisco = async () => {
  const r = await docker(['exec', C.n8n, 'sh', '-c', `cd ${ADJ} 2>/dev/null && stat -c '%s %Y %n' * 2>/dev/null; true`]);
  return Object.fromEntries(r.out.trim().split('\n').filter((l) => /^\d+ \d+ [0-9a-f]{64}$/.test(l)).map((l) => { const [s, t, n] = l.split(' '); return [n, { bytes: Number(s), mtime: Number(t) }]; }));
};

// Workflow de prueba: lee los archivos fake, arma un ítem por correo como lo hará 02 y llama a 08.
function arnes(plan) {
  const archivos = [...new Set(plan.flatMap((c) => c.adjuntos.map((x) => x.archivo).filter(Boolean)))];
  const selector = archivos.length === 1 ? `${FAKE}/${archivos[0]}` : `${FAKE}/{${archivos.join(',')}}`;
  const construir = [
    `const PLAN = ${JSON.stringify(plan)};`,
    'const porNombre = new Map($input.all().filter((it) => it.binary?.data).map((it) => [it.binary.data.fileName, it.binary.data]));',
    'return PLAN.map((c) => {',
    '  const binary = {};',
    '  const attachments_meta = c.adjuntos.map((x, k) => {',
    '    const clave = `attachment_${k}`;',
    '    if (x.archivo && !x.sinBinario) {',
    '      const b = porNombre.get(x.archivo);',
    "      if (!b) throw new Error(`falta ${x.archivo}`);",
    '      binary[clave] = { ...b, fileName: x.nombre ?? b.fileName, mimeType: x.mime ?? b.mimeType };',
    '    }',
    '    return { clave, nombre: x.nombre ?? x.archivo, mime_declarado: x.mime ?? null, bytes: null, inline: x.inline === true, cid: x.cid ?? null, es_cuerpo: false };',
    '  });',
    '  return { json: { email_id: c.email_id, attachments_meta }, binary };',
    '});',
  ].join('\n');
  return {
    id: ARNES, name: 'Prueba 08 (arnes)', active: false, settings: { executionOrder: 'v1' },
    nodes: [
      { id: 'a8000000-0000-4000-8000-000000000001', name: 'Ejecutar', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
      { id: 'a8000000-0000-4000-8000-000000000002', name: 'Leer fake', type: 'n8n-nodes-base.readWriteFile', typeVersion: 1, position: [220, 0],
        parameters: { operation: 'read', fileSelector: selector, options: { dataPropertyName: 'data' } } },
      { id: 'a8000000-0000-4000-8000-000000000003', name: 'Construir correos', type: 'n8n-nodes-base.code', typeVersion: 2, position: [440, 0],
        parameters: { jsCode: construir } },
      { id: 'a8000000-0000-4000-8000-000000000004', name: 'Guardar adjuntos (08)', type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, position: [660, 0],
        parameters: { workflowId: { __rl: true, value: ID08, mode: 'id' },
          workflowInputs: { mappingMode: 'defineBelow', value: {}, matchingColumns: [], schema: [], attemptToConvertTypes: false, convertFieldsToString: true },
          options: { waitForSubWorkflow: true } } },
    ],
    connections: {
      Ejecutar: { main: [[{ node: 'Leer fake', type: 'main', index: 0 }]] },
      'Leer fake': { main: [[{ node: 'Construir correos', type: 'main', index: 0 }]] },
      'Construir correos': { main: [[{ node: 'Guardar adjuntos (08)', type: 'main', index: 0 }]] },
    },
  };
}
async function nExecute(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 900000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-600));
  return { ms: Date.now() - t, error, runData: datos?.data?.resultData?.runData ?? {} };
}
async function ejecutar08(plan) {
  const archivo = path.join(TMP, 'arnes-08.json');
  fs.writeFileSync(archivo, JSON.stringify(arnes(plan)));
  await docker(['cp', archivo, `${C.n8n}:/tmp/arnes-08.json`]);
  const imp = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/arnes-08.json']);
  if (imp.status !== 0) throw new Error(`import del arnes: ${imp.err}`);
  return nExecute(ARNES);
}
const ejecutar09 = () => nExecute(ID09);

const E = {};
let M = {};
const adj = (archivo, extra = {}) => ({ archivo, ...extra });
const png = (archivo, cid) => adj(archivo, { mime: 'image/png', inline: true, cid });
const conAv = (emailId) => filas(`SELECT part_index, status, status_reason, av_engine, av_scanned_at, storage_path, sha256
  FROM mail.attachments WHERE email_id = ${emailId} ORDER BY part_index`);
const detalle = (x) => `${x?.status}/${x?.status_reason ?? ''} av_engine=${x?.av_engine ? 'si' : 'no'} av_scanned_at=${x?.av_scanned_at ? 'si' : 'no'} binario=${x?.storage_path ? 'si' : 'no'}`;
const reclamar = async () => (await filas('SELECT id FROM mail.claim_actions(20)', 'mail_app')).map((x) => Number(x.id));

const pasos = {
  async preparar() {
    log(`# Prueba del workflow 08 (#44) y su encadenado con 09: ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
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
      const vol = `${PROYECTO}_clam_db`;
      await docker(['volume', 'create', '--label', `com.docker.compose.project=${PROYECTO}`, '--label', 'com.docker.compose.volume=clam_db', vol]);
      const r = await docker(['run', '--rm', '-v', `${SEMILLA}:/de:ro`, '-v', `${vol}:/a`, '--entrypoint', 'cp', servicios.clamd.image, '-a', '/de/.', '/a/']);
      ok(r.status === 0, `firmas copiadas de ${SEMILLA} (sin descarga)`, r.err);
    }
  },

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios (3 GiB: n8n execute con adjuntos de 25 MiB); ClamAV de mailhub-pruebas');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-08', servicios: ['clamav'], n8nMemoria: '3g', semilla: SEMILLA, agente: 'probar-08',
        log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C);
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      return;
    }
    log('\n## Arranque (postgres, n8n, freshclam, clamd, clamav-rest)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '1200'], { tiempo: 1300000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 001-adjuntos/.test(r.out) && /Aplicada 004-antivirus-reenvios/.test(r.out), 'aplica 001 y 004', r.status ? r.out + r.err : '');
    await valor(REENVIOS.ACTIVAR);
    await valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app, workflows 08 y 09 publicados y adjuntos fake (dentro del contenedor)');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', '/home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-08.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-08.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-08.json']);
    for (const [archivo, id] of [['08-guardar-adjuntos.json', ID08], ['09-antivirus-adjuntos.json', ID09]]) {
      r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
      const p = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${id}`]);
      ok(r.status === 0 && p.status === 0, `${id} importado del repo y publicado (sub-workflow)`, r.err + p.err);
    }
    const publicacion = await esperarPublicacion((q) => valor(q), [ID08, ID09]).then(() => '', (e) => e.message);
    ok(!publicacion, `${ID08} y ${ID09} publicados para el nodo Execute Workflow (#656)`, publicacion);
    await docker(['exec', C.n8n, 'mkdir', '-p', '/tmp/t/tests/av', '/tmp/t/scripts/fake-mail']);
    for (const f of ['tests/av/archivos-08.js', 'scripts/fake-mail/binarios.js', 'scripts/fake-mail/eicar.js']) {
      await docker(['cp', path.join(RAIZ, f), `${C.n8n}:/tmp/t/${f}`]);
    }
    r = await docker(['exec', '-u', 'node', C.n8n, 'node', '/tmp/t/tests/av/archivos-08.js', FAKE]);
    M = r.status === 0 ? JSON.parse(r.out) : {};
    ok(r.status === 0 && Object.keys(M).length === 43, `43 archivos fake generados en el contenedor (${FAKE})`, r.err);
    const permitidos = ['stickyNote', 'executeWorkflowTrigger', 'code', 'crypto', 'postgres', 'switch', 'readWriteFile'];
    const tipos = JSON.parse(fs.readFileSync(WORKFLOW, 'utf8')).nodes.map((n) => n.type.replace('n8n-nodes-base.', ''));
    ok(tipos.every((t) => permitidos.includes(t)), '08 solo usa Code, Crypto, Postgres, Switch y Read/Write Files: ni HTTP, ni comandos, ni extraccion antes del antivirus',
      [...new Set(tipos)].join(', '));
  },

  async basico() {
    log('\n## Correo con PDF, archivo vacio y nombre hostil');
    E.basico = await correo('basico');
    E.fwdBasico = await reenvio(E.basico);
    const r = await ejecutar08([{ email_id: E.basico, adjuntos: [
      adj('factura.pdf', { mime: 'application/pdf' }), adj('vacio.txt', { mime: 'text/plain' }),
      adj('otro.pdf', { nombre: '../../etc/passwd.pdf', mime: 'application/pdf' })] }]);
    ok(!r.error, `08 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const [pdf, vacio, hostil] = await adjuntos(E.basico);
    const disco = await enDisco();
    ok(pdf?.status === 'pending' && pdf.detected_mime === 'application/pdf' && pdf.sha256 === M['factura.pdf'].sha256
      && pdf.storage_path === pdf.sha256 && pdf.filename === 'factura.pdf' && Number(pdf.size_bytes) === M['factura.pdf'].bytes,
      'PDF -> pending, detected_mime application/pdf, guardado como ~/.n8n-files/<sha256>', JSON.stringify(pdf));
    ok(disco[pdf?.sha256]?.bytes === M['factura.pdf'].bytes, 'el archivo en disco tiene el tamano del adjunto');
    ok(vacio?.status === 'pending' && vacio.sha256 === VACIO && disco[VACIO]?.bytes === 0, 'archivo de 0 bytes -> pending y guardado vacio (09 lo cerrara como clean/empty)', JSON.stringify(vacio));
    ok(hostil?.filename === '../../etc/passwd.pdf' && hostil.storage_path === M['otro.pdf'].sha256,
      'nombre ../../etc/passwd.pdf: el nombre se guarda solo como dato y la ruta es su sha256', JSON.stringify(hostil));
    const fuera = await docker(['exec', C.n8n, 'sh', '-c', "find / -xdev -name 'passwd.pdf' 2>/dev/null; ls /home/node/.n8n-files | grep -v -E '^([0-9a-f]{64}|fake-08)$'; true"]);
    ok(fuera.out.trim() === '', 'ningun archivo con el nombre original: en ~/.n8n-files solo hay nombres sha256 (y los fake de la prueba)', fuera.out);
    ok(await valor(`SELECT id FROM mail.claim_actions(10);`, 'mail_app') === '', 'el forward del correo queda retenido (adjuntos pending, C6)');
  },

  async topes() {
    log('\n## Topes: 30 MB, mas de 50 MiB por correo y 21 adjuntos');
    E.grande = await correo('grande');
    E.correo50 = await correo('mas-de-50-mib');
    E.veintiuno = await correo('21-adjuntos');
    E.fwd21 = await reenvio(E.veintiuno);
    const pequenos = Array.from({ length: 21 }, (_, k) => adj(`pequeno-${String(k + 1).padStart(2, '0')}.txt`, { mime: 'text/plain' }));
    const r = await ejecutar08([
      { email_id: E.grande, adjuntos: [adj('grande-30mb.bin', { nombre: 'informe.pdf', mime: 'application/pdf' })] },
      { email_id: E.correo50, adjuntos: ['parte-20mb-1.bin', 'parte-20mb-2.bin', 'parte-20mb-3.bin'].map((a) => adj(a, { mime: 'application/octet-stream' })) },
      { email_id: E.veintiuno, adjuntos: pequenos },
    ]);
    ok(!r.error, `08 termina sin error en ${(r.ms / 1000).toFixed(1)} s (110 MiB en 25 adjuntos)`, r.error || '');
    const disco = await enDisco();
    const [g] = await adjuntos(E.grande);
    ok(g?.status === 'unscannable' && g.status_reason === 'too_large' && !g.storage_path && g.sha256 === M['grande-30mb.bin'].sha256 && !disco[g.sha256],
      'archivo de 30 MB -> unscannable/too_large, con su sha256 y sin guardar el binario', JSON.stringify(g));
    const c50 = await adjuntos(E.correo50);
    ok(c50.map((x) => `${x.status}/${x.status_reason ?? ''}`).join(',') === 'pending/,pending/,unscannable/limits_exceeded'
      && !c50[2].storage_path && !disco[c50[2].sha256] && disco[c50[0].sha256] && disco[c50[1].sha256],
      'correo de 60 MiB: los dos primeros de 20 MiB pending y el tercero unscannable/limits_exceeded sin binario', c50.map((x) => `${x.status}/${x.status_reason}`).join(', '));
    const v = await adjuntos(E.veintiuno);
    ok(v.length === 21 && v.slice(0, 20).every((x) => x.status === 'pending') && v[20].status === 'unscannable' && v[20].status_reason === 'limits_exceeded' && !v[20].storage_path,
      '21 adjuntos: 20 pending y el 21 unscannable/limits_exceeded sin binario', `${v.length} filas; ultima ${v[20]?.status}/${v[20]?.status_reason}`);
    const f = (await filas(`SELECT status, last_error FROM mail.actions WHERE id = ${E.fwd21}`))[0];
    ok(f.status === 'error' && f.last_error === 'bloqueado por antivirus', 'el forward del correo con 21 adjuntos queda bloqueado', JSON.stringify(f));
    const alertas = await filas(`SELECT email_id, message FROM mail.notifications WHERE rule = 'antivirus' AND email_id IN (${E.grande}, ${E.correo50}, ${E.veintiuno}) ORDER BY id`);
    ok(alertas.length === 3, '3 alertas: no escaneable por tamano, por tope del correo y por numero de adjuntos', alertas.map((a) => a.message).join(' | '));
  },

  async imagenes() {
    log('\n## Imagenes inline: pixel, icono y logo repetido');
    E.inline = await correo('inline', 'boletin1@example.test');
    E.logo2 = await correo('logo-2', 'boletin2@example.test');
    E.logo3 = await correo('logo-3', 'boletin3@example.test');
    E.rem1 = await correo('remitente-1', 'tienda@example.test');
    E.rem2 = await correo('remitente-2', 'tienda@example.test');
    E.soloPixel = await correo('solo-pixel', 'boletin4@example.test');
    E.fwdSoloPixel = await reenvio(E.soloPixel);
    let r = await ejecutar08([
      { email_id: E.inline, adjuntos: [png('pixel.png', 'pixel@example.test'), png('icono.png', 'icono@example.test'), png('logo.png', 'logo@example.test'),
        adj('logo.png', { nombre: 'logo-adjunto.png', mime: 'image/png' })] },
      { email_id: E.rem1, adjuntos: [png('logo-remitente.png', 'marca@example.test')] },
      { email_id: E.soloPixel, adjuntos: [png('pixel.png', 'pixel-2@example.test')] },
    ]);
    ok(!r.error, '08 termina sin error (primer lote)', r.error || '');
    r = await ejecutar08([{ email_id: E.logo2, adjuntos: [png('logo.png', 'logo@example.test')] }]);
    r = await ejecutar08([
      { email_id: E.logo3, adjuntos: [png('logo.png', 'logo@example.test')] },
      { email_id: E.rem2, adjuntos: [png('logo-remitente.png', 'marca@example.test')] },
    ]);
    ok(!r.error, '08 termina sin error (segundo y tercer correo con el logo)', r.error || '');
    const [pixel, icono, logo1, logoAdj] = await adjuntos(E.inline);
    const disco = await enDisco();
    ok(pixel?.status === 'pending' && pixel.status_reason === 'tracking_pixel' && pixel.storage_path === pixel.sha256 && pixel.width_px === 1 && pixel.height_px === 1
      && pixel.sha256 === M['pixel.png'].sha256 && disco[pixel.sha256]?.bytes === M['pixel.png'].bytes,
      'pixel 1x1 inline -> pending/tracking_pixel, guardado como ~/.n8n-files/<sha256> para el antivirus (#291)', JSON.stringify(pixel));
    ok(icono?.status === 'pending' && icono.status_reason === 'icon' && icono.width_px === 60 && Number(icono.size_bytes) >= 2048
      && icono.storage_path === icono.sha256 && disco[icono.sha256]?.bytes === M['icono.png'].bytes,
      'icono 60x60 inline (mas de 2 KB) -> pending/icon, guardado', JSON.stringify(icono));
    ok(logo1?.status === 'pending' && !logo1.status_reason && logo1.width_px === 300 && logo1.height_px === 100 && logo1.storage_path,
      'logo 300x100 inline, primera vez -> pending sin motivo', JSON.stringify(logo1));
    ok(logoAdj?.status === 'pending' && logoAdj.is_inline === false && !logoAdj.status_reason, 'la misma imagen como adjunto normal (no inline) no se filtra');
    const [l2] = await adjuntos(E.logo2);
    const [l3] = await adjuntos(E.logo3);
    ok(l2?.status === 'pending' && !l2.status_reason && l3?.status === 'pending' && l3.status_reason === 'repeated_logo' && l3.storage_path === l3.sha256,
      'logo inline en 3 correos de remitentes distintos: el tercero -> pending/repeated_logo, guardado', `${l2?.status}, ${l3?.status}/${l3?.status_reason}`);
    const [m1] = await adjuntos(E.rem1);
    const [m2] = await adjuntos(E.rem2);
    ok(m1?.status === 'pending' && m2?.status === 'pending' && m2.status_reason === 'repeated_logo',
      'mismo logo en 2 correos del mismo remitente: el segundo -> pending/repeated_logo', `${m1?.status}, ${m2?.status}/${m2?.status_reason}`);
    const [sp] = await adjuntos(E.soloPixel);
    const reclamadas = await reclamar();
    ok(sp?.status === 'pending' && sp.status_reason === 'tracking_pixel' && !reclamadas.includes(E.fwdSoloPixel),
      'correo cuya unica parte es un pixel inline sin escanear: 04 no reclama su forward', JSON.stringify(reclamadas));
  },

  async bloqueados() {
    log('\n## Tipos bloqueados y extensiones enganosas');
    E.bloq = await correo('bloqueados');
    E.fwdBloq = await reenvio(E.bloq);
    const r = await ejecutar08([{ email_id: E.bloq, adjuntos: [
      adj('mz-falso.bin', { nombre: 'factura.pdf', mime: 'application/pdf' }),
      adj('script.js', { mime: 'application/javascript' }), adj('script.ps1', { mime: 'text/plain' }),
      adj('pagina.html', { mime: 'text/html' }), adj('imagen.svg', { mime: 'image/svg+xml' }),
      adj('html-como-pdf.bin', { nombre: 'documento.pdf', mime: 'application/pdf' }),
      adj('script.js', { nombre: 'aviso.js.', mime: 'text/plain' }),
      adj('mz-falso.bin', { nombre: 'programa.exe', mime: 'application/x-msdownload' }),
    ] }]);
    ok(!r.error, '08 termina sin error', r.error || '');
    const a = await adjuntos(E.bloq);
    const estado = a.map((x) => `${x.filename}:${x.status}/${x.status_reason}`);
    ok(a[0]?.status === 'blocked' && a[0].status_reason === 'mime_mismatch' && a[0].detected_mime === 'application/x-msdownload',
      'factura.pdf que empieza por MZ -> blocked/mime_mismatch', estado[0]);
    ok(a.slice(1, 5).every((x) => x.status === 'blocked' && x.status_reason === 'blocked_type'), '.js, .ps1, .html y .svg -> blocked/blocked_type', estado.slice(1, 5).join(', '));
    ok(a[5]?.status === 'blocked' && a[5].status_reason === 'mime_mismatch' && a[5].detected_mime === 'text/html', 'documento.pdf que es HTML -> blocked/mime_mismatch', estado[5]);
    ok(a[6]?.status === 'blocked' && a[6].status_reason === 'blocked_type', 'aviso.js. (punto final) -> blocked/blocked_type', estado[6]);
    ok(a[7]?.status === 'blocked' && a[7].status_reason === 'blocked_type', 'programa.exe con cabecera MZ -> blocked/blocked_type (no engana)', estado[7]);
    ok(a.every((x) => !x.storage_path), 'ningun bloqueado se guarda en disco');
    const alertas = await filas(`SELECT message FROM mail.notifications WHERE rule = 'antivirus' AND email_id = ${E.bloq} ORDER BY id`);
    ok(alertas.length === 8 && alertas.filter((x) => /extensión engañosa/.test(x.message)).length === 2,
      '8 alertas, 2 de ellas de extension enganosa', alertas.map((x) => x.message).join(' | '));
    const f = (await filas(`SELECT status, last_error FROM mail.actions WHERE id = ${E.fwdBloq}`))[0];
    ok(f.status === 'error' && f.last_error === 'bloqueado por antivirus', 'el forward del correo queda bloqueado', JSON.stringify(f));
  },

  async idempotencia() {
    log('\n## Reproceso, archivo compartido, binario ausente y fallo al escribir');
    const antes = await enDisco();
    const filasAntes = await valor('SELECT count(*) FROM mail.attachments;');
    E.compartido = await correo('compartido');
    let r = await ejecutar08([
      { email_id: E.basico, adjuntos: [adj('factura.pdf', { mime: 'application/pdf' }), adj('vacio.txt', { mime: 'text/plain' }),
        adj('otro.pdf', { nombre: '../../etc/passwd.pdf', mime: 'application/pdf' })] },
      { email_id: E.compartido, adjuntos: [adj('factura.pdf', { nombre: 'copia-factura.pdf', mime: 'application/pdf' })] },
    ]);
    ok(!r.error, '08 termina sin error', r.error || '');
    ok(Number(await valor('SELECT count(*) FROM mail.attachments;')) === Number(filasAntes) + 1
      && await valor(`SELECT count(*) FROM mail.attachments WHERE email_id = ${E.basico};`) === '3',
      'reprocesar el mismo correo no duplica filas (UNIQUE email_id, part_index)');
    const [comp] = await adjuntos(E.compartido);
    const despues = await enDisco();
    ok(comp?.status === 'pending' && comp.storage_path === M['factura.pdf'].sha256
      && despues[M['factura.pdf'].sha256]?.mtime === antes[M['factura.pdf'].sha256]?.mtime,
      'mismo contenido en otro correo: misma ruta y el archivo no se reescribe', JSON.stringify(comp));

    E.sinBinario = await correo('sin-binario');
    E.sinEscritura = await correo('sin-escritura');
    r = await ejecutar08([{ email_id: E.sinBinario, adjuntos: [adj('factura.pdf', { nombre: 'perdido.pdf', sinBinario: true })] }]);
    const [sb] = await adjuntos(E.sinBinario);
    ok(!r.error && sb?.status === 'unscannable' && sb.status_reason === 'missing_binary' && sb.sha256 === '0'.repeat(64),
      'adjunto declarado sin binario -> unscannable/missing_binary (marcador de hash)', JSON.stringify(sb));
    await docker(['exec', '-u', 'root', C.n8n, 'chmod', '555', ADJ]);
    r = await ejecutar08([{ email_id: E.sinEscritura, adjuntos: [adj('sin-escritura.txt', { mime: 'text/plain' })] }]);
    await docker(['exec', '-u', 'root', C.n8n, 'chmod', '755', ADJ]);
    const [se] = await adjuntos(E.sinEscritura);
    ok(!r.error && se?.status === 'unscannable' && se.status_reason === 'save_failed' && !se.storage_path,
      'no se puede escribir en ~/.n8n-files -> unscannable/save_failed con alerta (fail-closed, el correo no queda sin filas)', JSON.stringify(se));
  },

  async encadenado() {
    log('\n## Encadenado con 09: veredictos, reenvios y archivo neutralizado que vuelve a llegar');
    E.eicar = await correo('eicar');
    E.fwdEicar = await reenvio(E.eicar);
    let r = await ejecutar08([{ email_id: E.eicar, adjuntos: [adj('eicar.com', { mime: 'application/octet-stream' })] }]);
    ok(!r.error, '08 registra el EICAR (no tiene marca peligrosa ni extension bloqueada) como pending', r.error || '');
    r = await ejecutar09();
    ok(!r.error, `09 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const basico = await adjuntos(E.basico);
    ok(basico.map((x) => `${x.status}/${x.status_reason ?? ''}`).join(',') === 'clean/,clean/empty,clean/', 'correo basico: PDF clean, vacio clean/empty y el del nombre hostil clean',
      basico.map((x) => `${x.status}/${x.status_reason}`).join(', '));
    const [ei] = await adjuntos(E.eicar);
    const disco = await enDisco();
    ok(ei?.status === 'infected' && !ei.storage_path && disco[M['eicar.com'].sha256]?.bytes === 0, 'EICAR -> infected y su archivo sobrescrito con 0 bytes', JSON.stringify(ei));
    const pend = await valor("SELECT count(*) FROM mail.attachments WHERE status IN ('pending', 'scanning');");
    ok(pend === '0', 'no queda nada pending ni scanning tras 09', pend);
    const reclamadas = (await filas('SELECT id FROM mail.claim_actions(20)', 'mail_app')).map((x) => Number(x.id));
    ok(reclamadas.includes(E.fwdBasico) && !reclamadas.includes(E.fwdEicar) && !reclamadas.includes(E.fwd21) && !reclamadas.includes(E.fwdBloq),
      'se reclama el forward del correo limpio; los del EICAR, los 21 adjuntos y los bloqueados no', JSON.stringify(reclamadas));
    ok(reclamadas.includes(E.fwdSoloPixel), 'el forward del correo con solo un pixel inline se reclama cuando 09 lo da por limpio (#291)', JSON.stringify(reclamadas));

    E.eicar2 = await correo('eicar-otra-vez');
    r = await ejecutar08([{ email_id: E.eicar2, adjuntos: [adj('eicar.com', { nombre: 'otra-vez.com', mime: 'application/octet-stream' })] }]);
    const reescrito = (await enDisco())[M['eicar.com'].sha256]?.bytes;
    ok(!r.error && reescrito === M['eicar.com'].bytes, 'el mismo EICAR en otro correo: como el anterior esta neutralizado, 08 vuelve a escribir el archivo', String(reescrito));
    r = await ejecutar09();
    const [e2] = await adjuntos(E.eicar2);
    ok(!r.error && e2?.status === 'infected' && !e2.storage_path && (await enDisco())[M['eicar.com'].sha256]?.bytes === 0,
      'y 09 lo vuelve a dar por infectado y lo neutraliza', JSON.stringify(e2));
  },

  async inlineTras09() {
    log('\n## Inline filtradas tras 09 (#291): veredicto, binario, reutilizacion y reenvios');
    const [pixel, icono, logo1] = await conAv(E.inline);
    const [sp] = await conAv(E.soloPixel);
    let disco = await enDisco();
    ok([pixel, sp].every((x) => x?.status === 'skipped' && x.status_reason === 'tracking_pixel' && x.av_engine && x.av_scanned_at && !x.storage_path)
      && disco[M['pixel.png'].sha256]?.bytes === 0,
      'pixel inline escaneado limpio -> skipped/tracking_pixel con av_engine y av_scanned_at, y su binario vaciado (D8)', `${detalle(pixel)} | ${detalle(sp)}`);
    ok(icono?.status === 'skipped' && icono.status_reason === 'icon' && icono.av_engine && icono.av_scanned_at && !icono.storage_path
      && disco[M['icono.png'].sha256]?.bytes === 0, 'icono inline escaneado limpio -> skipped/icon con veredicto y binario vaciado', detalle(icono));
    const [l3] = await conAv(E.logo3);
    const [m2] = await conAv(E.rem2);
    ok(l3?.status === 'skipped' && l3.status_reason === 'repeated_logo' && l3.av_scanned_at && logo1?.status === 'clean'
      && l3.storage_path && disco[M['logo.png'].sha256]?.bytes === M['logo.png'].bytes,
      'logo repetido escaneado -> skipped/repeated_logo; el binario se conserva porque lo comparte el logo no filtrado (clean)', `${detalle(l3)} | logo ${detalle(logo1)}`);
    ok(m2?.status === 'skipped' && m2.status_reason === 'repeated_logo' && m2.av_scanned_at, 'logo del mismo remitente -> skipped/repeated_logo con veredicto', detalle(m2));
    ok(await valor(`SELECT count(*) FROM mail.attachments WHERE is_inline AND status_reason IN ('tracking_pixel', 'icon', 'repeated_logo') AND status <> 'skipped';`) === '0',
      'ninguna inline filtrada queda clean: no pasa a extraccion (10 solo reserva clean) ni a la IA');

    E.logo4 = await correo('logo-4', 'boletin5@example.test');
    E.pdfDedupe = await correo('pdf-dedupe');
    E.eicar3 = await correo('eicar-3');
    E.sinOrigen = await correo('sin-origen');
    E.eicarInline = await correo('eicar-inline', 'boletin6@example.test');
    E.fwdEicarInline = await reenvio(E.eicarInline);
    E.legado = await correo('legado-skipped');
    E.fwdLegado = await reenvio(E.legado);
    // Como dejaba 08 las inline filtradas antes de #291: skipped, sin binario y sin veredicto del antivirus.
    await valor(`SELECT mail.register_attachments('${JSON.stringify({ email_id: E.legado, attachments: [{ part_index: 0, filename: 'pixel-viejo.png',
      declared_mime: 'image/png', is_inline: true, size_bytes: M['pequeno-21.txt'].bytes, sha256: M['pequeno-21.txt'].sha256,
      status: 'skipped', reason: 'tracking_pixel' }] })}'::jsonb);`, 'mail_app');
    let r = await ejecutar08([
      { email_id: E.logo4, adjuntos: [png('logo.png', 'logo@example.test')] },
      { email_id: E.pdfDedupe, adjuntos: [adj('factura.pdf', { nombre: 'factura-otra-vez.pdf', mime: 'application/pdf' })] },
      { email_id: E.eicar3, adjuntos: [adj('eicar.com', { nombre: 'tercera.com', mime: 'application/octet-stream' })] },
      { email_id: E.sinOrigen, adjuntos: [adj('pequeno-21.txt', { mime: 'text/plain' })] },
    ]);
    ok(!r.error, '08 termina sin error', r.error || '');
    // 08 no puede tomar el EICAR por imagen: la inline filtrada pendiente con ese contenido se registra a mano sobre el
    // archivo que 08 acaba de escribir para eicar-3.
    await valor(`SELECT mail.register_attachments('${JSON.stringify({ email_id: E.eicarInline, attachments: [{ part_index: 0, filename: 'pixel.gif',
      declared_mime: 'image/gif', is_inline: true, content_id: 'pixel@example.test', size_bytes: M['eicar.com'].bytes, sha256: M['eicar.com'].sha256,
      storage_path: M['eicar.com'].sha256, status: 'pending', reason: 'tracking_pixel' }] })}'::jsonb);`, 'mail_app');
    const [l4antes] = await conAv(E.logo4);
    ok(l4antes?.status === 'pending' && l4antes.status_reason === 'repeated_logo', 'cuarto correo con el logo -> pending/repeated_logo', detalle(l4antes));
    let reclamadas = await reclamar();
    ok(!reclamadas.includes(E.fwdLegado) && !reclamadas.includes(E.fwdEicarInline),
      'skipped sin veredicto del antivirus (como lo dejaba 08 antes de #291): 04 no reclama su forward', JSON.stringify(reclamadas));

    r = await ejecutar09();
    ok(!r.error, `09 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const [l4] = await conAv(E.logo4);
    const origen = await valor(`SELECT max(av_scanned_at) FROM mail.attachments WHERE sha256 = '${M['logo.png'].sha256}' AND email_id <> ${E.logo4};`);
    ok(l4?.status === 'skipped' && l4.status_reason === 'repeated_logo' && l4.av_engine
      && await valor(`SELECT av_scanned_at FROM mail.attachments WHERE email_id = ${E.logo4};`) === origen,
      'logo repetido con escaneo limpio < 24 h: reutiliza el veredicto -> skipped/repeated_logo con av_scanned_at copiado (no clean/dedupe_24h)', detalle(l4));
    const [pd] = await conAv(E.pdfDedupe);
    ok(pd?.status === 'clean' && pd.status_reason === 'dedupe_24h', 'PDF no inline con el mismo sha256 limpio < 24 h -> clean/dedupe_24h, como antes', detalle(pd));
    const [so] = await conAv(E.sinOrigen);
    ok(so?.status === 'clean' && !so.status_reason && so.av_scanned_at,
      'un skipped sin av_scanned_at con el mismo sha256 no sirve de origen: el adjunto se escanea (clean, no dedupe_24h)', detalle(so));
    const [ei] = await conAv(E.eicarInline);
    disco = await enDisco();
    ok(ei?.status === 'infected' && ei.av_scanned_at && !ei.storage_path && disco[M['eicar.com'].sha256]?.bytes === 0,
      'inline filtrada que sale infected: como cualquier adjunto, infected y binario en 0 bytes', detalle(ei));
    const f = (await filas(`SELECT status, last_error FROM mail.actions WHERE id = ${E.fwdEicarInline}`))[0];
    const alertas = await filas(`SELECT message FROM mail.notifications WHERE rule = 'antivirus' AND email_id = ${E.eicarInline}`);
    ok(f?.status === 'error' && f.last_error === 'bloqueado por antivirus' && alertas.length === 1,
      'y su forward queda en error "bloqueado por antivirus" con una alerta antivirus', `${JSON.stringify(f)} ${alertas.map((a) => a.message).join(' | ')}`);
    reclamadas = await reclamar();
    ok(!reclamadas.includes(E.fwdLegado) && !reclamadas.includes(E.fwdEicarInline), 'tras 09 siguen sin reclamarse el del skipped sin veredicto y el del infectado',
      JSON.stringify(reclamadas));
  },

  async topesInline() {
    log('\n## Topes con imagenes inline (#291)');
    E.inline21 = await correo('21-partes-5-iconos', 'boletin7@example.test');
    E.fwdInline21 = await reenvio(E.inline21);
    const inline21 = { email_id: E.inline21, adjuntos: [
      ...Array.from({ length: 16 }, (_, k) => adj(`pequeno-${String(k + 1).padStart(2, '0')}.txt`, { mime: 'text/plain' })),
      ...Array.from({ length: 5 }, (_, k) => png('icono.png', `icono-${k + 1}@example.test`))] };
    let r = await ejecutar08([inline21]);
    ok(!r.error, `08 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const v = await adjuntos(E.inline21);
    ok(v.length === 21 && v.slice(0, 16).every((x) => x.status === 'pending' && !x.status_reason)
      && v.slice(16, 20).every((x) => x.status === 'pending' && x.status_reason === 'icon' && x.storage_path)
      && v[20].status === 'unscannable' && v[20].status_reason === 'limits_exceeded' && !v[20].storage_path,
      '21 partes con 5 iconos inline: las inline cuentan para el tope; 4 iconos pending/icon y la parte 21 (un icono) unscannable/limits_exceeded sin binario',
      v.map((x) => `${x.status}/${x.status_reason ?? ''}`).join(','));
    const f = (await filas(`SELECT status, last_error FROM mail.actions WHERE id = ${E.fwdInline21}`))[0];
    const alertas = await filas(`SELECT message FROM mail.notifications WHERE rule = 'antivirus' AND email_id = ${E.inline21}`);
    ok(f?.status === 'error' && f.last_error === 'bloqueado por antivirus' && alertas.length === 1,
      'su forward queda bloqueado con una alerta antivirus', `${JSON.stringify(f)} ${alertas.map((a) => a.message).join(' | ')}`);
    r = await ejecutar08([inline21]);
    ok(!r.error && await valor(`SELECT count(*) FROM mail.attachments WHERE email_id = ${E.inline21};`) === '21',
      'el mismo correo procesado dos veces no duplica filas', r.error || '');

    r = await ejecutar09();
    ok(!r.error, `09 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const iconos = (await conAv(E.inline21)).slice(16, 20);
    ok(iconos.every((x) => x.status === 'skipped' && x.status_reason === 'icon' && x.av_scanned_at && !x.storage_path)
      && (await enDisco())[M['icono.png'].sha256]?.bytes === 0,
      'los 4 iconos -> skipped/icon (veredicto reutilizado del icono anterior) y binario vaciado', iconos.map(detalle).join(' | '));
  },

  async limite25MiB() {
    log('\n## Tope de 25 MiB exactos (#339): 08 y clamav-rest admiten el mismo tamano');
    const MIB = 1024 * 1024;
    ok(M['limite-25mib.bin']?.bytes === 25 * MIB && M['limite-25mib-mas-1.bin']?.bytes === 25 * MIB + 1 && M['limite-25mib-eicar.zip']?.bytes === 25 * MIB,
      'archivos fake: 26214400 bytes limpio, 26214401 bytes limpio y ZIP con EICAR de 26214400 bytes');

    const sonda = path.join(TMP, 'frontera.js');
    fs.writeFileSync(sonda, [
      "const fs = require('fs');",
      '(async () => {',
      '  for (const ruta of process.argv.slice(2)) {',
      '    const datos = fs.readFileSync(ruta);',
      '    const form = new FormData();',
      "    form.append('FILES', new Blob([datos]), ruta.split('/').pop());",
      "    const r = await fetch('http://clamav-rest:8080/api/v1/scan', { method: 'POST', body: form });",
      '    console.log(JSON.stringify({ bytes: datos.length, http: r.status, cuerpo: (await r.text()).slice(0, 160) }));',
      '  }',
      '})();',
    ].join('\n'));
    await docker(['cp', sonda, `${C.n8n}:/tmp/frontera.js`]);
    const f = await docker(['exec', C.n8n, 'node', '/tmp/frontera.js', `${FAKE}/limite-25mib.bin`, `${FAKE}/limite-25mib-mas-1.bin`], { tiempo: 300000 });
    const [a, b] = f.out.trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return {}; } });
    ok(f.status === 0 && a.bytes === 25 * MIB && a.http === 200 && /"is_infected":false/.test(a.cuerpo || ''),
      'clamav-rest directo: 26214400 bytes -> HTTP 200, no infectado', f.out.trim() || f.err);
    ok(f.status === 0 && b.bytes === 25 * MIB + 1 && b.http === 413, 'clamav-rest directo: 26214401 bytes -> HTTP 413', f.out.trim() || f.err);

    E.limite = await correo('limite-25mib');
    E.fwdLimite = await reenvio(E.limite);
    E.limiteMas1 = await correo('limite-25mib-mas-1');
    E.limiteEicar = await correo('limite-25mib-eicar');
    E.fwdLimiteEicar = await reenvio(E.limiteEicar);
    let r = await ejecutar08([
      { email_id: E.limite, adjuntos: [adj('limite-25mib.bin', { nombre: 'informe-25mib.pdf', mime: 'application/pdf' })] },
      { email_id: E.limiteMas1, adjuntos: [adj('limite-25mib-mas-1.bin', { nombre: 'informe-25mib-mas-1.pdf', mime: 'application/pdf' })] },
      { email_id: E.limiteEicar, adjuntos: [adj('limite-25mib-eicar.zip', { nombre: 'paquete.zip', mime: 'application/zip' })] },
    ]);
    ok(!r.error, `08 termina sin error en ${(r.ms / 1000).toFixed(1)} s (3 adjuntos de 25 MiB)`, r.error || '');
    let disco = await enDisco();
    const [l] = await adjuntos(E.limite);
    ok(l?.status === 'pending' && Number(l.size_bytes) === 25 * MIB && l.storage_path === l.sha256 && disco[l.sha256]?.bytes === 25 * MIB,
      '08: 26214400 bytes -> pending y guardado entero (su tope es > 25 MiB)', JSON.stringify(l));
    const [m] = await adjuntos(E.limiteMas1);
    ok(m?.status === 'unscannable' && m.status_reason === 'too_large' && !m.storage_path && m.sha256 === M['limite-25mib-mas-1.bin'].sha256 && !disco[m.sha256],
      '08: 26214401 bytes -> unscannable/too_large, con su sha256 y sin guardar el binario', JSON.stringify(m));
    const alertas = await filas(`SELECT email_id, message FROM mail.notifications WHERE rule = 'antivirus' AND email_id IN (${E.limite}, ${E.limiteMas1}) ORDER BY id`);
    ok(alertas.length === 1 && Number(alertas[0].email_id) === E.limiteMas1, '08: una alerta para el de 26214401 bytes y ninguna para el de 25 MiB',
      alertas.map((x) => x.message).join(' | '));
    const [z] = await adjuntos(E.limiteEicar);
    ok(z?.status === 'pending' && Number(z.size_bytes) === 25 * MIB && disco[z.sha256]?.bytes === 25 * MIB, '08: ZIP de 25 MiB con EICAR -> pending, a la espera de 09', JSON.stringify(z));

    r = await ejecutar09();
    ok(!r.error, `09 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const v = await filas(`SELECT email_id, status, status_reason, av_signature, attempts, last_error, storage_path FROM mail.attachments
      WHERE email_id IN (${E.limite}, ${E.limiteEicar}) ORDER BY email_id`);
    const de = (id) => v.find((x) => Number(x.email_id) === id) || {};
    ok(de(E.limite).status === 'clean' && de(E.limite).status_reason === null && de(E.limite).attempts === 1 && de(E.limite).storage_path,
      '09: 26214400 bytes limpio -> clean (no unscannable/too_large), al primer intento', JSON.stringify(de(E.limite)));
    disco = await enDisco();
    ok(de(E.limiteEicar).status === 'infected' && /Eicar/i.test(de(E.limiteEicar).av_signature || '') && !de(E.limiteEicar).storage_path && disco[z.sha256]?.bytes === 0,
      '09: ZIP de 25 MiB exactos con EICAR -> infected con av_signature y neutralizado (el nuevo limite no abre hueco)', JSON.stringify(de(E.limiteEicar)));
    const fi = (await filas(`SELECT status, last_error FROM mail.actions WHERE id = ${E.fwdLimiteEicar}`))[0];
    ok(fi.status === 'error' && fi.last_error === 'bloqueado por antivirus', 'forward del correo con el ZIP infectado -> bloqueado por antivirus', JSON.stringify(fi));
    const reclamadas = (await filas('SELECT id FROM mail.claim_actions(20)', 'mail_app')).map((x) => Number(x.id));
    ok(reclamadas.includes(E.fwdLimite) && !reclamadas.includes(E.fwdLimiteEicar),
      'se reclama el forward del correo con el adjunto de 25 MiB exactos (no se retiene); el del ZIP infectado no', JSON.stringify(reclamadas));
  },
};

async function limpiar() {
  log('\n## Limpieza');
  if (COMPARTIDO) {
    const r = S ? await S.limpiar() : { ok: true, quedan: [] };
    ok(r.ok, 'sin contenedores, red, base ni roles de la prueba en el entorno compartido (el entorno sigue en marcha)', r.quedan.join(', '));
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }
  const down = await compose(['down', '--remove-orphans', '--timeout', '10'], { tiempo: 300000 });
  const vols = (await docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`])).out.split('\n').filter(Boolean);
  // Un volumen no se puede borrar mientras algún contenedor del proyecto siga existiendo: se reintenta un rato.
  for (let intento = 0; intento < 30; intento++) {
    for (const v of vols) await docker(['volume', 'rm', v]);
    const restan = (await docker(['volume', 'ls', '-q', '--filter', `name=${PROYECTO}`])).out.trim();
    if (!restan) break;
    await docker(['rm', '-f', ...(await docker(['ps', '-aq', '--filter', `name=${PROYECTO}`])).out.split('\n').filter(Boolean), 'ninguno-' + PROYECTO]);
    await new Promise((r) => setTimeout(r, 2000));
  }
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
