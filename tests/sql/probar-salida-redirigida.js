#!/usr/bin/env node
// Prueba de #229 y #364: backup.ps1, restore.ps1, migrate.ps1, fake-mail/eicar.ps1 y fake-mail/fixtures-91.ps1 con su salida redirigida a un log
// (*> log, 2>&1 | Tee-Object, $x = ... 2>&1). Usa un proyecto de docker compose efimero (mailhub-prueba-229-*) para
// que los scripts sigan su camino real de "docker compose cp/exec/stop/start", que es el que escribe el progreso en
// stderr. Su servicio postgres es solo un cliente (sleep) que comparte la red del cliente de tests/sql/base-prueba.js
// (network_mode container:, sin alias "postgres" en ninguna red) y apunta con PGHOST/POSTGRES_DB a la base de la
// prueba: por defecto en el Postgres compartido de mailhub-pruebas (#396); con --efimero, en un Postgres propio en
// tmpfs. n8n esta dormido y sin red. No toca el stack: COMPOSE_FILE y COMPOSE_PROJECT_NAME apuntan al efimero.
// Uso (Windows, Docker Desktop): node tests/sql/probar-salida-redirigida.js [--efimero] [--scripts <carpeta scripts>]
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const i = process.argv.indexOf('--scripts');
const SCRIPTS = path.resolve(i > 0 ? process.argv[i + 1] : path.join(RAIZ, 'scripts'));
const PROYECTO = `mailhub-prueba-229-${crypto.randomBytes(4).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-229-'));
const COMPOSE = path.join(TMP, 'compose.yml');
const ENV = { ...process.env, COMPOSE_FILE: COMPOSE, COMPOSE_PROJECT_NAME: PROYECTO };
let pg = null;
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const salida = (r) => `${r.stdout || ''}${r.stderr || ''}`.trim();
const docker = (args, input) => spawnSync('docker', args, { encoding: 'utf8', env: ENV, cwd: TMP, input });
const compose = (...args) => docker(['compose', ...args]);

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

// El cliente de base-prueba.js tiene PGHOST, PGUSER, PGPASSWORD y PGDATABASE; el de compose usa los mismos valores.
const yaml = (imagen) => `name: ${PROYECTO}
services:
  postgres:
    image: ${imagen}
    network_mode: ${JSON.stringify(`container:${pg.contenedor}`)}
    entrypoint: ["sleep", "900"]
    environment:
      PGHOST: postgres
      PGUSER: ${P.SUPERUSUARIO}
      PGPASSWORD: ${P.CLAVE.prueba}
      PGDATABASE: ${pg.base}
      POSTGRES_USER: ${P.SUPERUSUARIO}
      POSTGRES_DB: ${pg.base}
  n8n:
    image: docker.n8n.io/n8nio/n8n:2.42.6
    network_mode: none
    entrypoint: ["sleep", "900"]
    tmpfs:
      - /home/node/.n8n-files:uid=1000,gid=1000
`;

// Las tres formas del bug: *> log, 2>&1 | Tee-Object y captura en variable. Devuelve el codigo de salida y el log.
function ps(forma, script, ...args) {
  const log = path.join(TMP, `log-${crypto.randomBytes(3).toString('hex')}.txt`);
  const ruta = path.join(SCRIPTS, script).replace(/'/g, "''");
  const a = args.map((x) => (/^-[A-Za-z]+$/.test(x) ? x : `'${x.replace(/'/g, "''")}'`)).join(' ');
  const llamada = {
    archivo: `& '${ruta}' ${a} *> '${log}'`,
    tee: `& '${ruta}' ${a} 2>&1 | Tee-Object -FilePath '${log}' | Out-Null`,
    variable: `$x = & '${ruta}' ${a} 2>&1; $x | Out-File -FilePath '${log}' -Encoding utf8`,
  }[forma];
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `try { ${llamada}; exit 0 } catch { "EXCEPCION: $_" | Out-File -FilePath '${log}.exc' -Encoding utf8; exit 1 }`],
  { encoding: 'utf8', env: ENV, cwd: RAIZ });
  // *> y Tee-Object escriben UTF-16 en PowerShell 5.1; la excepcion va aparte, en UTF-8.
  const leer = (f) => (fs.existsSync(f) ? fs.readFileSync(f).toString(fs.readFileSync(f)[0] === 0xff ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '') : '');
  return { status: r.status, log: `${leer(log)}${leer(`${log}.exc`)}${salida(r)}`.trim() };
}

const mostrar = (r) => console.log(r.log.split(/\r?\n/).filter(Boolean).map((l) => `      > ${l}`).join('\n').split(TMP).join('%TEMP%\\...'));
const sql = (texto) => docker(['compose', 'exec', '-T', 'postgres', 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-At', '-f', '-'], texto);
const n8nEnMarcha = () => compose('ps', '-q', '--status', 'running', 'n8n').stdout.trim() !== '';
const tmpPostgresLimpio = () => !/mailhub-/.test(compose('exec', '-T', 'postgres', 'ls', '/tmp').stdout);
const progreso = /Copying|Copied|Stopping|Stopped|Starting|Started/;

async function arrancar() {
  pg = await P.prepararBase('salida-229');
  const imagen = docker(['inspect', '-f', '{{.Config.Image}}', pg.contenedor]).stdout.trim();
  fs.writeFileSync(COMPOSE, yaml(imagen));
  let r = compose('up', '-d');
  if (r.status !== 0) throw new Error(`docker compose up fallo: ${salida(r)}`);
  const limite = Date.now() + 30000;
  while (sql('SELECT 1;').status !== 0) {
    if (Date.now() > limite) throw new Error(`el cliente de Postgres del proyecto no conecta con ${pg.base}: ${salida(sql('SELECT 1;'))}`);
    dormir(1000);
  }
  if (sql('SELECT current_database();').stdout.trim() !== pg.base) throw new Error('el servicio postgres del proyecto no apunta a la base de la prueba');
  // Salvaguarda: los scripts tienen que ver los contenedores efimeros, no los del stack.
  const ids = compose('ps', '-q').stdout.trim().split(/\s+/);
  const nombres = docker(['inspect', '-f', '{{.Name}}', ...ids]).stdout;
  if (ids.length !== 2 || !nombres.split(/\s+/).filter(Boolean).every((n) => n.startsWith(`/${PROYECTO}-`))) {
    throw new Error(`docker compose no apunta al proyecto efimero: ${nombres}`);
  }
  // restore.ps1 ejecuta createdb en este servicio: la base recreada nace con los permisos de crearBase.
  pg.instalarCreatedb(compose('ps', '-q', 'postgres').stdout.trim());
  r = sql(`SET ROLE ${pg.rolDe('mail_app')}; SELECT mail.upsert_email('{"provider":"gmail","account":"fake.gmail@example.test","message_id":"r229-1","received_at":"2026-10-01T10:00:00Z","subject":"Prueba de redirección (#229)","from_addr":"remitente@example.test"}'::jsonb);`);
  if (r.status !== 0) throw new Error(`no se pudo cargar el correo fake: ${salida(r)}`);
}

// docker rm -f -v de los contenedores del proyecto; sin "down -v" (#284). Comprueba que no quedan volumenes ni redes.
function retirar() {
  const ids = docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${PROYECTO}`]).stdout.trim().split(/\s+/).filter(Boolean);
  const vols = ids.length ? docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', ...ids]).stdout.trim().split(/\s+/).filter(Boolean) : [];
  if (ids.length) docker(['rm', '-f', '-v', ...ids]);
  const quedan = [
    ...docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${PROYECTO}`]).stdout.trim().split(/\s+/).filter(Boolean),
    ...docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`]).stdout.trim().split(/\s+/).filter(Boolean),
    ...docker(['network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`]).stdout.trim().split(/\s+/).filter(Boolean),
    ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0),
  ];
  return { contenedores: ids.length, vols, quedan };
}

async function main() {
  await arrancar();
  console.log(`Proyecto compose efimero ${PROYECTO} (cliente de Postgres y n8n 2.42.6 dormido, sin red)`);
  console.log(`  ${pg.descripcion}`);
  console.log(`Scripts: ${path.relative(RAIZ, SCRIPTS) || SCRIPTS}`);

  console.log('\n## backup.ps1 con la salida redirigida');
  for (const forma of ['archivo', 'tee', 'variable']) {
    const copia = path.join(TMP, `copia-${forma}.sql`);
    const r = ps(forma, 'backup.ps1', '-Path', copia);
    mostrar(r);
    ok(r.status === 0 && fs.existsSync(copia) && /Copia de seguridad:/.test(r.log), `${forma}: crea la copia`, r.log);
    ok(progreso.test(r.log) && !/EXCEPCION|NativeCommandError/.test(r.log), `${forma}: el progreso de docker compose va al log y no es un error`);
  }
  const yaExiste = ps('archivo', 'backup.ps1', '-Path', path.join(TMP, 'copia-archivo.sql'));
  ok(yaExiste.status !== 0 && /Ya existe/.test(yaExiste.log), 'un error de verdad sigue abortando con la salida redirigida (copia existente)', yaExiste.log);
  ok(tmpPostgresLimpio(), 'no quedan temporales en /tmp del contenedor de Postgres');

  console.log('\n## restore.ps1 con la salida redirigida (para y arranca el n8n efimero)');
  // Copia de partida con el uso documentado (sin redirigir), para no depender del resultado de arriba.
  const base = path.join(TMP, 'base.sql');
  let r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(SCRIPTS, 'backup.ps1'), '-Path', base],
    { encoding: 'utf8', env: ENV, cwd: RAIZ });
  if (r.status !== 0 || !fs.existsSync(base)) throw new Error(`backup.ps1 sin redirigir no creo la copia de partida: ${salida(r)}`);
  sql("DELETE FROM mail.emails WHERE message_id = 'r229-1';");
  r = ps('archivo', 'restore.ps1', '-Path', base, '-Force');
  mostrar(r);
  ok(r.status === 0 && /Restaurada/.test(r.log), 'archivo: restaura', r.log);
  let p = pg.permisos();
  ok(p.ok, 'la base restaurada conserva los permisos de crearBase y sus metadatos', p.detalle);
  ok(/Stopping|Stopped/.test(r.log) && /Starting|Started/.test(r.log) && !/EXCEPCION|NativeCommandError/.test(r.log), 'archivo: el progreso de "compose stop/start n8n" va al log');
  ok(sql("SELECT count(*) FROM mail.emails WHERE message_id = 'r229-1';").stdout.trim() === '1', 'el correo fake borrado despues de la copia vuelve a estar');
  ok(n8nEnMarcha(), 'n8n vuelve a estar en marcha');
  r = ps('tee', 'restore.ps1', '-Path', base, '-Force');
  ok(r.status === 0 && /Restaurada/.test(r.log) && n8nEnMarcha(), 'tee: restaura y n8n vuelve a estar en marcha', r.log);
  p = pg.permisos();
  ok(p.ok, 'tee: la base restaurada conserva los permisos de crearBase y sus metadatos', p.detalle);
  const rota = path.join(TMP, 'rota.sql');
  fs.writeFileSync(rota, Buffer.concat([fs.readFileSync(base).subarray(0, 400), Buffer.from('\nESTO NO ES SQL;\n')]));
  r = ps('archivo', 'restore.ps1', '-Path', rota, '-Force');
  ok(r.status !== 0 && /no se ha tocado/.test(r.log) && /Fallo: docker/.test(r.log), 'una copia rota falla con el mensaje de psql en el log', r.log);
  ok(n8nEnMarcha() && sql("SELECT count(*) FROM mail.emails WHERE message_id = 'r229-1';").stdout.trim() === '1', 'tras el fallo, la base sigue intacta y n8n en marcha');
  ok(tmpPostgresLimpio(), 'no quedan temporales en /tmp del contenedor de Postgres');

  console.log('\n## migrate.ps1 con la salida redirigida (con correos: copia previa con backup.ps1)');
  const migraciones = path.join(TMP, 'migraciones');
  const copias = path.join(TMP, 'copias');
  fs.mkdirSync(migraciones);
  fs.writeFileSync(path.join(migraciones, '001-prueba-229.sql'), 'CREATE TABLE mail.prueba_229 (id int);\n');
  r = ps('archivo', 'migrate.ps1', '-MigrationsDir', migraciones, '-BackupDir', copias);
  mostrar(r);
  ok(r.status === 0 && /Aplicada 001-prueba-229/.test(r.log), 'archivo: aplica la migracion', r.log);
  ok(fs.existsSync(copias) && fs.readdirSync(copias).some((f) => /antes-de-001-prueba-229\.sql$/.test(f)), 'archivo: hace la copia previa');
  ok(tmpPostgresLimpio(), 'no quedan temporales en /tmp del contenedor de Postgres');

  console.log('\n## fake-mail/eicar.ps1 con la salida redirigida (los archivos se crean solo en el contenedor)');
  r = ps('archivo', path.join('fake-mail', 'eicar.ps1'));
  mostrar(r);
  ok(r.status === 0 && /Archivos EICAR generados/.test(r.log), 'archivo: genera los archivos', r.log);
  const ls = compose('exec', '-T', 'n8n', 'ls', '/home/node/.n8n-files/fixtures', '/tmp');
  ok(/eicar\.com/.test(ls.stdout) && /eicar\.zip/.test(ls.stdout) && !/mailhub-eicar-/.test(ls.stdout), 'eicar.com y eicar.zip existen en el contenedor y no quedan temporales', salida(ls));
  ok(!fs.readdirSync(os.tmpdir()).some((x) => x.startsWith('mailhub-eicar-')), 'no quedan temporales mailhub-eicar-* en %TEMP%');

  console.log('\n## fake-mail/fixtures-91.ps1 con la salida redirigida (#364; los adjuntos se crean solo en el contenedor)');
  const adjuntos91 = ['ADJ-PDF-01/factura-FE-2026-0101.pdf', 'ADJ-PIXEL-01/pixel.png', 'ADJ-MZ-01/factura.pdf',
    'ADJ-ZIP-CIFRADO-01/soportes-protegidos.zip', 'ADJ-PDF-CIFRADO-01/factura-FE-2026-0103-protegida.pdf',
    'ADJ-GRANDE-01/informe-anual-grande.pdf', 'eicar.com', 'eicar.zip'];
  for (const forma of ['archivo', 'tee', 'variable']) {
    const destino = `/home/node/.n8n-files/f91-${forma}`;
    r = ps(forma, path.join('fake-mail', 'fixtures-91.ps1'), '-Destino', destino);
    mostrar(r);
    ok(r.status === 0 && /Adjuntos de 91 generados/.test(r.log), `${forma}: genera los adjuntos`, r.log);
    ok(progreso.test(r.log) && !/EXCEPCION|NativeCommandError/.test(r.log), `${forma}: el progreso de docker compose cp va al log y no es un error`);
    const faltan = adjuntos91.filter((a) => compose('exec', '-T', 'n8n', 'test', '-s', `${destino}/${a}`).status !== 0);
    ok(faltan.length === 0, `${forma}: los ${adjuntos91.length} adjuntos existen en el contenedor`, `faltan: ${faltan.join(', ')}`);
  }
  const tmpN8n = compose('exec', '-T', 'n8n', 'ls', '/tmp');
  ok(!/mailhub-fixtures91-/.test(tmpN8n.stdout), 'no quedan temporales mailhub-fixtures91-* en /tmp del contenedor de n8n', salida(tmpN8n));
  ok(!fs.readdirSync(os.tmpdir()).some((x) => x.startsWith('mailhub-fixtures91-')), 'no quedan temporales mailhub-fixtures91-* en %TEMP%');
  r = ps('archivo', path.join('fake-mail', 'fixtures-91.ps1'), '-Container', `${PROYECTO}-no-existe`);
  ok(r.status !== 0 && /Fallo: docker/.test(r.log), 'un error de verdad sigue abortando con la salida redirigida (contenedor inexistente)', r.log);
}

(async () => {
  try {
    await main();
  } catch (error) {
    fallos++;
    console.log(`FALLO ${error.message}`);
  } finally {
    const r = retirar();
    ok(r.quedan.length === 0, `sin contenedores, volumenes ni redes del proyecto (${r.contenedores} contenedores con docker rm -f -v, ${r.vols.length} volumenes)`,
      `quedan: ${r.quedan.join(', ')}`);
    if (pg) {
      const b = await pg.retirar();
      ok(b.quedan.length === 0, 'sin restos de la base de la prueba ni de su cliente', `quedan: ${b.quedan.join(', ')}`);
    }
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
