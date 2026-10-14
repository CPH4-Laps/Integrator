#!/usr/bin/env node
// Prueba de #127: imágenes inline de Outlook con hasAttachments = false. Proyecto efímero (mailhub-prueba-inl-<hex>)
// levantado desde el docker-compose.yml real con perfil av y sin puertos publicados: Postgres con las migraciones, n8n
// con 02, 03, 08 y 09 del repo y ClamAV con su propio volumen de firmas. Un arnés (no se guarda en workflows/) es una
// copia de 01 en la que los triggers de Outlook y M365 son nodos Code con correos fake (example.test) y los nodos HTTP
// de Graph apuntan, sin credencial, a tests/av/graph-falso.js, que corre dentro del contenedor de n8n.
// Comprueba los criterios de #127: petición a Graph solo con cid: y hasAttachments = false, metadatos de Graph en
// mail.attachments, antivirus antes de reenviar, retención con alerta si faltan partes (modo estricto encendido o
// apagado), partes sin binario o grandes, idempotencia y que Gmail y Outlook con hasAttachments = true no cambian.
// Los adjuntos (EICAR incluido) se generan dentro del contenedor de n8n; nunca en el disco de Windows.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido, n8n propio con turno (Graph simulado dentro de él) y el ClamAV compartido.
// Con --efimero levanta el proyecto efímero completo como antes.
// Uso (Windows, Docker Desktop): node tests/av/probar-inline-outlook.js [--efimero] [--semilla <volumen de firmas>] [--salida <archivo.txt>]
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
const PROYECTO = `mailhub-prueba-inl-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-inl-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const ID = { w02: 'mhNormalizarGua2', w03: 'mhReglasCorreo03', w08: 'mhAdjGuardar0008', w09: 'mhAntivirusAdj09', arnes: 'mhPruebaInl01Arn' };
const FAKE = '/home/node/.n8n-files/fake-127';
const ADJ = '/home/node/.n8n-files';
const GRAPH = { puerto: 8099, dir: '/tmp/graph', escenarios: '/tmp/graph/escenarios.json', registro: '/tmp/graph/registro.jsonl' };
const OUTLOOK = 'fake.outlook@example.test';
const M365 = 'fake.m365@example.test';
const RETENCION = 'inline_sin_obtener';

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

async function sql(texto, rol) {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', DB],
    { entrada: (rol ? `SET ROLE ${rol};\n` : '') + texto });
  return { ok: r.status === 0, out: r.out.trim(), err: r.err.trim() };
}
async function valor(texto, rol) {
  const r = await sql(texto, rol);
  if (!r.ok) throw new Error(`SQL (${rol || 'prueba'}): ${r.err}\n${texto}`);
  return r.out;
}
const filas = async (texto, rol) => JSON.parse(await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, rol));

async function nExecute(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 900000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-800));
  return { ms: Date.now() - t, error, runData: datos?.data?.resultData?.runData ?? {} };
}
async function ejecuciones(id) {
  const r = await filas(`SELECT status, count(*)::int AS n FROM public.execution_entity WHERE "workflowId" = '${id}' GROUP BY status ORDER BY status`);
  return Object.fromEntries(r.map((x) => [x.status, x.n]));
}

// Correo de Graph como lo entrega el trigger de Outlook con output raw.
function correo(id, { cids = [], hasAttachments = false, html = true } = {}) {
  const imagenes = cids.map((c) => `<img src="cid:${c}" alt="">`).join('');
  return {
    id, internetMessageId: `<${id}@example.test>`, conversationId: `conv-${id}`, subject: `Boletin fake ${id}`,
    bodyPreview: 'Correo fake de la prueba de #127 (example.test).',
    body: { contentType: html ? 'html' : 'text', content: html ? `<html><body><p>Correo fake ${id}.</p>${imagenes}</body></html>` : `Correo fake ${id}.` },
    from: { emailAddress: { address: 'boletin@tienda.example.test', name: 'Tienda fake' } },
    toRecipients: [{ emailAddress: { address: OUTLOOK, name: null } }], ccRecipients: [],
    receivedDateTime: '2026-10-12T15:00:00Z', hasAttachments, isRead: false, categories: [],
  };
}
const parte = (id, name, contentType, contentId, extra = {}) => ({ id, name, contentType, isInline: true, contentId: `<${contentId}>`, ...extra });

// Escenarios de Graph (por message id) y correos de cada fila del arnés.
const ESC = {
  'inl-solo-pixel': { lista: [parte('att-pixel', 'pixel.png', 'image/png', 'pixel127@example.test', { archivo: `${FAKE}/pixel.png` })] },
  'inl-eicar': { lista: [parte('att-eicar', 'pixel.gif', 'image/gif', 'eicar127@example.test', { archivo: `${FAKE}/eicar.com` })] },
  'inl-una-de-dos': { lista: [parte('att-icono', 'icono.png', 'image/png', 'icono127@example.test', { archivo: `${FAKE}/icono.png` })] },
  'inl-descarga-falla': { lista: [parte('att-roto', 'foto.png', 'image/png', 'foto127@example.test', { estado: 404, size: 4096 })] },
  'inl-grande': { lista: [parte('att-grande', 'enorme.png', 'image/png', 'enorme127@example.test', { size: 25 * 1024 * 1024 + 1 })] },
  'inl-m365': { lista: [parte('att-logo', 'logo.png', 'image/png', 'logo127@example.test', { archivo: `${FAKE}/logo.png` })] },
  'inl-graph-falla': { lista: 'error' },
  'inl-graph-vacio': { lista: [] },
};
const LOTE_1 = {
  outlook: [
    correo('inl-solo-pixel', { cids: ['pixel127@example.test'] }),
    correo('inl-sin-cid'),
    correo('inl-eicar', { cids: ['eicar127@example.test'] }),
    correo('inl-una-de-dos', { cids: ['icono127@example.test', 'otra127@example.test', 'icono127@example.test'] }),
    correo('inl-descarga-falla', { cids: ['foto127@example.test'] }),
    correo('inl-grande', { cids: ['enorme127@example.test'] }),
    correo('inl-con-adjuntos', { cids: ['ya127@example.test'], hasAttachments: true }),
  ],
  m365: [correo('inl-m365', { cids: ['logo127@example.test'] })],
};
const LOTE_2 = {
  outlook: [
    correo('inl-graph-falla', { cids: ['a127@example.test', 'b127@example.test'] }),
    correo('inl-graph-vacio', { cids: ['c127@example.test', 'd127@example.test'] }),
    correo('inl-texto', { html: false }),
  ],
  m365: [],
};

// Arnés: 01 del repo sin Gmail, con los triggers de Outlook y M365 cambiados por nodos Code con los correos del lote y
// las URL de Graph apuntando a graph-falso.js sin credencial. El resto de nodos y conexiones de 01 no cambia.
function arnes(lote) {
  const w = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '01-ingesta-correo.json'), 'utf8'));
  w.id = ID.arnes;
  w.name = 'zz Prueba 01 con Graph simulado (#127)';
  const fuera = new Set(['Instrucciones', 'Gmail: tu.cuenta@gmail.com', 'Cuenta: tu.cuenta@gmail.com']);
  w.nodes = w.nodes.filter((n) => !fuera.has(n.name));
  for (const k of [...fuera]) delete w.connections[k];
  const triggers = { 'Outlook: tu@outlook.com': [lote.outlook, OUTLOOK], 'M365: tu@empresa.com': [lote.m365, M365] };
  for (const n of w.nodes) {
    if (triggers[n.name]) {
      n.type = 'n8n-nodes-base.code';
      n.typeVersion = 2;
      n.parameters = { jsCode: `return ${JSON.stringify(triggers[n.name][0])}.map((json) => ({ json }));` };
    }
    if (n.name.startsWith('Cuenta: ')) {
      const fila = Object.values(triggers).find(([, cuenta]) => n.name === `Cuenta: tu@${cuenta.includes('m365') ? 'empresa' : 'outlook'}.com`);
      n.parameters.assignments.assignments.find((a) => a.name === '_account').value = fila[1];
    }
    if (n.type === 'n8n-nodes-base.httpRequest') {
      n.parameters.url = n.parameters.url.replace('https://graph.microsoft.com/v1.0', `http://127.0.0.1:${GRAPH.puerto}/v1.0`);
      n.parameters.authentication = 'none';
      delete n.parameters.nodeCredentialType;
    }
  }
  w.nodes.push({ id: 'a1270000-0000-4000-8000-000000000001', name: 'Ejecutar', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [-240, 300], parameters: {} });
  w.connections.Ejecutar = { main: [Object.keys(triggers).map((node) => ({ node, type: 'main', index: 0 }))] };
  return w;
}
async function ejecutarLote(lote) {
  const archivo = path.join(TMP, 'arnes-01.json');
  fs.writeFileSync(archivo, JSON.stringify(arnes(lote)));
  await docker(['cp', archivo, `${C.n8n}:/tmp/arnes-01.json`]);
  const imp = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/arnes-01.json']);
  if (imp.status !== 0) throw new Error(`import del arnes: ${imp.err}`);
  await docker(['exec', C.n8n, 'sh', '-c', `: > ${GRAPH.registro}`]);
  const r = await nExecute(ID.arnes);
  const reg = await docker(['exec', C.n8n, 'cat', GRAPH.registro]);
  r.graph = reg.out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return r;
}
const llamadas = (graph, tipo, mensaje) => graph.filter((x) => x.tipo === tipo && x.mensaje === mensaje).length;

const correos = async () => Object.fromEntries((await filas(`SELECT e.id, e.message_id, e.account, e.has_attachments,
    p.expected AS partes, p.inline_missing AS faltan,
    (SELECT count(*)::int FROM mail.notifications n WHERE n.email_id = e.id AND n.rule = '${RETENCION}') AS alertas_inline,
    (SELECT count(*)::int FROM mail.notifications n WHERE n.email_id = e.id AND n.rule = 'antivirus') AS alertas_av
  FROM mail.emails e LEFT JOIN mail.attachment_parts p ON p.email_id = e.id WHERE e.message_id LIKE 'inl-%'`)).map((x) => [x.message_id, x]));
const adjuntos = (emailId) => filas(`SELECT part_index, filename, declared_mime, size_bytes, sha256, is_inline, content_id, status, status_reason,
  av_scanned_at IS NOT NULL AS av, av_signature FROM mail.attachments WHERE email_id = ${emailId} ORDER BY part_index`);
const enDisco = async () => (await docker(['exec', C.n8n, 'sh', '-c', `cd ${ADJ} && stat -c '%n %s %Y' * 2>/dev/null | grep -E '^[0-9a-f]{64} '; true`])).out.trim();
async function reclamar() {
  const ids = (await filas('SELECT id FROM mail.claim_actions(100)', 'mail_app')).map((x) => Number(x.id));
  if (ids.length) await valor(`UPDATE mail.actions SET status = 'pending', attempts = 0 WHERE id IN (${ids.join(',')});`);
  return ids;
}
const estricto = (on) => valor(`UPDATE mail.settings SET value = '${on ? 'on' : 'off'}' WHERE key = 'attachments_pipeline';`);
const forward = async (emailId) => Number(await valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
  VALUES ('outlook', '${OUTLOOK}', ${emailId}, 'forward', '{"to": "destino@example.test"}', 'manual') RETURNING id;`));
const accion = async (id) => (await filas(`SELECT status, attempts, last_error FROM mail.actions WHERE id = ${id}`))[0];

const E = {};
let M = {};
const pasos = {
  async preparar() {
    log(`# Prueba de #127 (inline de Outlook con hasAttachments = false): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    if (COMPARTIDO) return;
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, 'EXECUTIONS_DATA_SAVE_ON_SUCCESS=all', ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const config = await compose(['config', '--format', 'json']);
    const servicios = JSON.parse(config.out).services;
    const publicados = Object.entries(servicios).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(config.status === 0 && publicados.length === 0, 'proyecto sin puertos publicados', publicados.join(', '));
    if (SEMILLA) {
      const vol = `${PROYECTO}_clam_db`;
      await docker(['volume', 'create', '--label', `com.docker.compose.project=${PROYECTO}`, '--label', 'com.docker.compose.volume=clam_db', vol]);
      const r = await docker(['run', '--rm', '-v', `${SEMILLA}:/de:ro`, '-v', `${vol}:/a`, '--entrypoint', 'cp', servicios.clamd.image, '-a', '/de/.', '/a/']);
      ok(r.status === 0, `firmas copiadas de ${SEMILLA} (sin descarga)`, r.err);
    }
  },

  async estructura() {
    log('\n## 01 en el repo');
    const w = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '01-ingesta-correo.json'), 'utf8'));
    const http = w.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest');
    ok(http.length === 4 && http.every((n) => n.parameters.authentication === 'predefinedCredentialType'
      && n.parameters.nodeCredentialType === 'microsoftOutlookOAuth2Api' && n.parameters.url.startsWith('=https://graph.microsoft.com/v1.0/me/messages/')
      && n.onError === 'continueRegularOutput' && !n.credentials),
    '01: 2 nodos HTTP de Graph por fila Outlook/M365, con la credencial OAuth de Outlook (la elige el usuario, como en el trigger) y onError continueRegularOutput',
    http.map((n) => n.name).join(', '));
    ok(http.filter((n) => n.name.startsWith('Graph: lista')).every((n) => n.parameters.url.includes('/attachments?$select=id,name,contentType,size,isInline,contentId')),
      '01: la lista pide solo id, name, contentType, size, isInline y contentId (sin contentBytes)');
    const sig = (n, i = 0) => (w.connections[n]?.main?.[i] ?? []).map((x) => x.node).join(',');
    const filas01 = ['tu@outlook.com', 'tu@empresa.com'].map((c) => sig(`Cuenta: ${c}`) === `¿Inline sin descargar? ${c}`
      && sig(`¿Inline sin descargar? ${c}`, 1) === 'Comprobar cuenta' && sig(`Juntar inline: ${c}`) === 'Comprobar cuenta');
    ok(filas01.every(Boolean) && sig('Cuenta: tu.cuenta@gmail.com') === 'Comprobar cuenta' && sig('Comprobar cuenta') === 'Normalizar y guardar',
      '01: Outlook y M365 pasan por ¿Inline sin descargar? (no -> Comprobar cuenta; si -> Graph -> Juntar inline -> Comprobar cuenta); Gmail va directo a Comprobar cuenta (#755) y de ahi a Normalizar y guardar');
    const codigo = w.nodes.filter((n) => /^(Partes|Juntar) inline/.test(n.name)).map((n) => n.parameters.jsCode);
    ok(codigo.length === 4 && codigo.every((c) => !/\$\(['"]/.test(c)), '01: los nodos Code de Graph no nombran otros nodos (la fila se puede copiar)');
  },

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios; ClamAV de mailhub-pruebas');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-inline-outlook', servicios: ['clamav'], n8nEnv: { EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all' },
        semilla: SEMILLA, agente: 'probar-inline-outlook', log: (x) => log(`   ${x}`) });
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
    ok(r.status === 0 && /Aplicada 008-inline-outlook-sin-obtener/.test(r.out), 'aplica las migraciones hasta la 008', r.status ? r.out + r.err : '');
    await valor(REENVIOS.ACTIVAR);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app, 02, 03, 08 y 09 del repo, adjuntos fake y Graph simulado (dentro del contenedor)');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', '/home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-inl.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-inl.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-inl.json']);
    const errores = [];
    for (const [archivo, id] of [['02-normalizar-y-guardar.json', ID.w02], ['03-reglas.json', ID.w03], ['08-guardar-adjuntos.json', ID.w08],
      ['09-antivirus-adjuntos.json', ID.w09]]) {
      r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
      const p = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${id}`]);
      if (r.status || p.status) errores.push(`${archivo}: ${r.err}${p.err}`);
    }
    if (!errores.length) await esperarPublicacion((q) => valor(q), [ID.w02, ID.w03, ID.w08, ID.w09]).catch((e) => errores.push(e.message));
    ok(errores.length === 0, '02, 03, 08 y 09 importados del repo y publicados', errores.join('\n'));
    await docker(['exec', C.n8n, 'mkdir', '-p', '/tmp/t/tests/av', '/tmp/t/scripts/fake-mail', GRAPH.dir]);
    for (const f of ['tests/av/archivos-08.js', 'tests/av/graph-falso.js', 'scripts/fake-mail/binarios.js', 'scripts/fake-mail/eicar.js']) {
      await docker(['cp', path.join(RAIZ, f), `${C.n8n}:/tmp/t/${f}`]);
    }
    r = await docker(['exec', '-u', 'node', C.n8n, 'node', '/tmp/t/tests/av/archivos-08.js', FAKE]);
    M = r.status === 0 ? JSON.parse(r.out) : {};
    ok(r.status === 0 && M['pixel.png'] && M['eicar.com'], `archivos fake generados en el contenedor (${FAKE})`, r.err);
    const esc = path.join(TMP, 'escenarios.json');
    fs.writeFileSync(esc, JSON.stringify(ESC));
    await docker(['cp', esc, `${C.n8n}:${GRAPH.escenarios}`]);
    await docker(['exec', '-u', 'root', C.n8n, 'chown', '-R', 'node:node', GRAPH.dir]);
    await docker(['exec', '-d', '-u', 'node', C.n8n, 'node', '/tmp/t/tests/av/graph-falso.js', String(GRAPH.puerto), GRAPH.escenarios, GRAPH.registro, '3600']);
    let vivo = '';
    for (let i = 0; i < 20 && !vivo.includes('mensaje no simulado'); i++) {
      await new Promise((res) => setTimeout(res, 500));
      vivo = (await docker(['exec', C.n8n, 'node', '-e', `fetch('http://127.0.0.1:${GRAPH.puerto}/v1.0/me/messages/x/attachments').then((r) => r.text()).then(console.log, (e) => console.log(e.message))`])).out;
    }
    ok(vivo.includes('mensaje no simulado'), `Graph simulado escuchando en 127.0.0.1:${GRAPH.puerto} dentro del contenedor de n8n`, vivo);
  },

  async lote1() {
    log('\n## Lote 1: Outlook (pixel, sin cid:, EICAR, 1 de 2 partes, descarga 404, mas de 25 MiB, hasAttachments=true) y M365');
    const ej08 = await ejecuciones(ID.w08);
    const r = await ejecutarLote(LOTE_1);
    ok(!r.error, `el arnes de 01 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const c = await correos();
    E.c = c;
    const faltan = [...LOTE_1.outlook, ...LOTE_1.m365].map((m) => m.id).filter((id) => !c[id]);
    ok(faltan.length === 0, `los ${LOTE_1.outlook.length + LOTE_1.m365.length} correos guardados`, faltan.join(', '));
    const g = r.graph;
    E.graph1 = g;
    const conLista = ['inl-solo-pixel', 'inl-eicar', 'inl-una-de-dos', 'inl-descarga-falla', 'inl-grande', 'inl-m365'];
    ok(conLista.every((id) => llamadas(g, 'lista', id) === 1) && g.filter((x) => x.tipo === 'lista').length === conLista.length
      && g.filter((x) => x.tipo === 'lista').every((x) => x.select === 'id,name,contentType,size,isInline,contentId'),
    'una peticion de lista a Graph por correo con cid: y hasAttachments=false (Outlook y M365), con $select', JSON.stringify(g.filter((x) => x.tipo === 'lista').map((x) => x.mensaje)));
    ok(llamadas(g, 'lista', 'inl-sin-cid') === 0 && llamadas(g, 'descarga', 'inl-sin-cid') === 0,
      'Outlook sin cid: en el html: ninguna llamada extra a Graph (criterio 2)');
    ok(llamadas(g, 'lista', 'inl-con-adjuntos') === 0, 'Outlook con hasAttachments=true: ninguna llamada extra a Graph (criterio 7)');
    ok(['inl-solo-pixel', 'inl-eicar', 'inl-una-de-dos', 'inl-descarga-falla', 'inl-m365'].every((id) => llamadas(g, 'descarga', id) === 1)
      && llamadas(g, 'descarga', 'inl-grande') === 0,
    'una descarga /$value por parte; la de mas de 25 MiB no se descarga', JSON.stringify(g.filter((x) => x.tipo === 'descarga').map((x) => `${x.mensaje}/${x.parte}`)));

    const [px] = await adjuntos(c['inl-solo-pixel'].id);
    ok(c['inl-solo-pixel'].has_attachments === false && c['inl-solo-pixel'].partes === 1 && c['inl-solo-pixel'].faltan === 0
      && px?.is_inline === true && px.content_id === 'pixel127@example.test' && px.filename === 'pixel.png' && px.declared_mime === 'image/png'
      && px.sha256 === M['pixel.png'].sha256 && Number(px.size_bytes) === M['pixel.png'].bytes && px.status === 'pending' && px.status_reason === 'tracking_pixel',
    'solo una imagen inline: has_attachments false (D2), 1 parte anunciada y la imagen llega a 08 como binario con inline y contentId de Graph (pending/tracking_pixel)',
    `${JSON.stringify(c['inl-solo-pixel'])} ${JSON.stringify(px)}`);
    const [m365] = await adjuntos(c['inl-m365'].id);
    ok(c['inl-m365'].account === M365 && m365?.is_inline === true && m365.content_id === 'logo127@example.test' && m365.sha256 === M['logo.png'].sha256,
      'M365: la misma peticion en su fila, con su imagen registrada', JSON.stringify(m365));
    const [ei] = await adjuntos(c['inl-eicar'].id);
    ok(ei?.is_inline === true && ei.status === 'pending' && ei.status_reason === null && ei.sha256 === M['eicar.com'].sha256,
      'la parte inline con contenido EICAR queda pending para 09 (no es una imagen real, no se filtra)', JSON.stringify(ei));
    const dos = await adjuntos(c['inl-una-de-dos'].id);
    ok(dos.length === 1 && dos[0].content_id === 'icono127@example.test' && c['inl-una-de-dos'].faltan === 1 && c['inl-una-de-dos'].alertas_inline === 1,
      '2 cid: unicos (uno repetido) y Graph devuelve 1 parte: se registra esa parte y falta 1, con una alerta inline_sin_obtener', `${JSON.stringify(c['inl-una-de-dos'])} ${JSON.stringify(dos)}`);
    const [roto] = await adjuntos(c['inl-descarga-falla'].id);
    ok(roto?.status === 'unscannable' && roto.status_reason === 'missing_binary' && roto.is_inline && roto.content_id === 'foto127@example.test'
      && c['inl-descarga-falla'].alertas_av === 1 && c['inl-descarga-falla'].faltan === 0 && c['inl-descarga-falla'].alertas_inline === 0,
    'parte listada que no se puede descargar (404): unscannable/missing_binary con alerta antivirus; no cuenta como inline sin obtener',
    `${JSON.stringify(roto)} ${JSON.stringify(c['inl-descarga-falla'])}`);
    const [gr] = await adjuntos(c['inl-grande'].id);
    ok(gr?.status === 'unscannable' && gr.status_reason === 'too_large' && Number(gr.size_bytes) === 25 * 1024 * 1024 + 1 && gr.is_inline
      && c['inl-grande'].alertas_av === 1 && c['inl-grande'].faltan === 0,
    'parte listada de 25 MiB mas 1 byte: no se descarga y queda unscannable/too_large con el tamano de Graph y alerta', JSON.stringify(gr));
    const con = c['inl-con-adjuntos'];
    ok(con.has_attachments === true && con.partes === null && con.faltan === null && con.alertas_inline === 0,
      'Outlook con hasAttachments=true sin binarios: igual que antes (has_attachments true, sin partes ni retencion nueva)', JSON.stringify(con));
    const sin = c['inl-sin-cid'];
    ok(sin.has_attachments === false && sin.partes === null && sin.alertas_inline === 0, 'Outlook sin cid: igual que antes (sin partes ni alertas)', JSON.stringify(sin));
    const ej = await ejecuciones(ID.w08);
    ok((ej.success ?? 0) - (ej08.success ?? 0) === 6 && !ej.error, '08 se llama una vez por cada correo con partes de Graph (6)', JSON.stringify(ej));
    E.disco1 = await enDisco();
  },

  async lote2() {
    log('\n## Lote 2: Graph falla (500), Graph devuelve una lista vacia y un correo en texto, sin ninguna descarga en el lote');
    const r = await ejecutarLote(LOTE_2);
    ok(!r.error, `el arnes termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const c = await correos();
    E.c = c;
    for (const id of ['inl-graph-falla', 'inl-graph-vacio']) {
      ok(c[id] && c[id].has_attachments === false && c[id].faltan === 2 && c[id].alertas_inline === 1 && (await adjuntos(c[id].id)).length === 0,
        `${id}: el correo se guarda (aunque el lote no descargue nada), faltan 2 inline y hay una alerta inline_sin_obtener`, JSON.stringify(c[id]));
    }
    ok(llamadas(r.graph, 'lista', 'inl-graph-falla') === 1 && llamadas(r.graph, 'lista', 'inl-graph-vacio') === 1 && llamadas(r.graph, 'lista', 'inl-texto') === 0
      && r.graph.filter((x) => x.tipo === 'descarga').length === 0, 'una peticion de lista por correo con cid:, ninguna para el de texto y ninguna descarga', JSON.stringify(r.graph));
    ok(c['inl-texto']?.partes === null, 'el correo en texto sigue el flujo de siempre', JSON.stringify(c['inl-texto']));
    const alerta = await valor(`SELECT message FROM mail.notifications WHERE rule = '${RETENCION}' AND email_id = ${c['inl-graph-falla'].id};`);
    ok(/Reenvío RETENIDO: "Boletin fake inl-graph-falla" tiene 2 imagen\(es\) inline que no se pudieron obtener de Outlook/.test(alerta),
      'la alerta explica que hay imagenes inline que no se pudieron obtener', alerta);
  },

  async reenvios() {
    log('\n## Reenvios (cuenta outlook) antes y despues de 09');
    const c = E.c;
    await valor(`UPDATE mail.accounts SET enabled = true WHERE address = '${OUTLOOK}';`);
    const ids = ['inl-solo-pixel', 'inl-eicar', 'inl-una-de-dos', 'inl-descarga-falla', 'inl-grande', 'inl-graph-falla', 'inl-graph-vacio', 'inl-sin-cid'];
    E.f = {};
    for (const id of ids) E.f[id] = await forward(c[id].id);
    const retenidos = ids.filter((id) => id !== 'inl-sin-cid');
    for (const on of [false, true]) {
      await estricto(on);
      const r = await reclamar();
      ok(retenidos.every((id) => !r.includes(E.f[id])) && r.includes(E.f['inl-sin-cid']),
        `modo estricto ${on ? 'encendido' : 'apagado'}: antes de 09 no se reclama ningun forward con inline (pendientes, faltan partes o sin binario); el del correo sin cid: si`,
        JSON.stringify(r));
    }
    await valor(`UPDATE mail.actions SET created_at = now() - interval '61 minutes' WHERE id IN (${retenidos.map((id) => E.f[id]).join(',')});`);
    await reclamar();
    const vencidas = await filas(`SELECT a.email_id FROM mail.actions a WHERE a.id IN (${['inl-graph-falla', 'inl-graph-vacio', 'inl-una-de-dos'].map((id) => E.f[id]).join(',')})
      AND a.status = 'error' AND a.attempts = 99 AND a.last_error = 'bloqueado: imágenes inline sin obtener de Outlook'`);
    const sinProcesar = Number(await valor(`SELECT count(*) FROM mail.notifications WHERE rule = 'adjuntos_sin_procesar' AND email_id IN (${['inl-graph-falla', 'inl-graph-vacio', 'inl-una-de-dos'].map((id) => c[id].id).join(',')});`));
    const bloqueo = Number(await valor(`SELECT count(*) FROM mail.notifications WHERE rule = 'inline_bloqueado' AND email_id IN (${['inl-graph-falla', 'inl-graph-vacio', 'inl-una-de-dos'].map((id) => c[id].id).join(',')});`));
    ok(vencidas.length === 3 && sinProcesar === 0 && bloqueo === 3,
      'con el modo estricto y mas de 60 min, los forward a los que les faltan inline quedan bloqueados (021, #368) con una alerta inline_bloqueado por correo y sin adjuntos_sin_procesar',
      `${vencidas.length} bloqueados, ${bloqueo} inline_bloqueado, ${sinProcesar} adjuntos_sin_procesar`);
    await estricto(false);

    let r09;
    for (let vuelta = 0; vuelta < 4; vuelta++) {
      r09 = await nExecute(ID.w09);
      const quedan = Number(await valor(`SELECT count(*) FROM mail.attachments a JOIN mail.emails e ON e.id = a.email_id
        WHERE e.message_id LIKE 'inl-%' AND a.status IN ('pending', 'scanning');`));
      if (r09.error || quedan === 0) break;
    }
    ok(!r09.error, '09 termina sin error', r09.error || '');
    const [px] = await adjuntos(c['inl-solo-pixel'].id);
    ok(px.status === 'skipped' && px.status_reason === 'tracking_pixel' && px.av === true,
      'el pixel inline se escanea (#291): skipped/tracking_pixel con av_scanned_at', JSON.stringify(px));
    const [ei] = await adjuntos(c['inl-eicar'].id);
    const fEicar = await accion(E.f['inl-eicar']);
    ok(ei.status === 'infected' && /Eicar/i.test(ei.av_signature || '') && fEicar.status === 'error' && fEicar.last_error === 'bloqueado por antivirus',
      'la parte inline con EICAR sale infected y su forward pasa a error: bloqueado por antivirus', `${JSON.stringify(ei)} ${JSON.stringify(fEicar)}`);
    const [ic] = await adjuntos(c['inl-una-de-dos'].id);
    const r = await reclamar();
    ok(r.includes(E.f['inl-solo-pixel']), 'con veredicto limpio, el forward del correo con solo el pixel inline se reclama', JSON.stringify(r));
    ok(ic.av === true && !r.includes(E.f['inl-una-de-dos']) && !r.includes(E.f['inl-graph-falla']) && !r.includes(E.f['inl-graph-vacio'])
      && !r.includes(E.f['inl-descarga-falla']) && !r.includes(E.f['inl-grande']) && !r.includes(E.f['inl-eicar']),
    'siguen sin reclamarse: 1 de 2 partes (aunque la que llego este limpia), Graph con error o vacio, la parte sin binario, la de mas de 25 MiB y la infectada', JSON.stringify(r));
    await estricto(true);
    const r2 = await reclamar();
    await estricto(false);
    ok(!['inl-una-de-dos', 'inl-graph-falla', 'inl-graph-vacio'].some((id) => r2.includes(E.f[id])), 'y tampoco con el modo estricto encendido', JSON.stringify(r2));
    ok(await valor(`SELECT string_agg(mail.attachments_safe(id)::text, ',' ORDER BY message_id) FROM mail.emails WHERE message_id IN ('inl-graph-falla', 'inl-solo-pixel');`) === 'false,true',
      'attachments_safe: false si faltan inline; true con el pixel escaneado');
  },

  async idempotencia() {
    log('\n## Lote 1 otra vez: el mismo correo procesado dos veces');
    const antes = await valor(`SELECT (SELECT count(*) FROM mail.emails) || '/' || (SELECT count(*) FROM mail.attachments) || '/' ||
      (SELECT count(*) FROM mail.notifications) || '/' || (SELECT coalesce(sum(expected + inline_missing), 0) FROM mail.attachment_parts);`);
    const ej08 = await ejecuciones(ID.w08);
    const disco = await enDisco();
    const r = await ejecutarLote(LOTE_1);
    const despues = await valor(`SELECT (SELECT count(*) FROM mail.emails) || '/' || (SELECT count(*) FROM mail.attachments) || '/' ||
      (SELECT count(*) FROM mail.notifications) || '/' || (SELECT coalesce(sum(expected + inline_missing), 0) FROM mail.attachment_parts);`);
    ok(!r.error && antes === despues, `sin filas, alertas ni partes nuevas (correos/adjuntos/alertas/partes ${despues})`, r.error || antes);
    ok(JSON.stringify(await ejecuciones(ID.w08)) === JSON.stringify(ej08) && await enDisco() === disco,
      'un duplicado no llama a 08 y no se escribe nada en ~/.n8n-files (mismos archivos, tamanos y fechas)');
    log(`      01 vuelve a pedir la lista a Graph si el trigger entregara otra vez el correo (${r.graph.filter((x) => x.tipo === 'lista').length} listas); 02 lo descarta como duplicado.`);
  },

  async regresion() {
    log('\n## Sin errores en 02');
    const e02 = await ejecuciones(ID.w02);
    ok(!e02.error, `ninguna ejecucion de 02 fallida (${JSON.stringify(e02)})`);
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
