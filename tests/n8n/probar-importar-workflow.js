#!/usr/bin/env node
// Prueba de scripts/importar-workflow.ps1 y scripts/publicar-workflows.ps1 (#367) en un proyecto efímero
// (mailhub-prueba-imp-<hex>) levantado desde el docker-compose.yml real con perfiles av y tika y sin puertos publicados:
// Postgres con las migraciones, n8n con las credenciales del bootstrap (valores fake) y todos los workflows del repo.
// Comprueba que n8n import:workflow despublica y que el script vuelve a publicar con las reglas del bootstrap
// (10 solo con Tika, 13 solo con clamav-rest, modo estricto con 01, 02, 08 o 09), y al final ejecuta 90 Prueba sin
// cuentas como regresión. Al terminar elimina contenedores,
// redes y volúmenes del proyecto. No toca el stack.
// Uso (Windows, Docker Desktop): node tests/n8n/probar-importar-workflow.js [--semilla <volumen de firmas>] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const PROYECTO = `mailhub-prueba-imp-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-imp-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1`, rest: `${PROYECTO}-clamav-rest-1`, tika: `${PROYECTO}-tika-1` };
const ID = { w01: 'mhIngestaCorreo1', w02: 'mhNormalizarGua2', w03: 'mhReglasCorreo03', w04: 'mhEjecutorAcc004', w05: 'mhServidorMcp005',
  w06: 'mhResumenOllama6', w07: 'mhAsistGemini007', w08: 'mhAdjGuardar0008', w09: 'mhAntivirusAdj09', w10: 'mhExtraerConte10',
  w12: 'mhEmbeddings0012', w13: 'mhOrquestaLote13', w14: 'mhRetencionAdj14', w90: 'mhPruebaSinCta90', w91: 'mhPruebaAdjunt91', w92: 'mhCargaFake00092' };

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
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: tiempo, windowsHide: true },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, opciones) => ejecutar('docker', args, opciones);
const compose = (args, opciones) => docker(['compose', '--project-directory', RAIZ, '-f', COMPOSE, '-f', OVERRIDE,
  '--env-file', ENV, '-p', PROYECTO, '--profile', 'av', '--profile', 'tika', ...args], opciones);

async function valor(texto) {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', 'prueba'], { entrada: texto });
  if (r.status !== 0) throw new Error(`SQL: ${r.err}\n${texto}`);
  return r.out.trim();
}
// Publicado = activo con versión activa (como modo-estricto.ps1 y probar-13).
async function publicados() {
  const out = await valor(`SELECT string_agg(id, ',' ORDER BY id) FROM public.workflow_entity
    WHERE active AND "activeVersionId" IS NOT NULL AND NOT "isArchived";`);
  return out ? out.split(',') : [];
}
const publicado = async (id) => (await publicados()).includes(id);
const huella = (id) => valor(`SELECT name || ' | ' || md5(nodes::text) || ' | ' || md5(connections::text) || ' | ' || (active AND "activeVersionId" IS NOT NULL)
  FROM public.workflow_entity WHERE id = '${id}';`);
const estricto = () => valor("SELECT coalesce((SELECT value FROM mail.settings WHERE key = 'attachments_pipeline'), 'off');");
const arranque = async () => (await docker(['inspect', '-f', '{{.State.StartedAt}}', C.n8n])).out.trim();
async function sano(contenedor, intentos = 90) {
  let s = '';
  for (let i = 0; i < intentos && s !== 'healthy'; i++) {
    s = (await docker(['inspect', '-f', '{{.State.Health.Status}}', contenedor])).out.trim();
    if (s !== 'healthy') await new Promise((res) => setTimeout(res, 2000));
  }
  return s;
}
async function ps(script, args) {
  const t = Date.now();
  const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', script), ...args,
    '-Container', C.n8n, '-PostgresContainer', C.pg, '-EsperaSeg', '15'], { tiempo: 600000 });
  return { status: r.status, texto: `${r.out}${r.err}`.replace(/\s+/g, ' ').trim(), s: segundos(t) };
}
const importar = (archivo, ...extra) => ps('importar-workflow.ps1', [archivo, ...extra]);
// Solo el texto del throw: el resto del registro de error de PowerShell sale en la página de códigos de la consola.
const mensaje = (texto) => texto.split(' En ')[0];
// Importa con n8n import:workflow a secas, como los procedimientos manuales antiguos.
async function importarCli(archivo, cambiar) {
  const wf = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8'));
  if (cambiar) cambiar(wf);
  const copia = path.join(TMP, archivo);
  fs.writeFileSync(copia, JSON.stringify(wf));
  await docker(['cp', copia, `${C.n8n}:/tmp/cli.json`]);
  const r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/cli.json']);
  if (r.status !== 0) throw new Error(`import:workflow de ${archivo}: ${r.err}`);
}
const nombreRepo = (archivo) => JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8')).name;

const pasos = {
  async estructura() {
    log(`# Prueba de importar-workflow.ps1 y publicar-workflows.ps1 (#367): proyecto ${PROYECTO}`);
    log('\n## Reglas de publicacion en un solo sitio (criterio 6)');
    const leer = (n) => fs.readFileSync(path.join(RAIZ, 'scripts', n), 'utf8');
    const [boot, reglas, imp] = [leer('bootstrap.ps1'), leer('publicar-workflows.ps1'), leer('importar-workflow.ps1')];
    ok(/^\$autoPublishIds = 'mhNormalizarGua2', 'mhReglasCorreo03', 'mhServidorMcp005', 'mhAdjGuardar0008', 'mhAntivirusAdj09', 'mhRetencionAdj14', 'mhEmbeddings0012'$/m.test(reglas)
      && /'publicar-extraccion\.ps1'/.test(reglas) && /'publicar-orquestador\.ps1'/.test(reglas) && /'modo-estricto\.ps1'\) -Activar -SiProcede/.test(reglas),
    'publicar-workflows.ps1 tiene la lista de publicacion automatica y llama a modo-estricto, publicar-extraccion y publicar-orquestador');
    const fuera = (t) => ['$autoPublishIds', 'publish:workflow', "'publicar-extraccion.ps1'", "'publicar-orquestador.ps1'", "'modo-estricto.ps1'", 'mhAdjGuardar0008', 'mhRetencionAdj14']
      .filter((x) => t.includes(x));
    ok(/& \(Join-Path \$PSScriptRoot 'publicar-workflows\.ps1'\)/.test(boot) && fuera(boot).length === 0
      && boot.indexOf('publicar-workflows.ps1') < boot.lastIndexOf('compose restart n8n'),
    'bootstrap.ps1 solo llama a publicar-workflows.ps1 (antes de reiniciar n8n), sin listas ni publicaciones propias', fuera(boot).join(', '));
    ok(/& \(Join-Path \$PSScriptRoot 'publicar-workflows\.ps1'\) @pub/.test(imp) && fuera(imp).length === 0,
      'importar-workflow.ps1 publica con publicar-workflows.ps1, sin reglas propias', fuera(imp).join(', '));
  },

  async documentacion() {
    log('\n## Documentacion (criterio 7)');
    const readme = fs.readFileSync(path.join(RAIZ, 'README.md'), 'utf8');
    const gemini = fs.readFileSync(path.join(RAIZ, 'docs', 'gemini.md'), 'utf8');
    const fila = readme.split('\n').find((l) => l.startsWith('| Reimportar workflows |')) || '';
    ok(/importar-workflow\.ps1/.test(fila) && /import:workflow` a secas despublica/.test(fila),
      'README (Operacion): reimportar un workflow con importar-workflow.ps1, advirtiendo que n8n import:workflow a secas despublica', fila);
    ok(/importar-workflow\.ps1 workflows\\07-asistente-gemini\.json/.test(gemini) && /despublica/.test(gemini),
      'docs/gemini.md: reimportar 07 con el script y la advertencia');
  },

  async preparar() {
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const config = await compose(['config', '--format', 'json']);
    const servicios = JSON.parse(config.out).services;
    const conPuertos = Object.entries(servicios).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(config.status === 0 && conPuertos.length === 0, 'proyecto sin puertos publicados', conPuertos.join(', '));
    if (SEMILLA) {
      const vol = `${PROYECTO}_clam_db`;
      await docker(['volume', 'create', '--label', `com.docker.compose.project=${PROYECTO}`, '--label', 'com.docker.compose.volume=clam_db', vol]);
      const r = await docker(['run', '--rm', '-v', `${SEMILLA}:/de:ro`, '-v', `${vol}:/a`, '--entrypoint', 'cp', servicios.clamd.image, '-a', '/de/.', '/a/']);
      ok(r.status === 0, `firmas copiadas de ${SEMILLA} (sin descarga)`, r.err);
    }
  },

  async levantar() {
    log('\n## Arranque (postgres, n8n, freshclam, clamd, clamav-rest, tika)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '1200'], { tiempo: 1300000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 005-modo-estricto-reenvios/.test(r.out), 'migraciones aplicadas con migrate.ps1 -Container', r.status ? r.out + r.err : '');
  },

  async comoBootstrap() {
    log('\n## Como bootstrap.ps1: credenciales (fake), import:workflow --separate de workflows/ y publicar-workflows.ps1 sin -Ids');
    const creds = path.join(TMP, 'creds.json');
    const pg = (id, name, user, password) => ({ id, name, type: 'postgres', data: { host: 'postgres', port: 5432, database: 'prueba', user, password, ssl: 'disable' } });
    fs.writeFileSync(creds, JSON.stringify([
      pg('mailhubPgApp0001', 'Postgres mailhub (escritura)', 'mail_app', 'prueba-no-secreta-app'),
      pg('mailhubPgRead001', 'Postgres mailhub (solo lectura)', 'mail_reader', 'prueba-no-secreta-reader'),
      { id: 'mailhubMcpBearer', name: 'MCP mailhub (Bearer)', type: 'httpBearerAuth', data: { token: 'prueba-no-secreta-mcp' } },
      { id: 'mailhubOllama001', name: 'Ollama local', type: 'ollamaApi', data: { baseUrl: 'http://ollama:11434' } },
    ]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-imp.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-imp.json']);
    await docker(['exec', '-u', 'root', C.n8n, 'rm', '-f', '/tmp/creds-imp.json']);
    ok(r.status === 0, 'credenciales del bootstrap importadas (valores fake)', r.err);
    r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--separate', '--input=/import/workflows']);
    ok(r.status === 0 && (await publicados()).length === 0, 'todos los workflows del repo importados y ninguno publicado', r.err);
    const p = await ps('publicar-workflows.ps1', []);
    const pub = await publicados();
    const esperados = [ID.w02, ID.w03, ID.w05, ID.w08, ID.w09, ID.w10, ID.w12, ID.w13, ID.w14].sort();
    ok(p.status === 0 && JSON.stringify(pub) === JSON.stringify(esperados),
      'publicar-workflows.ps1 sin -Ids: 02, 03, 05, 08, 09, 12, 14, 10 (tika responde) y 13 (clamav-rest responde); 01, 04, 06, 07 y 90-92 no', `${pub.join(', ')} | ${p.texto}`);
    ok(await estricto() === 'on' && /Modo estricto de reenvio: on/.test(p.texto) && !/SIN PUBLICAR/.test(p.texto),
      'modo estricto activado (pipeline completo) y sin avisos de workflows sin publicar', p.texto);
  },

  async criterio1() {
    log('\n## Criterio 1: 08 publicado, cambiado en la UI y reimportado con el script');
    await importarCli('08-guardar-adjuntos.json', (wf) => { wf.name = 'zz 08 cambiado en la UI'; });
    ok(!(await publicado(ID.w08)) && (await huella(ID.w08)).startsWith('zz 08 cambiado en la UI'),
      'n8n import:workflow a secas lo DESPUBLICA (el problema de #367)', await huella(ID.w08));
    const r = await importar('workflows\\08-guardar-adjuntos.json', '-SinReiniciar');
    const h = await huella(ID.w08);
    ok(r.status === 0 && h.startsWith(`${nombreRepo('08-guardar-adjuntos.json')} | `) && await publicado(ID.w08),
      'el script importa la version del repo y 08 queda publicado al terminar', `${h} | ${r.texto}`);
    ok(/importado desde workflows\\08-guardar-adjuntos\.json/.test(r.texto) && /mhAdjGuardar0008 publicado/.test(r.texto)
      && /Modo estricto de reenvio: on/.test(r.texto) && /sin reiniciar \(-SinReiniciar\)/.test(r.texto),
    'dice que lo importa, lo publica, revisa el modo estricto y avisa de que no reinicia', r.texto);
    E.huella08 = h;
  },

  async criterio5() {
    log('\n## Criterio 5: idempotente y archivo inexistente');
    const r = await importar('workflows\\08-guardar-adjuntos.json', '-SinReiniciar');
    ok(r.status === 0 && await huella(ID.w08) === E.huella08 && await estricto() === 'on',
      'reimportar 08 otra vez: sale con 0 y el resultado es el mismo (nombre, nodos, conexiones y publicado)', `${await huella(ID.w08)} | ${r.texto}`);
    const antes = [await arranque(), await valor('SELECT max("updatedAt")::text FROM public.workflow_entity;'), JSON.stringify(await publicados())];
    const r2 = await importar('workflows\\no-existe.json');
    const despues = [await arranque(), await valor('SELECT max("updatedAt")::text FROM public.workflow_entity;'), JSON.stringify(await publicados())];
    ok(r2.status !== 0 && /No existe el archivo workflows\\no-existe\.json\. No se ha tocado n8n\./.test(r2.texto)
      && JSON.stringify(antes) === JSON.stringify(despues),
    'archivo inexistente: sale con error y no toca n8n (ni workflows, ni publicados, ni reinicio)', mensaje(r2.texto));
    const malo = path.join(TMP, 'no-es-workflow.json');
    fs.writeFileSync(malo, JSON.stringify({ nombre: 'no es un workflow (example.test)' }));
    const r3 = await importar(malo);
    ok(r3.status !== 0 && /no es un workflow de n8n con id de 16 caracteres\. No se ha tocado n8n\./.test(r3.texto)
      && await valor('SELECT max("updatedAt")::text FROM public.workflow_entity;') === antes[1],
    'JSON que no es un workflow: sale con error y no toca n8n', mensaje(r3.texto));
  },

  async criterio2() {
    log('\n## Criterio 2: 10 con y sin Tika, 13 con y sin clamav-rest');
    let parar = await docker(['stop', '-t', '5', C.tika]);
    let r = await importar('workflows\\10-extraer-contenido.json', '-SinReiniciar');
    ok(parar.status === 0 && r.status === 0 && !(await publicado(ID.w10)) && /queda SIN PUBLICAR: tika no responde/.test(r.texto)
      && /--profile tika up -d/.test(r.texto), 'perfil tika parado: 10 queda sin publicar y avisa como publicar-extraccion.ps1', r.texto);
    let arranca = await docker(['start', C.tika]);
    ok(arranca.status === 0 && await sano(C.tika) === 'healthy', 'tika arrancado y healthy');
    r = await importar('workflows\\10-extraer-contenido.json', '-SinReiniciar');
    ok(r.status === 0 && await publicado(ID.w10) && /publicado: tika responde \(Apache Tika /.test(r.texto), 'con Tika respondiendo: 10 queda publicado', r.texto);
    ok(!/Modo estricto/.test(r.texto), '10 no toca el modo estricto');

    parar = await docker(['stop', '-t', '5', C.rest]);
    r = await importar('workflows\\13-orquestador-lotes.json', '-SinReiniciar');
    ok(parar.status === 0 && r.status === 0 && !(await publicado(ID.w13)) && /queda SIN PUBLICAR: clamav-rest no responde/.test(r.texto)
      && /--profile av up -d/.test(r.texto), 'clamav-rest parado: 13 queda sin publicar y avisa como publicar-orquestador.ps1', r.texto);
    arranca = await docker(['start', C.rest]);
    ok(arranca.status === 0 && await sano(C.rest) === 'healthy', 'clamav-rest arrancado y healthy');
    r = await importar('workflows\\13-orquestador-lotes.json', '-SinReiniciar');
    ok(r.status === 0 && await publicado(ID.w13) && /publicado: clamav-rest responde \(ClamAV /.test(r.texto), 'con clamav-rest respondiendo: 13 queda publicado', r.texto);
  },

  async criterio3() {
    log('\n## Criterio 3: workflows que el bootstrap no publica (01, 04, 06 y 07)');
    for (const [archivo, id] of [['01-ingesta-correo.json', ID.w01], ['04-ejecutor-acciones.json', ID.w04], ['06-asistente-local-ollama.json', ID.w06],
      ['07-asistente-gemini.json', ID.w07]]) {
      const r = await importar(`workflows\\${archivo}`, '-SinReiniciar');
      ok(r.status === 0 && !(await publicado(id)) && new RegExp(`${id} queda SIN PUBLICAR: bootstrap\\.ps1 no lo publica`).test(r.texto)
        && /pulsa Publish/.test(r.texto) && !/publish:workflow/.test(r.texto),
      `${archivo}: queda sin publicar, avisa y explica como publicarlo desde la UI (no lo publica)`, r.texto);
      E[id] = r.texto;
    }
  },

  async criterio4() {
    log('\n## Criterio 4: modo estricto con 01, 02, 08 o 09 y nunca se desactiva');
    ok(/Modo estricto de reenvio: on/.test(E[ID.w01]) && !/Modo estricto/.test(E[ID.w04]) && !/Modo estricto/.test(E[ID.w07]),
      '01 ejecuta modo-estricto.ps1 -Activar -SiProcede; 04 y 07 no');
    let r = await importar('workflows\\02-normalizar-y-guardar.json', '-SinReiniciar');
    ok(r.status === 0 && await publicado(ID.w02) && /Modo estricto de reenvio: on/.test(r.texto), '02: publicado y modo estricto revisado (sigue on)', r.texto);
    await importarCli('09-antivirus-adjuntos.json');
    ok(!(await publicado(ID.w09)) && await estricto() === 'on', '09 despublicado con import:workflow a secas y el modo estricto sigue on');
    r = await importar('workflows\\08-guardar-adjuntos.json', '-SinReiniciar');
    ok(r.status === 0 && await estricto() === 'on' && /Falta: mhAntivirusAdj09 no esta publicado en n8n/.test(r.texto) && /ya estaba activo/.test(r.texto),
      'con 09 sin publicar, reimportar 08 avisa de lo que falta pero NO desactiva el modo estricto', r.texto);
    r = await importar('workflows\\09-antivirus-adjuntos.json', '-SinReiniciar');
    ok(r.status === 0 && await publicado(ID.w09) && await estricto() === 'on' && /Modo estricto de reenvio: on/.test(r.texto),
      '09 reimportado con el script: publicado y modo estricto on', r.texto);
  },

  async reinicio() {
    log('\n## Reinicio de n8n, como bootstrap.ps1 (sin -SinReiniciar)');
    const antes = await arranque();
    const r = await importar('workflows\\08-guardar-adjuntos.json');
    ok(r.status === 0 && await arranque() !== antes && /Reiniciando n8n/.test(r.texto) && /n8n reiniciado y respondiendo/.test(r.texto),
      `reinicia n8n, lo dice y espera a que responda (${r.s} s)`, r.texto);
    const pub = await publicados();
    ok(JSON.stringify(pub) === JSON.stringify([ID.w02, ID.w03, ID.w05, ID.w08, ID.w09, ID.w10, ID.w13, ID.w14].sort()) && await estricto() === 'on',
      'tras el reinicio siguen publicados los mismos que con el bootstrap y el modo estricto sigue on', pub.join(', '));
  },

  async regresion90() {
    log('\n## Definicion de hecho: 90 Prueba sin cuentas tras usar el script');
    const correos = () => valor('SELECT count(*) FROM mail.emails;');
    const errores = () => valor(`SELECT count(*) FROM public.execution_entity WHERE status IN ('error', 'crashed');`);
    const antes = [await correos(), await errores()];
    const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${ID.w90}`, '--rawOutput'], { tiempo: 600000 });
    const i = r.out.indexOf('{');
    let datos = null;
    try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
    const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-800));
    const despues = [await correos(), await errores()];
    ok(r.status === 0 && !error && Number(despues[0]) > Number(antes[0]) && despues[1] === antes[1],
      `90 sin errores: ${Number(despues[0]) - Number(antes[0])} correos de ejemplo guardados por 02 (publicado por el script) y ninguna ejecucion fallida`, error || '');
  },
};
const E = {};

async function limpiar() {
  log('\n## Limpieza');
  const down = await compose(['down', '--remove-orphans', '--timeout', '10'], { tiempo: 300000 });
  const vols = (await docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`])).out.split('\n').filter(Boolean);
  for (let intento = 0; intento < 30; intento++) {
    for (const v of vols) await docker(['volume', 'rm', v]);
    const restan = (await docker(['volume', 'ls', '-q', '--filter', `name=${PROYECTO}`])).out.trim();
    if (!restan) break;
    await docker(['rm', '-f', '-v', ...(await docker(['ps', '-aq', '--filter', `name=${PROYECTO}`])).out.split('\n').filter(Boolean), 'ninguno-' + PROYECTO]);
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
        if (['preparar', 'levantar', 'comoBootstrap'].includes(nombre)) break;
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
