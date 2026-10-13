#!/usr/bin/env node
// Prueba del latido de los turnos (#588): un turno cuyo dueño sigue vivo no se reclama por la duración de la prueba (ni
// con este turnos.js ni con el anterior, commit TURNOS_ANTERIOR), aunque el dueño bloquee su bucle de eventos; se reclama
// en cuanto el dueño muere o si el latido se para (PID reutilizado); liberar y salir sin liberar no dejan restos; el
// envoltorio "ejecutar" late por la prueba envuelta; los candados sin latido siguen las reglas de antes. Todo en carpetas
// de turnos temporales con procesos simulados y plazos cortos: no toca C:\Code\Davi\turnos-prueba ni ocupa turnos reales.
// Uso: node tests/lib/probar-latido-turnos.js [--salida <archivo.txt>]
'use strict';

const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const T = require('./turnos');

const RAIZ = path.resolve(__dirname, '..', '..');
const TURNOS_JS = path.join(__dirname, 'turnos.js');
const TURNOS_ANTERIOR = 'c1a0ac2';
const argumento = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'turnos-588-'));

let fallos = 0;
const lineas = [];
const log = (t = '') => { const l = String(t).split(RAIZ).join('<repo>').split(TMP).join('<tmp>'); lineas.push(l); console.log(l); };
const ok = (c, texto, detalle) => {
  if (!c) fallos++;
  log(`${c ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const carpeta = () => { const d = path.join(TMP, `turnos-${++n}`); fs.mkdirSync(d); return d; };
const vivo = (pid) => T.pidVivo(pid);
const hasta = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await dormir(100); } return fn(); };
const sinTurno = async (fn) => { try { const t = await fn(); t.liberar?.(); return null; } catch (e) { return e.code || e.message; } };

// Dueño simulado: toma turno (latido cada 300 ms), escribe sus datos y hace lo que diga el modo.
const DUENO = path.join(TMP, 'dueno.js');
fs.writeFileSync(DUENO, `const T = require(${JSON.stringify(TURNOS_JS)});
const [dir, modo] = process.argv.slice(2);
T.tomarTurno({ dir, max: 1, agente: 'dueno-' + modo, latidoMs: 300 }).then((t) => {
  console.log(JSON.stringify({ archivo: t.archivo, vigilante: t.vigilante, pid: process.pid }));
  if (modo === 'bloquear') { setTimeout(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); console.log('desbloqueado'); }, 200); }
  if (modo === 'salir') setTimeout(() => {}, 500);
  else setInterval(() => {}, 1000);
});
`);
function lanzarDueno(dir, modo) {
  return new Promise((resolver, rechazar) => {
    const h = spawn(process.execPath, [DUENO, dir, modo], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    let buf = '';
    h.stdout.on('data', (d) => {
      buf += d;
      const l = buf.split('\n')[0];
      if (buf.includes('\n') && !h.datos) { h.datos = JSON.parse(l); resolver(h); }
    });
    h.on('exit', (code) => { h.salio = { code, t: Date.now() }; if (!h.datos) rechazar(new Error(`el dueño salió con ${code}`)); });
  });
}
const candado = (o) => `agente: ${o.agente}\npid: ${o.pid}\nhora: ${o.hora}\nficha: ${crypto.randomBytes(8).toString('hex')}\ncomando: simulado\n`
  + `${o.latido ? `tomado: ${o.tomado || o.hora}\nlatido: ${o.latido}\n` : ''}`;
const haceMin = (m) => new Date(Date.now() - m * 60000).toISOString();

async function bug() {
  log('\n## El bug: el dueño vivo no pierde el turno por la duración de la prueba');
  const dir = carpeta();
  const d = await lanzarDueno(dir, 'colgar');
  const antes = T.leer(d.datos.archivo);
  ok(antes.latido === 0.3 && antes.tomado && vivo(d.datos.vigilante), 'el candado lleva tomado y latido, y el vigilante está vivo',
    `latido ${antes.latido} s, tomado ${antes.tomado}, vigilante pid ${d.datos.vigilante}`);
  await dormir(1500);
  const despues = T.leer(d.datos.archivo);
  ok(despues.horaMs > antes.horaMs && despues.tomado === antes.tomado && despues.ficha === antes.ficha, 'el latido renueva hora; tomado y ficha no cambian',
    `${antes.hora} -> ${despues.hora}`);
  // caducaMs de 1 s simula que han pasado los 45 minutos.
  const r = await sinTurno(() => T.tomarTurno({ dir, max: 1, agente: 'reclamador', caducaMs: 1000, latidoCaducaMs: 2000, esperaMaxMs: 4000 }));
  ok(r === 'SIN_TURNO' && T.leer(d.datos.archivo)?.ficha === antes.ficha, 'con la caducidad por antigüedad vencida, no se reclama (SIN_TURNO)', r);
  let codigo;
  try { codigo = execFileSync('git', ['show', `${TURNOS_ANTERIOR}:tests/lib/turnos.js`], { cwd: RAIZ, encoding: 'utf8' }); } catch (e) { ok(false, 'git show del turnos.js anterior', e.message); }
  if (codigo) {
    const viejoJs = path.join(TMP, 'turnos-anterior.js');
    fs.writeFileSync(viejoJs, codigo);
    const Viejo = require(viejoJs);
    const rv = await sinTurno(() => Viejo.tomarTurno({ dir, max: 1, agente: 'reclamador-anterior', caducaMs: 1000, esperaMaxMs: 4000 }));
    ok(rv === 'SIN_TURNO' && T.leer(d.datos.archivo)?.ficha === antes.ficha, `el turnos.js anterior (${TURNOS_ANTERIOR}) tampoco lo reclama: ve hora renovada`, rv);
  }

  log('\n## El dueño muere: el vigilante para y el turno se reclama al momento');
  d.kill('SIGKILL');
  ok(await hasta(() => !vivo(d.datos.vigilante), 3000), 'el vigilante termina al cerrarse la tubería del dueño', `vigilante pid ${d.datos.vigilante}`);
  const t = await T.tomarTurno({ dir, max: 1, agente: 'tras-muerte', esperaMaxMs: 3000, latidoMs: 300 });
  ok(t.reclamado?.motivo === 'pid muerto', 'se reclama por pid muerto', t.reclamado?.motivo);
  t.liberar();
}

async function bloqueado() {
  log('\n## El dueño bloquea su bucle de eventos (como execFileSync): el latido sigue');
  const dir = carpeta();
  const d = await lanzarDueno(dir, 'bloquear');
  await dormir(700);
  const h1 = T.leer(d.datos.archivo).horaMs;
  const r = await sinTurno(() => T.tomarTurno({ dir, max: 1, agente: 'reclamador', caducaMs: 1000, latidoCaducaMs: 1500, esperaMaxMs: 3500 }));
  const h2 = T.leer(d.datos.archivo).horaMs;
  ok(r === 'SIN_TURNO', 'durante 5 s de bloqueo, con latido caducando a 1,5 s, no se reclama', r);
  ok(h2 - h1 >= 2000, 'el vigilante renovó la hora mientras el dueño estaba bloqueado', `${Math.round((h2 - h1) / 100) / 10} s más`);
  d.kill('SIGKILL');
  await hasta(() => !vivo(d.datos.vigilante), 3000);
}

async function pidReutilizado() {
  log('\n## Latido parado con el PID vivo (PID reutilizado por Windows o vigilante caído)');
  const dir = carpeta();
  fs.writeFileSync(path.join(dir, 'slot-1.txt'), candado({ agente: 'parado', pid: process.pid, hora: haceMin(11), latido: 60 }));
  const t = await T.tomarTurno({ dir, max: 1, agente: 'reclama', esperaMaxMs: 3000 });
  ok(/^sin latido desde hace 11 min$/.test(t.reclamado?.motivo || ''), 'latido de hace 11 min (limite 10): se reclama', t.reclamado?.motivo);
  t.liberar();
  const fresco = candado({ agente: 'larguisima', pid: process.pid, hora: haceMin(5), tomado: haceMin(300), latido: 60 });
  fs.writeFileSync(path.join(dir, 'slot-1.txt'), fresco);
  const r = await sinTurno(() => T.tomarTurno({ dir, max: 1, agente: 'reclama', esperaMaxMs: 2500 }));
  ok(r === 'SIN_TURNO' && fs.readFileSync(path.join(dir, 'slot-1.txt'), 'utf8') === fresco,
    'latido de hace 5 min y 5 h con turno, PID vivo: no se reclama', r);
  const e = T.estado({ dir, max: 1 })[0];
  ok(e.hora === T.leer(path.join(dir, 'slot-1.txt')).tomado && e.latidoHaceS >= 299 && e.largo === '5 h con turno' && !e.huerfano,
    'el estado muestra desde cuándo tiene el turno, el latido y el aviso de más de 3 h', `${e.hora}, latido hace ${e.latidoHaceS} s, ${e.largo}`);
  const cli = execFileSync(process.execPath, [TURNOS_JS, 'estado'], { encoding: 'utf8', env: { ...process.env, MAILHUB_TURNOS_DIR: dir, MAILHUB_TURNOS_MAX: '1' } });
  ok(/slot-1\.txt: larguisima pid \d+ desde \S+ \(latido hace \d+ s; 5 h con turno\)/.test(cli), 'turnos.js estado lo muestra igual', cli.trim());
  fs.unlinkSync(path.join(dir, 'slot-1.txt'));
}

async function liberarYSalir() {
  log('\n## liberar y salir sin liberar no dejan candados ni vigilantes');
  const dir = carpeta();
  const t = await T.tomarTurno({ dir, max: 1, agente: 'libera', latidoMs: 200 });
  ok(vivo(t.vigilante), 'el turno tiene vigilante', `pid ${t.vigilante}`);
  t.liberar();
  await dormir(700);
  ok(!fs.existsSync(t.archivo) && await hasta(() => !vivo(t.vigilante), 2000), 'tras liberar no queda candado (el vigilante no lo recrea) ni vigilante');
  ok(T.renovar(t.archivo, t.ficha) === false && !fs.existsSync(t.archivo), 'renovar no crea un candado que no existe');
  fs.writeFileSync(path.join(dir, 'slot-1.txt'), candado({ agente: 'otro', pid: process.pid, hora: new Date().toISOString(), latido: 60 }));
  const ajeno = fs.readFileSync(path.join(dir, 'slot-1.txt'), 'utf8');
  ok(T.renovar(path.join(dir, 'slot-1.txt'), t.ficha) === false && fs.readFileSync(path.join(dir, 'slot-1.txt'), 'utf8') === ajeno, 'renovar no toca el candado de otro');
  fs.unlinkSync(path.join(dir, 'slot-1.txt'));

  const d = await lanzarDueno(dir, 'salir');
  await hasta(() => d.salio, 5000);
  ok(d.salio && !fs.existsSync(d.datos.archivo), 'un dueño que termina sin liberar sale solo (el vigilante no lo retiene) y borra su candado',
    d.salio ? `salió con ${d.salio.code}` : 'no salió en 5 s');
  ok(await hasta(() => !vivo(d.datos.vigilante), 2000), 'y su vigilante termina');
}

async function envoltorio() {
  log('\n## El envoltorio "ejecutar" late por la prueba envuelta');
  const dir = carpeta();
  const hijo = path.join(TMP, 'envuelto.js');
  fs.writeFileSync(hijo, `const T = require(${JSON.stringify(TURNOS_JS)});
const [archivo] = process.env.MAILHUB_TURNO.split('|');
const h1 = T.leer(archivo).hora;
setTimeout(async () => { const t = await T.tomarTurno(); console.log(JSON.stringify({ h1, h2: T.leer(archivo).hora, heredado: !!t.heredado })); }, 1500);
`);
  const r = await new Promise((res) => {
    const h = spawn(process.execPath, [TURNOS_JS, 'ejecutar', '--agente', 'envoltorio', '--', 'node', hijo],
      { env: { ...process.env, MAILHUB_TURNOS_DIR: dir, MAILHUB_TURNOS_LATIDO_MS: '300', MAILHUB_TURNO: '' }, windowsHide: true });
    let out = '';
    let err = '';
    h.stdout.on('data', (x) => { out += x; });
    h.stderr.on('data', (x) => { err += x; });
    h.on('exit', (code) => res({ code, out, err }));
  });
  let datos = {};
  try { datos = JSON.parse(r.out.trim().split('\n').pop()); } catch { /* sin salida */ }
  ok(r.code === 0 && datos.heredado && Date.parse(datos.h2) > Date.parse(datos.h1), 'la prueba envuelta hereda el turno y la hora se renueva mientras corre',
    `${datos.h1} -> ${datos.h2}${r.code ? ` | ${r.err}` : ''}`);
  ok(T.estado({ dir }).every((s) => s.libre), 'al terminar, el envoltorio libera el turno');
}

async function compatibilidad() {
  log('\n## Candados sin latido (turnos.js anterior a #588): las reglas de antes');
  const dir = carpeta();
  fs.writeFileSync(path.join(dir, 'slot-1.txt'), candado({ agente: 'anterior', pid: process.pid, hora: haceMin(46) }));
  const t = await T.tomarTurno({ dir, max: 1, agente: 'reclama', esperaMaxMs: 3000 });
  ok(t.reclamado?.motivo === 'mas de 45 min', 'sin latido, con el PID vivo y 46 min: se reclama como antes', t.reclamado?.motivo);
  t.liberar();
  const reciente = candado({ agente: 'anterior', pid: process.pid, hora: haceMin(20) });
  fs.writeFileSync(path.join(dir, 'slot-1.txt'), reciente);
  const r = await sinTurno(() => T.tomarTurno({ dir, max: 1, agente: 'reclama', esperaMaxMs: 2500 }));
  ok(r === 'SIN_TURNO', 'sin latido, con el PID vivo y 20 min: no se reclama', r);
  fs.unlinkSync(path.join(dir, 'slot-1.txt'));
}

(async () => {
  const t0 = Date.now();
  log('# Prueba del latido de los turnos (#588)');
  log(`# ${new Date().toISOString()} | rama ${RAIZ.split(path.sep).pop()}`);
  try {
    await bug();
    await bloqueado();
    await pidReutilizado();
    await liberarYSalir();
    await envoltorio();
    await compatibilidad();
  } catch (e) {
    ok(false, 'excepcion', e.stack || e.message);
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  log(`\nResultado: ${fallos ? `${fallos} fallos` : 'ok'} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos ? 1 : 0);
})();
