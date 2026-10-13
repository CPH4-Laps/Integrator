#!/usr/bin/env node
// Prueba de #143: borra n8n 2.42.6 los binarios de las ejecuciones (modo filesystem, /home/node/.n8n/storage)?
// Base y n8n de prueba de tests/sql/base-prueba.js: por defecto, base propia en el Postgres compartido de
// mailhub-pruebas y n8n de tests/lib en su red, sin puertos (#396); con --efimero, Postgres en tmpfs y n8n propios en
// una red interna sin salida. n8n lleva la configuracion de ejecuciones del stack (EXECUTIONS_DATA_SAVE_ON_SUCCESS=none,
// EXECUTIONS_DATA_PRUNE=true, EXECUTIONS_DATA_MAX_AGE en horas y EXECUTIONS_DATA_HARD_DELETE_BUFFER por defecto, 1 h).
// Solo se acortan los intervalos de la purga (15 s en lugar de 60 y 15 min); el paso de MAX_AGE y del buffer se simula
// restando horas a stoppedAt y deletedAt. Workflows fake: tests/n8n/prueba-binarios-{exito,fallo,cli}-143.json.
// Al terminar borra el n8n con docker rm -f -v y la base. No toca el stack ni usa Ollama.
// Uso (Windows, Docker Desktop): node tests/n8n/probar-binarios-ejecuciones.js [--efimero]
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('../sql/base-prueba');

const EXITO = 'mhPrueba143Exito';
const FALLO = 'mhPrueba143Fallo';
const CLI = 'mhPrueba143CliMa';
const ENV_N8N = {
  EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'none', EXECUTIONS_DATA_PRUNE: 'true', EXECUTIONS_DATA_MAX_AGE: '1',
  EXECUTIONS_DATA_PRUNE_SOFT_DELETE_INTERVAL: '0.25', EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL: '0.25',
};
let pg = null;
let n8n = null;
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const salida = (r) => `${r.stdout || ''}${r.stderr || ''}`.trim();
const docker = (args) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const enN8n = (...args) => docker(['exec', n8n.contenedor, ...args]);
const workflow = (archivo) => JSON.parse(fs.readFileSync(path.join(__dirname, archivo), 'utf8').replace(/^\uFEFF/, ''));
const nota = (texto) => console.log(`      ${texto}`);
const hora = () => new Date().toISOString().slice(11, 19);

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

function sql(texto) {
  const r = pg.psql(texto, null, { args: ['-F', '|'] });
  if (r.status !== 0) throw new Error(`SQL fallo: ${texto}\n${r.err}`);
  return r.out;
}

// Filas de execution_entity (incluidas las borradas logicamente) por id.
function filas() {
  const out = sql(`SELECT id, "workflowId", status, mode, coalesce(to_char("deletedAt", 'HH24:MI:SS'), '') FROM execution_entity ORDER BY id;`);
  const m = new Map();
  for (const l of out.split('\n').filter(Boolean)) {
    const [id, wf, status, mode, borrada] = l.split('|');
    m.set(Number(id), { wf, status, mode, borrada });
  }
  return m;
}

// Binarios en disco por ejecucion: Map(id -> {wf, archivos}). No se lee su contenido.
function binarios() {
  const r = enN8n('sh', '-c',
    'cd /home/node/.n8n/storage/workflows 2>/dev/null && find . -path "*/binary_data/*" -type f ! -name "*.metadata" || true');
  const m = new Map();
  for (const l of r.stdout.split('\n').filter(Boolean)) {
    const p = l.split('/');
    if (p.length < 6 || p[2] !== 'executions') continue;
    const id = Number(p[3]);
    if (!m.has(id)) m.set(id, { wf: p[1], archivos: 0 });
    m.get(id).archivos++;
  }
  return m;
}

function esperar(condicion, ms, paso = 2000) {
  const limite = Date.now() + ms;
  while (Date.now() < limite) {
    if (condicion()) return true;
    dormir(paso);
  }
  return condicion();
}

async function arrancar() {
  pg = await P.prepararBase('binarios-143');
  console.log(pg.descripcion);
  n8n = await P.arrancarN8n(pg, { env: ENV_N8N, credenciales: false,
    workflows: ['prueba-binarios-exito-143.json', 'prueba-binarios-fallo-143.json', 'prueba-binarios-cli-143.json'].map(workflow),
    publicar: [EXITO, FALLO] });
  const puertos = docker(['inspect', '-f', '{{json .HostConfig.PortBindings}}', n8n.contenedor]).stdout.trim();
  if (!['{}', 'null'].includes(puertos)) throw new Error(`el n8n de prueba publica puertos: ${puertos}`);
  console.log(`n8n de prueba ${n8n.contenedor} (2.42.6, sin puertos publicados)`);
  await n8n.reiniciar();
}

async function main() {
  console.log('EXECUTIONS_DATA_SAVE_ON_SUCCESS=none, PRUNE=true, MAX_AGE=1 h, HARD_DELETE_BUFFER=1 h (defecto); intervalos de purga 15 s');
  await arrancar();
  // n8n activa el workflow publicado sin esperar al reinicio: lo que empezo antes del reinicio no cuenta aqui.
  const base = Number(sql('SELECT last_value FROM execution_entity_id_seq;'));
  console.log(`[${hora()}] workflows ${EXITO} y ${FALLO} publicados (Schedule cada 20 s; binario fake con Convert to File); n8n listo tras la ejecucion ${base}`);
  const cortadas = [...filas()].filter(([, x]) => x.status === 'crashed').map(([id, x]) => `${id} (${x.wf})`);
  if (cortadas.length) nota(`interrumpidas por el reinicio: ${cortadas.join(', ')}; quedan como crashed, con fila y binario, igual que una fallida`);

  console.log('\n## Criterio 1: ejecuciones con exito (SAVE_ON_SUCCESS=none)');
  const vistos = new Map();
  const fin = Date.now() + 80000;
  while (Date.now() < fin) {
    const ahora = Date.now();
    for (const [id, b] of binarios()) {
      if (b.wf !== EXITO || id <= base) continue;
      if (!vistos.has(id)) vistos.set(id, { desde: ahora, hasta: ahora });
      vistos.get(id).hasta = ahora;
    }
    dormir(1500);
  }
  const ids = [...vistos.keys()].sort((a, b) => a - b);
  nota(`[${hora()}] ejecuciones de ${EXITO} vistas con su binario en storage/workflows/${EXITO}/executions/<id>/binary_data: ${ids.join(', ')}`);
  ok(ids.length >= 3, `n8n escribe en disco el binario de cada ejecucion con exito (${ids.length} ejecuciones vistas en 80 s)`);
  const desaparecen = esperar(() => {
    const b = binarios();
    const f = filas();
    return ids.every((id) => !b.has(id) && !f.has(id));
  }, 60000);
  const vida = ids.map((id) => Math.round((vistos.get(id).hasta - vistos.get(id).desde) / 1000));
  ok(desaparecen, `al terminar, n8n borra la carpeta de cada una y su fila de execution_entity (en disco como mucho ${Math.max(...vida)} s con un intervalo de 15 s)`,
    `quedan en disco: ${ids.filter((id) => binarios().has(id)).join(', ')}; filas: ${JSON.stringify([...filas()].filter(([id]) => ids.includes(id)))}`);

  console.log('\n## Criterio 2: ejecuciones fallidas y EXECUTIONS_DATA_MAX_AGE');
  let f = filas();
  let b = binarios();
  const fallidas = [...f].filter(([id, x]) => id > base && x.wf === FALLO && x.status === 'error' && b.has(id)).map(([id]) => id);
  ok(fallidas.length >= 2, `las ejecuciones fallidas se guardan con status error y su binario en disco (${fallidas.join(', ')})`);
  const [vieja, control] = fallidas;
  dormir(35000);
  f = filas();
  b = binarios();
  ok(f.has(vieja) && !f.get(vieja).borrada && b.has(vieja) && f.has(control) && b.has(control),
    `antes de MAX_AGE (1 h) siguen ahi tras dos ciclos de purga: ${vieja} y ${control}, con fila y binario`);

  sql(`UPDATE execution_entity SET "startedAt" = "startedAt" - interval '2 hours', "stoppedAt" = "stoppedAt" - interval '2 hours',
       "createdAt" = "createdAt" - interval '2 hours' WHERE id = ${vieja};`);
  nota(`[${hora()}] simulado: la ejecucion ${vieja} termino hace 2 h (> MAX_AGE); ${control} queda de control`);
  ok(esperar(() => Boolean(filas().get(vieja)?.borrada), 45000), `la tarea de purga la marca como borrada (deletedAt) en el siguiente ciclo`);
  ok(binarios().has(vieja), `durante EXECUTIONS_DATA_HARD_DELETE_BUFFER (1 h) la fila y el binario siguen ahi`);
  sql(`UPDATE execution_entity SET "deletedAt" = "deletedAt" - interval '1 hour' WHERE id = ${vieja};`);
  nota(`[${hora()}] simulado: ha pasado el buffer de 1 h`);
  ok(esperar(() => !filas().has(vieja) && !binarios().has(vieja), 45000), `el borrado definitivo elimina la fila y sus binarios (storage/workflows/${FALLO}/executions/${vieja})`);
  f = filas();
  ok(f.has(control) && !f.get(control).borrada && binarios().has(control), `la ejecucion de control ${control}, mas reciente que MAX_AGE, sigue con su binario`);

  console.log('\n## Caracterizacion: n8n execute (CLI), como en #31');
  const cli = docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', n8n.contenedor, 'n8n', 'execute', `--id=${CLI}`]);
  nota(`n8n execute --id=${CLI} (Manual Trigger, Set y Convert to File): salida ${cli.status}`);
  if (cli.status !== 0) nota(salida(cli).split('\n').slice(-6).join('\n      '));
  const enCli = [...filas()].filter(([, x]) => x.mode === 'cli').map(([id]) => id);
  if (!enCli.length) {
    nota('no hay ninguna ejecucion en modo cli en execution_entity');
    return;
  }
  const idCli = Math.max(...enCli);
  const verCli = () => {
    const x = filas().get(idCli);
    return `fila ${x ? `${x.status}${x.borrada ? ', borrada' : ''}` : 'borrada del todo'}; binario en disco: ${binarios().has(idCli) ? 'si' : 'no'}`;
  };
  nota(`[${hora()}] ejecucion ${idCli} (mode cli) al terminar: ${verCli()}`);
  dormir(35000);
  nota(`[${hora()}] tras dos ciclos de purga: ${verCli()}`);
  await n8n.reiniciar();
  dormir(35000);
  nota(`[${hora()}] tras reiniciar n8n y dos ciclos mas: ${verCli()}`);
}

// docker rm -f -v del n8n de prueba (y su volumen anonimo de .n8n-files) y borrado de la base; sin "down -v".
async function retirar() {
  const quedan = [];
  let vols = [];
  if (n8n) {
    const nombre = n8n.contenedor;
    vols = docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', nombre]).stdout.trim().split(/\s+/).filter(Boolean);
    await n8n.parar();
    quedan.push(...docker(['ps', '-aq', '--filter', `name=^${nombre}$`]).stdout.trim().split(/\s+/).filter(Boolean),
      ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0));
  }
  if (pg) quedan.push(...(await pg.retirar()).quedan);
  return { vols, quedan };
}

(async () => {
  try {
    await main();
  } catch (error) {
    fallos++;
    console.log(`FALLO ${error.message}`);
  } finally {
    const r = await retirar();
    ok(r.quedan.length === 0, `n8n de prueba borrado con docker rm -f -v (${r.vols.length} volumen anonimo), base y contenedores de la prueba retirados`,
      `quedan: ${r.quedan.join(', ')}`);
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();