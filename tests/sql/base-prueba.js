// Postgres (y n8n) para las pruebas de tests/sql y tests/n8n, en los dos modos de #396:
//   compartido: una base t_<id> de crearBase en el Postgres de mailhub-pruebas (tests/lib/entorno-compartido.js),
//     con sus roles <base>_app, <base>_reader y <base>_n8n y cerrada a PUBLIC, y un contenedor cliente ligero (sleep, sin
//     servidor) unido a mailhub-pruebas-net con PGHOST=postgres, POSTGRES_USER y POSTGRES_DB de esa base. Se pasa como
//     -Container a migrate.ps1, backup.ps1 y restore.ps1, que ejecutan psql, pg_dump y dropdb dentro del contenedor con
//     esas variables: trabajan sobre la base de la prueba, nunca sobre otra. 'mail_app' y 'mail_reader' en psql/valor
//     son <base>_app y <base>_reader.
//   efimero: un Postgres propio en tmpfs, en una red interna propia, como antes de #396.
// Modo: --efimero o MAILHUB_PRUEBAS_EFIMERAS=1 (como tests/lib/stack-prueba.js), o MAILHUB_PRUEBAS_MODO=efimero|compartido;
// sin ninguno, compartido si existe ENTORNO-UNICO-ACTIVO.txt en la carpeta de turnos (tests/lib/turnos.js) y efimero si no.
// En los dos modos el contenedor tiene PGUSER y PGDATABASE: "docker exec -i <contenedor> psql" entra en la base.
//
//   const P = require('../sql/base-prueba');
//   const pg = await P.prepararBase('alertas-05', { migraciones: [] });
//   pg.valor('SELECT 1;', 'mail_app'); ps('migrate.ps1', '-Container', pg.contenedor);
//   const n8n = await P.arrancarN8n(pg, { workflows: ['14-retencion-adjuntos.json'] });   // misma interfaz que E.arrancarN8n
//   finally { await n8n.parar(); await pg.retirar(); }
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { esperarPublicacion } = require('../lib/publicacion-n8n');

const RAIZ = path.resolve(__dirname, '..', '..');
function modo() {
  if (process.argv.includes('--efimero') || process.env.MAILHUB_PRUEBAS_EFIMERAS === '1') return 'efimero';
  if (['efimero', 'compartido'].includes(process.env.MAILHUB_PRUEBAS_MODO)) return process.env.MAILHUB_PRUEBAS_MODO;
  const dir = process.env.MAILHUB_TURNOS_DIR || require('../lib/turnos').DIR_POR_DEFECTO;
  return fs.existsSync(path.join(dir, 'ENTORNO-UNICO-ACTIVO.txt')) ? 'compartido' : 'efimero';
}
const MODO = modo();
const SUPERUSUARIO = 'prueba';
const CLAVE = { prueba: 'prueba-no-secreta', mail_app: 'prueba-no-secreta-app', mail_reader: 'prueba-no-secreta-reader' };
const IMAGEN_N8N = `docker.n8n.io/n8nio/n8n:${process.env.N8N_VERSION || '2.42.6'}`;
const ETIQUETA = 'mailhub.pruebas=cliente-sql';

// createdb para el cliente de una base del Postgres compartido. restore.ps1 recrea la base con createdb (primero
// <base>_restaurando, que luego renombra), y una base nueva nace con dueño prueba, CONNECT para PUBLIC y sin metadatos.
// Este createdb, justo después de crearla, le pone en una transacción los permisos de crearBase y los metadatos de
// $POSTGRES_DB (limpiarHuerfanas la recoge si la prueba muere); si no puede, la borra y falla. Son dos pasos (CREATE
// DATABASE no admite transacción): entre ambos la base vacía queda un instante abierta a PUBLIC y sin metadatos.
const CREATEDB = `#!/bin/sh
set -eu
for nueva; do :; done
/usr/local/bin/createdb "$@"
if ! psql -X -q -v ON_ERROR_STOP=1 -1 -d postgres -v nueva="$nueva" -v base="$POSTGRES_DB" <<'SQL'
SELECT coalesce(shobj_description(oid, 'pg_database'), '') AS meta FROM pg_database WHERE datname = :'base' \\gset
SELECT :'base' || '_n8n' AS n8n, :'base' || '_app' AS app, :'base' || '_reader' AS lector \\gset
ALTER DATABASE :"nueva" OWNER TO :"n8n";
REVOKE ALL ON DATABASE :"nueva" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"nueva" TO :"app", :"lector";
COMMENT ON DATABASE :"nueva" IS :'meta';
SQL
then
  /usr/local/bin/dropdb --if-exists "$nueva"
  exit 1
fi
`;

const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, ...opciones });
const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const entorno = () => require('../lib/entorno-compartido');

// psql en el contenedor de la prueba (PGUSER/PGDATABASE ya apuntan a su base). bytes: stdout sin decodificar.
function psqlEn(contenedor, texto, rol, { bytes = false, args = [] } = {}) {
  const r = spawnSync('docker', ['exec', '-i', '-e', 'PGCLIENTENCODING=UTF8', contenedor, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-At', ...args, '-f', '-'],
    { input: (rol ? `SET ROLE ${rol};\n` : '') + texto, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  const out = bytes ? r.stdout : (r.stdout || Buffer.alloc(0)).toString('utf8').trim();
  return { status: r.status, out, err: (r.stderr || Buffer.alloc(0)).toString('utf8').trim() };
}

function aplicarMigraciones(valor, lista) {
  if (!lista.length) return;
  valor('SET client_min_messages = warning;\nCREATE TABLE IF NOT EXISTS mail.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());');
  for (const f of lista) {
    const cuerpo = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', f), 'utf8').replace(/^\uFEFF/, '');
    valor(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('${f.replace(/\.sql$/, '')}');\n${cuerpo}\n;COMMIT;\n`);
  }
}

function resolverMigraciones(seleccion) {
  const todas = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => /^\d{3}-[a-z0-9][a-z0-9-]*\.sql$/.test(f)).sort();
  return seleccion === 'todas' ? todas : [].concat(seleccion || []).map((m) => {
    const f = todas.find((x) => x === m || x === `${m}.sql` || x.startsWith(`${String(m).padStart(3, '0')}-`));
    if (!f) throw new Error(`migracion no encontrada: ${m}`);
    return f;
  });
}

const volumenesDe = (nombre) => (docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', nombre]).stdout || '')
  .trim().split(/\s+/).filter(Boolean);

// docker rm -f -v y comprobacion de que no queda ni el contenedor ni sus volumenes anonimos.
function retirarContenedor(nombre) {
  const vols = volumenesDe(nombre);
  docker(['rm', '-f', '-v', nombre]);
  for (const v of vols) if (docker(['volume', 'inspect', v]).status === 0) docker(['volume', 'rm', '-f', v]);
  return [...(docker(['ps', '-aq', '--filter', `name=^${nombre}$`]).stdout || '').trim().split(/\s+/).filter(Boolean),
    ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0)];
}

// Pone CREATEDB delante del createdb de la imagen en un cliente de una base compartida (el de prepararBase u otro que
// apunte a ella con POSTGRES_DB, como el servicio postgres de probar-salida-redirigida).
function instalarCreatedb(contenedor) {
  let r = docker(['exec', '-i', '-u', 'root', contenedor, 'sh', '-c',
    'mkdir -p /usr/local/sbin && cat > /usr/local/sbin/createdb && chmod 755 /usr/local/sbin/createdb'], { input: CREATEDB });
  if (r.status !== 0) throw new Error(`no se pudo instalar createdb en ${contenedor}: ${r.stderr}`);
  r = docker(['exec', contenedor, 'sh', '-c', 'command -v createdb']);
  if ((r.stdout || '').trim() !== '/usr/local/sbin/createdb') throw new Error(`createdb de ${contenedor} no es el de la prueba: ${r.stdout}${r.stderr}`);
}

// Clientes de pruebas que murieron sin limpiar (PID muerto y mas de 10 min), como limpiarHuerfanas de tests/lib.
function limpiarClientesHuerfanos() {
  const { pidVivo } = require('../lib/turnos');
  const r = docker(['ps', '-a', '--filter', `label=${ETIQUETA}`, '--format', '{{.Names}}|{{.Label "mailhub.pruebas.pid"}}|{{.Label "mailhub.pruebas.creado"}}']);
  for (const l of (r.stdout || '').split('\n').filter(Boolean)) {
    const [nombre, pid, creado] = l.trim().split('|');
    if (/^mailhub-pruebas-cliente-[a-f0-9]+$/.test(nombre) && !pidVivo(Number(pid)) && Date.now() - Number(creado || 0) > 10 * 60000) {
      docker(['rm', '-f', '-v', nombre]);
    }
  }
}

/**
 * Prepara la base de una prueba con sql/init.sql y las migraciones indicadas ([] por defecto: las aplica la prueba
 * con migrate.ps1, o 'todas', o una lista). Devuelve { modo, base, db (el de crearBase; null en efimero), contenedor,
 * descripcion, red, psql(), valor(), filas(), permisos(), instalarCreatedb(), retirar() }; psql y valor son sincronos;
 * retirar() devuelve { quedan } (vacio si no queda nada: ni contenedor, ni bases, ni roles de la base).
 * plantillaN8n: false crea la base compartida sin la plantilla de n8n (#465), sin sus tablas ni su extension uuid-ossp,
 * para las pruebas que comparan el esquema o las extensiones de la base; en efimero no hay plantilla.
 */
async function prepararBase(nombre, { migraciones = [], plantillaN8n = true, log = () => {} } = {}) {
  const lista = resolverMigraciones(migraciones);
  const hex = crypto.randomBytes(4).toString('hex');
  let base;
  let contenedor;
  let red;
  let db = null;
  let descripcion;
  if (MODO === 'compartido') {
    const E = entorno();
    limpiarClientesHuerfanos();
    db = await E.crearBase(nombre, { migraciones: lista, plantillaN8n, log });
    base = db.base;
    red = E.RED;
    const imagen = (docker(['inspect', '-f', '{{.Config.Image}}', E.contenedor('postgres')]).stdout || '').trim();
    contenedor = `mailhub-pruebas-cliente-${hex}`;
    const r = docker(['run', '-d', '--name', contenedor, '--network', red,
      '--label', ETIQUETA, '--label', `mailhub.pruebas.pid=${process.pid}`, '--label', `mailhub.pruebas.creado=${Date.now()}`, '--label', `mailhub.pruebas.base=${base}`,
      '--memory', '128m', '--cpus', '1',
      '-e', 'PGHOST=postgres', '-e', `PGUSER=${SUPERUSUARIO}`, '-e', `PGPASSWORD=${CLAVE.prueba}`, '-e', `PGDATABASE=${base}`,
      '-e', `POSTGRES_USER=${SUPERUSUARIO}`, '-e', `POSTGRES_DB=${base}`,
      '--entrypoint', 'sleep', imagen, 'infinity']);
    try {
      if (r.status !== 0) throw new Error(`docker run del cliente de Postgres: ${r.stderr}`);
      instalarCreatedb(contenedor);
    } catch (e) {
      retirarContenedor(contenedor);
      await E.borrarBase(base).catch(() => {});
      throw e;
    }
    descripcion = `base ${base} (roles ${Object.values(db.roles).map((x) => x.usuario).join(', ')}) en el Postgres compartido `
      + `${E.contenedor('postgres')} (${imagen}); cliente ${contenedor}`;
  } else {
    // La imagen del servicio postgres de docker-compose.yml (con pgvector); imagen-postgres.js la construye si falta.
    const imagen = require('./imagen-postgres')();
    base = `t_${String(nombre).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40)}_${hex}`;
    red = `mailhub-prueba-sql-${hex}`;
    contenedor = `mailhub-prueba-sql-${hex}`;
    let r = docker(['network', 'create', '--internal', red]);
    if (r.status !== 0) throw new Error(`docker network create: ${r.stderr}`);
    r = docker(['run', '-d', '--name', contenedor, '--network', red, '--network-alias', 'postgres', '--tmpfs', '/var/lib/postgresql/data',
      '-e', `POSTGRES_USER=${SUPERUSUARIO}`, '-e', `POSTGRES_PASSWORD=${CLAVE.prueba}`, '-e', `POSTGRES_DB=${base}`,
      '-e', `PGUSER=${SUPERUSUARIO}`, '-e', `PGDATABASE=${base}`,
      '-e', `MAIL_APP_PASSWORD=${CLAVE.mail_app}`, '-e', `MAIL_READER_PASSWORD=${CLAVE.mail_reader}`,
      '-v', `${path.join(RAIZ, 'sql', 'init.sql')}:/docker-entrypoint-initdb.d/10-init.sql:ro`, imagen]);
    if (r.status !== 0) { docker(['network', 'rm', red]); throw new Error(`docker run del Postgres efimero: ${r.stderr}`); }
    const limite = Date.now() + 120000;
    for (;;) {
      const logs = docker(['logs', contenedor]);
      if (/PostgreSQL init process complete/.test(`${logs.stdout}${logs.stderr}`) && psqlEn(contenedor, 'SELECT 1;').out === '1') break;
      if (Date.now() > limite) { retirarContenedor(contenedor); docker(['network', 'rm', red]); throw new Error('el Postgres efimero no arranco en 120 s'); }
      dormir(1000);
    }
    descripcion = `Postgres efimero ${imagen} (${contenedor}, datos en tmpfs, red interna ${red}), base ${base}`;
  }
  // En compartido, 'mail_app' y 'mail_reader' son los roles de la base (como en crearBase); sin rol, superusuario.
  const rolDe = (rol) => (db && (rol === 'mail_app' || rol === 'mail_reader') ? db.roles[rol].usuario : rol);
  const psql = (texto, rol, opciones) => psqlEn(contenedor, texto, rolDe(rol), opciones);
  const valor = (texto, rol) => {
    const r = psql(texto, rol);
    if (r.status !== 0) throw new Error(`SQL fallo (${rolDe(rol) || SUPERUSUARIO}): ${texto.slice(0, 300)}\n${r.err}`);
    return r.out;
  };
  if (MODO === 'efimero') aplicarMigraciones(valor, lista);
  // Stacks de prueba: permiten cuentas .test / plantillas en upsert_email (#766). El stack real deja el ajuste en off.
  try {
    if (valor("SELECT to_regclass('mail.settings') IS NOT NULL;") === 't') {
      valor("INSERT INTO mail.settings (key, value) VALUES ('allow_reserved_accounts', 'on') ON CONFLICT (key) DO UPDATE SET value = 'on', updated_at = now();");
    }
  } catch (_) { /* sin 005 aun */ }
  log(descripcion);
  return {
    modo: MODO, base, db, contenedor, red, descripcion, migraciones: lista, psql, valor, rolDe,
    filas: (texto, rol) => JSON.parse(valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, rol)),
    instalarCreatedb: (otro) => (MODO === 'compartido' ? instalarCreatedb(otro) : undefined),
    // Permisos de una base de la prueba (la suya por defecto, o <base>_restaurando) frente a los de crearBase: dueño
    // <base>_n8n, CONNECT solo para <base>_app y <base>_reader (ni PUBLIC ni mail_app ni mail_reader) y metadatos.
    // Devuelve { ok, detalle }; en efimero no aplica (Postgres propio).
    permisos(nombre = base) {
      if (MODO !== 'compartido') return { ok: true, detalle: 'efimero: Postgres propio' };
      const r = db.roles;
      const fila = JSON.parse(valor(`SELECT coalesce((SELECT json_build_object('dueno', pg_get_userbyid(datdba),
  'public', has_database_privilege('public', oid, 'CONNECT'), 'mail_app', has_database_privilege('mail_app', oid, 'CONNECT'),
  'mail_reader', has_database_privilege('mail_reader', oid, 'CONNECT'),
  'app', has_database_privilege('${r.mail_app.usuario}', oid, 'CONNECT'), 'reader', has_database_privilege('${r.mail_reader.usuario}', oid, 'CONNECT'),
  'meta', coalesce(shobj_description(oid, 'pg_database'), '') LIKE '{"pid":${process.pid},%', 'acl', datacl::text)
  FROM pg_database WHERE datname = '${nombre}'), 'null');`));
      const ok = !!fila && fila.dueno === r.n8n.usuario && !fila.public && !fila.mail_app && !fila.mail_reader && fila.app && fila.reader && fila.meta;
      return { ok, detalle: fila ? `${nombre}: dueño ${fila.dueno}, ${fila.acl}, metadatos ${fila.meta ? 'sí' : 'no'}` : `${nombre}: no existe` };
    },
    async retirar() {
      const quedan = retirarContenedor(contenedor);
      if (MODO === 'compartido') {
        const E = entorno();
        // restore.ps1 deja <base>_restaurando si se corta a mitad: tambien es de la prueba. borrarBase quita sus roles.
        for (const b of [`${base}_restaurando`, base]) await E.borrarBase(b).catch((e) => quedan.push(`${b}: ${e.message}`));
        const viva = spawnSync('docker', ['exec', E.contenedor('postgres'), 'psql', '-U', SUPERUSUARIO, '-d', 'postgres', '-At', '-c',
          `SELECT concat_ws(' ', (SELECT 'bases ' || string_agg(datname, ',') FROM pg_database WHERE datname IN ('${base}', '${base}_restaurando')),
            (SELECT 'roles ' || string_agg(rolname, ',') FROM pg_roles WHERE rolname LIKE '${base.replace(/_/g, '\\_')}\\_%'));`], { encoding: 'utf8' });
        if (viva.status !== 0) quedan.push(`no se pudo comprobar: ${viva.stderr}`);
        else if ((viva.stdout || '').trim()) quedan.push(viva.stdout.trim());
      } else {
        docker(['network', 'rm', red]);
        if (docker(['network', 'inspect', red]).status === 0) quedan.push(`red ${red}`);
      }
      return { quedan };
    },
  };
}

/**
 * n8n para la base de la prueba. Compartido: E.arrancarN8n con el db de crearBase (turno, red mailhub-pruebas-net,
 * n8n con <base>_n8n y credenciales fijas con <base>_app y <base>_reader).
 * Efimero: un n8n en la red interna de la prueba con las mismas variables y credenciales. Misma interfaz:
 * { contenedor, exec(), copiar(), importarWorkflow(), publicar(), ejecutarWorkflow(), reiniciar(), parar() }; publicar
 * espera a que n8n los tenga publicados de verdad, como en tests/lib/entorno-compartido.js (#656).
 */
async function arrancarN8n(pg, opciones = {}) {
  if (MODO === 'compartido') {
    const n = await entorno().arrancarN8n({ ...opciones, base: pg.db });
    return { ...n, reiniciar: () => reiniciarN8n(n.contenedor, n.exec) };
  }
  const nombre = `${pg.contenedor}-n8n`;
  const exec = async (args, o = {}) => {
    const r = docker(['exec', nombre, ...args], { timeout: o.tiempo || 0 });
    return { status: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' };
  };
  const copiar = async (local, remoto) => {
    const r = docker(['cp', local, `${nombre}:${remoto}`]);
    return { status: r.status, out: r.stdout || '', err: r.stderr || '' };
  };
  const parar = async () => retirarContenedor(nombre).length === 0;
  const env = {
    DB_TYPE: 'postgresdb', DB_POSTGRESDB_HOST: 'postgres', DB_POSTGRESDB_PORT: '5432', DB_POSTGRESDB_DATABASE: pg.base,
    DB_POSTGRESDB_USER: SUPERUSUARIO, DB_POSTGRESDB_PASSWORD: CLAVE.prueba, N8N_ENCRYPTION_KEY: '0'.repeat(32),
    GENERIC_TIMEZONE: 'America/Bogota', TZ: 'America/Bogota', N8N_DIAGNOSTICS_ENABLED: 'false',
    N8N_VERSION_NOTIFICATIONS_ENABLED: 'false', N8N_PERSONALIZATION_ENABLED: 'false', N8N_HIRING_BANNER_ENABLED: 'false',
    EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'none', EXECUTIONS_DATA_PRUNE: 'true', ...(opciones.env || {}),
  };
  const r = docker(['run', '-d', '--name', nombre, '--network', pg.red, '--memory', opciones.memoria || '1536m',
    '--mount', `type=bind,src=${path.join(RAIZ, 'workflows')},dst=/import/workflows,readonly`, '--mount', 'type=volume,dst=/home/node/.n8n-files',
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), IMAGEN_N8N]);
  if (r.status !== 0) throw new Error(`docker run del n8n efimero: ${r.stderr}`);
  const n = { contenedor: nombre, base: pg.base, exec, copiar, parar };
  try {
    await esperarN8n(nombre, exec);
    docker(['exec', '-u', 'root', nombre, 'chown', 'node:node', '/home/node/.n8n-files']);
    n.importarWorkflow = async (wf) => {
      let remoto = `/import/workflows/${wf}`;
      if (typeof wf !== 'string') {
        const local = path.join(require('os').tmpdir(), `mailhub-wf-${crypto.randomBytes(4).toString('hex')}.json`);
        fs.writeFileSync(local, JSON.stringify(wf));
        remoto = `/tmp/${path.basename(local)}`;
        await copiar(local, remoto);
        fs.rmSync(local, { force: true });
      }
      const x = await exec(['n8n', 'import:workflow', `--input=${remoto}`], { tiempo: 180000 });
      if (x.status !== 0) throw new Error(`import:workflow ${typeof wf === 'string' ? wf : wf.id}: ${x.err || x.out}`);
    };
    n.ejecutarWorkflow = async (id, { tiempo = 900000 } = {}) => {
      const t = Date.now();
      const x = docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', nombre, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { timeout: tiempo });
      const out = x.stdout || '';
      const i = out.indexOf('{');
      let datos = null;
      try { datos = i >= 0 ? JSON.parse(out.slice(i)) : null; } catch { datos = null; }
      const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (x.stderr || out).trim().slice(-600));
      return { ms: Date.now() - t, datos, error, runData: datos?.data?.resultData?.runData ?? {} };
    };
    n.publicar = async (ids, opcionesEspera) => {
      for (const id of [].concat(ids || [])) {
        const x = await exec(['n8n', 'publish:workflow', `--id=${id}`], { tiempo: 120000 });
        if (x.status !== 0) throw new Error(`publish:workflow ${id}: ${x.err || x.out}`);
      }
      return esperarPublicacion(async (sql) => pg.valor(sql), ids, opcionesEspera);
    };
    n.reiniciar = () => reiniciarN8n(nombre, exec);
    if (opciones.credenciales !== false) {
      const local = path.join(require('os').tmpdir(), `mailhub-cred-${crypto.randomBytes(4).toString('hex')}.json`);
      fs.writeFileSync(local, JSON.stringify([['mailhubPgApp0001', 'Postgres mailhub (escritura)', 'mail_app'], ['mailhubPgRead001', 'Postgres mailhub (solo lectura)', 'mail_reader']]
        .map(([id, name, user]) => ({ id, name, type: 'postgres', data: { host: 'postgres', port: 5432, database: pg.base, user, password: CLAVE[user], ssl: 'disable' } }))));
      await copiar(local, '/tmp/credenciales-prueba.json');
      fs.rmSync(local, { force: true });
      const x = await exec(['n8n', 'import:credentials', '--input=/tmp/credenciales-prueba.json'], { tiempo: 120000 });
      await exec(['rm', '-f', '/tmp/credenciales-prueba.json']);
      if (x.status !== 0) throw new Error(`import:credentials: ${x.err || x.out}`);
    }
    for (const wf of opciones.workflows || []) await n.importarWorkflow(wf);
    await n.publicar(opciones.publicar);
  } catch (e) {
    await parar();
    throw e;
  }
  return n;
}

// Como tests/lib: /healthz/readiness (base conectada y migraciones de n8n hechas); /healthz responde antes y un
// import o publish en ese hueco puede perderse.
const LISTO = "const u='http://127.0.0.1:5678/healthz';fetch(u+'/readiness').then((r)=>r.status===404?fetch(u):r)"
  + '.then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))';
async function esperarN8n(nombre, exec, ms = 300000) {
  const limite = Date.now() + ms;
  for (;;) {
    if ((await exec(['node', '-e', LISTO])).status === 0) return;
    if (Date.now() > limite) throw new Error(`n8n (${nombre}) no respondio en ${ms / 1000} s: ${(docker(['logs', '--tail', '30', nombre]).stderr || '').slice(-1500)}`);
    dormir(1000);
  }
}

// Reinicia el contenedor de n8n de la prueba y espera a que vuelva a responder.
async function reiniciarN8n(nombre, exec) {
  if (!/^mailhub-prueba/.test(nombre)) throw new Error(`negado: ${nombre} no es un n8n de prueba`);
  const r = docker(['restart', nombre], { timeout: 180000 });
  if (r.status !== 0) throw new Error(`docker restart ${nombre}: ${r.stderr}`);
  await esperarN8n(nombre, exec);
}

module.exports = { MODO, prepararBase, arrancarN8n, retirarContenedor, CLAVE, SUPERUSUARIO };
