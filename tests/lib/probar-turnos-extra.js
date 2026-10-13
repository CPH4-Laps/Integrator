#!/usr/bin/env node
// Prueba de los turnos extra (#587): sin max-turnos.txt siguen siendo 3; con él, los turnos por encima de 3 solo se dan
// con memoria disponible y sin OOM recientes (lecturas simuladas), un huérfano extra solo se reclama con holgura,
// MAILHUB_TURNOS_MAX manda sobre el archivo, el tope es 6, el turnos.js anterior (commit TURNOS_ANTERIOR) solo usa
// slot-1..3 y el estado lo muestra. Todo en carpetas de turnos temporales: no toca C:\Code\Davi\turnos-prueba.
// La medición real (docker exec cat /proc/meminfo y docker events) es de solo lectura. No ocupa turno ni levanta nada.
// Uso: node tests/lib/probar-turnos-extra.js [--salida <archivo.txt>]
'use strict';

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const T = require('./turnos');

const RAIZ = path.resolve(__dirname, '..', '..');
const TURNOS_JS = path.join(__dirname, 'turnos.js');
const TURNOS_ANTERIOR = 'c1a0ac2';
const argumento = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');

let fallos = 0;
const lineas = [];
const log = (t = '') => { const l = String(t).split(RAIZ).join('<repo>').split(os.tmpdir()).join('<tmp>'); lineas.push(l); console.log(l); };
const ok = (c, texto, detalle) => {
  if (!c) fallos++;
  log(`${c ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
};

const carpetas = [];
const carpeta = (config) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'turnos-587-'));
  carpetas.push(d);
  if (config !== undefined) fs.writeFileSync(path.join(d, 'max-turnos.txt'), config);
  return d;
};
// Lecturas simuladas: cuenta las llamadas para comprobar que solo se mide al intentar un turno extra.
const simulada = (r) => { const f = async () => { f.llamadas++; if (r instanceof Error) throw r; return r; }; f.llamadas = 0; return f; };
const HOLGADA = { libreGib: 6, oom: [], error: null };
const tomar = (dir, agente, extra = {}) => T.tomarTurno({ dir, agente, esperaMaxMs: 2500, ...extra });
const sinTurno = async (dir, extra) => { try { (await tomar(dir, 'sobra', extra)).liberar(); return null; } catch (e) { return e.code; } };
const nombres = (turnos) => turnos.map((t) => path.basename(t.archivo)).join(', ');

async function porDefecto() {
  log('\n## Criterio 1: sin max-turnos.txt ni MAILHUB_TURNOS_MAX, como mucho 3');
  const dir = carpeta();
  const medir = simulada(HOLGADA);
  ok(T.estado({ dir }).length === 3 && !T.estado({ dir }).some((s) => s.extra), 'el estado muestra 3 turnos, ninguno extra');
  const t = [await tomar(dir, 'a', { medirHolgura: medir }), await tomar(dir, 'b', { medirHolgura: medir }), await tomar(dir, 'c', { medirHolgura: medir })];
  ok(nombres(t) === 'slot-1.txt, slot-2.txt, slot-3.txt', 'tres pruebas toman slot-1..3', nombres(t));
  ok(await sinTurno(dir, { medirHolgura: medir }) === 'SIN_TURNO', 'la cuarta espera (SIN_TURNO tras 2,5 s)');
  ok(medir.llamadas === 0, 'sin turnos extra no se mide la memoria', `${medir.llamadas} mediciones`);
  t.forEach((x) => x.liberar());
}

async function extra() {
  log('\n## Criterio 2: max-turnos.txt con 4: el turno 4 solo con holgura y sin OOM (lecturas simuladas)');
  const dir = carpeta('4\nholgura_gib: 2\n');
  const est = T.estado({ dir });
  ok(est.length === 4 && est[3].extra && !est[2].extra, 'el estado muestra 4 turnos y slot-4 es extra');
  const t = [await tomar(dir, 'a'), await tomar(dir, 'b'), await tomar(dir, 'c')];
  ok(nombres(t) === 'slot-1.txt, slot-2.txt, slot-3.txt', 'los tres primeros se dan sin medir', nombres(t));
  const casos = [
    ['con 1,5 GiB libres (minimo 2)', { libreGib: 1.5, oom: [], error: null }, /1\.5 GiB libres, minimo 2/],
    ['con un OOM reciente', { libreGib: 6, oom: ['mailhub-pruebas-clamd-1'], error: null }, /OOM en los ultimos 30 min \(mailhub-pruebas-clamd-1\)/],
    ['si no se puede medir', { libreGib: null, oom: null, error: 'sin /proc/meminfo de x' }, /no se pudo medir/],
    ['si la medicion falla', new Error('docker no responde'), /no se pudo medir la memoria \(docker no responde\)/],
  ];
  for (const [texto, lectura, patron] of casos) {
    let aviso = null;
    const codigo = await sinTurno(dir, { medirHolgura: simulada(lectura), alEsperar: (e, h) => { aviso = h; } });
    const h = await T.hayHolgura(T.opcionesBase({ dir, medirHolgura: simulada(lectura) }));
    ok(codigo === 'SIN_TURNO' && !h.ok && patron.test(h.motivo), `sin turno extra ${texto}`, h.motivo);
    if (aviso) ok(patron.test(aviso.motivo), `el aviso de espera explica por que (${texto})`, aviso.motivo);
  }
  const medir = simulada(HOLGADA);
  const cuarto = await tomar(dir, 'd', { medirHolgura: medir });
  ok(path.basename(cuarto.archivo) === 'slot-4.txt' && /6\.0 GiB libres/.test(cuarto.extra?.motivo || ''), 'con 6 GiB libres y sin OOM da slot-4', cuarto.extra?.motivo);
  ok(await sinTurno(dir, { medirHolgura: simulada(HOLGADA) }) === 'SIN_TURNO', 'una quinta prueba espera: el maximo es 4');
  cuarto.liberar();
  t.forEach((x) => x.liberar());
  ok(T.estado({ dir }).every((s) => s.libre), 'al liberar, los 4 turnos quedan libres');

  log('\n## Huerfano en un turno extra: solo se reclama con holgura');
  const ocupados = [await tomar(dir, 'a'), await tomar(dir, 'b'), await tomar(dir, 'c')];
  fs.writeFileSync(path.join(dir, 'slot-4.txt'), `agente: muerto\npid: 999999\nhora: ${new Date().toISOString()}\nficha: 0123456789abcdef\ncomando: x\n`);
  ok(await sinTurno(dir, { medirHolgura: simulada({ libreGib: 1, oom: [], error: null }) }) === 'SIN_TURNO'
    && T.leer(path.join(dir, 'slot-4.txt'))?.agente === 'muerto', 'sin holgura, el huerfano de slot-4 se queda');
  const r = await tomar(dir, 'reclama', { medirHolgura: simulada(HOLGADA) });
  ok(path.basename(r.archivo) === 'slot-4.txt' && r.reclamado?.motivo === 'pid muerto', 'con holgura se reclama (pid muerto)', r.reclamado?.motivo);
  r.liberar();
  ocupados.forEach((x) => x.liberar());
}

function configuracion() {
  log('\n## Configuracion: MAILHUB_TURNOS_MAX manda, tope de 6 y holgura por defecto');
  const dir = carpeta('9\n');
  ok(T.estado({ dir }).length === 6, 'max-turnos.txt con 9 se queda en el tope de 6');
  const dir4 = carpeta('4\n');
  process.env.MAILHUB_TURNOS_MAX = '3';
  ok(T.estado({ dir: dir4 }).length === 3, 'MAILHUB_TURNOS_MAX=3 manda sobre max-turnos.txt con 4');
  delete process.env.MAILHUB_TURNOS_MAX;
  ok(T.opcionesBase({ dir: dir4 }).holguraGib === 3, 'sin holgura_gib, la holgura minima es 3 GiB');
  ok(T.opcionesBase({ dir: carpeta('basura\n') }).max === 3, 'un max-turnos.txt sin cifra deja 3');
}

async function anterior() {
  log(`\n## Criterio 3: el turnos.js anterior (${TURNOS_ANTERIOR}) convive y el total no pasa del maximo`);
  let codigo;
  try {
    codigo = execFileSync('git', ['show', `${TURNOS_ANTERIOR}:tests/lib/turnos.js`], { cwd: RAIZ, encoding: 'utf8' });
  } catch (e) {
    ok(false, `no se pudo leer el turnos.js de ${TURNOS_ANTERIOR}`, e.message);
    return;
  }
  const viejoJs = path.join(carpeta(), 'turnos-anterior.js');
  fs.writeFileSync(viejoJs, codigo);
  const Viejo = require(viejoJs);
  const dir = carpeta('4\nholgura_gib: 2\n');
  ok(Viejo.estado({ dir }).length === 3, 'el anterior ignora max-turnos.txt: ve 3 turnos');
  const nuevos = [await tomar(dir, 'n1'), await tomar(dir, 'n2')];
  const viejo = await Viejo.tomarTurno({ dir, agente: 'viejo', esperaMaxMs: 2500 });
  ok(path.basename(viejo.archivo) === 'slot-3.txt', 'con slot-1 y slot-2 ocupados, el anterior toma slot-3', path.basename(viejo.archivo));
  const cuarto = await tomar(dir, 'n3', { medirHolgura: simulada(HOLGADA) });
  ok(path.basename(cuarto.archivo) === 'slot-4.txt', 'el nuevo toma el extra slot-4 con holgura');
  let viejoSin = null;
  try { (await Viejo.tomarTurno({ dir, agente: 'viejo-2', esperaMaxMs: 2500 })).liberar(); } catch (e) { viejoSin = e.code; }
  ok(viejoSin === 'SIN_TURNO', 'otro anterior espera: no usa slot-4');
  ok(await sinTurno(dir, { medirHolgura: simulada(HOLGADA) }) === 'SIN_TURNO', 'otro nuevo espera: 4 ocupados de 4');
  ok(fs.readdirSync(dir).filter((f) => /^slot-\d+\.txt$/.test(f)).length === 4, 'nunca hay mas candados que el maximo configurado (4)');
  [...nuevos, viejo, cuarto].forEach((x) => x.liberar());
}

async function real() {
  log('\n## Medicion real (solo lectura) y estado por la CLI');
  const h = await T.medirHolgura();
  if (h.error) { log(`   aviso: sin el Postgres compartido no hay medicion real (${h.error}); se omite`); return; }
  ok(typeof h.libreGib === 'number' && h.libreGib > 0 && Array.isArray(h.oom), 'mide la memoria disponible de la VM de Docker y los OOM de 30 min',
    `${h.libreGib.toFixed(1)} GiB libres, ${h.oom.length} OOM`);
  const dir = carpeta('4\n');
  const r = spawnSync(process.execPath, [TURNOS_JS, 'estado'], { encoding: 'utf8', env: { ...process.env, MAILHUB_TURNOS_DIR: dir } });
  ok(r.status === 0 && /slot-4\.txt: libre \(extra: con 3 GiB libres\)/.test(r.stdout) && /turnos extra (disponibles|parados): /.test(r.stdout),
    'turnos.js estado muestra slot-4 como extra y si hay holgura', r.stdout.trim().split('\n').slice(-2).join(' | '));
}

(async () => {
  const t0 = Date.now();
  log('# Prueba de los turnos extra con memoria libre (#587)');
  log(`# ${new Date().toISOString()} | rama ${RAIZ.split(path.sep).pop()}`);
  try {
    await porDefecto();
    await extra();
    configuracion();
    await anterior();
    await real();
  } catch (e) {
    ok(false, 'excepcion', e.stack || e.message);
  } finally {
    delete process.env.MAILHUB_TURNOS_MAX;
    for (const d of carpetas) fs.rmSync(d, { recursive: true, force: true });
  }
  log(`\nResultado: ${fallos ? `${fallos} fallos` : 'ok'} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos ? 1 : 0);
})();
