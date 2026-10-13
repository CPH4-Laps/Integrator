#!/usr/bin/env node
// Prueba de #390: scripts/bootstrap.ps1 con su salida redirigida (*> log, 2>&1 | Tee-Object, $x = ... 2>&1), como #229.
// Ejecuta el bootstrap de verdad sobre una copia de scripts/, workflows/ y sql/ en %TEMP%, con un .env fake y un
// proyecto de docker compose efimero (mailhub-prueba-390-*): COMPOSE_FILE y COMPOSE_PROJECT_NAME apuntan a el, asi que
// no toca el stack ni lee su .env. No levanta otro Postgres: la base es de crearBase en el Postgres compartido de
// mailhub-pruebas (#396, con sus roles por base), y los servicios postgres (un cliente dormido con PGHOST/POSTGRES_DB de
// esa base) y n8n del proyecto comparten la red de un contenedor cliente unido a mailhub-pruebas-net sin alias.
// bootstrap.ps1 espera a http://localhost:5678/healthz: si el puerto esta libre responde un healthz de la prueba; si no,
// responde el del stack (solo healthz). La prueba espera ella misma a que su n8n este listo.
// Uso (Windows, Docker Desktop): node tests/sql/probar-bootstrap-redirigido.js [--scripts <carpeta scripts>]
'use strict';

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const E = require('../lib/entorno-compartido');
const turnos = require('../lib/turnos');

const RAIZ = path.resolve(__dirname, '..', '..');
const i = process.argv.indexOf('--scripts');
const SCRIPTS = path.resolve(i > 0 ? process.argv[i + 1] : path.join(RAIZ, 'scripts'));
const HEX = crypto.randomBytes(4).toString('hex');
const PROYECTO = `mailhub-prueba-390-${HEX}`;
const CLIENTE = `${PROYECTO}-red`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-390-'));
const IMAGEN_N8N = 'docker.n8n.io/n8nio/n8n:2.42.6';
const CLAVE_N8N = 'f'.repeat(32);
const PUBLICADOS = ['mhNormalizarGua2', 'mhReglasCorreo03', 'mhServidorMcp005', 'mhAdjGuardar0008', 'mhAntivirusAdj09', 'mhRetencionAdj14'];
const CREDENCIALES = ['mailhubPgApp0001', 'mailhubPgRead001', 'mailhubMcpBearer', 'mailhubOllama001'];
let db = null;
let fallos = 0;

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const salida = (r) => `${r.stdout || ''}${r.stderr || ''}`.trim();
const envDe = (proyecto, archivo) => ({ ...process.env, COMPOSE_FILE: path.join(TMP, archivo), COMPOSE_PROJECT_NAME: proyecto });
const ENV = envDe(PROYECTO, 'compose.yml');
const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', env: ENV, cwd: TMP, maxBuffer: 64 * 1024 * 1024, ...opciones });
const compose = (...args) => docker(['compose', ...args]);

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

// Servicios del proyecto: postgres es solo un cliente (sleep) de la base de la prueba; n8n usa esa base con <base>_n8n.
// Los dos comparten la red de CLIENTE (network_mode container:), asi que ninguno anuncia el alias "postgres" en
// mailhub-pruebas-net, que es el del Postgres compartido.
const yaml = (proyecto, imagenPg, n8n) => `name: ${proyecto}
services:
  postgres:
    image: ${imagenPg}
    network_mode: ${JSON.stringify(`container:${CLIENTE}`)}
    entrypoint: ["sleep", "3600"]
    environment:
      PGHOST: postgres
      PGUSER: prueba
      PGPASSWORD: prueba-no-secreta
      PGDATABASE: ${db.base}
      POSTGRES_USER: prueba
      POSTGRES_DB: ${db.base}
  n8n:
    image: ${IMAGEN_N8N}
    network_mode: ${JSON.stringify(`container:${CLIENTE}`)}
    mem_limit: 1536m
${n8n}`;

// n8n del proyecto; sinBase: dormido y apuntando a una base que no existe, para que sus comandos de n8n fallen.
const n8n = ({ sinBase = false } = {}) => `${sinBase ? '    entrypoint: ["sleep", "3600"]\n' : ''}    environment:
      DB_TYPE: postgresdb
      DB_POSTGRESDB_HOST: postgres
      DB_POSTGRESDB_PORT: "5432"
      DB_POSTGRESDB_DATABASE: ${db.base}${sinBase ? '_no_existe' : ''}
      DB_POSTGRESDB_USER: ${db.roles.n8n.usuario}
      DB_POSTGRESDB_PASSWORD: ${JSON.stringify(db.roles.n8n.clave)}
      N8N_ENCRYPTION_KEY: ${CLAVE_N8N}
      GENERIC_TIMEZONE: America/Bogota
      N8N_DIAGNOSTICS_ENABLED: "false"
      N8N_VERSION_NOTIFICATIONS_ENABLED: "false"
      N8N_PERSONALIZATION_ENABLED: "false"
    volumes:
      - ${JSON.stringify(`${path.join(TMP, 'workflows')}:/import/workflows:ro`)}
      - /home/node/.n8n-files
`;

// .env fake: el bootstrap lo exige y crea las credenciales con estos valores (nunca el .env del stack).
const ENV_FAKE = [`N8N_ENCRYPTION_KEY=${CLAVE_N8N}`, 'POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=',
  'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader', 'MCP_BEARER_TOKEN=prueba-no-secreta-mcp', ''].join('\n');

// Las tres formas del bug: *> log, 2>&1 | Tee-Object y captura en variable. Asincrono: el healthz falso sigue respondiendo.
function ps(forma, args, env = ENV) {
  const log = path.join(TMP, `log-${crypto.randomBytes(3).toString('hex')}.txt`);
  const ruta = path.join(TMP, 'scripts', 'bootstrap.ps1').replace(/'/g, "''");
  const a = args.join(' ');
  const llamada = {
    archivo: `& '${ruta}' ${a} *> '${log}'`,
    tee: `& '${ruta}' ${a} 2>&1 | Tee-Object -FilePath '${log}' | Out-Null`,
    variable: `$x = & '${ruta}' ${a} 2>&1; $x | Out-File -FilePath '${log}' -Encoding utf8`,
    directo: `& '${ruta}' ${a}`,
  }[forma];
  return new Promise((resolver) => {
    const hijo = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `try { ${llamada}; exit 0 } catch { "EXCEPCION: $_" | Out-File -FilePath '${log}.exc' -Encoding utf8; exit 1 }`],
    { env, cwd: TMP, windowsHide: true });
    let texto = '';
    hijo.stdout.on('data', (d) => { texto += d; });
    hijo.stderr.on('data', (d) => { texto += d; });
    hijo.on('close', (status) => {
      // *> y Tee-Object escriben UTF-16 en PowerShell 5.1; la excepcion va aparte, en UTF-8.
      const leer = (f) => (fs.existsSync(f) ? fs.readFileSync(f).toString(fs.readFileSync(f)[0] === 0xff ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '') : '');
      resolver({ status, log: `${leer(log)}${leer(`${log}.exc`)}${texto}`.trim() });
    });
  });
}

const mostrar = (r) => console.log(r.log.split(/\r?\n/).filter(Boolean).map((l) => `      > ${l}`).join('\n').split(TMP).join('%TEMP%\\...'));
const progreso = /Container .*(Running|Started|Starting|Created)|Copying|Copied|Restarting|Restarted/;
const sinTemporales = () => !fs.readdirSync(os.tmpdir()).some((x) => /^mailhub-creds-/.test(x));
const credsEnN8n = (proyectoEnv = ENV) => /mailhub-creds/.test(spawnSync('docker', ['compose', 'exec', '-T', 'n8n', 'ls', '/tmp'],
  { encoding: 'utf8', env: proyectoEnv, cwd: TMP }).stdout || '');

async function n8nListo(ms = 300000) {
  const limite = Date.now() + ms;
  const LISTO = "fetch('http://127.0.0.1:5678/healthz/readiness').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))";
  for (;;) {
    if (compose('exec', '-T', 'n8n', 'node', '-e', LISTO).status === 0) return;
    if (Date.now() > limite) throw new Error(`el n8n del proyecto no respondio en ${ms / 1000} s: ${salida(compose('logs', '--tail', '30', 'n8n')).slice(-1500)}`);
    await dormir(2000);
  }
}

// healthz en 127.0.0.1:5678 para la espera del bootstrap, solo si el puerto esta libre (si no, ya responde alguien).
function healthzFalso() {
  return new Promise((resolver) => {
    const s = http.createServer((req, res) => { res.writeHead(req.url.startsWith('/healthz') ? 200 : 404); res.end('{"status":"ok"}'); });
    s.once('error', () => resolver(null));
    s.listen(5678, '127.0.0.1', () => resolver(s));
  });
}

// Asegura que docker compose ve solo los contenedores del proyecto efimero, nunca los del stack.
function salvaguarda(env, proyecto, esperados) {
  const ids = spawnSync('docker', ['compose', 'ps', '-aq'], { encoding: 'utf8', env, cwd: TMP }).stdout.trim().split(/\s+/).filter(Boolean);
  const nombres = ids.length ? docker(['inspect', '-f', '{{.Name}}', ...ids]).stdout.split(/\s+/).filter(Boolean) : [];
  if (ids.length !== esperados || !nombres.every((n) => n.startsWith(`/${proyecto}-`))) throw new Error(`docker compose no apunta al proyecto efimero: ${nombres.join(', ')}`);
}

function copiarArbol(origen, destino) {
  fs.cpSync(origen, destino, { recursive: true, filter: (f) => !/[\\/]node_modules([\\/]|$)/.test(f) });
}

async function preparar() {
  db = await E.crearBase('bootstrap-390', { migraciones: [] });
  const imagenPg = docker(['inspect', '-f', '{{.Config.Image}}', E.contenedor('postgres')]).stdout.trim();
  let r = docker(['run', '-d', '--name', CLIENTE, '--network', E.RED, '--memory', '64m',
    '--label', 'mailhub.pruebas=cliente-390', '--label', `mailhub.pruebas.pid=${process.pid}`, '--entrypoint', 'sleep', imagenPg, '3600']);
  if (r.status !== 0) throw new Error(`docker run del cliente: ${salida(r)}`);
  for (const d of ['workflows', 'sql']) copiarArbol(path.join(RAIZ, d), path.join(TMP, d));
  copiarArbol(SCRIPTS, path.join(TMP, 'scripts'));
  fs.writeFileSync(path.join(TMP, '.env'), ENV_FAKE.replace('POSTGRES_DB=', `POSTGRES_DB=${db.base}`));
  fs.writeFileSync(path.join(TMP, 'compose.yml'), yaml(PROYECTO, imagenPg, n8n()));
  // Proyecto que no arranca (imagen inexistente, sin red): "compose up -d" falla con codigo distinto de 0.
  fs.writeFileSync(path.join(TMP, 'compose-roto.yml'), `name: ${PROYECTO}-roto
services:
  n8n:
    image: mailhub-prueba-390-no-existe:0
    pull_policy: never
    network_mode: none
`);
  // Proyecto cuyo n8n no tiene base: import:credentials falla despues del "compose cp".
  fs.writeFileSync(path.join(TMP, 'compose-sin-base.yml'), yaml(`${PROYECTO}-sin-base`, imagenPg, n8n({ sinBase: true })));
  r = compose('up', '-d');
  if (r.status !== 0) throw new Error(`docker compose up fallo: ${salida(r)}`);
  salvaguarda(ENV, PROYECTO, 2);
  await n8nListo();
}

const consulta = (sql) => db.valor(sql);

async function main() {
  const t = Date.now();
  await preparar();
  console.log(`Proyecto compose efimero ${PROYECTO} (cliente de Postgres y n8n 2.42.6); base ${db.base} en el Postgres compartido`);
  console.log(`Scripts: ${path.relative(RAIZ, SCRIPTS) || SCRIPTS}; listo en ${((Date.now() - t) / 1000).toFixed(0)} s`);

  console.log('\n## bootstrap.ps1 completo con la salida redirigida a un archivo (*> log)');
  let r = await ps('archivo', []);
  mostrar(r);
  ok(r.status === 0 && /Listo\. Abre/.test(r.log), 'archivo: el bootstrap termina ("Listo.")', r.log);
  ok(progreso.test(r.log) && !/EXCEPCION|NativeCommandError/.test(r.log), 'archivo: el progreso de docker compose (stderr) va al log y no es un error');
  const creds = await consulta(`SELECT string_agg(id, ',' ORDER BY id) FROM credentials_entity WHERE id IN ('${CREDENCIALES.join("','")}');`);
  ok(creds === [...CREDENCIALES].sort().join(','), `credenciales importadas: ${creds}`);
  const wf = Number(await consulta('SELECT count(*) FROM workflow_entity;'));
  const enJson = fs.readdirSync(path.join(TMP, 'workflows')).filter((f) => /^\d.*\.json$/.test(f)).length;
  ok(wf >= enJson, `workflows importados: ${wf} (${enJson} JSON en workflows/)`);
  const activos = await consulta(`SELECT string_agg(id, ',' ORDER BY id) FROM workflow_entity WHERE active AND "activeVersionId" IS NOT NULL AND id IN ('${PUBLICADOS.join("','")}');`);
  ok(activos === [...PUBLICADOS].sort().join(','), `los ${PUBLICADOS.length} workflows que publica el bootstrap estan publicados`, activos);
  ok(Number(await consulta("SELECT count(*) FROM mail.schema_migrations;")) > 0, 'migrate.ps1 aplico las migraciones en la base de la prueba');
  ok(sinTemporales() && !credsEnN8n(), 'no queda el JSON de credenciales ni en %TEMP% ni en /tmp de n8n');
  await n8nListo();

  console.log('\n## Solo credenciales (-SkipWorkflows) con 2>&1 | Tee-Object y con $x = ... 2>&1');
  for (const forma of ['tee', 'variable']) {
    r = await ps(forma, ['-SkipWorkflows']);
    mostrar(r);
    ok(r.status === 0 && /Listo\. Abre/.test(r.log) && progreso.test(r.log) && !/EXCEPCION|NativeCommandError/.test(r.log),
      `${forma}: termina y el progreso de docker compose va a la salida sin ser un error`, r.log);
    ok(sinTemporales() && !credsEnN8n(), `${forma}: no queda el JSON de credenciales ni en %TEMP% ni en /tmp de n8n`);
  }

  console.log('\n## Un docker que falla sigue deteniendo el bootstrap con "Fallo: docker ..." (redirigido o no)');
  const roto = envDe(`${PROYECTO}-roto`, 'compose-roto.yml');
  for (const forma of ['directo', 'archivo']) {
    r = await ps(forma, [], roto);
    ok(r.status !== 0 && /Fallo: docker compose up -d/.test(r.log) && !/Esperando a que n8n/.test(r.log),
      `${forma}: "compose up -d" falla (imagen inexistente) y el bootstrap se detiene ahi`, r.log);
  }

  console.log('\n## El finally borra el JSON de credenciales aunque falle import:credentials, sin tapar el error');
  const sinBase = envDe(`${PROYECTO}-sin-base`, 'compose-sin-base.yml');
  r = await ps('archivo', ['-SkipWorkflows'], sinBase);
  mostrar(r);
  ok(r.status !== 0 && /Fallo: docker compose exec -T n8n n8n import:credentials/.test(r.log) && !/Listo\. Abre/.test(r.log),
    'archivo: import:credentials falla (n8n sin base) y el error que llega es el suyo', r.log);
  ok(/Copying|Copied/.test(r.log), 'antes del fallo, compose cp copio el JSON (su progreso tambien va al log)');
  ok(sinTemporales() && !credsEnN8n(sinBase), 'el finally borra el JSON de %TEMP% y de /tmp del n8n');
}

// docker rm -f -v de los contenedores de los proyectos y del cliente; sin "down -v" (#284).
function retirar() {
  const ids = docker(['ps', '-aq', '--filter', `name=^${PROYECTO}`]).stdout.trim().split(/\s+/).filter(Boolean);
  const vols = ids.length ? docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', ...ids]).stdout.trim().split(/\s+/).filter(Boolean) : [];
  if (ids.length) docker(['rm', '-f', '-v', ...ids]);
  for (const v of vols) if (docker(['volume', 'inspect', v]).status === 0) docker(['volume', 'rm', '-f', v]);
  const quedan = [
    ...docker(['ps', '-aq', '--filter', `name=^${PROYECTO}`]).stdout.trim().split(/\s+/).filter(Boolean),
    ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0),
    ...docker(['network', 'ls', '-q', '--filter', `name=^${PROYECTO}`]).stdout.trim().split(/\s+/).filter(Boolean),
  ];
  return { contenedores: ids.length, vols, quedan };
}

(async () => {
  const turno = await turnos.tomarTurno({ comando: `probar-bootstrap-redirigido ${PROYECTO}` });
  const healthz = await healthzFalso();
  console.log(`healthz de localhost:5678 para la espera del bootstrap: ${healthz ? 'el de la prueba (puerto libre)' : 'el que ya escucha en el puerto'}`);
  try {
    await main();
  } catch (error) {
    fallos++;
    console.log(`FALLO ${error.message}`);
  } finally {
    const r = retirar();
    ok(r.quedan.length === 0, `sin contenedores, volumenes ni redes de la prueba (${r.contenedores} contenedores con docker rm -f -v, ${r.vols.length} volumenes)`,
      `quedan: ${r.quedan.join(', ')}`);
    if (db) {
      await db.borrar().catch((e) => { fallos++; console.log(`FALLO borrar la base: ${e.message}`); });
      const queda = spawnSync('docker', ['exec', E.contenedor('postgres'), 'psql', '-U', 'prueba', '-d', 'postgres', '-At', '-c',
        `SELECT count(*) FROM pg_database WHERE datname = '${db.base}';`], { encoding: 'utf8' }).stdout.trim();
      ok(queda === '0', `sin la base ${db.base} ni sus roles`);
    }
    if (healthz) healthz.close();
    turno.liberar();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
