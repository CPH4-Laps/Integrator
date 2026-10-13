#!/usr/bin/env node
// Prueba de #83 (Postgres con pgvector) en un proyecto efímero (mailhub-prueba-pgv-<hex>) levantado desde el
// docker-compose.yml real, solo con postgres y n8n y sin puertos publicados. Simula el stack actual con
// postgres:17-alpine (docker/postgres/vuelta-atras.yml), lo puebla con datos fake (migraciones, credenciales de n8n
// con una clave fake, 92 y 90) y prueba scripts/pasar-a-pgvector.ps1: copia previa, cambio de imagen sobre el mismo
// volumen, filas y contenido iguales, CREATE EXTENSION vector, credenciales y 90/92 tras el cambio, restauración de
// una copia del esquema actual en la imagen nueva, vuelta atrás (y su negativa con la extensión instalada), la copia
// del cluster restaurada en un volumen vacío y, en dos proyectos más, un volumen vacío con cada imagen: init.sql y
// migraciones dan el mismo esquema. Al terminar elimina contenedores, redes y volúmenes de esos proyectos.
// Uso (Windows, Docker Desktop): node tests/sql/probar-pasar-a-pgvector.js [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const VUELTA = path.join(RAIZ, 'docker', 'postgres', 'vuelta-atras.yml');
const PROYECTO = `mailhub-prueba-pgv-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-pgv-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const COPIAS = path.join(TMP, 'backups');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1`, dumpall: `${PROYECTO}-dumpall` };
const VIEJA = 'postgres:17-alpine';
const ID = { w02: 'mhNormalizarGua2', w03: 'mhReglasCorreo03', w08: 'mhAdjGuardar0008', w90: 'mhPruebaSinCta90', w92: 'mhCargaFake00092' };
const CLAVES = { app: 'prueba-no-secreta-app', reader: 'prueba-no-secreta-reader' };
// Las líneas `docker ...` del bloque «Deshacer la 003» de docs/postgres-pgvector.md, tal cual.
const DESHACER_003 = fs.readFileSync(path.join(RAIZ, 'docs', 'postgres-pgvector.md'), 'utf8').replace(/\r/g, '')
  .split('**Deshacer la 003.**')[1].match(/```powershell\n([\s\S]*?)```/)[1]
  .split('\n').map((l) => l.trim()).filter((l) => l.startsWith('docker '));
// El stack actual no tiene la 003 (necesita pgvector): la imagen vieja se puebla con las demás.
const SIN_003 = path.join(TMP, 'migraciones-sin-003');
fs.mkdirSync(SIN_003);
for (const f of fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((x) => x.endsWith('.sql') && !x.startsWith('003-'))) {
  fs.copyFileSync(path.join(RAIZ, 'sql', 'migrations', f), path.join(SIN_003, f));
}

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');

let fallos = 0;
const lineas = [];
function log(texto = '') {
  const limpio = String(texto).split(TMP).join('<tmp>').split(RAIZ).join('<repo>').split(os.tmpdir()).join('<temp>');
  lineas.push(limpio);
  console.log(limpio);
}
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const segundos = (t) => ((Date.now() - t) / 1000).toFixed(1);
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

function ejecutar(cmd, args, { entrada, tiempo = 0, env, cwd } = {}) {
  return new Promise((resolver) => {
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: tiempo, windowsHide: true, env, cwd },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, opciones) => ejecutar('docker', args, opciones);
// Las variables COMPOSE_* son las que usan los scripts (docker compose sin -f ni -p); vuelta: con vuelta-atras.yml.
const entorno = ({ vuelta = false, proyecto = PROYECTO } = {}) => ({ ...process.env, COMPOSE_PROJECT_NAME: proyecto,
  COMPOSE_FILE: [COMPOSE, OVERRIDE, ...(vuelta ? [VUELTA] : [])].join(path.delimiter), COMPOSE_ENV_FILES: ENV });
const compose = (args, { tiempo, ...opciones } = {}) => docker(['compose', ...args], { env: entorno(opciones), tiempo });
async function ps(script, args, opciones = {}) {
  const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', script), ...args],
    { env: entorno(opciones), tiempo: opciones.tiempo || 600000 });
  // Sin la posición del error de PowerShell (llega en la página de códigos OEM).
  return { status: r.status, texto: `${r.out}${r.err}`.replace(/\r/g, '').split(`En ${RAIZ}`)[0].trim() };
}
const resumen = (texto) => texto.split('\n').filter((l) => l.trim()).map((l) => l.trim()).join(' / ');

async function sql(texto, { rol, contenedor = C.pg, base = 'prueba' } = {}) {
  const r = await docker(['exec', '-i', contenedor, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', base],
    { entrada: (rol ? `SET ROLE ${rol};\n` : '') + texto });
  return { ok: r.status === 0, out: r.out.trim(), err: r.err.trim() };
}
async function valor(texto, opciones) {
  const r = await sql(texto, opciones);
  if (!r.ok) throw new Error(`SQL: ${r.err}\n${texto}`);
  return r.out;
}
const filas = async (texto, opciones) => JSON.parse(await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, opciones));

// Filas y huella (md5 del contenido ordenado) de las tablas de mail y de las credenciales y workflows de n8n.
const SQL_ESTADO = `SELECT format('%I.%I', schemaname, tablename) AS t,
  (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text AS n,
  (xpath('/row/h/text()', query_to_xml(format('SELECT md5(coalesce(string_agg(x::text, E''\\n'' ORDER BY x::text), '''')) AS h FROM %I.%I x',
    schemaname, tablename), false, true, '')))[1]::text AS h
FROM pg_tables WHERE schemaname = 'mail' OR (schemaname = 'public' AND tablename IN ('credentials_entity', 'workflow_entity', 'user'))
ORDER BY 1`;
async function estado(opciones) {
  return Object.fromEntries((await filas(SQL_ESTADO, opciones)).map((x) => [x.t, `${x.n} ${x.h}`]));
}
function diferencias(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).map((k) => `${k}: ${a[k] || '-'} -> ${b[k] || '-'}`);
}
const correos = (e) => Number((e['mail.emails'] || '0').split(' ')[0]);

async function contenedorPg() {
  const r = await docker(['inspect', '--format',
    '{{.Config.Image}}|{{.Id}}|{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}', C.pg]);
  const [imagen, id, volumen] = r.out.trim().split('|');
  return { imagen, id, volumen };
}
async function extensionVector() {
  return Number(await valor(`SELECT count(*) FROM pg_extension WHERE extname = 'vector';`));
}

async function esperarN8n() {
  for (let i = 0; i < 90; i++) {
    const r = await docker(['exec', C.n8n, 'node', '-e',
      "fetch('http://127.0.0.1:5678/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]);
    if (r.status === 0) return true;
    await esperar(2000);
  }
  return false;
}
async function nExecute(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 900000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-800));
  const runData = datos?.data?.resultData?.runData ?? {};
  return { ms: Date.now() - t, error, salida: (nodo) => (runData[nodo]?.[0]?.data?.main?.[0] ?? []).map((x) => x.json) };
}
async function probar92y90(contexto) {
  let r = await nExecute(ID.w92);
  const c = r.salida('Comprobar')[0] ?? {};
  ok(!r.error && Number(c.acciones_done) === 0 && Number(c.forward_m365) === 0 && Number(c.cuentas_fake_activas) === 0,
    `${contexto}: 92 termina sin error en ${(r.ms / 1000).toFixed(1)} s (acciones_done 0, forward_m365 0, cuentas_fake_activas 0)`, r.error || JSON.stringify(c));
  r = await nExecute(ID.w90);
  ok(!r.error, `${contexto}: 90 termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
}
// Huella de los datos descifrados de cada credencial: no se escribe ningún secreto, ni siquiera los fake.
async function credenciales() {
  await docker(['exec', C.n8n, 'n8n', 'export:credentials', '--all', '--decrypted', '--output=/tmp/creds-pgv.json']);
  const r = await docker(['exec', C.n8n, 'cat', '/tmp/creds-pgv.json']);
  await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-pgv.json']);
  const lista = JSON.parse(r.out || '[]');
  return Object.fromEntries(lista.map((c) => [c.id, crypto.createHash('sha256').update(JSON.stringify(c.data)).digest('hex').slice(0, 16)]));
}
async function login(usuario, clave) {
  const r = await docker(['exec', '-e', `PGPASSWORD=${clave}`, C.pg, 'psql', '-X', '-At', '-h', '127.0.0.1', '-U', usuario, '-d', 'prueba',
    '-c', 'SELECT current_user']);
  return r.status === 0 && r.out.trim() === usuario;
}
function archivos(sufijo) {
  return fs.existsSync(COPIAS) ? fs.readdirSync(COPIAS).filter((f) => f.endsWith(sufijo)).sort().map((f) => path.join(COPIAS, f)) : [];
}
// Recuentos que escribe el script (n8n parado): antes y después del último cambio.
function recuentosDelScript(paso) {
  const antes = archivos(`-antes-de-${paso}-filas.txt`).pop();
  const despues = antes && antes.replace(/-filas\.txt$/, '-filas-despues.txt');
  const leer = (f) => (f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  return { antes: leer(antes), despues: leer(despues) };
}
async function pasar(args, contexto) {
  const t = Date.now();
  const r = await ps('pasar-a-pgvector.ps1', ['-Force', '-BackupDir', COPIAS, ...args]);
  log(`   (${contexto}: ${segundos(t)} s) ${resumen(r.texto)}`);
  return r;
}

let IMAGEN_NUEVA = null;
let estadoPoblado = null;
let credsAntes = null;
let copiaClusterInicial = null;

const pasos = {
  async preparar() {
    log(`# Prueba de #83 (Postgres con pgvector): proyecto ${PROYECTO}`);
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      `MAIL_APP_PASSWORD=${CLAVES.app}`, `MAIL_READER_PASSWORD=${CLAVES.reader}`, `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const nueva = JSON.parse((await compose(['config', '--format', 'json'])).out);
    const vieja = JSON.parse((await compose(['config', '--format', 'json'], { vuelta: true })).out);
    IMAGEN_NUEVA = nueva.services.postgres.image;
    const publicados = [nueva, vieja].flatMap((cfg) => Object.entries(cfg.services).filter(([, s]) => (s.ports || []).length).map(([n]) => n));
    ok(publicados.length === 0 && nueva.services.postgres.environment.POSTGRES_USER === 'prueba', 'proyecto sin puertos publicados y con el .env fake', publicados.join(', '));
    ok(/^mailhub-postgres:17-pgvector/.test(IMAGEN_NUEVA) && /docker[\\/]postgres$/.test(nueva.services.postgres.build?.context || ''),
      `docker-compose.yml: postgres usa ${IMAGEN_NUEVA}, construida desde docker/postgres`);
    ok(vieja.services.postgres.image === VIEJA && !vieja.services.postgres.build
      && JSON.stringify(vieja.services.postgres.volumes) === JSON.stringify(nueva.services.postgres.volumes),
    `vuelta-atras.yml: postgres vuelve a ${VIEJA}, sin build y con los mismos volúmenes`);
    const dockerfile = fs.readFileSync(path.join(RAIZ, 'docker', 'postgres', 'Dockerfile'), 'utf8');
    ok(/^FROM postgres:17-alpine$/m.test(dockerfile) && /^ARG PGVECTOR_VERSION=0\.8\.7$/m.test(dockerfile),
      'Dockerfile: FROM postgres:17-alpine y pgvector v0.8.7');
    if ((await docker(['image', 'inspect', IMAGEN_NUEVA])).status !== 0) {
      const t = Date.now();
      const b = await compose(['build', 'postgres'], { tiempo: 900000 });
      ok(b.status === 0, `imagen ${IMAGEN_NUEVA} construida en ${segundos(t)} s`, b.status ? b.err.slice(-1500) : '');
    }
  },

  async levantarViejo() {
    log(`\n## Stack actual simulado: ${VIEJA} con un volumen pg_data nuevo`);
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '300', 'postgres', 'n8n'], { vuelta: true, tiempo: 400000 });
    ok(up.status === 0, `postgres y n8n en marcha en ${segundos(t)} s`, up.status ? up.err.slice(-1500) : '');
    if (up.status !== 0) throw new Error('no arranco');
    const c = await contenedorPg();
    const disponible = Number(await valor(`SELECT count(*) FROM pg_available_extensions WHERE name = 'vector';`));
    ok(c.imagen === VIEJA && disponible === 0, `postgres usa ${c.imagen} (sin pgvector disponible) sobre el volumen ${c.volumen}`);
  },

  async poblar() {
    log('\n## Datos fake: migraciones, credenciales de n8n, 92 y 90');
    let r = await ps('migrate.ps1', ['-Container', C.pg, '-NoBackup', '-MigrationsDir', SIN_003], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada /.test(r.texto) && !/003-/.test(r.texto), 'migrate.ps1 aplica las migraciones del repo salvo la 003',
      r.status ? r.texto : resumen(r.texto));
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', '/home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    const pg = (id, name, user, password) => ({ id, name, type: 'postgres', data: { host: 'postgres', port: 5432, database: 'prueba', user, password, ssl: 'disable' } });
    fs.writeFileSync(creds, JSON.stringify([pg('mailhubPgApp0001', 'Postgres mailhub (escritura)', 'mail_app', CLAVES.app),
      pg('mailhubPgRead001', 'Postgres mailhub (solo lectura)', 'mail_reader', CLAVES.reader)]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-pgv-import.json`]);
    fs.rmSync(creds);
    r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-pgv-import.json']);
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-pgv-import.json']);
    ok(r.status === 0, 'credenciales de mail_app y mail_reader importadas (cifradas con la clave fake)', r.status ? r.err : '');
    const errores = [];
    for (const archivo of ['02-normalizar-y-guardar.json', '03-reglas.json', '08-guardar-adjuntos.json', '90-prueba-sin-cuentas.json', '92-cargar-correos-fake.json']) {
      r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
      if (r.status !== 0) errores.push(`${archivo}: ${r.err}`);
    }
    for (const id of [ID.w02, ID.w03, ID.w08]) {
      r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${id}`]);
      if (r.status !== 0) errores.push(`${id}: ${r.err}`);
    }
    ok(errores.length === 0, '02, 03, 08, 90 y 92 importados del repo; 02, 03 y 08 publicados', errores.join('\n'));
    await probar92y90(VIEJA);
    credsAntes = await credenciales();
    ok(Object.keys(credsAntes).length === 2, `n8n descifra sus 2 credenciales con la clave fake (${JSON.stringify(credsAntes)})`);

    log('\n## Copia del esquema actual con datos fake (scripts/backup.ps1, imagen vieja)');
    r = await ps('backup.ps1', ['-Container', C.pg, '-Path', path.join(TMP, 'esquema-actual.sql')]);
    ok(r.status === 0, 'copia hecha', resumen(r.texto));
    estadoPoblado = await estado();
    ok(correos(estadoPoblado) > 0, `base poblada: ${correos(estadoPoblado)} correos fake en ${Object.keys(estadoPoblado).length} tablas con huella`);
  },

  async ida() {
    log('\n## Criterios 1 y 2: scripts/pasar-a-pgvector.ps1 sobre el mismo volumen');
    const antes = await contenedorPg();
    const r = await pasar([], 'ida');
    const despues = await contenedorPg();
    ok(r.status === 0 && /Filas despues: iguales/.test(r.texto) && /pgvector disponible/.test(r.texto), 'el script termina bien', r.status ? r.texto : '');
    ok(despues.imagen === IMAGEN_NUEVA && despues.volumen === antes.volumen && despues.id !== antes.id,
      `contenedor recreado con ${despues.imagen} sobre el mismo volumen ${despues.volumen}`);
    copiaClusterInicial = archivos('-antes-de-pgvector-cluster.sql')[0];
    const dump = copiaClusterInicial ? fs.readFileSync(copiaClusterInicial, 'utf8') : '';
    const bom = dump.charCodeAt(0) === 0xfeff;
    ok(!bom && /CREATE ROLE mail_app;/.test(dump) && /CREATE ROLE mail_reader;/.test(dump) && /CREATE DATABASE prueba /.test(dump)
      && /COPY mail\.emails /.test(dump) && archivos('-antes-de-pgvector.sql').length === 1,
    `copia previa fuera del volumen: pg_dumpall del cluster (${dump.length} bytes, UTF-8 sin BOM, roles y base) y backup.ps1 de la base`);
    const rec = recuentosDelScript('pgvector');
    const tablas = rec.antes.trim().split('\n').filter(Boolean);
    ok(rec.antes && rec.antes === rec.despues && tablas.some((l) => /^mail\.emails [1-9]/.test(l)),
      `recuento del script (n8n parado): ${tablas.length} tablas de todos los esquemas iguales antes y después`);
    const ahora = await estado();
    ok(diferencias(estadoPoblado, ahora).length === 0, `filas y huella de contenido iguales en las ${Object.keys(ahora).length} tablas de mail y de n8n`,
      diferencias(estadoPoblado, ahora).join('\n'));
    const v = await sql(`BEGIN;
CREATE EXTENSION vector;
SELECT extversion FROM pg_extension WHERE extname = 'vector';
CREATE TABLE prueba_vec (id int PRIMARY KEY, e halfvec(1024));
CREATE INDEX ON prueba_vec USING hnsw (e halfvec_cosine_ops);
INSERT INTO prueba_vec SELECT g, array_fill(g::real, ARRAY[1024])::halfvec FROM generate_series(1, 3) g;
SELECT count(*) FROM prueba_vec WHERE e <=> array_fill(1::real, ARRAY[1024])::halfvec < 0.01;
ROLLBACK;`);
    ok(v.ok && v.out === '0.8.7\n3' && await extensionVector() === 0,
      'CREATE EXTENSION vector funciona (0.8.7; halfvec(1024) con HNSW halfvec_cosine_ops) y, deshecho, no queda instalada', v.err || v.out);
  },

  async n8nTrasElCambio() {
    log('\n## Criterio 3: n8n con la misma N8N_ENCRYPTION_KEY tras el cambio');
    ok(await esperarN8n(), 'el script vuelve a arrancar n8n y responde en /healthz');
    const creds = await credenciales();
    ok(JSON.stringify(creds) === JSON.stringify(credsAntes), 'n8n descifra las mismas credenciales (misma huella de sus datos)', JSON.stringify(creds));
    ok(await login('mail_app', CLAVES.app) && await login('mail_reader', CLAVES.reader), 'mail_app y mail_reader entran por TCP con sus contraseñas de siempre');
    await probar92y90(IMAGEN_NUEVA);
  },

  async restaurarCopiaActual() {
    log('\n## Restauración de la copia del esquema actual (hecha con la imagen vieja) en la imagen nueva');
    const r = await ps('restore.ps1', ['-Force', '-Path', path.join(TMP, 'esquema-actual.sql')]);
    ok(r.status === 0, 'scripts/restore.ps1 (docker compose: para y arranca n8n) termina bien', resumen(r.texto));
    const ahora = await estado();
    ok(diferencias(estadoPoblado, ahora).length === 0, 'la base vuelve exactamente al estado de la copia', diferencias(estadoPoblado, ahora).join('\n'));
    ok(await esperarN8n(), 'n8n responde tras la restauración');
    const n = await nExecute(ID.w90);
    ok(!n.error, 'n8n usa la base restaurada: 90 sin error', n.error || '');
  },

  async vueltaAtras() {
    log('\n## Criterio 4: vuelta atrás (sin la extensión vector instalada)');
    const antes = await contenedorPg();
    const estadoAntes = await estado();
    let r = await pasar(['-VueltaAtras'], 'vuelta atrás');
    let c = await contenedorPg();
    let rec = recuentosDelScript('vuelta-atras');
    ok(r.status === 0 && c.imagen === VIEJA && c.volumen === antes.volumen && rec.antes && rec.antes === rec.despues,
      `vuelve a ${c.imagen} sobre el mismo volumen; recuento del script igual`, r.status ? r.texto : '');
    ok(diferencias(estadoAntes, await estado()).length === 0, 'filas y huella iguales tras volver');
    ok(await esperarN8n() && !(await nExecute(ID.w90)).error, 'n8n arranca y 90 pasa con la imagen vieja');
    r = await pasar(['-VueltaAtras'], 'vuelta atrás repetida');
    ok(r.status === 0 && /ya usa postgres:17-alpine; nada que hacer/.test(r.texto), 'repetirla no hace nada', r.texto);
    r = await pasar([], 'ida otra vez');
    ok(r.status === 0 && (await contenedorPg()).imagen === IMAGEN_NUEVA, 'y se puede volver a pasar a pgvector', r.status ? r.texto : '');

    log('\n## Criterio 4: con la migración 003 aplicada la vuelta atrás se niega');
    const estado003 = await estado();
    await esperarN8n();
    r = await ps('migrate.ps1', ['-BackupDir', COPIAS]);
    const copia003 = archivos('-antes-de-003-trozos-pgvector.sql')[0];
    ok(r.status === 0 && /Aplicada 003-trozos-pgvector/.test(r.texto) && Boolean(copia003),
      'migrate.ps1 (docker compose) guarda la copia previa y aplica la 003', resumen(r.texto));
    await valor(`INSERT INTO mail.chunks (email_id, source, chunk_index, content, embedding, model)
SELECT id, 'body', 0, 'Trozo fake', array_fill(0.5::real, ARRAY[1024])::halfvec, 'modelo-fake' FROM mail.emails ORDER BY id LIMIT 1;`);
    r = await pasar(['-VueltaAtras'], 'vuelta atrás con la 003');
    c = await contenedorPg();
    const n8nVivo = (await docker(['inspect', '--format', '{{.State.Running}}', C.n8n])).out.trim() === 'true';
    ok(r.status !== 0 && /Bases con la extension vector: prueba/.test(r.texto) && c.imagen === IMAGEN_NUEVA && n8nVivo
      && await valor('SELECT count(*) FROM mail.chunks;') === '1',
    'se niega antes de tocar nada: misma imagen, n8n en marcha y mail.chunks intacta', resumen(r.texto).slice(0, 400));

    log('\n## Procedimiento documentado: restaurar la copia previa a la 003 y volver atrás');
    r = await ps('restore.ps1', ['-Force', '-Path', copia003 || 'falta']);
    ok(r.status === 0 && await extensionVector() === 0, 'restore.ps1 con la copia de migrate.ps1 deja la base sin la extensión', resumen(r.texto));
    r = await pasar(['-VueltaAtras'], 'vuelta atrás tras restaurar');
    c = await contenedorPg();
    ok(r.status === 0 && c.imagen === VIEJA, `vuelve a ${c.imagen}`, r.status ? r.texto : '');
    ok(diferencias(estado003, await estado()).length === 0, 'sin pérdida: filas y huella iguales a las de antes de la 003');
    ok(await esperarN8n() && !(await nExecute(ID.w90)).error, 'n8n arranca y 90 pasa');

    log('\n## Procedimiento documentado (alternativa): deshacer la 003 con SQL y volver atrás');
    const estadoAlt = await estado();
    r = await pasar([], 'ida');
    await esperarN8n();
    r = await ps('migrate.ps1', ['-BackupDir', COPIAS]);
    ok(r.status === 0 && /Aplicada 003-trozos-pgvector/.test(r.texto), 'la 003 se aplica otra vez', resumen(r.texto));
    ok(DESHACER_003.length === 2, `el bloque documentado tiene ${DESHACER_003.length} comandos docker`, DESHACER_003.join('\n'));
    for (const linea of DESHACER_003) {
      const d = await ejecutar('powershell', ['-NoProfile', '-Command', linea], { env: entorno(), cwd: RAIZ, tiempo: 120000 });
      ok(d.status === 0, `PowerShell: ${linea.split(' ').slice(0, 3).join(' ')} ...`, `${d.out}${d.err}`.trim());
    }
    ok(await valor(`SELECT to_regclass('mail.chunks') IS NULL AND NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')
      AND NOT EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '003-trozos-pgvector');`) === 't',
    'sin mail.chunks, sin la extensión vector y sin la fila de la 003');
    r = await pasar(['-VueltaAtras'], 'vuelta atrás tras deshacer la 003');
    ok(r.status === 0 && (await contenedorPg()).imagen === VIEJA, 'el bloque SQL de docs/postgres-pgvector.md deshace la 003 y la vuelta atrás sigue',
      r.status ? r.texto : '');
    ok(diferencias(estadoAlt, await estado()).length === 0, 'resto de tablas sin cambios', diferencias(estadoAlt, await estado()).join('\n'));
    r = await pasar([], 'ida');
    await esperarN8n();
    r = await ps('migrate.ps1', ['-BackupDir', COPIAS]);
    ok(r.status === 0 && /Aplicada 003-trozos-pgvector/.test(r.texto), 'de vuelta en pgvector, la 003 se puede aplicar de nuevo', resumen(r.texto));
  },

  async copiaDelCluster() {
    log('\n## La copia del cluster (pg_dumpall previo) se restaura en un volumen vacío con la imagen nueva');
    ok(Boolean(copiaClusterInicial), 'copia del primer cambio disponible');
    if (!copiaClusterInicial) return;
    let r = await docker(['run', '-d', '--name', C.dumpall, '--network', 'none', '-e', 'POSTGRES_USER=prueba', '-e', 'POSTGRES_PASSWORD=otra-no-secreta',
      '-e', 'POSTGRES_DB=postgres', IMAGEN_NUEVA]);
    let listo = false;
    for (let i = 0; i < 60 && r.status === 0 && !listo; i++) {
      await esperar(1000);
      const logs = await docker(['logs', C.dumpall]);
      listo = /init process complete/.test(logs.out + logs.err) && (await docker(['exec', C.dumpall, 'pg_isready', '-U', 'prueba'])).status === 0;
    }
    ok(listo, 'contenedor efímero con volumen anónimo vacío listo');
    await docker(['cp', copiaClusterInicial, `${C.dumpall}:/tmp/cluster.sql`]);
    r = await docker(['exec', C.dumpall, 'psql', '-X', '-q', '-U', 'prueba', '-d', 'postgres', '-f', '/tmp/cluster.sql']);
    const errores = r.err.split('\n').filter((l) => /ERROR:/.test(l));
    ok(errores.length === 1 && /role "prueba" already exists/.test(errores[0]),
      'psql -f restaura el cluster; único error, el esperado: el superusuario ya existe', errores.join('\n'));
    const restaurado = await estado({ contenedor: C.dumpall });
    ok(diferencias(estadoPoblado, restaurado).length === 0, `misma base que antes del cambio (${correos(restaurado)} correos, huella igual)`,
      diferencias(estadoPoblado, restaurado).join('\n'));
    const roles = await valor(`SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname IN ('mail_app', 'mail_reader');`, { contenedor: C.dumpall });
    ok(roles === 'mail_app,mail_reader', 'roles mail_app y mail_reader restaurados', roles);
    await docker(['rm', '-f', '-v', C.dumpall]);
  },
};

// Criterio 5: lo que hace bootstrap.ps1 con la base (compose up con un volumen pg_data nuevo, init.sql y migrate.ps1)
// con cada imagen, en proyectos aparte; con las migraciones que admiten las dos (todas salvo la 003) el esquema tiene que
// ser idéntico, y la imagen nueva aplica además la 003.
async function volumenVacio() {
  log('\n## Criterio 5: volumen pg_data vacío con cada imagen (pasos de base de datos de bootstrap.ps1)');
  const esquemas = {};
  for (const [nombre, vuelta] of [['vieja', true], ['nueva', false]]) {
    const proyecto = `${PROYECTO}-${nombre}`;
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '180', 'postgres'], { vuelta, proyecto, tiempo: 300000 });
    const contenedor = `${proyecto}-postgres-1`;
    const imagen = (await docker(['inspect', '--format', '{{.Config.Image}}', contenedor])).out.trim();
    const m = await ps('migrate.ps1', ['-NoBackup', '-MigrationsDir', SIN_003], { vuelta, proyecto, tiempo: 180000 });
    const aplicadas = (m.texto.match(/Aplicada \S+/g) || []).map((x) => x.slice(9));
    ok(up.status === 0 && m.status === 0 && aplicadas.length > 0, `${imagen}: init.sql y migrate.ps1 (${aplicadas.join(', ')}) en ${segundos(t)} s`,
      up.status ? up.err.slice(-800) : (m.status ? m.texto : ''));
    const d = await docker(['exec', contenedor, 'pg_dump', '-U', 'prueba', '-d', 'prueba', '--schema-only']);
    const roles = await docker(['exec', contenedor, 'psql', '-X', '-At', '-U', 'prueba', '-d', 'prueba', '-c',
      "SELECT string_agg(rolname || ':' || rolcanlogin, ',' ORDER BY rolname) FROM pg_roles WHERE rolname !~ '^pg_'"]);
    const migraciones = await docker(['exec', contenedor, 'psql', '-X', '-At', '-U', 'prueba', '-d', 'prueba', '-c',
      'SELECT string_agg(version, \',\' ORDER BY version) FROM mail.schema_migrations']);
    esquemas[nombre] = { imagen, aplicadas: aplicadas.join(','), roles: roles.out.trim(), migraciones: migraciones.out.trim(),
      esquema: d.out.split('\n').filter((l) => !/^\\(un)?restrict /.test(l)).join('\n') };
    if (!vuelta) {
      const m003 = await ps('migrate.ps1', ['-NoBackup'], { proyecto, tiempo: 180000 });
      ok(m003.status === 0 && /Migraciones pendientes: 003-trozos-pgvector\n/.test(m003.texto) && /Aplicada 003-trozos-pgvector/.test(m003.texto),
        `${imagen}: migrate.ps1 con todas las migraciones aplica también la 003`, m003.texto);
    }
    await limpiarProyecto(proyecto);
  }
  const { vieja, nueva } = esquemas;
  ok(vieja.esquema.length > 1000 && vieja.esquema === nueva.esquema, `pg_dump --schema-only idéntico con las dos imágenes (${nueva.esquema.length} caracteres)`);
  ok(vieja.migraciones === nueva.migraciones && vieja.roles === nueva.roles && vieja.aplicadas === nueva.aplicadas,
    `mismas migraciones registradas (${nueva.migraciones}) y mismos roles (${nueva.roles})`);
}

async function limpiarProyecto(proyecto) {
  const down = await compose(['down', '--remove-orphans', '--timeout', '10'], { proyecto, vuelta: true, tiempo: 300000 });
  const ids = (await docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${proyecto}`])).out.split('\n').filter(Boolean);
  if (ids.length) await docker(['rm', '-f', '-v', ...ids]);
  const vols = (await docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${proyecto}`])).out.split('\n').filter(Boolean);
  for (let intento = 0; intento < 15 && vols.length; intento++) {
    for (const v of vols) await docker(['volume', 'rm', v]);
    if (!(await docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${proyecto}`])).out.trim()) break;
    await esperar(2000);
  }
  return down.status === 0;
}

async function limpiar() {
  log('\n## Limpieza');
  await docker(['rm', '-f', '-v', C.dumpall]);
  const bien = await limpiarProyecto(PROYECTO);
  const quedan = [
    ...(await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
  ].filter(Boolean);
  ok(bien && quedan.length === 0, `sin contenedores, redes ni volúmenes de ${PROYECTO}`, quedan.join(', '));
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
        if (['preparar', 'levantarViejo', 'poblar'].includes(nombre)) break;
      }
    }
  } finally {
    await limpiar();
  }
  if (!interrumpido) {
    try { await volumenVacio(); } catch (error) { ok(false, 'paso volumenVacio', error.stack || error); }
    for (const p of ['vieja', 'nueva']) await limpiarProyecto(`${PROYECTO}-${p}`);
    const quedan = (await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.trim();
    ok(!quedan, `sin volúmenes de ${PROYECTO}-vieja ni ${PROYECTO}-nueva`, quedan);
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${segundos(t)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos === 0 ? 0 : 1);
}

if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status !== 0) {
  console.error('Docker no responde');
  process.exit(1);
}
main();
