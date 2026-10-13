// Stack de una prueba en modo compartido (#396): lo que antes levantaba cada prueba con su propio docker compose
// (Postgres, n8n, ClamAV, Tika) pasa a ser una base t_<id> en el Postgres compartido, un n8n propio (con turno) y, para
// cada servicio que la prueba usa, un proxy TCP en su red privada con el nombre del servicio. Las pruebas siguen usando
// los mismos nombres de contenedor que antes (C.pg, C.n8n, C.tika, C.rest, C.clamd):
//   - C.pg es una pasarela: un contenedor con psql cuyo PGHOST es el Postgres compartido y cuyo POSTGRES_DB es la base
//     de la prueba, así que "docker exec C.pg psql -U ... -d <base>" y los scripts con -Container (migrate.ps1,
//     modo-estricto.ps1) funcionan sin cambios.
//   - C.tika, C.rest y C.clamd son los proxies: docker stop/start/pause sobre ellos simula la caída del servicio para el
//     n8n de la prueba (deja de resolver su nombre, como un contenedor parado) sin tocar el compartido. Si la prueba
//     para clamd, tiene además su propio clamav-rest (misma imagen y configuración que el perfil av) que llega a clamd
//     por su proxy. Para inspeccionar el servicio real (límites, memoria) usa S.real.
// Nunca toca el proyecto mailhub: todo lo que crea empieza por mailhub-pruebas-t-<id> y se borra en limpiar().
//
//   const S = await stackPrueba({ nombre: '10', servicios: ['clamav', 'tika'], parables: ['tika'], log });
//   try { ... S.C.pg, S.C.n8n, S.base ... } finally { await S.limpiar(); }
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const E = require('./entorno-compartido');

const PROXY = path.join(__dirname, 'proxy-tcp.js');
const IMAGEN_REST = 'benzino77/clamav-rest-api:1.6.16';
const CLAMD_RED = 'mailhub-pruebas-clamd';
// Servicio -> puerto, contenedor compartido al que apunta su proxy y red en la que está, y healthcheck del proxy.
const SERVICIOS = {
  postgres: { puerto: 5432, destino: E.contenedor('postgres'), red: E.RED, salud: 'tcp:127.0.0.1:5432' },
  'clamav-rest': { puerto: 8080, destino: E.contenedor('clamav-rest'), red: E.RED, salud: 'http://127.0.0.1:8080/api/v1/version' },
  tika: { puerto: 9998, destino: E.contenedor('tika'), red: E.RED, salud: 'http://127.0.0.1:9998/version' },
  clamd: { puerto: 3310, destino: E.contenedor('clamd'), red: CLAMD_RED, salud: 'tcp:127.0.0.1:3310' },
};

/** --efimero en la línea de órdenes (o MAILHUB_PRUEBAS_EFIMERAS=1): la prueba levanta su stack completo como antes. */
const efimero = () => process.argv.includes('--efimero') || process.env.MAILHUB_PRUEBAS_EFIMERAS === '1';

function ejecutar(cmd, args, { entrada, tiempo = 0 } = {}) {
  return new Promise((resolver) => {
    const hijo = require('child_process').execFile(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: tiempo, windowsHide: true },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, o) => ejecutar('docker', args, o);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * opciones:
 *   nombre     parte legible de la base y de los contenedores
 *   servicios  grupos compartidos que usa la prueba además de postgres: 'clamav', 'tika' (y 'dobles')
 *   parables   servicios que la prueba para o pausa: 'tika', 'clamav-rest', 'clamd' (los demás también van por proxy)
 *   n8n        true (por defecto): n8n propio en la red privada, sin credenciales ni workflows (los importa la prueba)
 *   n8nEnv     variables extra para ese n8n (p. ej. { EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all' })
 *   n8nMemoria límite de memoria de ese n8n (1536m por defecto; "n8n execute" corre en el mismo contenedor)
 *   migraciones  las de crearBase ([] por defecto: la prueba las aplica con migrate.ps1 -Container C.pg)
 *   semilla, agente, log
 * Devuelve { base, db, red, C, real, n8n, usuario(rol), credencial(rol), prefijo, etiquetas, registrar(nombre), limpiar() }.
 * usuario('mail_app') da el rol de login de la base para "psql -U" por la pasarela, y credencial('mail_app') el
 * { user, password } para las credenciales que importe la prueba en su n8n.
 */
async function stackPrueba(opciones = {}) {
  const log = opciones.log || (() => {});
  const grupos = ['postgres', ...(opciones.servicios || [])];
  const usa = new Set(['postgres']);
  if (grupos.includes('clamav')) usa.add('clamav-rest');
  if (grupos.includes('tika')) usa.add('tika');
  const parables = new Set(opciones.parables || []);
  if (parables.has('clamd')) usa.add('clamd');
  const conN8n = opciones.n8n !== false;
  const id = crypto.randomBytes(4).toString('hex');
  const prefijo = E.protegido(`mailhub-pruebas-t-${id}`);
  const red = prefijo;
  const etiquetas = ['--label', 'mailhub.pruebas=prueba', '--label', `mailhub.pruebas.pid=${process.pid}`, '--label', `mailhub.pruebas.creado=${Date.now()}`];
  const creados = [];
  let db = null;
  let n8n = null;
  let redCreada = false;
  const t = Date.now();

  const deshacerSync = () => {
    if (n8n) spawnSync('docker', ['rm', '-f', '-v', n8n.contenedor], { stdio: 'ignore', windowsHide: true });
    if (creados.length) spawnSync('docker', ['rm', '-f', '-v', ...creados], { stdio: 'ignore', windowsHide: true });
    if (redCreada) spawnSync('docker', ['network', 'rm', red], { stdio: 'ignore', windowsHide: true });
    if (db) spawnSync('docker', ['exec', E.contenedor('postgres'), 'psql', '-X', '-q', '-U', E.SUPERUSUARIO, '-d', 'postgres', '-c',
      `DROP DATABASE IF EXISTS ${db.base} WITH (FORCE);`, '-c', Object.values(db.roles).map((r) => `DROP ROLE IF EXISTS ${r.usuario};`).join(' ')],
    { stdio: 'ignore', windowsHide: true });
  };
  process.on('exit', deshacerSync);

  const limpiar = async () => {
    process.removeListener('exit', deshacerSync);
    const errores = [];
    if (n8n && !(await n8n.parar())) errores.push(n8n.contenedor);
    if (creados.length) await docker(['rm', '-f', '-v', ...creados], { tiempo: 120000 });
    if (redCreada && (await docker(['network', 'rm', red], { tiempo: 60000 })).status !== 0) errores.push(red);
    if (db) await E.borrarBase(db).catch((e) => errores.push(`${db.base}: ${e.message}`));
    const quedan = [
      ...(await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${prefijo}`])).out.split('\n'),
      ...(await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${prefijo}`])).out.split('\n'),
      ...(n8n ? (await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${n8n.contenedor}`])).out.split('\n') : []),
    ].map((x) => x.trim()).filter(Boolean);
    if (db) {
      const r = await docker(['exec', E.contenedor('postgres'), 'psql', '-X', '-At', '-U', E.SUPERUSUARIO, '-d', 'postgres', '-c',
        `SELECT datname FROM pg_database WHERE datname = '${db.base}' UNION ALL SELECT rolname FROM pg_roles WHERE rolname LIKE '${db.base}\\_%';`]);
      quedan.push(...r.out.split('\n').map((x) => x.trim()).filter(Boolean));
    }
    return { ok: errores.length === 0 && quedan.length === 0, quedan: [...new Set([...errores, ...quedan])] };
  };

  // Contenedor auxiliar en la red privada (y, si hace falta, en la del servicio compartido), con proxy-tcp.js copiado.
  async function auxiliar(nombre, args, { alias, redExtra, script } = {}) {
    const r = await docker(['create', '--name', nombre, ...etiquetas, '--network', red, ...(alias ? ['--network-alias', alias] : []),
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', ...args], { tiempo: 120000 });
    if (r.status !== 0) throw new Error(`docker create ${nombre}: ${r.err}`);
    creados.push(nombre);
    if (redExtra && (await docker(['network', 'connect', redExtra, nombre])).status !== 0) throw new Error(`docker network connect ${redExtra} ${nombre}`);
    if (script && (await docker(['cp', PROXY, `${nombre}:/tmp/proxy-tcp.js`])).status !== 0) throw new Error(`docker cp proxy-tcp.js ${nombre}`);
    const s = await docker(['start', nombre], { tiempo: 120000 });
    if (s.status !== 0) throw new Error(`docker start ${nombre}: ${s.err}`);
  }
  const salud = async (nombre) => (await docker(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', nombre])).out.trim();

  try {
    await E.asegurarEntorno({ servicios: grupos, semilla: opciones.semilla, log });
    db = await E.crearBase(opciones.nombre || 'prueba', { migraciones: opciones.migraciones ?? [], log });
    const rr = await docker(['network', 'create', '--internal', ...etiquetas, red]);
    if (rr.status !== 0) throw new Error(`docker network create ${red}: ${rr.err}`);
    redCreada = true;

    const C = { pg: `${prefijo}-pg` };
    // psql -U acepta el superusuario y los roles de la base (<base>_app, _reader y _n8n); mail_app y mail_reader no tienen login.
    const pgpass = [[E.SUPERUSUARIO, E.CLAVE_SUPERUSUARIO], ...Object.values(db.roles).map((r) => [r.usuario, r.clave])]
      .map(([u, c]) => `*:*:*:${u}:${c}`).join('\\n');
    await auxiliar(C.pg, ['--memory', '64m', '-e', `PGHOST=${E.contenedor('postgres')}`, '-e', 'PGPORT=5432', '-e', 'PGPASSFILE=/tmp/.pgpass',
      '-e', 'PGCLIENTENCODING=UTF8', '-e', `POSTGRES_USER=${E.SUPERUSUARIO}`, '-e', `POSTGRES_DB=${db.base}`,
      '--entrypoint', 'sh', E.imagenPostgres(), '-c', `printf '${pgpass}\\n' > /tmp/.pgpass && chmod 600 /tmp/.pgpass && exec sleep infinity`],
    { redExtra: E.RED });

    const proxies = [];
    // clamd antes que clamav-rest: el clamav-rest propio necesita llegar a clamd al arrancar.
    for (const s of ['postgres', 'clamd', 'tika', 'clamav-rest'].filter((x) => usa.has(x))) {
      const def = SERVICIOS[s];
      const propioRest = s === 'clamav-rest' && parables.has('clamd');
      const nombre = `${prefijo}-${s}`;
      if (propioRest) {
        await auxiliar(nombre, ['--memory', '256m', '--memory-swap', '256m', '--cpus', '1', '--pids-limit', '100', '--read-only',
          '--tmpfs', '/tmp:size=16m', '-e', 'NODE_ENV=production', '-e', 'APP_PORT=8080', '-e', 'APP_FORM_KEY=FILES',
          '-e', 'APP_MAX_FILE_SIZE=26214400', '-e', 'APP_MAX_FILES_NUMBER=1', '-e', 'CLAMD_IP=clamd', '-e', 'CLAMD_PORT=3310',
          '-e', 'CLAMD_TIMEOUT=120000', '--health-cmd',
          "node -e \"fetch('http://127.0.0.1:8080/api/v1/version').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))\"",
          '--health-interval', '30s', '--health-timeout', '10s', '--health-retries', '3', '--health-start-period', '1m',
          '--health-start-interval', '5s', IMAGEN_REST], { alias: s });
      } else {
        await auxiliar(nombre, ['--memory', '96m', '--memory-swap', '96m', '--entrypoint', 'node',
          '--health-cmd', `node /tmp/proxy-tcp.js --salud ${def.salud}`, '--health-interval', '5s', '--health-timeout', '5s',
          '--health-retries', '2', '--health-start-period', '30s', '--health-start-interval', '1s',
          E.IMAGEN_N8N, '/tmp/proxy-tcp.js', String(def.puerto), def.destino, String(def.puerto)], { alias: s, redExtra: def.red, script: true });
      }
      proxies.push(nombre);
    }
    C.postgres = `${prefijo}-postgres`;
    if (usa.has('clamav-rest')) C.rest = `${prefijo}-clamav-rest`;
    if (usa.has('tika')) C.tika = `${prefijo}-tika`;
    if (usa.has('clamd')) C.clamd = `${prefijo}-clamd`;
    const tSalud = Date.now();
    for (;;) {
      const estados = await Promise.all(proxies.map(async (p) => [p, await salud(p)]));
      if (estados.every(([, s]) => s === 'healthy')) break;
      if (Date.now() - tSalud > 240000) throw new Error(`servicios de la prueba sin salud: ${estados.map((x) => x.join(' ')).join(', ')}`);
      await dormir(1000);
    }

    if (conN8n) {
      n8n = await E.arrancarN8n({ base: db, red, servicios: grupos, credenciales: false, env: opciones.n8nEnv, memoria: opciones.n8nMemoria,
        agente: opciones.agente, log, semilla: opciones.semilla });
      C.n8n = n8n.contenedor;
    }
    log(`stack compartido de la prueba listo en ${((Date.now() - t) / 1000).toFixed(1)} s: base ${db.base}, red ${red}`
      + `${n8n ? `, ${n8n.contenedor} (${n8n.turno})` : ''}, servicios ${[...usa].join(', ')}${parables.size ? ` (parables: ${[...parables].join(', ')})` : ''}`);
    return {
      modo: 'compartido', base: db.base, db, red, C, n8n,
      // 'mail_app' / 'mail_reader' -> el rol de login de esta base (<base>_app / <base>_reader); otros nombres, sin cambios.
      usuario: (rol) => db.roles[rol]?.usuario ?? rol,
      credencial: (rol) => ({ user: db.roles[rol].usuario, password: db.roles[rol].clave }),
      real: { pg: E.contenedor('postgres'), rest: E.contenedor('clamav-rest'), clamd: E.contenedor('clamd'), tika: E.contenedor('tika') },
      // Para contenedores propios de la prueba (dobles) en la red privada: nombre con S.prefijo, etiquetas y registrar()
      // para que limpiar() los borre antes que la red.
      prefijo, etiquetas, registrar: (nombre) => { creados.push(nombre); },
      limpiar,
    };
  } catch (e) {
    await limpiar().catch(() => {});
    throw e;
  }
}

module.exports = { stackPrueba, efimero, SERVICIOS };
