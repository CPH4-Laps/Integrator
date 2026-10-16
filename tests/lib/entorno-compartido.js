#!/usr/bin/env node
// Entorno de pruebas compartido (#396): Postgres, ClamAV y Tika del proyecto mailhub-pruebas (docker-compose.pruebas.yml),
// uno solo para todas las pruebas, y lo mínimo propio por prueba: una base t_<id> y, si hace falta, un n8n unido a
// mailhub-pruebas-net con los workflows de la rama actual (como mucho 3 a la vez en la máquina, o 4 con memoria libre: tests/lib/turnos.js).
// Nunca toca el proyecto mailhub real: todos los contenedores, redes y volúmenes que maneja empiezan por mailhub-pruebas.
//
//   const E = require('../lib/entorno-compartido');
//   await E.asegurarEntorno({ servicios: ['postgres', 'clamav', 'tika'] });
//   const db = await E.crearBase('prueba-09', { migraciones: 'todas' });
//   const n8n = await E.arrancarN8n({ base: db, workflows: ['09-antivirus-adjuntos.json'], publicar: ['mhAntivirusAdj09'] });
//   try { ... await n8n.ejecutarWorkflow('mhAntivirusAdj09') ... await db.valor('SELECT ...', 'mail_app') ... }
//   finally { await n8n.parar(); await E.borrarBase(db); }
//
// CLI: node tests/lib/entorno-compartido.js estado | levantar [--con postgres,clamav,tika,dobles] | recrear | parar | limpiar
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { esperarPublicacion } = require('./publicacion-n8n');
const turnos = require('./turnos');

const RAIZ = path.resolve(__dirname, '..', '..');
const PROYECTO = 'mailhub-pruebas';
const RED = 'mailhub-pruebas-net';
const contenedor = (servicio) => `${PROYECTO}-${servicio}-1`;
const VOLUMEN_FIRMAS = 'mailhub-pruebas-firmas-clamav';
const SEMILLA_POR_DEFECTO = 'mailhub-prueba-firmas';
const IMAGEN_CLAMAV = 'clamav/clamav:1.5.4_base';
const IMAGEN_N8N = `docker.n8n.io/n8nio/n8n:${process.env.N8N_VERSION || '2.42.6'}`;
// Superusuario del servidor (contraseña fija en docker-compose.pruebas.yml): solo lo usa esta librería, con docker exec,
// para preparar y borrar bases y roles (y las pruebas, para inspeccionar). Los n8n de prueba y sus credenciales no lo usan.
// La clave solo la usa la pasarela psql de tests/lib/stack-prueba.js, que entra por TCP y no por docker exec.
const SUPERUSUARIO = 'prueba';
const CLAVE_SUPERUSUARIO = 'prueba-no-secreta';
// Cada base tiene sus propios roles de login, con contraseña aleatoria y CONNECT solo en ella:
//   <base>_app    miembro de mail_app (hereda los GRANT de init.sql y las migraciones)
//   <base>_reader miembro de mail_reader
//   <base>_n8n    dueño de la base, sin superusuario: lo usa el n8n de la prueba para sus propias tablas
// mail_app y mail_reader son roles de grupo globales sin CONNECT en ninguna base de prueba.
const SUFIJOS = { mail_app: 'app', mail_reader: 'reader', n8n: 'n8n' };
const CREDENCIALES = [
  { id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', rol: 'mail_app' },
  { id: 'mailhubPgRead001', name: 'Postgres mailhub (solo lectura)', rol: 'mail_reader' },
];
const dirTurnos = () => process.env.MAILHUB_TURNOS_DIR || turnos.DIR_POR_DEFECTO;
// Copia estable de los archivos que el compose monta por ruta: si fuera la del worktree que lo levantó, borrar ese
// worktree dejaría a clamd sin configuración al reiniciarse. Se copia la primera vez; "recrear" la actualiza.
const DIR_ENTORNO = process.env.MAILHUB_ENTORNO_DIR || path.join(path.dirname(dirTurnos()), 'entorno-pruebas');
const ARCHIVOS_ENTORNO = ['docker-compose.pruebas.yml', 'config/clamav/clamd.conf', 'config/clamav/freshclam.conf', 'tests/av/clamav-falso.js'];
// Grupo -> contenedores que deben estar sanos y servicios que se levantan (depends_on arrastra freshclam y clamd).
const GRUPOS = {
  postgres: { salud: ['postgres'], objetivo: ['postgres'] },
  clamav: { salud: ['freshclam', 'clamd', 'clamav-rest'], objetivo: ['clamav-rest'] },
  tika: { salud: ['tika'], objetivo: ['tika'] },
  dobles: { salud: ['clamav-falso'], objetivo: ['clamav-falso'] },
};
const POR_DEFECTO = ['postgres', 'clamav', 'tika'];

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function ejecutar(cmd, args, { entrada, tiempo = 0, env } = {}) {
  return new Promise((resolver) => {
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: tiempo, windowsHide: true, env: env || process.env },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, opciones) => ejecutar('docker', args, opciones);

// Toda orden destructiva pasa por aquí: solo objetos del proyecto de pruebas.
function protegido(nombre) {
  if (!/^mailhub-pruebas-[a-z0-9-]+$/.test(nombre)) throw new Error(`negado: ${nombre} no es del entorno de pruebas`);
  return nombre;
}

function imagenPostgres() {
  if (process.env.PRUEBAS_POSTGRES_IMAGEN) return process.env.PRUEBAS_POSTGRES_IMAGEN;
  try {
    const compose = fs.readFileSync(path.join(RAIZ, 'docker-compose.yml'), 'utf8');
    const m = /^ {2}postgres:\r?\n(?: {4}.*\r?\n)*? {4}image:\s*(\S+)/m.exec(compose);
    if (m && !m[1].includes('$')) return m[1];
  } catch { /* sin docker-compose.yml */ }
  return 'postgres:17-alpine';
}

function compose(args, opciones = {}) {
  const archivo = path.join(DIR_ENTORNO, 'docker-compose.pruebas.yml');
  const base = fs.existsSync(archivo) ? ['-f', archivo, '--project-directory', DIR_ENTORNO] : [];
  return docker(['compose', ...base, '-p', PROYECTO, ...args],
    { ...opciones, env: { ...process.env, PRUEBAS_POSTGRES_IMAGEN: imagenPostgres() } });
}

function normalizarGrupos(servicios) {
  const lista = [...new Set(servicios || POR_DEFECTO)];
  for (const g of lista) if (!GRUPOS[g]) throw new Error(`servicio desconocido: ${g} (usa ${Object.keys(GRUPOS).join(', ')})`);
  return lista;
}

async function estadoContenedores(nombres) {
  const r = await docker(['inspect', '-f',
    '{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.Config.Image}}', ...nombres]);
  const vistos = new Map(r.out.split('\n').filter(Boolean).map((l) => {
    const [nombre, estado, salud, imagen] = l.trim().split('|');
    return [nombre.replace(/^\//, ''), { estado, salud, imagen }];
  }));
  return nombres.map((nombre) => {
    const v = vistos.get(nombre);
    return v ? { nombre, existe: true, ...v, sano: v.estado === 'running' && (v.salud === 'healthy' || v.salud === '') }
      : { nombre, existe: false, estado: 'ausente', sano: false };
  });
}

function prepararDirEntorno(sobrescribir, log) {
  const distintos = [];
  for (const rel of ARCHIVOS_ENTORNO) {
    const origen = path.join(RAIZ, rel);
    const destino = path.join(DIR_ENTORNO, rel);
    if (!fs.existsSync(origen)) throw new Error(`falta ${rel} en ${RAIZ}`);
    if (fs.existsSync(destino) && !sobrescribir) {
      if (!fs.readFileSync(origen).equals(fs.readFileSync(destino))) distintos.push(rel);
      continue;
    }
    fs.mkdirSync(path.dirname(destino), { recursive: true });
    fs.copyFileSync(origen, destino);
  }
  if (distintos.length) {
    log(`aviso: el entorno compartido usa su copia de ${distintos.join(', ')} (${DIR_ENTORNO}), distinta de esta rama; `
      + 'para aplicar la de la rama: node tests/lib/entorno-compartido.js recrear');
  }
}

async function comprobarImagenPostgres() {
  const imagen = imagenPostgres();
  if ((await docker(['image', 'inspect', '--format', '{{.Id}}', imagen])).status === 0) return;
  if (!imagen.startsWith('mailhub-')) return;
  throw new Error(`la imagen ${imagen} (docker-compose.yml de la rama) no existe en local. Construyela con `
    + '"docker compose build postgres" en el repo (solo crea la imagen) o fija otra con PRUEBAS_POSTGRES_IMAGEN.');
}

// Firmas de ClamAV: si el volumen del entorno no existe, se copian de una semilla (sin descarga). Nunca del stack real.
async function sembrarFirmas(semilla, log) {
  if ((await docker(['volume', 'inspect', VOLUMEN_FIRMAS])).status === 0) return;
  const origen = semilla || process.env.PRUEBAS_SEMILLA_FIRMAS || SEMILLA_POR_DEFECTO;
  if (/^mailhub_/.test(origen)) throw new Error(`negado: ${origen} es un volumen del stack real`);
  if ((await docker(['volume', 'inspect', origen])).status !== 0) { log(`sin semilla de firmas (${origen}): freshclam las descargara`); return; }
  await docker(['volume', 'create', '--label', `com.docker.compose.project=${PROYECTO}`, '--label', 'com.docker.compose.volume=firmas',
    '--label', 'mailhub.pruebas=compartido', VOLUMEN_FIRMAS]);
  const r = await docker(['run', '--rm', '--network', 'none', '-v', `${origen}:/de:ro`, '-v', `${VOLUMEN_FIRMAS}:/a`, '--entrypoint', 'cp',
    IMAGEN_CLAMAV, '-a', '/de/.', '/a/'], { tiempo: 300000 });
  if (r.status !== 0) throw new Error(`no se pudieron copiar las firmas de ${origen}: ${r.err}`);
  log(`firmas copiadas de ${origen} (sin descarga)`);
}

/**
 * Levanta lo que falte del entorno compartido. Idempotente y seguro entre procesos: si todo está sano no llama a
 * docker compose; si no, un solo proceso a la vez ejecuta "up --no-recreate" (nunca recrea contenedores en uso).
 * opciones: servicios (postgres, clamav, tika, dobles; por defecto los tres primeros), semilla (volumen de firmas), log.
 */
async function asegurarEntorno(opciones = {}) {
  const log = opciones.log || (() => {});
  const grupos = normalizarGrupos(opciones.servicios);
  const nombres = grupos.flatMap((g) => GRUPOS[g].salud.map(contenedor));
  const t = Date.now();
  let estado = await estadoContenedores(nombres);
  if (estado.every((c) => c.sano)) return { levantado: false, ms: Date.now() - t, estado };
  return turnos.conCandado(path.join(dirTurnos(), 'entorno.lock'), async () => {
    estado = await estadoContenedores(nombres);
    if (estado.every((c) => c.sano)) return { levantado: false, ms: Date.now() - t, estado };
    log(`entorno compartido: ${estado.filter((c) => !c.sano).map((c) => `${c.nombre} ${c.estado}${c.salud ? `/${c.salud}` : ''}`).join(', ')}`);
    prepararDirEntorno(false, log);
    if (grupos.includes('postgres') && !estado.find((c) => c.nombre === contenedor('postgres')).existe) await comprobarImagenPostgres();
    if (grupos.includes('clamav')) await sembrarFirmas(opciones.semilla, log);
    for (const c of estado) if (c.estado === 'running' && c.salud === 'unhealthy') await docker(['restart', protegido(c.nombre)], { tiempo: 120000 });
    const perfiles = grupos.includes('dobles') ? ['--profile', 'dobles'] : [];
    const up = await compose([...perfiles, 'up', '-d', '--no-recreate', '--wait', '--wait-timeout', '1500',
      ...grupos.flatMap((g) => GRUPOS[g].objetivo)], { tiempo: 1600000 });
    if (up.status !== 0) throw new Error(`docker compose up del entorno de pruebas fallo:\n${(up.err || up.out).trim().slice(-2000)}`);
    estado = await estadoContenedores(nombres);
    log(`entorno compartido sano en ${((Date.now() - t) / 1000).toFixed(1)} s`);
    return { levantado: true, ms: Date.now() - t, estado };
  }, { caducaMs: 30 * 60000, esperaMaxMs: 30 * 60000, pausaMs: 1000 });
}

// ---------------------------------------------------------------------------------------------------------------
// Bases por prueba
// ---------------------------------------------------------------------------------------------------------------
async function psql(base, texto, { usuario = SUPERUSUARIO, tiempo = 600000 } = {}) {
  const r = await docker(['exec', '-i', '-e', 'PGCLIENTENCODING=UTF8', contenedor('postgres'), 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1',
    '-U', usuario, '-d', base], { entrada: texto, tiempo });
  return { ok: r.status === 0, out: r.out.trim(), err: r.err.trim() };
}
async function valor(base, texto, usuario) {
  const r = await psql(base, texto, { usuario });
  if (!r.ok) throw new Error(`SQL en ${base} (${usuario || SUPERUSUARIO}): ${r.err}`);
  return r.out;
}

// mail_app y mail_reader son roles de grupo globales del servidor (los GRANT de init.sql van a ellos): se crean una vez,
// sin login, serializado con un candado consultivo. Nadie se conecta con ellos: cada base da CONNECT solo a sus roles.
async function asegurarRoles() {
  await valor('postgres', `SELECT pg_advisory_lock(396396);
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_app') THEN CREATE ROLE mail_app NOLOGIN; END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_reader') THEN CREATE ROLE mail_reader NOLOGIN; END IF;
  -- Entornos creados antes de los roles por base: mail_app y mail_reader tenían login. Se les quita en cuanto no queda
  -- ninguna base antigua que les dé CONNECT (las pruebas en marcha con el código anterior terminan antes).
  IF NOT EXISTS (SELECT FROM pg_database WHERE datname LIKE 't\\_%'
                 AND (has_database_privilege('mail_app', oid, 'CONNECT') OR has_database_privilege('mail_reader', oid, 'CONNECT'))) THEN
    ALTER ROLE mail_app NOLOGIN PASSWORD NULL;
    ALTER ROLE mail_reader NOLOGIN PASSWORD NULL;
  END IF;
END $$;
SELECT pg_advisory_unlock(396396);`);
}

const rolesDe = (base) => Object.fromEntries(Object.entries(SUFIJOS).map(([k, s]) => [k, `${base}_${s}`]));

// Borra los roles de una base (ya borrada o a punto de borrarse). Sin objetos fuera de su base, DROP ROLE basta.
async function borrarRoles(base) {
  const roles = Object.values(rolesDe(base));
  await valor('postgres', roles.map((r) => `DROP ROLE IF EXISTS ${r};`).join('\n'));
}

// sql/init.sql de la rama sin los CREATE ROLE (globales; fallarían en la segunda base) ni los \getenv de sus contraseñas.
function initSinRoles() {
  let texto = fs.readFileSync(path.join(RAIZ, 'sql', 'init.sql'), 'utf8').replace(/^\uFEFF/, '');
  let roles = 0;
  texto = texto.replace(/^CREATE ROLE (mail_app|mail_reader) LOGIN PASSWORD :'[a-z_]+';[ \t]*\r?$/gm, (m, rol) => {
    roles++;
    return `-- ${rol}: rol global del servidor de pruebas (tests/lib/entorno-compartido.js)`;
  });
  texto = texto.replace(/^\\getenv mail_(app|reader)_password .*$/gm, '-- \\getenv omitido');
  if (roles !== 2) throw new Error(`sql/init.sql ha cambiado: se esperaban 2 CREATE ROLE de mail_app y mail_reader y hay ${roles}`);
  return texto;
}

function resolverMigraciones(seleccion = 'todas') {
  const dir = path.join(RAIZ, 'sql', 'migrations');
  const todas = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{3}-[a-z0-9][a-z0-9-]*\.sql$/.test(f)).sort() : [];
  if (seleccion === 'todas') return todas;
  return [].concat(seleccion || []).map((m) => {
    const s = String(m);
    const f = todas.find((x) => x === s || x === `${s}.sql` || (/^\d{1,3}$/.test(s) && x.startsWith(`${s.padStart(3, '0')}-`)));
    if (!f) throw new Error(`migracion no encontrada en sql/migrations: ${s}`);
    return f;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Plantilla de n8n (#465): una base con init.sql y las migraciones de n8n ya aplicadas, de la que crearBase clona cada
// base de prueba (CREATE DATABASE ... TEMPLATE) para que su n8n no tenga que migrar una base vacía (90-110 s).
// Nombre: plantilla_n8n_<versión>_<huella>; la huella cubre la imagen de n8n y init.sql, así que un cambio de
// cualquiera de los dos usa otra plantilla y nunca una vieja. Las tablas de n8n son de <plantilla>_n8n hasta que
// crearBase las pasa a <base>_n8n (REASSIGN OWNED). Se genera una vez, con candado entre procesos y turno de n8n, y
// queda con ALLOW_CONNECTIONS false: nadie se conecta a ella y el clonado no choca con sesiones abiertas.
// limpiarHuerfanas no la toca; "limpiar" borra las de otra huella sin uso en 24 h.
// ---------------------------------------------------------------------------------------------------------------
const PREFIJO_PLANTILLA = 'plantilla_n8n_';

function nombrePlantilla({ imagen = IMAGEN_N8N, init, sal = process.env.PRUEBAS_PLANTILLA_SAL || '' } = {}) {
  const texto = (init ?? initSinRoles()).replace(/\r\n/g, '\n');
  const version = imagen.includes(':') ? imagen.split(':').pop() : 'latest';
  const huella = crypto.createHash('sha256').update(`${imagen}\n${sal}\n${texto}`).digest('hex').slice(0, 12);
  return { nombre: `${PREFIJO_PLANTILLA}${version.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 20)}_${huella}`, huella, version, imagen };
}

async function leerPlantillas() {
  const r = await psql('postgres', `SELECT datname || '|' || datallowconn || '|' || coalesce(shobj_description(oid, 'pg_database'), '')
  FROM pg_database WHERE datname LIKE '${PREFIJO_PLANTILLA.replace(/_/g, '\\_')}%';`);
  return (r.ok ? r.out.split('\n').filter(Boolean) : []).map((l) => {
    const [nombre, conexiones, ...resto] = l.split('|');
    let meta = {};
    try { meta = JSON.parse(resto.join('|')); } catch { /* sin metadatos: a medio crear */ }
    return { nombre, conexiones: conexiones === 't', ...meta };
  });
}
const plantillaLista = (p, existentes) => existentes.find((x) => x.nombre === p.nombre && x.lista === true && x.huella === p.huella);
const comentarPlantilla = (nombre, meta) => valor('postgres', `COMMENT ON DATABASE ${nombre} IS '${JSON.stringify(meta).replace(/'/g, "''")}';`);

async function borrarPlantilla(nombre) {
  if (!new RegExp(`^${PREFIJO_PLANTILLA}[a-z0-9_]{1,45}$`).test(nombre)) throw new Error(`negado: ${nombre} no es una plantilla de n8n`);
  await valor('postgres', `DROP DATABASE IF EXISTS ${nombre} WITH (FORCE);`);
  // Si alguna base clonada aún tuviera objetos suyos (REASSIGN fallido), el rol se queda: no estorba.
  await psql('postgres', `DROP ROLE IF EXISTS ${nombre}_n8n;`);
}

async function generarPlantilla(p, { log = () => {}, agente } = {}) {
  const t = Date.now();
  const rol = `${p.nombre}_n8n`;
  const clave = crypto.randomBytes(18).toString('base64url');
  const meta = { plantilla: 'n8n', huella: p.huella, imagen: p.imagen, creada: new Date().toISOString(), lista: false,
    agente: process.env.MAILHUB_AGENTE || os.userInfo().username, rama: RAIZ.split(path.sep).pop() };
  log(`generando la plantilla ${p.nombre} (init.sql y migraciones de n8n ${p.version}; solo la primera vez)`);
  await valor('postgres', `DROP DATABASE IF EXISTS ${p.nombre} WITH (FORCE);
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = '${rol}') THEN ALTER ROLE ${rol} LOGIN PASSWORD '${clave}';
  ELSE CREATE ROLE ${rol} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${clave}'; END IF;
END $$;`);
  await valor('postgres', `CREATE DATABASE ${p.nombre} OWNER ${rol};`);
  await comentarPlantilla(p.nombre, meta);
  await valor('postgres', `REVOKE ALL ON DATABASE ${p.nombre} FROM PUBLIC;`);
  const r = await psql(p.nombre, initSinRoles());
  if (!r.ok) throw new Error(`plantilla, sql/init.sql: ${r.err}`);
  const turno = await turnos.tomarTurno({ agente, comando: `plantilla de n8n ${p.nombre}`,
    alEsperar: (e) => log(`esperando turno de n8n para la plantilla (${e.filter((s) => !s.libre).map((s) => s.agente).join(', ')})`) });
  const nombre = protegido(`${PROYECTO}-n8n-plantilla-${crypto.randomBytes(4).toString('hex')}`);
  const quitar = () => spawnSync('docker', ['rm', '-f', '-v', nombre], { stdio: 'ignore', windowsHide: true });
  process.on('exit', quitar);
  try {
    const env = { DB_TYPE: 'postgresdb', DB_POSTGRESDB_HOST: 'postgres', DB_POSTGRESDB_PORT: '5432', DB_POSTGRESDB_DATABASE: p.nombre,
      DB_POSTGRESDB_USER: rol, DB_POSTGRESDB_PASSWORD: clave, N8N_ENCRYPTION_KEY: '0'.repeat(32), GENERIC_TIMEZONE: 'America/Bogota',
      TZ: 'America/Bogota', N8N_DIAGNOSTICS_ENABLED: 'false', N8N_VERSION_NOTIFICATIONS_ENABLED: 'false' };
    const run = await docker(['run', '-d', '--name', nombre, '--network', RED,
      '--label', 'mailhub.pruebas=n8n', '--label', `mailhub.pruebas.pid=${process.pid}`, '--label', `mailhub.pruebas.creado=${Date.now()}`,
      '--label', `mailhub.pruebas.base=${p.nombre}`, '--memory', '1536m', '--memory-swap', '1536m', '--cpus', '2',
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), p.imagen], { tiempo: 120000 });
    if (run.status !== 0) throw new Error(`docker run del n8n de la plantilla: ${run.err}`);
    for (;;) {
      if ((await docker(['exec', nombre, 'node', '-e', LISTO])).status === 0) break;
      const [c] = await estadoContenedores([nombre]);
      if (c.estado !== 'running') throw new Error(`el n8n de la plantilla termino (${c.estado}): ${(await docker(['logs', '--tail', '30', nombre])).err.slice(-1500)}`);
      if (Date.now() - t > 600000) throw new Error('el n8n de la plantilla no termino de migrar en 10 min');
      await dormir(1000);
    }
    await docker(['stop', '-t', '30', nombre], { tiempo: 90000 });
  } finally {
    quitar();
    process.removeListener('exit', quitar);
    turno.liberar();
  }
  const tablas = Number(await valor(p.nombre, `SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tableowner = '${rol}';`));
  const migradas = Number(await valor(p.nombre, 'SELECT count(*) FROM public.migrations;').catch(() => '0'));
  if (!tablas || !migradas) throw new Error(`la plantilla no tiene las tablas de n8n (${tablas} tablas, ${migradas} migraciones)`);
  await valor('postgres', `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${p.nombre}' AND pid <> pg_backend_pid();
ALTER DATABASE ${p.nombre} OWNER TO ${SUPERUSUARIO};
ALTER DATABASE ${p.nombre} WITH ALLOW_CONNECTIONS false;
ALTER ROLE ${rol} NOLOGIN PASSWORD NULL;`);
  await comentarPlantilla(p.nombre, { ...meta, lista: true, tablas, migraciones: migradas, usada: new Date().toISOString() });
  log(`plantilla ${p.nombre} lista en ${((Date.now() - t) / 1000).toFixed(1)} s (${tablas} tablas y ${migradas} migraciones de n8n)`);
}

/**
 * Devuelve la plantilla de n8n de esta rama ({ nombre, huella, version, imagen, generada }), generándola si falta. Un
 * solo proceso la genera; los demás esperan al candado y la reutilizan. Una a medio crear (proceso muerto) se rehace.
 */
async function asegurarPlantillaN8n(opciones = {}) {
  const p = nombrePlantilla();
  if (plantillaLista(p, await leerPlantillas())) return { ...p, generada: false };
  await asegurarEntorno({ servicios: ['postgres'], log: opciones.log, semilla: opciones.semilla });
  await asegurarRoles();
  return turnos.conCandado(path.join(dirTurnos(), `${p.nombre}.lock`), async () => {
    if (plantillaLista(p, await leerPlantillas())) return { ...p, generada: false };
    try {
      await generarPlantilla(p, opciones);
    } catch (e) {
      await borrarPlantilla(p.nombre).catch(() => {});
      throw e;
    }
    return { ...p, generada: true };
  }, { caducaMs: 60 * 60000, esperaMaxMs: 60 * 60000, pausaMs: 1000 });
}

/**
 * Borra las plantillas de otra huella (otra versión de n8n u otro init.sql) sin uso en edadMinMs (24 h por defecto).
 * nombres: limita la limpieza a esas plantillas (las pruebas, para no tocar las de otras ramas).
 */
async function limpiarPlantillas({ edadMinMs = 24 * 3600000, nombres, log = () => {} } = {}) {
  const actual = nombrePlantilla().nombre;
  const borradas = [];
  for (const p of await leerPlantillas()) {
    if (p.nombre === actual || (nombres && !nombres.includes(p.nombre))) continue;
    // Sin metadatos puede estar recién creada por otro proceso (antes de su COMMENT): se deja; su asegurar la rehace.
    if (!p.usada && !p.creada) continue;
    const uso = Date.parse(p.usada || p.creada) || 0;
    if (Date.now() - uso < edadMinMs) continue;
    await borrarPlantilla(p.nombre).then(() => borradas.push(p.nombre), (e) => log(`no se pudo borrar ${p.nombre}: ${e.message}`));
  }
  if (borradas.length) log(`plantillas de n8n borradas: ${borradas.join(', ')}`);
  return borradas;
}

const nombreBase = (b) => {
  const n = typeof b === 'string' ? b.split('/').pop() : b?.base;
  if (!/^t_[a-z0-9_]{1,60}$/.test(n || '')) throw new Error(`negado: ${n} no es una base de prueba (t_<id>)`);
  return n;
};

/**
 * Crea una base t_<nombre>_<hex> con sql/init.sql y las migraciones indicadas ('todas' por defecto, [] ninguna, o una
 * lista: ['001-adjuntos', '004'] ...), registradas en mail.schema_migrations como hace scripts/migrate.ps1.
 * Crea también sus roles <base>_app, <base>_reader y <base>_n8n (ver SUFIJOS), que borrarBase elimina.
 * Por defecto la clona de la plantilla de n8n (init.sql y las tablas de n8n ya migradas, de <base>_n8n): su n8n arranca
 * sin migrar. plantillaN8n: false (o PRUEBAS_PLANTILLA_N8N=0) crea la base vacía con init.sql, como antes. Si la
 * plantilla no se puede generar, avisa y crea la base sin ella.
 * opciones: migraciones, plantillaN8n, pidDueno (proceso del que depende la vida de la base; por defecto este), semilla, log.
 * Devuelve { base, plantilla (nombre o null), roles, url (<base>_app), urlLector, urlN8n, sql(), valor(), filas(), borrar() };
 * String(db) es la url.
 * En sql/valor/filas, 'mail_app' y 'mail_reader' se traducen a los roles de la base; sin usuario, superusuario.
 * Las url usan el host "postgres" de mailhub-pruebas-net (para n8n u otros contenedores de la red).
 */
async function crearBase(nombre = 'prueba', opciones = {}) {
  const log = opciones.log || (() => {});
  const t = Date.now();
  await asegurarEntorno({ servicios: ['postgres'], log, semilla: opciones.semilla });
  await asegurarRoles();
  await limpiarHuerfanas({ log }).catch(() => {});
  const migraciones = resolverMigraciones(opciones.migraciones ?? 'todas');
  const init = initSinRoles();
  const slug = String(nombre).toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'prueba';
  const base = `t_${slug}_${crypto.randomBytes(4).toString('hex')}`;
  // pidDueno: el proceso que vive mientras se usa la base (por defecto este); si muere, limpiarHuerfanas la recoge.
  const meta = JSON.stringify({ pid: Number(opciones.pidDueno) || process.pid, agente: process.env.MAILHUB_AGENTE || os.userInfo().username,
    creada: new Date().toISOString(), nombre: String(nombre).slice(0, 80), rama: RAIZ.split(path.sep).pop() }).replace(/'/g, "''");
  const roles = rolesDe(base);
  const claves = Object.fromEntries(Object.values(roles).map((r) => [r, crypto.randomBytes(18).toString('base64url')]));
  let plantilla = null;
  if (opciones.plantillaN8n !== false && process.env.PRUEBAS_PLANTILLA_N8N !== '0') {
    plantilla = await asegurarPlantillaN8n({ log, agente: opciones.agente, semilla: opciones.semilla })
      .catch((e) => { log(`aviso: sin plantilla de n8n, la base se crea vacia y su n8n migrara (${e.message})`); return null; });
  }
  // La base antes que sus roles: limpiarHuerfanas solo borra roles cuya base ya no existe.
  await valor('postgres', `CREATE DATABASE ${base}${plantilla ? ` TEMPLATE ${plantilla.nombre}` : ''};`);
  try {
    // Permisos por base: solo sus tres roles (y el superusuario) se conectan a ella; ni PUBLIC ni mail_app/mail_reader.
    await valor('postgres', `COMMENT ON DATABASE ${base} IS '${meta}';
CREATE ROLE ${roles.n8n} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${claves[roles.n8n]}';
CREATE ROLE ${roles.mail_app} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT PASSWORD '${claves[roles.mail_app]}' IN ROLE mail_app;
CREATE ROLE ${roles.mail_reader} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT PASSWORD '${claves[roles.mail_reader]}' IN ROLE mail_reader;
ALTER DATABASE ${base} OWNER TO ${roles.n8n};
REVOKE ALL ON DATABASE ${base} FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE ${base} TO ${roles.mail_app}, ${roles.mail_reader};`);
    let r = plantilla ? await psql(base, `REASSIGN OWNED BY ${plantilla.nombre}_n8n TO ${roles.n8n};`) : await psql(base, init);
    if (!r.ok) throw new Error(plantilla ? `REASSIGN OWNED de la plantilla: ${r.err}` : `sql/init.sql: ${r.err}`);
    if (plantilla) {
      const p = (await leerPlantillas()).find((x) => x.nombre === plantilla.nombre);
      if (p) await comentarPlantilla(p.nombre, { ...p, nombre: undefined, conexiones: undefined, usada: new Date().toISOString() }).catch(() => {});
    }
    if (migraciones.length) {
      await valor(base, 'SET client_min_messages = warning;\nCREATE TABLE IF NOT EXISTS mail.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());');
      for (const f of migraciones) {
        const cuerpo = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', f), 'utf8').replace(/^\uFEFF/, '');
        r = await psql(base, `BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('${f.replace(/\.sql$/, '')}');\n${cuerpo}\n;COMMIT;\n`);
        if (!r.ok) throw new Error(`migracion ${f}: ${r.err}`);
      }
    }
    // Stacks de prueba: permiten cuentas .test en upsert_email (#766). El stack real deja allow_reserved_accounts=off.
    if (migraciones.some((f) => f.startsWith('027-') || f.startsWith('005-'))) {
      await valor(base, `INSERT INTO mail.settings (key, value) VALUES ('allow_reserved_accounts', 'on')
ON CONFLICT (key) DO UPDATE SET value = 'on', updated_at = now();`).catch(() => {});
    }
  } catch (e) {
    await borrarBase(base).catch(() => {});
    throw e;
  }
  log(`base ${base} creada ${plantilla ? `de la plantilla ${plantilla.nombre}` : 'con init.sql'}${migraciones.length ? ` y ${migraciones.length} migraciones` : ''}`
    + ` en ${((Date.now() - t) / 1000).toFixed(1)} s`);
  const url = (rol) => `postgresql://${rol}:${claves[rol]}@postgres:5432/${base}`;
  // 'mail_app' y 'mail_reader' (los nombres que usan las pruebas) se traducen a los roles de esta base.
  const rol = (u) => (u === 'mail_app' || u === 'mail_reader' ? roles[u] : u);
  return {
    base, migraciones, plantilla: plantilla ? plantilla.nombre : null, ms: Date.now() - t,
    // { mail_app: { usuario, clave }, mail_reader: {...}, n8n: {...} } para credenciales y conexiones propias.
    roles: Object.fromEntries(Object.entries(roles).map(([k, r]) => [k, { usuario: r, clave: claves[r] }])),
    url: url(roles.mail_app), urlLector: url(roles.mail_reader), urlN8n: url(roles.n8n),
    sql: (texto, usuario) => psql(base, texto, { usuario: rol(usuario) }),
    valor: (texto, usuario) => valor(base, texto, rol(usuario)),
    filas: async (texto, usuario) => JSON.parse(await valor(base, `SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, rol(usuario))),
    borrar: () => borrarBase(base),
    toString() { return this.url; },
  };
}

/** Borra una base de prueba y sus roles (acepta el objeto de crearBase, su nombre o su url). Cierra sus conexiones. */
async function borrarBase(b) {
  const base = nombreBase(b);
  await valor('postgres', `DROP DATABASE IF EXISTS ${base} WITH (FORCE);`);
  await borrarRoles(base);
  return base;
}

/**
 * Restos de pruebas que murieron sin limpiar: bases t_* (con sus roles) y n8n de prueba cuyo proceso ya no existe (y con más de
 * edadMinMs, 10 min por defecto, por si el PID es de un proceso intermedio).
 */
async function limpiarHuerfanas({ edadMinMs = 10 * 60000, log = () => {} } = {}) {
  const borradas = [];
  const filas = await psql('postgres', "SELECT datname || '|' || coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname LIKE 't\\_%';");
  for (const l of filas.ok ? filas.out.split('\n').filter(Boolean) : []) {
    const i = l.indexOf('|');
    const base = l.slice(0, i);
    let meta = null;
    try { meta = JSON.parse(l.slice(i + 1)); } catch { continue; }
    if (!turnos.pidVivo(Number(meta.pid)) && Date.now() - Date.parse(meta.creada) > edadMinMs) {
      await borrarBase(base).then(() => borradas.push(base), () => {});
    }
  }
  // Roles de bases que ya no existen (una prueba murió entre borrar su base y sus roles).
  const huerfanos = await psql('postgres', `SELECT r.rolname FROM pg_roles r WHERE r.rolname ~ '^t_[a-z0-9_]+_(app|reader|n8n)$'
  AND NOT EXISTS (SELECT FROM pg_database d WHERE d.datname = regexp_replace(r.rolname, '_(app|reader|n8n)$', ''));`);
  for (const r of huerfanos.ok ? huerfanos.out.split('\n').filter(Boolean) : []) {
    if ((await psql('postgres', `DROP ROLE IF EXISTS ${r};`)).ok) borradas.push(r);
  }
  const muerto = (pid, creado) => !turnos.pidVivo(Number(pid)) && Date.now() - Number(creado || 0) > edadMinMs;
  for (const etiqueta of ['n8n', 'prueba']) {
    const r = await docker(['ps', '-a', '--filter', `label=mailhub.pruebas=${etiqueta}`, '--format',
      '{{.Names}}|{{.Label "mailhub.pruebas.pid"}}|{{.Label "mailhub.pruebas.creado"}}']);
    for (const l of r.out.split('\n').filter(Boolean)) {
      const [nombre, pid, creado] = l.trim().split('|');
      if (muerto(pid, creado)) { await docker(['rm', '-f', '-v', protegido(nombre)]); borradas.push(nombre); }
    }
  }
  const redes = await docker(['network', 'ls', '--filter', 'label=mailhub.pruebas=prueba', '--format', '{{.Name}}']);
  for (const nombre of redes.out.split('\n').map((x) => x.trim()).filter(Boolean)) {
    const r = await docker(['network', 'inspect', '-f', '{{index .Labels "mailhub.pruebas.pid"}}|{{index .Labels "mailhub.pruebas.creado"}}', nombre]);
    const [pid, creado] = r.out.trim().split('|');
    if (r.status === 0 && muerto(pid, creado) && (await docker(['network', 'rm', protegido(nombre)])).status === 0) borradas.push(nombre);
  }
  if (borradas.length) log(`restos de pruebas muertas eliminados: ${borradas.join(', ')}`);
  return borradas;
}

// ---------------------------------------------------------------------------------------------------------------
// n8n por prueba
// ---------------------------------------------------------------------------------------------------------------
const LISTO = "const u='http://127.0.0.1:5678/healthz';fetch(u+'/readiness').then((r)=>r.status===404?fetch(u):r)"
  + '.then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))';
const ID_WORKFLOW = /^[A-Za-z0-9]{16}$/;
// Publica los ids de publicar.json en una transacción con el rol de n8n del contenedor, igual que n8n publish:workflow
// (WorkflowRepository.publishVersion de n8n 2.42.6: existe, no está archivado, su versión actual está en workflow_history
// y queda active = true y activeVersionId = versionId; updatedAt = CURRENT_TIMESTAMP lo añade TypeORM por ser
// @UpdateDateColumn), sin arrancar la CLI una vez por id. Si falta alguno, no publica ninguno. Como la CLI, no escribe
// workflow_published_version: lo hace el reconciliador del n8n en marcha. tests/lib/probar-importar-n8n.js compara las
// columnas que cambian con las de publish:workflow: repítela al cambiar N8N_VERSION.
// (--activeState=fromJson de import:workflow no sirve: exige modo cola, con Redis, y activa los triggers.)
const PUBLICAR_JS = `'use strict';
const { Client } = require(require.resolve('pg', { paths: ['/usr/local/lib/node_modules/n8n'] }));
const ids = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));
const e = process.env;
const c = new Client({ host: e.DB_POSTGRESDB_HOST, port: Number(e.DB_POSTGRESDB_PORT), database: e.DB_POSTGRESDB_DATABASE,
  user: e.DB_POSTGRESDB_USER, password: e.DB_POSTGRESDB_PASSWORD });
(async () => {
  await c.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query(\`UPDATE workflow_entity w SET active = true, "activeVersionId" = w."versionId", "updatedAt" = CURRENT_TIMESTAMP
      WHERE w.id = ANY($1) AND NOT w."isArchived"
        AND EXISTS (SELECT 1 FROM workflow_history h WHERE h."workflowId" = w.id AND h."versionId" = w."versionId") RETURNING w.id\`, [ids]);
    const faltan = ids.filter((id) => !r.rows.some((x) => x.id === id));
    if (faltan.length) throw new Error('no se pueden publicar (no existen, archivados o sin su version en workflow_history): ' + faltan.join(', '));
    await c.query('COMMIT');
    console.log('Publicados ' + ids.length + ' workflows: ' + ids.join(', '));
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
})().catch((err) => { console.error('publicar: ' + err.message); process.exit(1); });
`;

// Lee y valida los workflows de arrancarN8n antes de tomar turno: archivos de workflows/ (solo el nombre) u objetos,
// ids de 16 alfanuméricos sin repetir, y cada id de "publicar" entre ellos.
function prepararWorkflows(workflows = [], publicar = []) {
  const lista = workflows.map((wf) => {
    if (typeof wf !== 'string') return { origen: wf?.id || '(objeto sin id)', archivo: null, json: wf };
    const ruta = path.join(RAIZ, 'workflows', wf);
    if (path.basename(wf) !== wf || !fs.existsSync(ruta)) throw new Error(`arrancarN8n: no existe workflows/${wf}`);
    try {
      return { origen: wf, archivo: wf, json: JSON.parse(fs.readFileSync(ruta, 'utf8').replace(/^\uFEFF/, '')) };
    } catch (e) {
      throw new Error(`arrancarN8n: workflows/${wf} no es un JSON valido (${e.message})`);
    }
  });
  const ids = new Set();
  for (const w of lista) {
    const id = w.json?.id;
    if (!ID_WORKFLOW.test(String(id ?? ''))) throw new Error(`arrancarN8n: ${w.origen} tiene el id "${id}", que no son 16 caracteres alfanumericos`);
    if (ids.has(id)) throw new Error(`arrancarN8n: el id ${id} esta repetido en los workflows a importar`);
    ids.add(id);
  }
  const ajenos = publicar.filter((id) => !ids.has(id));
  if (ajenos.length) throw new Error(`arrancarN8n: publicar pide ${ajenos.join(', ')}, que no esta entre los workflows a importar`);
  return lista;
}

/**
 * Arranca un n8n para una base de prueba, tras esperar turno (máximo 3 en la máquina). Unido a mailhub-pruebas-net
 * (llega a postgres, clamav-rest y tika por esos nombres) o a la red indicada en "red" (la privada de
 * tests/lib/stack-prueba.js), sin puertos publicados, con workflows/ de la rama actual en /import/workflows.
 * n8n guarda lo suyo con <base>_n8n (dueño de la base, sin superusuario) y las credenciales fijas
 * mailhubPgApp0001 y mailhubPgRead001 usan <base>_app y <base>_reader (miembros de mail_app y mail_reader).
 * opciones: base (obligatoria: el objeto de crearBase), workflows (archivos de workflows/ u objetos), publicar (ids), servicios
 * (por defecto ['postgres']), credenciales (true), importacion, env (variables extra), memoria ('1536m'), red, agente, log.
 * importacion 'bloque' (por defecto, #556): un solo docker exec con un import:credentials, un import:workflow --separate
 * (que deja todos sin publicar) y PUBLICAR_JS para los de "publicar". 'uno-a-uno' (o PRUEBAS_N8N_IMPORTAR_UNO_A_UNO=1):
 * una invocación de la CLI por archivo y publicar() para los de "publicar", como antes.
 * Devuelve { contenedor, base, msListo, importacion: { modo, execs, cli, ms, msEspera }, exec(), copiar(), importarWorkflow(),
 * publicar(), ejecutarWorkflow(), parar() }. Llama a parar() en un finally: borra el contenedor con docker rm -f -v (también
 * sus volúmenes anónimos) y libera el turno.
 * publicar(ids) usa "n8n publish:workflow". Con los dos modos y con publicar(), arrancarN8n espera a que n8n los tenga
 * publicados de verdad (tests/lib/publicacion-n8n.js): justo después de publicar, el nodo Execute Workflow aún no puede
 * llamarlos (#656, #718). importacion.msEspera es esa espera, incluida en importacion.ms.
 */
async function arrancarN8n(opciones = {}) {
  const base = nombreBase(opciones.base);
  const roles = opciones.base?.roles;
  if (!roles) throw new Error('arrancarN8n necesita el objeto que devuelve crearBase (con sus roles), no solo el nombre de la base');
  const log = opciones.log || (() => {});
  const idsPublicar = opciones.publicar || [];
  const workflows = prepararWorkflows(opciones.workflows || [], idsPublicar);
  const modo = opciones.importacion || (process.env.PRUEBAS_N8N_IMPORTAR_UNO_A_UNO === '1' ? 'uno-a-uno' : 'bloque');
  if (!['bloque', 'uno-a-uno'].includes(modo)) throw new Error(`arrancarN8n: importacion "${modo}" no existe (bloque o uno-a-uno)`);
  await asegurarEntorno({ servicios: opciones.servicios || ['postgres'], log, semilla: opciones.semilla });
  await limpiarHuerfanas({ log }).catch(() => {});
  const turno = await turnos.tomarTurno({ agente: opciones.agente, comando: `n8n de prueba ${base}`,
    alEsperar: (e) => log(`esperando turno de n8n (${e.filter((s) => !s.libre).map((s) => s.agente).join(', ')})`) });
  const nombre = protegido(`${PROYECTO}-n8n-${crypto.randomBytes(4).toString('hex')}`);
  let vivo = true;
  const limpiarAlSalir = () => { if (vivo) spawnSync('docker', ['rm', '-f', '-v', nombre], { stdio: 'ignore', windowsHide: true }); turno.liberar(); };
  process.on('exit', limpiarAlSalir);
  const parar = async () => {
    if (!vivo) return true;
    const r = await docker(['rm', '-f', '-v', nombre], { tiempo: 120000 });
    vivo = false;
    process.removeListener('exit', limpiarAlSalir);
    turno.liberar();
    return r.status === 0;
  };
  const exec = (args, o) => docker(['exec', nombre, ...args], o);
  const copiar = (local, remoto) => docker(['cp', local, `${nombre}:${remoto}`]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-n8n-prueba-'));
  let msListo = null;
  let importacion = null;
  const importarWorkflow = async (wf) => {
    let remoto = `/import/workflows/${wf}`;
    if (typeof wf !== 'string') {
      const local = path.join(tmp, `${wf.id || 'wf'}-${crypto.randomBytes(3).toString('hex')}.json`);
      fs.writeFileSync(local, JSON.stringify(wf));
      remoto = `/tmp/${path.basename(local)}`;
      await copiar(local, remoto);
      fs.rmSync(local, { force: true });
    }
    const r = await exec(['n8n', 'import:workflow', `--input=${remoto}`], { tiempo: 180000 });
    if (r.status !== 0) throw new Error(`import:workflow ${typeof wf === 'string' ? wf : wf.id}: ${r.err || r.out}`);
  };
  const publicar = async (ids, opcionesEspera) => {
    for (const id of [].concat(ids || [])) {
      const r = await exec(['n8n', 'publish:workflow', `--id=${id}`], { tiempo: 120000 });
      if (r.status !== 0) throw new Error(`publish:workflow ${id}: ${r.err || r.out}`);
    }
    return esperarPublicacion((sql) => valor(base, sql), ids, opcionesEspera);
  };
  const ejecutarWorkflow = async (id, { tiempo = 900000 } = {}) => {
    const t = Date.now();
    const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', nombre, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo });
    const i = r.out.indexOf('{');
    let datos = null;
    try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
    const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-600));
    return { ms: Date.now() - t, datos, error, runData: datos?.data?.resultData?.runData ?? {} };
  };
  try {
    const t = Date.now();
    const env = {
      DB_TYPE: 'postgresdb', DB_POSTGRESDB_HOST: 'postgres', DB_POSTGRESDB_PORT: '5432', DB_POSTGRESDB_DATABASE: base,
      DB_POSTGRESDB_USER: roles.n8n.usuario, DB_POSTGRESDB_PASSWORD: roles.n8n.clave, N8N_ENCRYPTION_KEY: '0'.repeat(32),
      N8N_HOST: 'localhost', N8N_PORT: '5678', N8N_PROTOCOL: 'http', WEBHOOK_URL: 'http://localhost:5678/',
      N8N_EDITOR_BASE_URL: 'http://localhost:5678/', GENERIC_TIMEZONE: 'America/Bogota', TZ: 'America/Bogota', N8N_DIAGNOSTICS_ENABLED: 'false',
      N8N_VERSION_NOTIFICATIONS_ENABLED: 'false', N8N_PERSONALIZATION_ENABLED: 'false', N8N_HIRING_BANNER_ENABLED: 'false',
      EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'none', EXECUTIONS_DATA_PRUNE: 'true', EXECUTIONS_DATA_MAX_AGE: '168', ...(opciones.env || {}),
    };
    const memoria = opciones.memoria || '1536m';
    const run = await docker(['run', '-d', '--name', nombre, '--network', opciones.red || RED,
      '--label', 'mailhub.pruebas=n8n', '--label', `mailhub.pruebas.pid=${process.pid}`, '--label', `mailhub.pruebas.creado=${Date.now()}`,
      '--label', `mailhub.pruebas.base=${base}`, '--label', `mailhub.pruebas.turno=${path.basename(turno.archivo)}`,
      '--memory', memoria, '--memory-swap', memoria, '--cpus', '2',
      '--mount', `type=bind,src=${path.join(RAIZ, 'workflows')},dst=/import/workflows,readonly`,
      '--mount', 'type=volume,dst=/home/node/.n8n-files',
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), IMAGEN_N8N], { tiempo: 120000 });
    if (run.status !== 0) throw new Error(`docker run del n8n de prueba: ${run.err}`);
    for (;;) {
      if ((await exec(['node', '-e', LISTO])).status === 0) break;
      const [c] = await estadoContenedores([nombre]);
      if (c.estado !== 'running') throw new Error(`el n8n de prueba termino (${c.estado}): ${(await docker(['logs', '--tail', '30', nombre])).err.slice(-1500)}`);
      if (Date.now() - t > 300000) throw new Error('el n8n de prueba no respondio en 5 min');
      await dormir(1000);
    }
    msListo = Date.now() - t;
    await docker(['exec', '-u', 'root', nombre, 'chown', 'node:node', '/home/node/.n8n-files']);
    const tImportar = Date.now();
    const credenciales = opciones.credenciales === false ? null : CREDENCIALES.map((c) => ({ id: c.id, name: c.name, type: 'postgres',
      data: { host: 'postgres', port: 5432, database: base, user: roles[c.rol].usuario, password: roles[c.rol].clave, ssl: 'disable' } }));
    if (modo === 'bloque') {
      const carpeta = `mailhub-importar-${crypto.randomBytes(4).toString('hex')}`;
      const local = path.join(tmp, carpeta);
      const remoto = `/tmp/${carpeta}`;
      const pasos = [];
      fs.mkdirSync(path.join(local, 'workflows'), { recursive: true });
      if (credenciales) {
        fs.writeFileSync(path.join(local, 'credenciales.json'), JSON.stringify(credenciales));
        pasos.push(`n8n import:credentials --input=${remoto}/credenciales.json`);
      }
      workflows.forEach((w, i) => fs.writeFileSync(path.join(local, 'workflows', `${String(i + 1).padStart(2, '0')}-${w.json.id}.json`),
        JSON.stringify(w.json)));
      if (workflows.length) pasos.push(`n8n import:workflow --separate --input=${remoto}/workflows`);
      if (idsPublicar.length) {
        fs.writeFileSync(path.join(local, 'publicar.js'), PUBLICAR_JS);
        fs.writeFileSync(path.join(local, 'publicar.json'), JSON.stringify(idsPublicar));
        pasos.push(`node ${remoto}/publicar.js ${remoto}/publicar.json`);
      }
      if (pasos.length) {
        const cp = await copiar(local, remoto);
        fs.rmSync(local, { recursive: true, force: true });
        if (cp.status !== 0) throw new Error(`docker cp de los workflows y credenciales: ${cp.err}`);
        const r = await exec(['sh', '-c', pasos.join(' && ')], { tiempo: 300000 });
        await docker(['exec', '-u', 'root', nombre, 'rm', '-rf', remoto]);
        if (r.status !== 0) throw new Error(`importar en bloque: ${(r.err || r.out).trim().slice(-1500)}`);
      }
      const espera = await esperarPublicacion((sql) => valor(base, sql), idsPublicar);
      importacion = { modo, execs: pasos.length ? 1 : 0, cli: pasos.filter((p) => p.startsWith('n8n ')).length, msEspera: espera.ms };
    } else {
      if (credenciales) {
        const local = path.join(tmp, 'credenciales.json');
        fs.writeFileSync(local, JSON.stringify(credenciales));
        await copiar(local, '/tmp/credenciales-prueba.json');
        fs.rmSync(local, { force: true });
        const r = await exec(['n8n', 'import:credentials', '--input=/tmp/credenciales-prueba.json'], { tiempo: 120000 });
        await exec(['rm', '-f', '/tmp/credenciales-prueba.json']);
        if (r.status !== 0) throw new Error(`import:credentials: ${r.err || r.out}`);
      }
      for (const w of workflows) await importarWorkflow(w.archivo || w.json);
      const espera = await publicar(idsPublicar);
      const n = (credenciales ? 1 : 0) + workflows.length + idsPublicar.length;
      importacion = { modo, execs: n, cli: n, msEspera: espera.ms };
    }
    importacion.ms = Date.now() - tImportar;
    log(`n8n de prueba ${nombre} listo en ${((Date.now() - t) / 1000).toFixed(1)} s, respondio en ${(msListo / 1000).toFixed(1)} s`
      + ` e importo en ${(importacion.ms / 1000).toFixed(1)} s (${modo}, ${importacion.cli} arranques de la CLI,`
      + ` ${(importacion.msEspera / 1000).toFixed(1)} s esperando la publicacion)`
      + ` (${path.basename(turno.archivo)}${turno.heredado ? ' heredado' : ''})`);
  } catch (e) {
    await parar();
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return {
    contenedor: nombre, base, turno: path.basename(turno.archivo), msListo, importacion, exec, copiar, importarWorkflow, publicar,
    ejecutarWorkflow,
    parar: async () => { const ok = await parar(); fs.rmSync(tmp, { recursive: true, force: true }); return ok; },
  };
}

/** Pruebas en marcha de otros procesos: n8n de prueba y bases t_* cuyo PID dueño sigue vivo. */
async function usuariosActivos() {
  const n8n = (await docker(['ps', '--filter', 'label=mailhub.pruebas=n8n', '--format', '{{.Names}} {{.Label "mailhub.pruebas.pid"}}'])).out
    .split('\n').filter(Boolean).filter((l) => { const pid = Number(l.split(' ')[1]); return pid !== process.pid && turnos.pidVivo(pid); })
    .map((l) => l.split(' ')[0]);
  const b = await psql('postgres', "SELECT datname || '|' || coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname LIKE 't\\_%';");
  const bases = (b.ok ? b.out.split('\n').filter(Boolean) : []).filter((l) => {
    try { const pid = Number(JSON.parse(l.slice(l.indexOf('|') + 1)).pid); return pid !== process.pid && turnos.pidVivo(pid); } catch { return false; }
  }).map((l) => l.split('|')[0]);
  return [...n8n, ...bases];
}

// ---------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------
async function cli([orden, ...resto]) {
  const log = (t) => console.log(t);
  const i = resto.indexOf('--con');
  const servicios = i >= 0 ? resto[i + 1].split(',') : undefined;
  if (orden === 'levantar') {
    const r = await asegurarEntorno({ servicios, log });
    log(r.levantado ? 'entorno levantado' : 'entorno ya estaba sano');
  } else if (orden === 'recrear') {
    // Aplica la copia de esta rama (compose y .conf) y deja que compose recree lo que haya cambiado. Antes espera
    // (hasta 30 min) a que no haya pruebas en marcha: recrear el Postgres cortaría sus conexiones.
    const t = Date.now();
    for (let activos = await usuariosActivos(); activos.length; activos = await usuariosActivos()) {
      if (Date.now() - t > 30 * 60000) throw new Error(`recrear: sigue habiendo pruebas en marcha tras 30 min (${activos.join(', ')}); no se recrea nada`);
      log(`esperando a que terminen las pruebas en marcha: ${activos.join(', ')}`);
      await dormir(15000);
    }
    await turnos.conCandado(path.join(dirTurnos(), 'entorno.lock'), async () => {
      prepararDirEntorno(true, log);
      const grupos = normalizarGrupos(servicios);
      const perfiles = grupos.includes('dobles') ? ['--profile', 'dobles'] : [];
      const r = await compose([...perfiles, 'up', '-d', '--wait', '--wait-timeout', '1500', ...grupos.flatMap((g) => GRUPOS[g].objetivo)],
        { tiempo: 1600000 });
      log((r.err || r.out).trim());
      if (r.status !== 0) throw new Error('docker compose up fallo');
    }, { caducaMs: 30 * 60000, esperaMaxMs: 30 * 60000, pausaMs: 1000 });
  } else if (orden === 'parar') {
    const n8n = (await docker(['ps', '--filter', 'label=mailhub.pruebas=n8n', '--format', '{{.Names}}'])).out.trim();
    if (n8n) log(`aviso: hay n8n de prueba en marcha (${n8n.split('\n').join(', ')}); sus pruebas fallaran`);
    const r = await compose(['--profile', 'dobles', 'stop'], { tiempo: 300000 });
    log((r.err || r.out).trim() || 'parado');
  } else if (orden === 'limpiar') {
    const b = [...await limpiarHuerfanas({ log }), ...await limpiarPlantillas({ log })];
    log(`${b.length} restos eliminados`);
  } else if (orden === 'estado') {
    const nombres = Object.values(GRUPOS).flatMap((g) => g.salud.map(contenedor));
    for (const c of await estadoContenedores(nombres)) log(`${c.nombre}: ${c.estado}${c.salud ? `/${c.salud}` : ''}${c.imagen ? ` ${c.imagen}` : ''}`);
    const bases = await psql('postgres', "SELECT string_agg(datname, ', ' ORDER BY datname) FROM pg_database WHERE datname LIKE 't\\_%';");
    log(`bases de prueba: ${bases.ok ? bases.out || 'ninguna' : 'postgres no responde'}`);
    const actual = nombrePlantilla().nombre;
    const plantillas = bases.ok ? await leerPlantillas() : [];
    log(`plantillas de n8n: ${plantillas.map((p) => `${p.nombre}${p.nombre === actual ? ' (la de esta rama)' : ''}${p.lista ? '' : ' (a medio crear)'}`
      + `${p.usada ? `, usada ${p.usada}` : ''}`).join('; ') || 'ninguna'}`);
    log(`n8n de prueba: ${(await docker(['ps', '--filter', 'label=mailhub.pruebas=n8n', '--format', '{{.Names}} ({{.Status}})'])).out.trim().split('\n').join(', ') || 'ninguno'}`);
    for (const s of turnos.estado()) log(`${s.slot}: ${s.libre ? 'libre' : `${s.agente} pid ${s.pid} desde ${s.hora}${s.huerfano ? ` (huerfano: ${s.huerfano})` : ''}`}${s.extra ? ' (extra, solo con memoria libre)' : ''}`);
  } else {
    console.error('Uso: node tests/lib/entorno-compartido.js estado | levantar [--con postgres,clamav,tika,dobles] | recrear | parar | limpiar');
    return 2;
  }
  return 0;
}

module.exports = {
  asegurarEntorno, crearBase, borrarBase, arrancarN8n, limpiarHuerfanas, imagenPostgres, estadoContenedores, usuariosActivos, protegido,
  nombrePlantilla, asegurarPlantillaN8n, leerPlantillas, limpiarPlantillas, borrarPlantilla,
  PROYECTO, RED, contenedor, DIR_ENTORNO, VOLUMEN_FIRMAS, IMAGEN_N8N, SUPERUSUARIO, CLAVE_SUPERUSUARIO, PUBLICAR_JS,
};

if (require.main === module) cli(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message || e); process.exit(1); });
