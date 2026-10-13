#!/usr/bin/env node
// Prueba de la plantilla de n8n del entorno compartido (#465): el n8n de una base clonada de la plantilla arranca sin
// migrar y en menos de 30 s (con la medida sin plantilla al lado), las tablas de n8n pasan al rol <base>_n8n, la huella
// cambia con la imagen de n8n o con init.sql, dos procesos sin plantilla solo la generan una vez, las bases siguen
// aisladas y se borran, y limpiarHuerfanas no toca la plantilla. La plantilla de la concurrencia lleva una sal propia
// (PRUEBAS_PLANTILLA_SAL) y se borra al terminar; nunca se borran plantillas de otras ramas. Solo datos fake.
// Uso: .\scripts\turno-prueba.ps1 -- node tests/lib/probar-plantilla-n8n.js [--salida <archivo.txt>]
'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const E = require('./entorno-compartido');

const RAIZ = path.resolve(__dirname, '..', '..');
const ENTORNO_JS = path.join(__dirname, 'entorno-compartido.js');
const argumento = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');

let fallos = 0;
const lineas = [];
const log = (t = '') => { const l = String(t).split(RAIZ).join('<repo>'); lineas.push(l); console.log(l); };
const ok = (c, texto, detalle) => {
  if (!c) fallos++;
  log(`${c ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
};
const s = (ms) => (ms / 1000).toFixed(1);

function ejecutar(cmd, args, { env, tiempo = 0 } = {}) {
  return new Promise((resolver) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: tiempo, windowsHide: true, env: env || process.env },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
  });
}
const lineasMigracion = async (contenedor) => {
  const r = await ejecutar('docker', ['logs', contenedor]);
  return `${r.out}\n${r.err}`.split('\n').filter((l) => /migration/i.test(l) && !/migration lock/i.test(l));
};

// Workflow fake: lee con la credencial fija de escritura para comprobar que n8n y las credenciales funcionan.
const WF = {
  id: 'mhPruebaPlant465', name: 'Prueba plantilla 465', active: false, settings: {}, connections: { Inicio: { main: [[{ node: 'Consultar', type: 'main', index: 0 }]] } },
  nodes: [
    { id: 'p465-inicio', name: 'Inicio', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: 'p465-consulta', name: 'Consultar', type: 'n8n-nodes-base.postgres', typeVersion: 2.5, position: [240, 0],
      parameters: { operation: 'executeQuery', query: 'SELECT current_user AS usuario, count(*)::int AS cuentas FROM mail.accounts;', options: {} },
      credentials: { postgres: { id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)' } } },
  ],
};

async function sinPlantilla() {
  log('\n## Referencia: base sin plantilla (plantillaN8n: false), su n8n migra la base vacia');
  const db = await E.crearBase('plantilla sin', { plantillaN8n: false, migraciones: [], log: (x) => log(`   ${x}`) });
  let n8n;
  try {
    ok(db.plantilla === null, 'la base se crea sin plantilla', db.base);
    n8n = await E.arrancarN8n({ base: db, credenciales: false, log: (x) => log(`   ${x}`) });
    const mig = await lineasMigracion(n8n.contenedor);
    ok(mig.length > 0, `n8n migra la base vacia y responde en ${s(n8n.msListo)} s`, `${mig.length} lineas de migracion en el log (sin contar el candado), la primera: ${(mig[0] || '').trim()}`);
    return n8n.msListo;
  } finally {
    if (n8n) await n8n.parar();
    await E.borrarBase(db);
  }
}

async function conPlantilla() {
  log('\n## Criterio 1: base clonada de la plantilla actual');
  const p = E.nombrePlantilla();
  const t = Date.now();
  const r = await E.asegurarPlantillaN8n({ log: (x) => log(`   ${x}`) });
  ok(r.nombre === p.nombre, `plantilla de esta rama ${r.generada ? 'generada' : 'reutilizada'} en ${s(Date.now() - t)} s`, r.nombre);
  const info = (await E.leerPlantillas()).find((x) => x.nombre === p.nombre);
  ok(info && info.lista === true && info.conexiones === false && info.huella === p.huella,
    'lista, con ALLOW_CONNECTIONS false y con su huella en los metadatos', info && JSON.stringify({ lista: info.lista, conexiones: info.conexiones, tablas: info.tablas, migraciones: info.migraciones }));

  const a = await E.crearBase('plantilla a', { log: (x) => log(`   ${x}`) });
  const b = await E.crearBase('plantilla b', { migraciones: [], log: (x) => log(`   ${x}`) });
  let n8n;
  try {
    ok(a.plantilla === p.nombre && b.plantilla === p.nombre, 'las dos bases se clonan de la plantilla de esta rama', `${a.base}, ${b.base}`);
    const ajenos = await a.valor(`SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) <> '${a.roles.n8n.usuario}';`);
    const tablas = await a.valor(`SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tableowner = '${a.roles.n8n.usuario}';`);
    ok(ajenos === '0' && Number(tablas) > 0, `las tablas, secuencias e indices de n8n son de ${a.roles.n8n.usuario}`, `${tablas} tablas suyas, ${ajenos} objetos de otro rol`);
    const migradas = await a.valor('SELECT count(*) FROM mail.schema_migrations;');
    const archivos = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => /^\d{3}-.*\.sql$/.test(f)).length;
    ok(Number(migradas) === archivos, 'init.sql de la plantilla y despues todas las migraciones de mail', `${migradas} de ${archivos}`);

    n8n = await E.arrancarN8n({ base: a, workflows: [WF], log: (x) => log(`   ${x}`) });
    const mig = await lineasMigracion(n8n.contenedor);
    ok(mig.length === 0, 'n8n no aplica ninguna migracion', mig.slice(0, 5).join(' | '));
    ok(n8n.msListo < 30000, `n8n responde en ${s(n8n.msListo)} s (menos de 30 s)`);
    const e = await n8n.ejecutarWorkflow(WF.id);
    const fila = e.runData?.Consultar?.[0]?.data?.main?.[0]?.[0]?.json;
    ok(!e.error && fila?.usuario === a.roles.mail_app.usuario, 'importa credenciales y un workflow y lo ejecuta con <base>_app',
      e.error || JSON.stringify(fila));

    log('\n## Criterio 4: aislamiento y borrado');
    const ajena = await a.sql('SELECT 1;', b.roles.mail_reader.usuario);
    ok(!ajena.ok && /permission denied/i.test(ajena.err), 'el rol de otra base no se conecta a esta', ajena.err.split('\n')[0]);
    const grupo = await a.valor(`SELECT has_database_privilege('mail_app', '${a.base}', 'CONNECT')::text || ' ' || has_database_privilege('public', '${a.base}', 'CONNECT')::text;`);
    ok(grupo === 'false false', 'ni mail_app ni PUBLIC tienen CONNECT en la base clonada', grupo);
    const lector = await a.sql('SELECT count(*) FROM public.migrations;', 'mail_reader');
    ok(!lector.ok, 'el lector de la base no lee las tablas de n8n', lector.err.split('\n')[0]);
  } finally {
    if (n8n) await n8n.parar();
    await E.borrarBase(a);
    await E.borrarBase(b);
  }
  const restos = await E.crearBase('plantilla consulta', { migraciones: [], plantillaN8n: false });
  try {
    const quedan = await restos.valor(`SELECT count(*) FROM pg_database WHERE datname IN ('${a.base}', '${b.base}');`);
    const roles = await restos.valor(`SELECT count(*) FROM pg_roles WHERE rolname LIKE '${a.base}\\_%' OR rolname LIKE '${b.base}\\_%';`);
    ok(quedan === '0' && roles === '0', 'borrarBase quita las bases clonadas y sus roles', `${quedan} bases, ${roles} roles`);
  } finally { await E.borrarBase(restos); }
  await E.limpiarHuerfanas({ edadMinMs: 0 });
  ok((await E.leerPlantillas()).some((x) => x.nombre === p.nombre && x.lista), 'limpiarHuerfanas no borra la plantilla');
}

function huellas() {
  log('\n## Criterio 2: la huella cambia con la imagen de n8n o con init.sql');
  const base = E.nombrePlantilla();
  const init = fs.readFileSync(path.join(RAIZ, 'sql', 'init.sql'), 'utf8');
  const otraVersion = E.nombrePlantilla({ imagen: 'docker.n8n.io/n8nio/n8n:2.43.0' });
  const otroInit = E.nombrePlantilla({ init: `${init}\n-- cambio\n` });
  ok(/^plantilla_n8n_[a-z0-9_]+_[0-9a-f]{12}$/.test(base.nombre), 'nombre plantilla_n8n_<version>_<huella>', base.nombre);
  ok(otraVersion.nombre !== base.nombre && otraVersion.nombre.includes('2_43_0'), 'otra version de n8n, otra plantilla', otraVersion.nombre);
  ok(otroInit.nombre !== base.nombre, 'otro init.sql, otra plantilla', otroInit.nombre);
  const lf = 'SELECT 1;\nSELECT 2;\n';
  ok(E.nombrePlantilla({ init: lf }).nombre === E.nombrePlantilla({ init: lf.replace(/\n/g, '\r\n') }).nombre,
    'los finales de linea (CRLF de un checkout de Windows) no cambian la huella');
  ok(E.nombrePlantilla().nombre === base.nombre, 'la misma imagen y el mismo init.sql dan siempre la misma plantilla');
}

async function concurrencia() {
  log('\n## Criterio 3: dos procesos sin plantilla a la vez, solo uno la genera (sal propia de esta prueba)');
  const sal = `p465-${crypto.randomBytes(4).toString('hex')}`;
  const esperada = E.nombrePlantilla({ sal }).nombre;
  const codigo = `const E=require(${JSON.stringify(ENTORNO_JS)});(async()=>{const db=await E.crearBase('plantilla concurrente',`
    + "{migraciones:[],log:(x)=>console.log(x)});console.log('PLANTILLA='+db.plantilla);await E.borrarBase(db);})()"
    + '.catch((e)=>{console.error(e.message);process.exit(1);});';
  const env = { ...process.env, PRUEBAS_PLANTILLA_SAL: sal };
  try {
    const t = Date.now();
    const [r1, r2] = await Promise.all([1, 2].map(() => ejecutar(process.execPath, ['-e', codigo], { env, tiempo: 1800000 })));
    const salidas = [r1, r2].map((r) => `${r.out}\n${r.err}`);
    const generan = salidas.filter((o) => /generando la plantilla/.test(o)).length;
    const usadas = salidas.map((o) => (/PLANTILLA=(\S+)/.exec(o) || [])[1]);
    ok(r1.status === 0 && r2.status === 0, `los dos procesos terminan en ${s(Date.now() - t)} s`, [r1, r2].filter((r) => r.status !== 0).map((r) => r.err.trim().slice(-300)).join(' | '));
    ok(generan === 1, 'solo uno genera la plantilla; el otro espera al candado y la reutiliza', `${generan} la generan`);
    ok(usadas.every((u) => u === esperada), 'los dos clonan la plantilla de su huella, no la de esta rama', usadas.join(', '));
    ok(!usadas.includes(E.nombrePlantilla().nombre), 'nunca usan una plantilla de otra huella');
    const recientes = await E.limpiarPlantillas({ nombres: [esperada] });
    ok(recientes.length === 0, 'limpiar no borra una plantilla usada hace menos de 24 h');
  } finally {
    const borradas = await E.limpiarPlantillas({ edadMinMs: 0, nombres: [esperada] }).catch(() => []);
    ok(borradas.includes(esperada) && !(await E.leerPlantillas()).some((x) => x.nombre === esperada),
      'limpiar borra una plantilla de otra huella sin uso (la de la sal)', borradas.join(', '));
  }
}

(async () => {
  const t0 = Date.now();
  log('# Prueba de la plantilla de n8n del entorno compartido (#465)');
  log(`# ${new Date().toISOString()} | rama ${RAIZ.split(path.sep).pop()} | plantilla de esta rama ${E.nombrePlantilla().nombre}`);
  try {
    huellas();
    const antes = await sinPlantilla();
    await conPlantilla();
    await concurrencia();
    log(`\n# Referencia sin plantilla: n8n respondio en ${s(antes)} s`);
  } catch (e) {
    ok(false, 'excepcion', e.stack || e.message);
  }
  log(`\nResultado: ${fallos ? `${fallos} fallos` : 'ok'} (${s(Date.now() - t0)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos ? 1 : 0);
})();
