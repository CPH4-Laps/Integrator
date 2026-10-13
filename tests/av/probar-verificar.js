#!/usr/bin/env node
// Prueba de scripts/fake-mail/verificar.js con los estados de adjunto (#338) en un proyecto efímero
// (mailhub-prueba-ver-<hex>) levantado desde el docker-compose.yml real con los perfiles av y tika, sin puertos
// publicados. Importa del repo 02, 03, 08, 09, 10 y 92, carga con 92 los correos fake y ejecuta verificar.js tras
// 08 (--hasta 08), tras 09 (--hasta 09) y tras 10 (por defecto). Después cambia filas de mail.attachments (estado
// distinto, una fila de más en ADJ-20-ADJUNTOS-01 y una de menos), quita alertas, añade una notificación de regla
// (la salida las nombra por su regla, sin asuntos ni textos: #530) y usa una copia del manifiesto sin estados de
// adjunto. Al terminar elimina contenedores, redes y volúmenes del proyecto.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido (verificar.js entra por la pasarela C.pg), n8n propio con turno y el ClamAV y el Tika compartidos.
// Con --efimero levanta el proyecto efímero completo como antes.
// Uso (Windows, Docker Desktop): node tests/av/probar-verificar.js [--efimero] [--semilla <volumen con firmas>] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');
const { esperarPublicacion } = require('../lib/publicacion-n8n');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const VERIFICAR = path.join(RAIZ, 'scripts', 'fake-mail', 'verificar.js');
const PROYECTO = `mailhub-prueba-ver-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-ver-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const ID = { w02: 'mhNormalizarGua2', w03: 'mhReglasCorreo03', w08: 'mhAdjGuardar0008', w09: 'mhAntivirusAdj09',
  w10: 'mhExtraerConte10', w92: 'mhCargaFake00092' };
const MANIFIESTO = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'manifiesto.json'), 'utf8'));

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
  '--env-file', ENV, '-p', PROYECTO, '--profile', 'av', '--profile', 'tika', ...args], opciones);

async function valor(texto) {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', DB], { entrada: texto });
  if (r.status !== 0) throw new Error(`SQL: ${r.err.trim()}\n${texto}`);
  return r.out.trim();
}
const filas = async (texto) => JSON.parse(await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`));
const estados = async () => Object.fromEntries((await filas(`SELECT status || coalesce('/' || status_reason, '') AS e, count(*)::int AS n
  FROM mail.attachments GROUP BY 1 ORDER BY 1`)).map((x) => [x.e, x.n]));

async function nExecute(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 900000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  return { ms: Date.now() - t, error: datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-800)) };
}
// verificar.js tal cual lo ejecuta QA, contra el Postgres del proyecto efímero.
async function verificar(...args) {
  const r = await ejecutar(process.execPath, [VERIFICAR, '--contenedor', C.pg, ...args], { tiempo: 120000 });
  return { status: r.status, out: r.out, err: r.err, todo: `${r.out}${r.err}` };
}
const resumen = (r) => r.todo.split('\n').filter((l) => /^(FALLA|AVISO|Error|Uso|Hay adjuntos|adjuntos comparados|\d+ fallo|Todo coincide)/.test(l)).join('\n');
// Cambios hechos a mano como superusuario: session_replication_role = replica desactiva los triggers de estado.
const originales = new Map();
async function cambiarEstado(id, status, reason) {
  if (!originales.has(id)) originales.set(id, (await filas(`SELECT status, status_reason FROM mail.attachments WHERE id = ${id}`))[0]);
  await valor(`SET session_replication_role = replica;
    UPDATE mail.attachments SET status = '${status}', status_reason = ${reason ? `'${reason}'` : 'NULL'} WHERE id = ${id};`);
}
async function restaurarEstado(id) {
  const o = originales.get(id);
  await valor(`SET session_replication_role = replica;
    UPDATE mail.attachments SET status = '${o.status}', status_reason = ${o.status_reason ? `'${o.status_reason}'` : 'NULL'} WHERE id = ${id};`);
  originales.delete(id);
}
const fila = (escenario) => `(SELECT a.id FROM mail.attachments a JOIN mail.emails e ON e.id = a.email_id
  WHERE e.message_id = '${MANIFIESTO.escenarios.find((x) => x.id === escenario).message_id}' ORDER BY a.part_index LIMIT 1)`;

const pasos = {
  async estructura() {
    log(`# Prueba de scripts/fake-mail/verificar.js con estados de adjunto (#338): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    log('\n## verificar.js en el repo');
    const src = fs.readFileSync(VERIFICAR, 'utf8');
    const sql = src.slice(src.indexOf('const SQL = `'), src.indexOf('`;', src.indexOf('const SQL = `')));
    ok(/^const SQL = `\s*SET ROLE mail_reader;/.test(sql) && !/body_text/.test(sql.replace(/length\(e\.body_text\)/g, ''))
      && !/extracted_text|storage_path|sha256/.test(sql),
    'la consulta empieza con SET ROLE mail_reader y no lee cuerpos, texto extraido, rutas ni sha256 (solo length(body_text))');
    const descargados = MANIFIESTO.escenarios.flatMap((e) => e.esperado.adjuntos.filter((a) => a.clave != null));
    ok(descargados.length > 0 && descargados.every((a) => a.estado), `el manifiesto trae estado esperado en los ${descargados.length} adjuntos descargados`);
  },

  async preparar() {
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

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios; ClamAV y Tika de mailhub-pruebas');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-verificar', servicios: ['clamav', 'tika'], semilla: SEMILLA,
        n8nEnv: { EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all' }, log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C);
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      return;
    }
    log('\n## Arranque (postgres, n8n, freshclam, clamd, clamav-rest, tika)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '1200'], { tiempo: 1300000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 006-extraccion-tika/.test(r.out), 'aplica 001 a 006', r.status ? r.out + r.err : '');
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app y workflows del repo');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', '/home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-ver.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-ver.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-ver.json']);
    const errores = [];
    for (const archivo of ['02-normalizar-y-guardar.json', '03-reglas.json', '08-guardar-adjuntos.json', '09-antivirus-adjuntos.json',
      '10-extraer-contenido.json', '92-cargar-correos-fake.json']) {
      r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
      if (r.status !== 0) errores.push(`${archivo}: ${r.err}`);
    }
    for (const id of [ID.w02, ID.w03, ID.w08]) {
      r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${id}`]);
      if (r.status !== 0) errores.push(`${id}: ${r.err}`);
    }
    if (!errores.length) await esperarPublicacion((q) => valor(q), [ID.w02, ID.w03, ID.w08]).catch((e) => errores.push(e.message));
    ok(errores.length === 0, '02, 03, 08, 09, 10 y 92 importados del repo; 02, 03 y 08 publicados', errores.join('\n'));
  },

  async cargar() {
    log('\n## 92: correos fake por 02 -> 08 -> 03');
    const r = await nExecute(ID.w92);
    ok(!r.error, `92 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error ?? '');
    const w92 = fs.readFileSync(path.join(RAIZ, 'workflows', '92-cargar-correos-fake.json'), 'utf8');
    const esperadas = MANIFIESTO.escenarios.filter((e) => w92.includes(e.message_id))
      .reduce((n, e) => n + e.esperado.adjuntos.filter((a) => a.clave != null).length, 0);
    const total = Number(await valor('SELECT count(*) FROM mail.attachments;'));
    const ej = await filas(`SELECT "workflowId" AS w, status, count(*)::int AS n FROM public.execution_entity GROUP BY 1, 2 ORDER BY 1, 2`);
    ok(total === esperadas, `08 registra ${esperadas} adjuntos (los descargados de los escenarios que carga 92)`,
      `${total} filas; ejecuciones ${JSON.stringify(ej)}; partes anunciadas ${await valor('SELECT coalesce(sum(expected), 0) FROM mail.attachment_parts;')}`);
    log(`      estados tras 08: ${JSON.stringify(await estados())}`);
    if (total !== esperadas) throw new Error('sin las filas de 08 no se puede probar verificar.js');
  },

  async tras08() {
    log('\n## Solo ha corrido 08 (como sin el perfil av): verificar.js --hasta 08');
    let r = await verificar('--hasta', '08');
    ok(r.status === 0 && /adjuntos comparados con el estado tras 08: [1-9]\d*\b/.test(r.out) && /Todo coincide con el manifiesto\.\s*$/.test(r.out),
      '--hasta 08: blocked y unscannable de 08, inline filtradas pending con su motivo (#291) y el resto pending; sale con 0', resumen(r));
    log(r.out.split('\n').filter((l) => /^ok {3}ADJ-(MZ|PIXEL|LOGO-02|ICONO-01|21-ADJUNTOS|PDF)-01\b/.test(l)).map((l) => `      ${l}`).join('\n'));
    const alertas = await filas(`SELECT e.message_id, n.message FROM mail.notifications n JOIN mail.emails e ON e.id = n.email_id
      WHERE n.rule = 'antivirus' ORDER BY n.id`);
    log(`      alertas de 08 (rule antivirus, se comparan aparte de las notificaciones de reglas): ${JSON.stringify(alertas.map((a) => a.message))}`);
    r = await verificar();
    ok(r.status === 1 && /: pending, se esperaba/.test(r.out) && /usa --hasta 08 o --hasta 09/.test(r.out),
      'sin --hasta (fase 10) con 09 y 10 sin correr: sale con 1 y sugiere --hasta 08 o 09', resumen(r).split('\n').slice(-3).join('\n'));
  },

  async tras09() {
    log('\n## 09 (antivirus) hasta que no queda nada pending: verificar.js --hasta 09');
    for (let i = 1; i <= 6; i++) {
      const pend = Number(await valor("SELECT count(*) FROM mail.attachments WHERE status IN ('pending', 'scanning');"));
      if (!pend) break;
      const r = await nExecute(ID.w09);
      ok(!r.error, `09 ejecucion ${i} (${pend} pendientes) sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error);
    }
    log(`      estados tras 09: ${JSON.stringify(await estados())}`);
    const r = await verificar('--hasta', '09');
    ok(r.status === 0 && /Todo coincide con el manifiesto\.\s*$/.test(r.out), '--hasta 09: lo de 08 igual, inline filtradas skipped con su motivo y el resto clean (o clean/dedupe_24h); sale con 0', resumen(r));
  },

  async tras10() {
    log('\n## 10 (extraccion con Tika) hasta que no queda nada por extraer: verificar.js');
    for (let i = 1; i <= 6; i++) {
      const pend = Number(await valor(`SELECT count(*) FROM mail.attachments
        WHERE (status = 'clean' AND status_reason IS DISTINCT FROM 'pending_ocr') OR status = 'extracting';`));
      if (!pend) break;
      const r = await nExecute(ID.w10);
      ok(!r.error, `10 ejecucion ${i} (${pend} por extraer) sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error);
    }
    log(`      estados tras 10: ${JSON.stringify(await estados())}`);
    const r = await verificar();
    ok(r.status === 0 && /Todo coincide con el manifiesto\.\s*$/.test(r.out), 'sin --hasta: status y status_reason de cada adjunto como el manifiesto; dice "Todo coincide con el manifiesto"', resumen(r));
    log(r.out.split('\n').filter((l) => /^ok {3}ADJ-(PDF|PDF-ESCANEADO|DUP|DOCX|XLSX|ICS|ZIP|20-ADJUNTOS)-01\b/.test(l)).map((l) => `      ${l}`).join('\n'));
    const dedupe = await filas(`SELECT e.message_id, a.filename, a.status, a.status_reason FROM mail.attachments a JOIN mail.emails e ON e.id = a.email_id
      WHERE a.status_reason LIKE 'dedupe%' ORDER BY a.id`);
    log(`      con dedupe (cuentan como el mismo estado): ${JSON.stringify(dedupe)}`);

    log('\n## Privacidad de la salida');
    const textos = await filas("SELECT left(extracted_text, 40) AS t FROM mail.attachments WHERE extracted_text IS NOT NULL AND length(extracted_text) >= 20");
    const cuerpos = await filas("SELECT left(body_text, 40) AS t FROM mail.emails WHERE length(body_text) >= 20");
    const fugas = [...textos, ...cuerpos].map((x) => x.t).filter((t) => r.todo.includes(t));
    const asuntos = MANIFIESTO.escenarios.map((e) => e.asunto).filter((a) => a && r.todo.includes(a));
    ok(textos.length > 0 && cuerpos.length > 0 && fugas.length === 0 && asuntos.length === 0,
      `la salida no contiene texto extraido (${textos.length} adjuntos) ni cuerpos (${cuerpos.length} correos) ni asuntos; solo ids, nombres de archivo fake y estados`,
      fugas.concat(asuntos).join(' | '));
    E.base = r;
  },

  async mutaciones() {
    log('\n## Diferencias en mail.attachments (como superusuario y sin triggers; se deshacen al final)');
    const pdf = await valor(`SELECT ${fila('ADJ-PDF-01')};`);
    await cambiarEstado(pdf, 'skipped', 'unsupported');
    let r = await verificar();
    ok(r.status === 1 && new RegExp(`^FALLA ADJ-PDF-01 -> adjunto factura-FE-2026-0101\\.pdf \\(id ${pdf}\\): skipped/unsupported, se esperaba extracted o extracted/dedupe_sha256$`, 'm').test(r.out)
      && /^1 fallo\(s\)\.$/m.test(r.out),
    'estado distinto en ADJ-PDF-01: sale con 1 y dice el correo, el adjunto (nombre e id), el estado real y el esperado', resumen(r));
    await restaurarEstado(pdf);

    const msg20 = MANIFIESTO.escenarios.find((e) => e.id === 'ADJ-20-ADJUNTOS-01').message_id;
    const extra = await valor(`SET session_replication_role = replica;
      INSERT INTO mail.attachments (email_id, part_index, filename, declared_mime, size_bytes, sha256, is_inline, status, status_reason)
      SELECT email_id, 20, 'adjunto-21-de-mas.txt', declared_mime, size_bytes, sha256, is_inline, status, status_reason
        FROM mail.attachments WHERE id = ${fila('ADJ-20-ADJUNTOS-01')} RETURNING id;`);
    r = await verificar();
    ok(r.status === 1 && /^FALLA ADJ-20-ADJUNTOS-01 -> 21 filas en mail\.attachments, se esperaban 20; adjunto adjunto-21-de-mas\.txt \(id \d+, skipped\/unsupported\): fila de más$/m.test(r.out),
      `una fila de mas en ADJ-20-ADJUNTOS-01 (21, como en #166): sale con 1 y la senala (message_id ${msg20})`, resumen(r));
    await valor(`DELETE FROM mail.attachments WHERE id = ${extra.split('\n').pop()};`);

    const icono = await valor(`SELECT ${fila('ADJ-ICONO-02')};`);
    await valor(`CREATE TABLE public.respaldo_ver AS SELECT * FROM mail.attachments WHERE id = ${icono};
      SET session_replication_role = replica; DELETE FROM mail.attachments WHERE id = ${icono};`);
    r = await verificar();
    ok(r.status === 1 && /^FALLA ADJ-ICONO-02 -> 0 filas en mail\.attachments, se esperaban 1; adjunto .+ \(\d+ bytes\): sin fila en mail\.attachments, se esperaba clean\/pending_ocr$/m.test(r.out),
      'una fila de menos en ADJ-ICONO-02: sale con 1 y dice que adjunto falta y su estado esperado', resumen(r));
    await valor(`SET session_replication_role = replica; INSERT INTO mail.attachments SELECT * FROM public.respaldo_ver; DROP TABLE public.respaldo_ver;`);

    const msgMz = MANIFIESTO.escenarios.find((e) => e.id === 'ADJ-MZ-01').message_id;
    await valor(`CREATE TABLE public.respaldo_alerta AS SELECT n.* FROM mail.notifications n JOIN mail.emails e ON e.id = n.email_id
        WHERE e.message_id = '${msgMz}' AND n.rule = 'antivirus';
      DELETE FROM mail.notifications WHERE id IN (SELECT id FROM public.respaldo_alerta);`);
    r = await verificar();
    ok(r.status === 1 && /^FALLA ADJ-MZ-01 -> falta la alerta "Adjunto BLOQUEADO, extensión engañosa: factura\.pdf \(mime_mismatch\)"$/m.test(r.out),
      'sin la alerta de 08 del MZ disfrazado (rule antivirus): sale con 1 y dice que alerta falta', resumen(r));
    await valor('INSERT INTO mail.notifications SELECT * FROM public.respaldo_alerta; DROP TABLE public.respaldo_alerta;');

    const inline = MANIFIESTO.escenarios.find((e) => e.id === 'ADJ-OUTLOOK-INLINE-01');
    await valor(`CREATE TABLE public.respaldo_alerta AS SELECT n.* FROM mail.notifications n JOIN mail.emails e ON e.id = n.email_id
        WHERE e.message_id = '${inline.message_id}' AND n.rule = 'inline_sin_obtener';
      DELETE FROM mail.notifications WHERE id IN (SELECT id FROM public.respaldo_alerta);`);
    r = await verificar();
    ok(r.status === 1 && /^FALLA ADJ-OUTLOOK-INLINE-01 -> falta la alerta \(inline_sin_obtener\)$/m.test(r.out) && !r.todo.includes(inline.asunto),
      'sin la alerta inline_sin_obtener de 02 (#127): sale con 1 y la nombra por su regla, sin el asunto', resumen(r));
    await valor('INSERT INTO mail.notifications SELECT * FROM public.respaldo_alerta; DROP TABLE public.respaldo_alerta;');

    const pdfEsc = MANIFIESTO.escenarios.find((e) => e.id === 'ADJ-PDF-01');
    const otra = await valor(`INSERT INTO mail.notifications (email_id, rule, message)
      SELECT n.email_id, n.rule, n.message FROM mail.notifications n JOIN mail.emails e ON e.id = n.email_id
       WHERE e.message_id = '${pdfEsc.message_id}' AND n.rule NOT IN ('antivirus', 'inline_sin_obtener') LIMIT 1 RETURNING id, rule;`);
    const [otraId, otraRegla] = otra.split('\n').pop().split('|');
    r = await verificar();
    ok(r.status === 1 && new RegExp(`^FALLA ADJ-PDF-01 -> notificaciones de reglas: 2 \\(${otraRegla}\\), se esperaban 1$`, 'm').test(r.out)
      && !r.todo.includes(pdfEsc.asunto) && !pdfEsc.esperado.notificaciones.some((n) => r.todo.includes(n)),
    `una notificacion de mas de la regla ${otraRegla} en ADJ-PDF-01: sale con 1 y da la regla y el numero, sin el asunto ni el texto`, resumen(r));
    await valor(`DELETE FROM mail.notifications WHERE id = ${otraId};`);

    r = await verificar();
    ok(r.status === 0 && r.out === E.base.out, 'deshechos los cambios: la salida vuelve a ser identica y sale con 0', resumen(r));
  },

  async manifiestoSinEstados() {
    log('\n## Escenarios del manifiesto sin estados de adjunto esperados (copia en <tmp>)');
    const copia = JSON.parse(JSON.stringify(MANIFIESTO));
    copia.escenarios.find((e) => e.id === 'ADJ-PDF-01').esperado.adjuntos[0].estado = null;
    delete copia.escenarios.find((e) => e.id === 'ADJ-DOCX-01').esperado.adjuntos;
    const ruta = path.join(TMP, 'manifiesto-sin-estados.json');
    fs.writeFileSync(ruta, JSON.stringify(copia));
    const pdf = await valor(`SELECT ${fila('ADJ-PDF-01')};`);
    await cambiarEstado(pdf, 'error', 'sin_binario');
    let r;
    try { r = await verificar('--manifiesto', ruta); } finally { await restaurarEstado(pdf); }
    const avisos = r.out.split('\n').filter((l) => l.startsWith('AVISO '));
    ok(r.status === 0 && avisos.length === 2 && /^AVISO ADJ-PDF-01: el manifiesto no trae el estado esperado/m.test(r.out) && /^AVISO ADJ-DOCX-01: /m.test(r.out)
      && /\(2 escenario\(s\) omitidos\)/.test(r.out) && /Todo coincide con el manifiesto\.\s*$/.test(r.out),
    'ADJ-PDF-01 (estado null) y ADJ-DOCX-01 (sin lista de adjuntos) se omiten con un aviso (aunque la fila de ADJ-PDF-01 este mal) y el resto se comprueba: sale con 0', resumen(r));
  },

  async opciones() {
    log('\n## Opciones no validas');
    const casos = [[['--hasta', '11'], /--hasta debe ser 08, 09 o 10/], [['--hasta'], /opción no válida: --hasta/], [['--otra', 'x'], /opción no válida: --otra/],
      [['--contenedor', 'x;rm'], /--contenedor no es un nombre de contenedor/], [['--manifiesto', path.join(TMP, 'no-existe.json')], /--manifiesto: no se pudo leer/]];
    for (const [args, patron] of casos) {
      const r = await ejecutar(process.execPath, [VERIFICAR, ...args], { tiempo: 60000 });
      ok(r.status === 1 && patron.test(r.err) && /^Uso: node scripts\/fake-mail\/verificar\.js/m.test(r.err) && !/^(ok|FALLA)/m.test(r.out),
        `${args.join(' ')}: sale con 1, explica el error y el uso, sin consultar la base`, r.err.trim().split('\n')[0]);
    }
  },
};
const E = {};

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
        if (['preparar', 'levantar', 'migrar', 'prepararN8n', 'cargar'].includes(nombre)) break;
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
