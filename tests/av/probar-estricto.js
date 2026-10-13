#!/usr/bin/env node
// Prueba del modo estricto de reenvío (#225, migración 005 y scripts/modo-estricto.ps1) en un proyecto efímero
// (mailhub-prueba-estricto-<hex>) levantado desde el docker-compose.yml real, solo con postgres y n8n y sin puertos
// publicados. Reclama acciones como mail_app con datos fake example.test, en los dos modos, y comprueba permisos y
// la activación (solo con el pipeline completo). Al terminar elimina contenedores, redes y volúmenes del proyecto.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido y n8n propio con turno. Con --efimero levanta el proyecto efímero (postgres y n8n) como antes.
// Uso (Windows, Docker Desktop): node tests/av/probar-estricto.js [--efimero] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');
// Esta prueba reenvía: activa los reenvíos (D35, #659) como haría el usuario con scripts/reenvios.ps1 -Activar.
const REENVIOS = require('../lib/reenvios');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const PROYECTO = `mailhub-prueba-estricto-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-estricto-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const CUENTA = 'prueba.estricto@example.test';
const BLOQUEO = 'bloqueado: adjuntos sin procesar (modo estricto)';

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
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
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: tiempo, windowsHide: true },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, opciones) => ejecutar('docker', args, opciones);
const compose = (args, opciones) => docker(['compose', '--project-directory', RAIZ, '-f', COMPOSE, '-f', OVERRIDE,
  '--env-file', ENV, '-p', PROYECTO, ...args], opciones);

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
const ajuste = (clave) => valor(`SELECT value FROM mail.settings WHERE key = '${clave}';`);

let secuencia = 0;
async function correo(clave, conAdjuntos) {
  secuencia++;
  return Number(await valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', 'estricto-${secuencia}-${clave}', 'proveedor@example.test', 'Estricto ${clave}',
            'Correo fake de la prueba del modo estricto (example.test).', ${conAdjuntos}, now()) RETURNING id;`));
}
async function accion(emailId, { tipo = 'forward', minutos = 0, estado = 'pending', intentos = 0 } = {}) {
  const payload = tipo === 'forward' ? '{"to": "destino@example.test"}' : '{}';
  return Number(await valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, status, attempts, created_at, updated_at)
    VALUES ('gmail', '${CUENTA}', ${emailId}, '${tipo}', '${payload}', 'manual', '${estado}', ${intentos},
            now() - interval '${minutos} minutes', now() - interval '${minutos} minutes') RETURNING id;`));
}
// Como 08: una llamada por adjunto, con las partes que anuncia el correo. Un "skipped" es una inline filtrada que 09 ya
// dio por limpia (#291): sin av_scanned_at no contaría como apta para reenviar.
const sha = (n) => crypto.createHash('sha256').update(`estricto-${n}`).digest('hex');
async function registrar(emailId, partes, parte, status = 'pending', extra = {}) {
  const fila = { part_index: parte, filename: `adjunto-${parte}.pdf`, declared_mime: 'application/pdf', size_bytes: 100,
    sha256: sha(`${emailId}-${parte}`), status, reason: status === 'skipped' ? 'tracking_pixel' : null, ...extra };
  const r = await valor(`SELECT mail.register_attachments('${JSON.stringify({ email_id: emailId, parts: partes, attachments: [fila] })}'::jsonb);`, 'mail_app');
  if (status === 'skipped') {
    await valor(`UPDATE mail.attachments SET av_engine = 'prueba', av_scanned_at = now() WHERE email_id = ${emailId} AND part_index = ${parte};`);
  }
  return r;
}
// Como 09: veredicto limpio para todos los pending del correo.
async function limpiar09(emailId) {
  await valor(`UPDATE mail.attachments SET status = 'scanning' WHERE email_id = ${emailId} AND status = 'pending';
    SELECT mail.finish_attachment(jsonb_build_object('id', id, 'status', 'clean', 'av_engine', 'prueba')) FROM mail.attachments
     WHERE email_id = ${emailId} AND status = 'scanning';`);
}
// Reclama como 04 y devuelve los ids; deja todo lo reclamado otra vez en pending para la siguiente vuelta.
async function reclamar() {
  const ids = (await filas('SELECT id FROM mail.claim_actions(100)', 'mail_app')).map((x) => Number(x.id));
  if (ids.length) await valor(`UPDATE mail.actions SET status = 'pending', attempts = 0 WHERE id IN (${ids.join(',')});`);
  return ids;
}
const estadoAccion = async (id) => (await filas(`SELECT status, attempts, last_error FROM mail.actions WHERE id = ${id}`))[0];
const alertas = (emailId) => filas(`SELECT message FROM mail.notifications WHERE rule = 'adjuntos_sin_procesar' AND email_id = ${emailId}`);

async function script(args, dir) {
  const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'modo-estricto.ps1'),
    '-Container', C.pg, ...(dir ? ['-WorkflowsDir', dir] : []), ...args], { tiempo: 120000 });
  // Sin la traza de PowerShell del throw (ruta y "Carácter" en la página de códigos de la consola).
  return { status: r.status, texto: `${r.out}${r.err}`.split(`En ${RAIZ}`)[0].replace(/\s+/g, ' ').trim() };
}
// Copias de 01 y 02 con el pipeline completo o sin él, para probar la comprobación de -Activar.
function carpetaWorkflows(nombre, { descarga, llama08, marca = descarga }) {
  const dir = path.join(TMP, nombre);
  fs.mkdirSync(dir);
  const w01 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '01-ingesta-correo.json'), 'utf8'));
  for (const n of w01.nodes.filter((x) => /(gmail|microsoftOutlook)Trigger$/.test(x.type))) {
    n.parameters.options = { ...(n.parameters.options || {}), downloadAttachments: descarga };
  }
  for (const n of w01.nodes.filter((x) => x.type === 'n8n-nodes-base.set')) {
    const resto = n.parameters.assignments.assignments.filter((a) => a.name !== '_attachments_downloaded');
    n.parameters.assignments.assignments = marca
      ? [...resto, { id: `${n.id}-marca`, name: '_attachments_downloaded', value: true, type: 'boolean' }] : resto;
  }
  const w02 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '02-normalizar-y-guardar.json'), 'utf8'));
  w02.nodes = w02.nodes.filter((n) => !(n.type === 'n8n-nodes-base.executeWorkflow' && n.parameters.workflowId?.value === 'mhAdjGuardar0008'));
  if (llama08) {
    w02.nodes.push({ id: 'e5700000-0000-4000-8000-000000000001', name: 'Guardar adjuntos', type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2,
      position: [0, 200], parameters: { workflowId: { __rl: true, value: 'mhAdjGuardar0008', mode: 'id' } } });
  }
  fs.writeFileSync(path.join(dir, '01-ingesta-correo.json'), JSON.stringify(w01));
  fs.writeFileSync(path.join(dir, '02-normalizar-y-guardar.json'), JSON.stringify(w02));
  return dir;
}

const E = {};
const pasos = {
  async preparar() {
    log(`# Prueba del modo estricto de reenvio (#225): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    if (COMPARTIDO) return;
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const config = await compose(['config', '--format', 'json']);
    const publicados = Object.entries(JSON.parse(config.out).services).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(config.status === 0 && publicados.length === 0, 'proyecto sin puertos publicados', publicados.join(', '));
  },

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios en mailhub-pruebas');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-estricto', agente: 'probar-estricto', log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C);
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      return;
    }
    log('\n## Arranque (postgres y n8n)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '300', 'postgres', 'n8n'], { tiempo: 400000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 005-modo-estricto-reenvios/.test(r.out), 'aplica 001, 004 y 005', r.status ? r.out + r.err : '');
    ok(await ajuste('attachments_pipeline') === 'off' && await ajuste('attachments_pipeline_timeout_min') === '60',
      'instalacion nueva: modo estricto apagado y bloqueo a los 60 min');
    await valor(REENVIOS.ACTIVAR);
    await valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
  },

  async apagado() {
    log('\n## Modo apagado: igual que la 004');
    E.offSinFilas = await correo('off-sin-filas', true);
    E.fOffSinFilas = await accion(E.offSinFilas);
    E.offPend = await correo('off-pending', true);
    E.fOffPend = await accion(E.offPend);
    await registrar(E.offPend, 1, 0);
    E.offParcial = await correo('off-parcial', true);
    E.fOffParcial = await accion(E.offParcial);
    await registrar(E.offParcial, 3, 0, 'skipped');
    E.offViejo = await correo('off-viejo', true);
    E.fOffViejo = await accion(E.offViejo, { minutos: 120 });
    const ids = await reclamar();
    ok(ids.includes(E.fOffSinFilas), 'correo con has_attachments y sin filas: el forward se reclama (como la 004)');
    ok(!ids.includes(E.fOffPend), 'correo con un adjunto pending: retenido por la 004');
    ok(ids.includes(E.fOffParcial), 'correo con 1 de 3 partes registrada (skipped): se reclama, el hueco que cierra el modo estricto');
    ok(ids.includes(E.fOffViejo) && (await alertas(E.offViejo)).length === 0, 'forward de hace 2 h sin filas: se reclama y no se bloquea');
    for (const id of [E.fOffSinFilas, E.fOffPend, E.fOffParcial, E.fOffViejo]) await valor(`DELETE FROM mail.actions WHERE id = ${id};`);
  },

  async activacion() {
    log('\n## scripts/modo-estricto.ps1: solo activa con el pipeline completo');
    let r = await script([]);
    ok(r.status === 0 && /reenvio: off \(bloqueo tras 60 min/.test(r.texto), 'sin parametros muestra el estado (off, 60 min)', r.texto);
    const incompleto = carpetaWorkflows('incompleto', { descarga: false, llama08: false });
    const completo = carpetaWorkflows('completo', { descarga: true, llama08: true });
    r = await script(['-Activar'], incompleto);
    ok(r.status !== 0 && /01 no descarga adjuntos/.test(r.texto) && /no marca _attachments_downloaded/.test(r.texto) && /02 no llama a 08/.test(r.texto)
      && /mhAdjGuardar0008 no esta publicado/.test(r.texto) && await ajuste('attachments_pipeline') === 'off',
      '-Activar sin pipeline falla, dice que falta y no cambia nada', r.texto);
    r = await script(['-Activar'], carpetaWorkflows('sin-marca', { descarga: true, llama08: true, marca: false }));
    ok(r.status !== 0 && /01 no marca _attachments_downloaded tras Gmail: tu.cuenta@gmail.com, Outlook: tu@outlook.com, M365: tu@empresa.com/.test(r.texto)
      && !/01 no descarga/.test(r.texto), 'triggers que descargan pero sin _attachments_downloaded en Cuenta: no activa', r.texto);
    r = await script(['-Activar', '-SiProcede'], incompleto);
    ok(r.status === 0 && /sin activar/.test(r.texto) && await ajuste('attachments_pipeline') === 'off',
      '-Activar -SiProcede (bootstrap) sin pipeline: lo explica, termina sin error y sigue apagado', r.texto);

    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-estricto.json`]);
    await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-estricto.json']);
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-estricto.json']);
    for (const archivo of ['08-guardar-adjuntos.json', '09-antivirus-adjuntos.json']) {
      await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
    }
    await docker(['exec', C.n8n, 'n8n', 'publish:workflow', '--id=mhAdjGuardar0008']);
    r = await script(['-Activar'], completo);
    ok(r.status !== 0 && /mhAntivirusAdj09 no esta publicado/.test(r.texto) && !/mhAdjGuardar0008 no esta/.test(r.texto)
      && await ajuste('attachments_pipeline') === 'off', 'con 01 y 02 listos y 08 publicado, falta 09: no activa', r.texto);
    await docker(['exec', C.n8n, 'n8n', 'publish:workflow', '--id=mhAntivirusAdj09']);
    r = await script(['-Activar', '-SiProcede'], completo);
    ok(r.status === 0 && /reenvio: on/.test(r.texto) && await ajuste('attachments_pipeline') === 'on',
      'con 01 descargando, 02 llamando a 08 y 08 y 09 publicados: -Activar -SiProcede lo activa', r.texto);
    r = await script(['-Activar', '-SiProcede'], incompleto);
    ok(r.status === 0 && /ya estaba activo/.test(r.texto) && await ajuste('attachments_pipeline') === 'on',
      'si luego falta algo, bootstrap avisa pero no lo desactiva', r.texto);
  },

  async retencion() {
    log('\n## Modo activo: retiene hasta que 08 registra todas las partes');
    E.sinFilas = await correo('sin-filas', true);
    E.fSinFilas = await accion(E.sinFilas);
    E.completo = await correo('completo', true);
    E.fCompleto = await accion(E.completo);
    E.parcial = await correo('parcial', true);
    E.fParcial = await accion(E.parcial);
    E.inline = await correo('solo-inline', false);
    E.fInline = await accion(E.inline);
    E.cero = await correo('cero-partes', true);
    E.fCero = await accion(E.cero);
    E.sinAdjuntos = await correo('sin-adjuntos', false);
    E.fSinAdjuntos = await accion(E.sinAdjuntos);
    E.mark = await accion(E.sinFilas, { tipo: 'mark_read' });
    await registrar(E.parcial, 3, 0, 'skipped');
    await registrar(E.inline, 2, 0, 'skipped');
    await valor(`SELECT mail.register_attachments('${JSON.stringify({ email_id: E.cero, parts: 0, attachments: [] })}'::jsonb);`, 'mail_app');
    let ids = await reclamar();
    ok(!ids.includes(E.fSinFilas), 'has_attachments sin filas: el forward queda retenido');
    ok(ids.includes(E.mark), 'las demas acciones del mismo correo (mark_read) no se retienen');
    ok(!ids.includes(E.fParcial), '1 de 3 partes registrada (08 fallo a mitad): retenido aunque la registrada sea skipped');
    ok(!ids.includes(E.fInline), 'solo imagenes inline (has_attachments false) con 1 de 2 partes: retenido');
    ok(!ids.includes(E.fCero), 'has_attachments con 0 partes anunciadas y sin filas: retenido (fail-closed)');
    ok(ids.includes(E.fSinAdjuntos), 'correo sin adjuntos: se reclama como siempre');

    await registrar(E.completo, 2, 0);
    await registrar(E.completo, 2, 1);
    await registrar(E.inline, 2, 1, 'skipped');
    ids = await reclamar();
    ok(!ids.includes(E.fCompleto), 'con todas las partes registradas pero pending: retenido por la 004 hasta el antivirus');
    ok(ids.includes(E.fInline), 'solo inline con sus 2 partes skipped: se reclama');
    await limpiar09(E.completo);
    ids = await reclamar();
    ok(ids.includes(E.fCompleto), 'con todas las partes limpias (09): se reclama');
    await registrar(E.parcial, 3, 1);
    await registrar(E.parcial, 2, 2);
    await limpiar09(E.parcial);
    ids = await reclamar();
    ok(ids.includes(E.fParcial) && await valor(`SELECT expected FROM mail.attachment_parts WHERE email_id = ${E.parcial};`) === '3',
      'reprocesar con menos partes no rebaja las esperadas (se queda el mayor) y, completas y limpias, se reclama');
  },

  async bloqueo() {
    log('\n## Modo activo: bloqueo tras el tiempo maximo, con alerta');
    E.viejo = await correo('viejo-sin-filas', true);
    E.fViejo = await accion(E.viejo, { minutos: 61 });
    E.fViejo2 = await accion(E.viejo, { minutos: 61 });
    E.casi = await correo('casi', true);
    E.fCasi = await accion(E.casi, { minutos: 59 });
    E.viejoLimpio = await correo('viejo-limpio', true);
    E.fViejoLimpio = await accion(E.viejoLimpio, { minutos: 90 });
    await registrar(E.viejoLimpio, 1, 0);
    await limpiar09(E.viejoLimpio);
    E.viejoError = await correo('viejo-error', true);
    E.fViejoError = await accion(E.viejoError, { minutos: 61, estado: 'error', intentos: 1 });
    const ids = await reclamar();
    const v = await estadoAccion(E.fViejo);
    ok(!ids.includes(E.fViejo) && v.status === 'error' && v.attempts === 99 && v.last_error === BLOQUEO,
      'forward de hace 61 min sin adjuntos registrados -> bloqueado (error, attempts 99)', JSON.stringify(v));
    const a = await alertas(E.viejo);
    ok(a.length === 1 && /BLOQUEADO/.test(a[0].message) && /60 min/.test(a[0].message),
      'una sola alerta adjuntos_sin_procesar por correo aunque tenga dos forward', a.map((x) => x.message).join(' | '));
    const c = await estadoAccion(E.fCasi);
    ok(!ids.includes(E.fCasi) && c.status === 'pending', 'a los 59 min sigue retenido, sin bloquear', JSON.stringify(c));
    ok(ids.includes(E.fViejoLimpio), 'un forward viejo con todo registrado y limpio se reclama: el tiempo maximo solo bloquea lo incompleto');
    const e = await estadoAccion(E.fViejoError);
    ok(e.status === 'error' && e.attempts === 99 && e.last_error === BLOQUEO, 'un forward en error (1 intento) e incompleto tambien se bloquea', JSON.stringify(e));
    await reclamar();
    ok((await alertas(E.viejo)).length === 1 && (await estadoAccion(E.fViejo)).attempts === 99, 'otra vuelta de 04: ni se reclama ni repite la alerta');
    await registrar(E.viejo, 1, 0);
    await limpiar09(E.viejo);
    const tarde = await reclamar();
    ok(!tarde.includes(E.fViejo), 'si 08 registra despues del bloqueo, el forward sigue bloqueado (no sale)');

    const r = await script(['-TimeoutMin', '5']);
    E.cinco = await correo('cinco-min', true);
    E.fCinco = await accion(E.cinco, { minutos: 6 });
    await reclamar();
    ok(r.status === 0 && (await estadoAccion(E.fCinco)).attempts === 99, 'con -TimeoutMin 5, un forward de 6 min sin filas se bloquea', r.texto);
    await script(['-TimeoutMin', '60']);
  },

  async permisos() {
    log('\n## Permisos y validaciones');
    let r = await sql("UPDATE mail.settings SET value = 'off' WHERE key = 'attachments_pipeline';", 'mail_app');
    ok(!r.ok && /permission denied/.test(r.err), 'mail_app no puede cambiar el ajuste', r.err);
    ok(await valor("SELECT value FROM mail.settings WHERE key = 'attachments_pipeline';", 'mail_app') === 'on', 'mail_app si puede leerlo');
    for (const [texto, consulta] of [['mail.settings', 'SELECT * FROM mail.settings;'], ['mail.attachment_parts', 'SELECT * FROM mail.attachment_parts;'],
      ['mail.attachments_incomplete', 'SELECT mail.attachments_incomplete(1);']]) {
      r = await sql(consulta, 'mail_reader');
      ok(!r.ok && /permission denied/.test(r.err), `mail_reader no gana permisos sobre ${texto}`, r.err);
    }
    for (const [clave, v] of [['attachments_pipeline', 'yes'], ['attachments_pipeline_timeout_min', '3'], ['attachments_pipeline_timeout_min', 'abc'],
      ['attachments_pipeline_timeout_min', '2000']]) {
      r = await sql(`UPDATE mail.settings SET value = '${v}' WHERE key = '${clave}';`);
      ok(!r.ok && /check constraint/.test(r.err), `${clave} = '${v}' se rechaza (CHECK)`, r.err);
    }
    for (const partes of [101, -1, '"x"', 'null']) {
      r = await sql(`SELECT mail.register_attachments('{"email_id": ${E.sinFilas}, "parts": ${partes}, "attachments": []}'::jsonb);`, 'mail_app');
      ok(!r.ok, `register_attachments rechaza parts = ${partes}`, r.err.split('\n')[0]);
    }
    r = await sql(`SELECT mail.register_attachments('{"email_id": ${E.sinAdjuntos}, "attachments": []}'::jsonb);`, 'mail_app');
    ok(r.ok && await valor(`SELECT count(*) FROM mail.attachment_parts WHERE email_id = ${E.sinAdjuntos};`) === '0',
      'sin parts (llamada antigua) funciona como en la 001 y no anota nada');
  },

  async desactivar() {
    log('\n## -Desactivar: vuelve al comportamiento de la 004');
    const r = await script(['-Desactivar']);
    E.otra = await correo('otra-sin-filas', true);
    E.fOtra = await accion(E.otra, { minutos: 120 });
    const ids = await reclamar();
    ok(r.status === 0 && /reenvio: off/.test(r.texto) && ids.includes(E.fOtra) && (await alertas(E.otra)).length === 0,
      'apagado: el forward viejo sin filas se reclama y no se bloquea', r.texto);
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
        if (['preparar', 'levantar', 'migrar'].includes(nombre)) break;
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
