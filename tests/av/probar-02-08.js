#!/usr/bin/env node
// Prueba de la orquestación 02 -> 08 (#56, tareas #57 y #58) en un proyecto efímero (mailhub-prueba-orq-<hex>)
// levantado desde el docker-compose.yml real, solo con postgres y n8n y sin puertos publicados. Importa del repo
// 02, 03, 08, 09, 90 y 92, carga con 92 los correos fake de tests/fixtures (cuentas example.test desactivadas) y
// compara las filas de mail.attachments con el manifiesto: forma real de los metadatos de Gmail y Outlook (inline,
// cid, nombre, MIME, bytes, sha256) y estado inicial de 08. Después comprueba que un duplicado no llama a 08, que un
// fallo de 08 no frena 02 ni 03 (y que el modo estricto retiene y bloquea sus reenvíos), que un correo sin adjuntos
// sigue el flujo de siempre y que 90 no cambia. Al terminar elimina contenedores, redes y volúmenes del proyecto.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido y n8n propio con turno. Con --efimero levanta el proyecto efímero (postgres y n8n) como antes.
// Uso (Windows, Docker Desktop): node tests/av/probar-02-08.js [--efimero] [--salida <archivo.txt>]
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
const PROYECTO = `mailhub-prueba-orq-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-orq-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const ID = { w02: 'mhNormalizarGua2', w03: 'mhReglasCorreo03', w08: 'mhAdjGuardar0008', w09: 'mhAntivirusAdj09',
  w90: 'mhPruebaSinCta90', w92: 'mhCargaFake00092', fallo: 'mhCargaFallo0092' };
const BLOQUEO = 'bloqueado: adjuntos sin procesar (modo estricto)';
const MANIFIESTO = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'manifiesto.json'), 'utf8'));
const W92 = fs.readFileSync(path.join(RAIZ, 'workflows', '92-cargar-correos-fake.json'), 'utf8');
// Escenarios que 92 carga (los cifrados y el de 30 MiB no).
const ESCENARIOS = MANIFIESTO.escenarios.filter((e) => W92.includes(e.message_id));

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
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: tiempo, windowsHide: true },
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

async function nExecute(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 900000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-800));
  const runData = datos?.data?.resultData?.runData ?? {};
  const salida = (nodo) => (runData[nodo]?.[0]?.data?.main?.[0] ?? []).map((x) => x.json);
  return { ms: Date.now() - t, error, runData, salida };
}
// Ejecuciones guardadas por workflow y estado (EXECUTIONS_DATA_SAVE_ON_SUCCESS=all en el n8n de la prueba).
async function ejecuciones(id) {
  const r = await filas(`SELECT status, count(*)::int AS n FROM public.execution_entity WHERE "workflowId" = '${id}' GROUP BY status ORDER BY status`);
  return Object.fromEntries(r.map((x) => [x.status, x.n]));
}
async function script(args) {
  const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'modo-estricto.ps1'),
    '-Container', C.pg, ...args], { tiempo: 120000 });
  return { status: r.status, texto: `${r.out}${r.err}`.split(`En ${RAIZ}`)[0].replace(/\s+/g, ' ').trim() };
}

// Estado que deja 08 (antes de 09 y de la extracción): el manifiesto guarda el estado final.
// - blocked y los topes (unscannable por too_large o limits_exceeded) los decide 08; las inline filtradas
//   (tracking_pixel, icon o repeated_logo) quedan pending con su motivo y 09 las deja skipped si salen limpias (#291);
//   skipped por archive o unsupported, la extracción (#60); el resto queda pending para 09.
// - Gmail no conserva el cid: mailparser sustituye cada cid: por un data: URI y 02 empareja por MIME y bytes (spike #22).
function esperado08(esc, a, parte) {
  let status = 'pending';
  let reason = null;
  if (a.estado === 'blocked') [status, reason] = ['blocked', a.motivo];
  else if (a.estado === 'skipped' && ['tracking_pixel', 'icon', 'repeated_logo'].includes(a.motivo)) [status, reason] = ['pending', a.motivo];
  else if (a.estado === 'unscannable' && ['too_large', 'limits_exceeded'].includes(a.motivo)) [status, reason] = ['unscannable', a.motivo];
  return {
    part_index: parte, filename: a.nombre == null ? null : a.nombre.slice(0, 255), declared_mime: a.mime_declarado, size_bytes: a.bytes,
    sha256: a.sha256, is_inline: a.inline, content_id: esc.proveedor === 'gmail' ? null : a.cid, status, status_reason: reason,
  };
}
const conBinarios = (esc) => esc.esperado.adjuntos.filter((a) => a.clave != null);
// Outlook con hasAttachments=false y un cid: sin binario: 92 no pasa por 01 (no pide nada a Graph), así que 02 anuncia
// 0 partes y 1 inline sin obtener, llama a 08 sin partes y el reenvío queda retenido (#127).
const SIN_OBTENER = 'ADJ-OUTLOOK-INLINE-01';

async function correosDe(prefijo = '') {
  const r = await filas(`SELECT e.id, e.message_id, e.has_attachments, p.expected AS partes, p.inline_missing AS faltan,
      (SELECT count(*)::int FROM mail.notifications n WHERE n.email_id = e.id AND n.rule = 'inline_sin_obtener') AS alertas_inline,
      (SELECT count(*)::int FROM mail.attachments a WHERE a.email_id = e.id) AS adjuntos,
      (SELECT coalesce(json_agg(json_build_object('action', x.action, 'payload', x.payload) ORDER BY x.action, x.payload::text), '[]')
         FROM mail.actions x WHERE x.email_id = e.id) AS acciones
    FROM mail.emails e LEFT JOIN mail.attachment_parts p ON p.email_id = e.id
   WHERE e.account LIKE 'fake.%@example.test'`);
  return Object.fromEntries(r.filter((x) => x.message_id.startsWith(prefijo)).map((x) => [x.message_id.slice(prefijo.length), x]));
}
const accionesManifiesto = (esc) => JSON.stringify((esc.esperado.acciones || []).map((x) => ({ action: x.action, payload: x.payload ?? {} }))
  .sort((a, b) => a.action.localeCompare(b.action) || JSON.stringify(a.payload).localeCompare(JSON.stringify(b.payload))));
const accionesBd = (c) => JSON.stringify(c.acciones.map((x) => ({ action: x.action, payload: x.payload ?? {} })));

// 92 con otros message_id, para tener correos nuevos sin borrar los anteriores.
// El correo M365 con hasAttachments=true y solo una imagen inline descargada pasa a la cuenta Outlook personal: así hay
// un Outlook con solo inline que sí puede reenviar (M365 nunca reenvía).
function arnesFallo(idOutlookInline) {
  const w = JSON.parse(W92);
  w.id = ID.fallo;
  w.name = 'zz Prueba 92 con ids nuevos (#56)';
  w.nodes = w.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote');
  w.nodes.push({ id: '92f00000-0092-4000-8000-000000000001', name: 'Ids nuevos', type: 'n8n-nodes-base.code', typeVersion: 2, position: [0, 300],
    parameters: { jsCode: `const personal = ${JSON.stringify(idOutlookInline)};\n`
      + "return $input.all().map((i) => ({ json: { ...i.json, id: 'fallo-' + i.json.id,\n"
      + "  ...(i.json.id === personal ? { _account: 'fake.outlook@example.test', _account_kind: 'personal' } : {}) }, ...(i.binary ? { binary: i.binary } : {}) }));" } });
  w.connections['Correos fake'] = { main: [[{ node: 'Ids nuevos', type: 'main', index: 0 }]] };
  w.connections['Ids nuevos'] = { main: [[{ node: 'Normalizar y guardar', type: 'main', index: 0 }]] };
  return w;
}
// 08 falla al registrar: un trigger de la prueba rechaza cualquier fila nueva en mail.attachments. Revocar
// register_attachments no sirve, porque 02 la usa para anunciar las partes; reimportar y publicar un 08 roto con el
// mismo id tampoco, porque n8n sigue ejecutando la versión publicada antes.
const ROMPER_08 = `CREATE FUNCTION public.prueba_08_falla() RETURNS trigger LANGUAGE plpgsql AS
  $f$ BEGIN RAISE EXCEPTION '08 roto a proposito (prueba #56)'; END $f$;
  CREATE TRIGGER prueba_08_falla BEFORE INSERT ON mail.attachments FOR EACH ROW EXECUTE FUNCTION public.prueba_08_falla();`;
const ARREGLAR_08 = 'DROP TRIGGER prueba_08_falla ON mail.attachments; DROP FUNCTION public.prueba_08_falla();';

const E = {};
const pasos = {
  async preparar() {
    log(`# Prueba de la orquestacion 02 -> 08 (#56): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    if (COMPARTIDO) return;
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, 'EXECUTIONS_DATA_SAVE_ON_SUCCESS=all', ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const config = await compose(['config', '--format', 'json']);
    const publicados = Object.entries(JSON.parse(config.out).services).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(config.status === 0 && publicados.length === 0, 'proyecto sin puertos publicados', publicados.join(', '));
  },

  async estructura() {
    log('\n## 01 y 02 en el repo (#57 y #58)');
    const w01 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '01-ingesta-correo.json'), 'utf8'));
    const triggers = w01.nodes.filter((n) => /(gmail|microsoftOutlook)Trigger$/.test(n.type));
    ok(triggers.length === 3 && triggers.every((n) => n.parameters.options?.downloadAttachments === true
      && (n.type.endsWith('gmailTrigger') ? n.parameters.options.dataPropertyAttachmentsPrefixName : n.parameters.options.attachmentsPrefix) === 'attachment_'),
    '01: los 3 triggers descargan adjuntos con prefijo attachment_', triggers.map((n) => `${n.name}: ${JSON.stringify(n.parameters.options)}`).join('; '));
    const marcados = triggers.map((t) => w01.nodes.find((n) => n.name === w01.connections[t.name].main[0][0].node))
      .filter((n) => n.parameters.assignments.assignments.some((a) => a.name === '_attachments_downloaded' && a.value === true && a.type === 'boolean'));
    ok(marcados.length === 3, '01: el nodo Cuenta de cada trigger marca _attachments_downloaded = true', marcados.map((n) => n.name).join(', '));
    const w02 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '02-normalizar-y-guardar.json'), 'utf8'));
    const g = w02.nodes.find((n) => n.name === 'Guardar adjuntos');
    ok(g && g.parameters.workflowId.value === ID.w08 && g.parameters.mode === 'each' && g.parameters.options.waitForSubWorkflow === true
      && g.onError === 'continueRegularOutput' && g.alwaysOutputData === true,
    '02: Guardar adjuntos llama a 08 por correo, espera y sigue si falla (onError continueRegularOutput)', JSON.stringify(g && { ...g.parameters, onError: g.onError }));
    const sig = (n, i = 0) => (w02.connections[n]?.main?.[i] ?? []).map((x) => x.node).join(',');
    ok(sig('Solo nuevos') === 'Con adjuntos' && sig('Con adjuntos', 0) === 'Anunciar partes' && sig('Anunciar partes') === 'Preparar adjuntos'
      && sig('Con adjuntos', 1) === 'Aplicar reglas'
      && sig('Preparar adjuntos') === 'Guardar adjuntos' && sig('Guardar adjuntos') === 'Seguir con reglas' && sig('Seguir con reglas') === 'Aplicar reglas',
    '02: Solo nuevos -> Con adjuntos -> (si) Anunciar partes -> Preparar -> Guardar adjuntos (08) -> Seguir con reglas -> 03; (no) -> 03 directamente');
    const an = w02.nodes.find((n) => n.name === 'Anunciar partes');
    ok(an && an.credentials?.postgres?.id === 'mailhubPgApp0001' && /mail\.register_attachments\(\$1::jsonb\)/.test(an.parameters.query)
      && /parts: Math\.min\(\(\$\('Normalizar'\)\.item\.json\.attachments_meta \|\| \[\]\)\.length, 100\), inline_missing: Math\.min\(\$\('Normalizar'\)\.item\.json\.inline_sin_obtener \|\| 0, 100\), attachments: \[\]/.test(an.parameters.options.queryReplacement)
      && !an.onError,
    '02: Anunciar partes registra con mail_app las partes de attachments_meta (inline incluidos) y las inline de Outlook sin obtener (#127) antes de 08; si falla, 02 para antes de 03');
  },

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios en mailhub-pruebas');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-02-08', n8nEnv: { EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all' }, agente: 'probar-02-08',
        log: (x) => log(`   ${x}`) });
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
    await valor(REENVIOS.ACTIVAR);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app y workflows del repo');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', '/home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-orq.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-orq.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-orq.json']);
    const errores = [];
    for (const archivo of ['02-normalizar-y-guardar.json', '03-reglas.json', '08-guardar-adjuntos.json', '09-antivirus-adjuntos.json',
      '90-prueba-sin-cuentas.json', '92-cargar-correos-fake.json']) {
      r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
      if (r.status !== 0) errores.push(`${archivo}: ${r.err}`);
    }
    for (const id of [ID.w02, ID.w03, ID.w08]) {
      r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${id}`]);
      if (r.status !== 0) errores.push(`${id}: ${r.err}`);
    }
    if (!errores.length) await esperarPublicacion((q) => valor(q), [ID.w02, ID.w03, ID.w08]).catch((e) => errores.push(e.message));
    ok(errores.length === 0, '02, 03, 08, 09, 90 y 92 importados del repo; 02, 03 y 08 publicados', errores.join('\n'));

    log('\n## scripts/modo-estricto.ps1 con los workflows reales del repo');
    r = await script(['-Activar']);
    ok(r.status !== 0 && /Falta: mhAntivirusAdj09 no esta publicado en n8n\./.test(r.texto) && !/01 no|02 no/.test(r.texto),
      '01 y 02 del repo ya cumplen (descarga, marca y llamada a 08): solo falta publicar 09', r.texto);
    await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${ID.w09}`]);
    const publicacion = await esperarPublicacion((q) => valor(q), [ID.w09]).then(() => '', (e) => e.message);
    ok(!publicacion, `${ID.w09} publicado para el nodo Execute Workflow (#656)`, publicacion);
    r = await script(['-Activar']);
    ok(r.status === 0 && /reenvio: on/.test(r.texto), 'con 09 publicado, -Activar lo activa', r.texto);
  },

  async cargar() {
    log('\n## 92: correos fake (con adjuntos y sin ellos) por 02 -> 08 -> 03');
    const r = await nExecute(ID.w92);
    const comprobar = r.salida('Comprobar')[0] ?? {};
    ok(!r.error && Number(comprobar.acciones_done) === 0 && Number(comprobar.forward_m365) === 0 && Number(comprobar.cuentas_fake_activas) === 0,
      `92 termina sin error en ${(r.ms / 1000).toFixed(1)} s (acciones_done 0, forward_m365 0, cuentas_fake_activas 0)`, r.error || JSON.stringify(comprobar));
    const correos = await correosDe();
    const faltan = ESCENARIOS.filter((e) => !correos[e.message_id]).map((e) => e.id);
    ok(faltan.length === 0, `${ESCENARIOS.length} escenarios del manifiesto guardados (${Object.keys(correos).length} correos)`, faltan.join(', '));

    const con = ESCENARIOS.filter((e) => conBinarios(e).length);
    const ej = await ejecuciones(ID.w08);
    E.ej08 = ej;
    ok(ej.success === con.length + 1 && !ej.error,
      `08 se llama una vez por correo nuevo con binarios (${con.length}) y por ${SIN_OBTENER} (sin partes, #127), y ninguna por los demas`, JSON.stringify(ej));

    const difs = [];
    const forma = [];
    const vistos = { correos: new Map(), remitente: new Map() };
    for (const esc of ESCENARIOS) {
      const c = correos[esc.message_id];
      if (!c) continue;
      if (c.has_attachments !== esc.esperado.has_attachments) difs.push(`${esc.id}: has_attachments ${c.has_attachments}, esperado ${esc.esperado.has_attachments}`);
      const esperadas = conBinarios(esc).map((a, i) => esperado08(esc, a, i));
      // El manifiesto sigue la regla del plan (sección 5.1): imagen inline ya vista en >= 2 correos, o en otro del
      // mismo remitente, es repeated_logo.
      for (const a of conBinarios(esc).filter((x) => x.inline && /^image\//.test(x.mime_real) && !['tracking_pixel', 'icon'].includes(x.motivo))) {
        const repetida = (vistos.correos.get(a.sha256) ?? 0) >= 2 || (vistos.remitente.get(`${esc.remitente} ${a.sha256}`) ?? 0) >= 1;
        if (repetida !== (a.motivo === 'repeated_logo')) difs.push(`${esc.id}: ${a.nombre} en el manifiesto ${a.estado}/${a.motivo}, la regla del logo dice ${repetida ? '' : 'no '}repeated_logo`);
      }
      for (const sha of new Set(conBinarios(esc).map((a) => a.sha256))) {
        vistos.correos.set(sha, (vistos.correos.get(sha) ?? 0) + 1);
        vistos.remitente.set(`${esc.remitente} ${sha}`, (vistos.remitente.get(`${esc.remitente} ${sha}`) ?? 0) + 1);
      }
      const reales = await filas(`SELECT part_index, filename, declared_mime, size_bytes, sha256, is_inline, content_id, status, status_reason
        FROM mail.attachments WHERE email_id = ${c.id} ORDER BY part_index`);
      if (JSON.stringify(reales) !== JSON.stringify(esperadas)) {
        difs.push(`${esc.id}:\n  real     ${JSON.stringify(reales)}\n  esperado ${JSON.stringify(esperadas)}`);
      }
      if (esc.id === SIN_OBTENER) {
        if (c.partes !== 0 || c.faltan !== 1 || c.alertas_inline !== 1) difs.push(`${esc.id}: partes ${c.partes}, faltan ${c.faltan}, alertas ${c.alertas_inline}; esperadas 0, 1 y 1`);
      } else if ((c.partes ?? 0) !== esperadas.length || (esperadas.length === 0 && c.partes !== null) || (c.faltan ?? 0) !== 0) {
        difs.push(`${esc.id}: partes ${c.partes}, faltan ${c.faltan}, esperadas ${esperadas.length} y 0`);
      }
      if (accionesBd(c) !== accionesManifiesto(esc)) difs.push(`${esc.id}: acciones ${accionesBd(c)}, esperadas ${accionesManifiesto(esc)}`);
      for (const a of reales.filter((x) => x.is_inline)) forma.push(`${esc.id} (${esc.proveedor}) ${a.filename}: inline, cid ${a.content_id ?? 'null'}, ${a.status}${a.status_reason ? `/${a.status_reason}` : ''}`);
    }
    ok(difs.length === 0, 'filas de mail.attachments como el manifiesto (nombre, MIME declarado, bytes, sha256, inline, cid y estado de 08), partes anunciadas y acciones de 03', difs.join('\n'));
    log('      Inline segun el proveedor (forma real):');
    for (const f of forma) log(`        ${f}`);
    const sinBin = ESCENARIOS.filter((e) => e.esperado.adjuntos.some((a) => a.clave == null)).map((e) => `${e.id}: ${correos[e.message_id]?.adjuntos} filas`);
    ok(sinBin.length === 1 && sinBin[0] === `${SIN_OBTENER}: 0 filas`,
      'Outlook con hasAttachments=false y una imagen inline sin binario: sin filas, 1 inline sin obtener y una alerta inline_sin_obtener (#127)', sinBin.join(', '));
    const archivos = await docker(['exec', C.n8n, 'sh', '-c', "ls /home/node/.n8n-files | grep -c -E '^[0-9a-f]{64}$'"]);
    const enDisco = Number(await valor(`SELECT count(DISTINCT storage_path) FROM mail.attachments WHERE storage_path IS NOT NULL;`));
    ok(Number(archivos.out.trim()) === enDisco && enDisco > 0, `binarios guardados en ~/.n8n-files con su sha256 como nombre (${enDisco})`, archivos.out + archivos.err);
  },

  async duplicados() {
    log('\n## 92 otra vez: todos duplicados');
    const antes = await valor(`SELECT count(*) || '/' || (SELECT count(*) FROM mail.attachments) || '/' || (SELECT count(*) FROM mail.actions) FROM mail.emails;`);
    const r = await nExecute(ID.w92);
    const ej = await ejecuciones(ID.w08);
    const despues = await valor(`SELECT count(*) || '/' || (SELECT count(*) FROM mail.attachments) || '/' || (SELECT count(*) FROM mail.actions) FROM mail.emails;`);
    ok(!r.error && JSON.stringify(ej) === JSON.stringify(E.ej08) && antes === despues,
      `un duplicado no llama a 08 ni a 03: ejecuciones de 08 ${JSON.stringify(ej)}, correos/adjuntos/acciones ${despues}`, r.error || antes);
  },

  async fallo08() {
    log('\n## 08 falla al registrar (trigger de la prueba que rechaza filas en mail.attachments): 02 y 03 siguen');
    const escOutlook = ESCENARIOS.find((e) => e.id === 'ADJ-OUTLOOK-INCOH-01');
    const archivo = path.join(TMP, 'arnes-fallo.json');
    fs.writeFileSync(archivo, JSON.stringify(arnesFallo(escOutlook.message_id)));
    await docker(['cp', archivo, `${C.n8n}:/tmp/arnes-fallo.json`]);
    const imp = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/arnes-fallo.json']);
    if (imp.status !== 0) throw new Error(`import de arnes-fallo: ${imp.err}`);
    await valor(ROMPER_08);
    let r;
    try { r = await nExecute(ID.fallo); } finally { await valor(ARREGLAR_08); }
    ok(await valor("SELECT count(*) FROM pg_trigger WHERE tgname = 'prueba_08_falla';") === '0', 'trigger de la prueba retirado tras la ejecucion');
    const correos = await correosDe('fallo-');
    const con = ESCENARIOS.filter((e) => conBinarios(e).length);
    const ej = await ejecuciones(ID.w08);
    ok(!r.error && Object.keys(correos).length === ESCENARIOS.length, `02 termina sin error y guarda los ${ESCENARIOS.length} correos nuevos`, r.error || Object.keys(correos).length);
    ok((ej.error ?? 0) - (E.ej08.error ?? 0) === con.length && ej.success === E.ej08.success + 1,
      `08 se llama por cada correo con binarios (${con.length}) y falla en todos; la llamada sin partes de ${SIN_OBTENER} no falla`, JSON.stringify(ej));
    const difs = [];
    for (const esc of ESCENARIOS) {
      const c = correos[esc.message_id];
      if (!c) continue;
      const partes = esc.id === SIN_OBTENER ? 0 : conBinarios(esc).length || null;
      if (c.adjuntos !== 0 || c.partes !== partes) difs.push(`${esc.id}: ${c.adjuntos} filas, partes ${c.partes}, esperadas ${partes}`);
      if (accionesBd(c) !== accionesManifiesto(esc)) difs.push(`${esc.id}: acciones ${accionesBd(c)}, esperadas ${accionesManifiesto(esc)}`);
    }
    ok(difs.length === 0, 'sin filas de adjuntos, con las partes que anuncio 02 antes de llamar a 08 (inline incluidos) y las mismas acciones de 03',
      difs.join('\n'));

    log('\n## Reenvios de esos correos (como los encola 03), con el modo estricto activo');
    const cuenta = 'fake.gmail@example.test';
    const pdf = correos[ESCENARIOS.find((e) => e.id === 'ADJ-PDF-01').message_id];
    const txt = correos[ESCENARIOS.find((e) => e.id === 'TXT-01').message_id];
    const inline = correos[ESCENARIOS.find((e) => e.id === 'ADJ-SOLO-INLINE-01').message_id];
    const outlookInline = correos[escOutlook.message_id];
    const sinDescarga = correos[ESCENARIOS.find((e) => e.id === SIN_OBTENER).message_id];
    const cuentaOutlook = 'fake.outlook@example.test';
    await valor(`UPDATE mail.accounts SET enabled = true WHERE address IN ('${cuenta}', '${cuentaOutlook}');`);
    const forward = async (emailId, minutos = 0, proveedor = 'gmail', de = cuenta) => Number(await valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, created_at)
      VALUES ('${proveedor}', '${de}', ${emailId}, 'forward', '{"to": "destino@example.test"}', 'manual', now() - interval '${minutos} minutes') RETURNING id;`));
    const outlook = (await filas(`SELECT provider, account, has_attachments FROM mail.emails WHERE id = ${outlookInline.id}`))[0];
    ok(outlook.provider === 'outlook' && outlook.account === cuentaOutlook && outlook.has_attachments === false && outlookInline.partes === 1,
      'Outlook personal con solo una imagen inline descargada: has_attachments false y 1 parte anunciada por 02', JSON.stringify({ ...outlook, partes: outlookInline.partes }));
    const reclamar = async () => {
      const ids = (await filas('SELECT id FROM mail.claim_actions(100)', 'mail_app')).map((x) => Number(x.id));
      if (ids.length) await valor(`UPDATE mail.actions SET status = 'pending', attempts = 0 WHERE id IN (${ids.join(',')});`);
      return ids;
    };
    const fPdf = await forward(pdf.id);
    const fTxt = await forward(txt.id);
    const fInline = await forward(inline.id);
    const fOutlook = await forward(outlookInline.id, 0, 'outlook', cuentaOutlook);
    const fSinDescarga = await forward(sinDescarga.id, 0, 'outlook', cuentaOutlook);
    let ids = await reclamar();
    ok(!ids.includes(fPdf) && ids.includes(fTxt), 'activo: el reenvio del correo con PDF (08 fallo) queda retenido; el del correo sin adjuntos sale', JSON.stringify(ids));
    ok(!ids.includes(fInline) && !ids.includes(fOutlook),
      'activo: tambien quedan retenidos los correos con solo imagenes inline (Gmail y Outlook, has_attachments false) cuyo 08 fallo sin registrar filas',
      JSON.stringify(ids));
    ok(!ids.includes(fSinDescarga) && sinDescarga.faltan === 1 && sinDescarga.adjuntos === 0 && sinDescarga.alertas_inline === 1,
      'activo: Outlook con hasAttachments=false y la imagen inline sin binario (#127): falta 1 inline, hay una alerta y el reenvio queda retenido',
      JSON.stringify({ partes: sinDescarga.partes, faltan: sinDescarga.faltan, adjuntos: sinDescarga.adjuntos, alertas: sinDescarga.alertas_inline }));
    const retenidos = [[fPdf, pdf], [fInline, inline], [fOutlook, outlookInline]];
    await valor(`UPDATE mail.actions SET created_at = now() - interval '61 minutes' WHERE id IN (${retenidos.map(([f]) => f).join(',')});`);
    ids = await reclamar();
    for (const [f, c] of retenidos) {
      const estado = (await filas(`SELECT status, attempts, last_error FROM mail.actions WHERE id = ${f}`))[0];
      const alertas = await filas(`SELECT message FROM mail.notifications WHERE rule = 'adjuntos_sin_procesar' AND email_id = ${c.id}`);
      ok(!ids.includes(f) && estado.status === 'error' && estado.attempts === 99 && estado.last_error === BLOQUEO && alertas.length === 1,
        `activo: pasado el tiempo maximo, el reenvio del correo ${c.message_id.replace('fallo-', '')} queda bloqueado (error, attempts 99) con una alerta adjuntos_sin_procesar`,
        `${JSON.stringify(estado)} ${alertas.map((a) => a.message).join(' ')}`);
    }

    log('\n## Lo mismo con el modo apagado (comportamiento de la 004)');
    const off = await script(['-Desactivar']);
    const fPdf2 = await forward(pdf.id, 120);
    ids = await reclamar();
    ok(off.status === 0 && /reenvio: off/.test(off.texto) && ids.includes(fPdf2)
      && (await filas(`SELECT 1 FROM mail.notifications WHERE rule = 'adjuntos_sin_procesar' AND email_id = ${pdf.id}`)).length === 1,
    'apagado: el mismo reenvio sin filas sale aunque tenga 2 h (el fail-open que cierra el modo estricto) y no hay alerta nueva', off.texto);
    const sd = await filas(`SELECT status, attempts FROM mail.actions WHERE id = ${fSinDescarga}`);
    const alertasSd = await filas(`SELECT rule FROM mail.notifications WHERE email_id = ${sinDescarga.id} AND rule IN ('inline_sin_obtener', 'adjuntos_sin_procesar')`);
    ok(!ids.includes(fSinDescarga) && sd[0]?.status === 'pending' && alertasSd.length === 1,
      `apagado: el reenvio de ${SIN_OBTENER} sigue retenido, sin bloqueo por tiempo ni segunda alerta`, JSON.stringify({ sd, alertasSd }));
    await valor(`DELETE FROM mail.actions WHERE id IN (${[fPdf, fTxt, fInline, fOutlook, fSinDescarga, fPdf2].join(',')});
      UPDATE mail.accounts SET enabled = false WHERE address IN ('${cuenta}', '${cuentaOutlook}');`);
  },

  async regresion90() {
    log('\n## 90: prueba sin cuentas (correos sin adjuntos)');
    const antes = await ejecuciones(ID.w08);
    const r = await nExecute(ID.w90);
    const demo = Number(await valor(`SELECT count(*) FROM mail.emails WHERE account NOT LIKE 'fake.%@example.test';`));
    const ej = await ejecuciones(ID.w08);
    const sinAdj = Number(await valor(`SELECT count(*) FROM mail.attachments a JOIN mail.emails e ON e.id = a.email_id WHERE e.account NOT LIKE 'fake.%@example.test';`));
    ok(!r.error && demo > 0 && JSON.stringify(ej) === JSON.stringify(antes) && sinAdj === 0,
      `90 sin errores: ${demo} correos de ejemplo guardados, sin llamadas a 08 ni filas de adjuntos`, r.error || JSON.stringify(ej));
    const err02 = await ejecuciones(ID.w02);
    ok(!err02.error, `ninguna ejecucion de 02 fallida en toda la prueba (${JSON.stringify(err02)})`);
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
