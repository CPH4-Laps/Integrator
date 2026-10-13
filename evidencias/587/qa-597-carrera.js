'use strict';
// QA #597: carreras entre procesos reales por los turnos, con el turnos.js nuevo (PR) y el anterior (develop) a la vez,
// en carpetas de turnos temporales y con memoria simulada. No toca C:\Code\Davi\turnos-prueba ni levanta nada.
// Uso: node %TEMP%\qa597\carrera.js <worktree-del-PR> <turnos-anterior.js>
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const NUEVO = path.join(path.resolve(process.argv[2]), 'tests', 'lib', 'turnos.js');
const VIEJO = path.resolve(process.argv[3]);
let fallos = 0;
const ok = (c, t, d) => { if (!c) fallos++; console.log(`${c ? 'ok   ' : 'FALLO'} ${t}${d !== undefined ? `: ${d}` : ''}`); };
const carpetas = [];
const carpeta = (config) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qa597-'));
  carpetas.push(d);
  if (config !== undefined) fs.writeFileSync(path.join(d, 'max-turnos.txt'), config);
  return d;
};

// Hijo: toma turno (nuevo con memoria simulada, o anterior), anota slot e intervalo, lo retiene y lo libera.
const HIJO = `
const fs = require('fs'); const path = require('path');
const [modulo, dir, registro, agente, libre, retener] = process.argv.slice(1);
const T = require(modulo);
(async () => {
  const op = { dir, agente, esperaMaxMs: 120000 };
  if (libre !== 'viejo') op.medirHolgura = async () => ({ libreGib: Number(libre), oom: [], error: null });
  const t = await T.tomarTurno(op);
  const ini = Date.now();
  const n = fs.readdirSync(dir).filter((f) => /^slot-\\d+\\.txt$/.test(f)).length;
  await new Promise((r) => setTimeout(r, Number(retener) + Math.random() * Number(retener)));
  const fin = Date.now();
  fs.appendFileSync(registro, JSON.stringify({ agente, slot: path.basename(t.archivo), ini, fin, n, reclamado: !!t.reclamado }) + '\\n');
  t.liberar();
})().catch((e) => { fs.appendFileSync(registro, JSON.stringify({ agente, error: e.code || e.message }) + '\\n'); process.exit(1); });`;

function lanzar(modulo, dir, registro, agente, libre, retener) {
  return new Promise((r) => {
    const h = spawn(process.execPath, ['-e', HIJO, modulo, dir, registro, agente, String(libre), String(retener)],
      { stdio: 'ignore', windowsHide: true, env: { ...process.env, MAILHUB_TURNO: '', MAILHUB_TURNOS_MAX: '' } });
    h.on('exit', (c) => r(c));
  });
}

async function ronda(titulo, { config, nuevos, viejos, libre, retener = 300, maximo, huerfano }) {
  console.log(`\n## ${titulo}`);
  const dir = carpeta(config);
  const registro = path.join(dir, 'registro.jsonl');
  if (huerfano) fs.writeFileSync(path.join(dir, huerfano), `agente: muerto\npid: 999999\nhora: ${new Date().toISOString()}\nficha: 0123456789abcdef\ncomando: x\n`);
  let pico = 0;
  let parar = false;
  const vigia = (async () => {
    while (!parar) {
      const n = fs.readdirSync(dir).filter((f) => /^slot-\d+\.txt$/.test(f)).length;
      if (n > pico) pico = n;
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  const hijos = [];
  for (let i = 0; i < Math.max(nuevos, viejos); i++) {
    if (i < nuevos) hijos.push(lanzar(NUEVO, dir, registro, `nuevo-${i}`, libre, retener));
    if (i < viejos) hijos.push(lanzar(VIEJO, dir, registro, `viejo-${i}`, 'viejo', retener));
  }
  const codigos = await Promise.all(hijos);
  parar = true;
  await vigia;
  const regs = fs.readFileSync(registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const errores = regs.filter((r) => r.error);
  ok(codigos.every((c) => c === 0) && !errores.length && regs.length === nuevos + viejos,
    `${nuevos} procesos nuevos y ${viejos} anteriores a la vez: todos consiguen turno y lo liberan`, `${regs.length} registros, ${errores.length} errores`);
  ok(pico <= maximo, `nunca hay más de ${maximo} candados a la vez (vigía cada 5 ms)`, `pico ${pico}`);
  let solapes = 0;
  const porSlot = {};
  for (const r of regs.filter((x) => !x.error)) (porSlot[r.slot] ||= []).push(r);
  for (const lista of Object.values(porSlot)) {
    lista.sort((a, b) => a.ini - b.ini);
    for (let i = 1; i < lista.length; i++) if (lista[i].ini < lista[i - 1].fin) solapes++;
  }
  ok(solapes === 0, 'ningún slot lo tienen dos procesos a la vez', `${solapes} solapes`);
  const usos = Object.fromEntries(Object.entries(porSlot).map(([s, l]) => [s, l.length]));
  const viejosEnExtra = regs.filter((r) => r.agente.startsWith('viejo') && /^slot-[4-9]/.test(r.slot)).length;
  ok(viejosEnExtra === 0, 'el turnos.js anterior nunca usa un slot extra', viejosEnExtra);
  console.log(`      usos por slot: ${JSON.stringify(usos)}; pico de candados vistos por los hijos: ${Math.max(...regs.map((r) => r.n || 0))}`);
  ok(!fs.readdirSync(dir).some((f) => /^slot-\d+\.txt$|\.tmp$|reclamado|abandonado/.test(f)), 'al terminar no quedan candados, temporales ni lápidas',
    fs.readdirSync(dir).filter((f) => f !== 'registro.jsonl' && f !== 'max-turnos.txt').join(', ') || 'nada');
  return { usos, regs };
}

(async () => {
  const t0 = Date.now();
  try {
    let r = await ronda('max-turnos.txt con 4 y memoria holgada (6 GiB, mínimo 2): 12 nuevos y 6 anteriores', { config: '4\nholgura_gib: 2\n', nuevos: 12, viejos: 6, libre: 6, maximo: 4 });
    ok((r.usos['slot-4.txt'] || 0) > 0, 'con holgura se usa el turno 4', r.usos['slot-4.txt'] || 0);
    r = await ronda('max-turnos.txt con 4 y poca memoria (1 GiB, mínimo 2): 8 nuevos y 4 anteriores', { config: '4\nholgura_gib: 2\n', nuevos: 8, viejos: 4, libre: 1, maximo: 3 });
    ok(!r.usos['slot-4.txt'], 'sin holgura nadie usa el turno 4', r.usos['slot-4.txt'] || 0);
    r = await ronda('sin max-turnos.txt: 8 nuevos y 4 anteriores', { nuevos: 8, viejos: 4, libre: 6, maximo: 3 });
    r = await ronda('huérfano (pid muerto) en slot-4 y 10 nuevos con holgura compitiendo por reclamarlo', { config: '4\nholgura_gib: 2\n', nuevos: 10, viejos: 0, libre: 6, maximo: 4, huerfano: 'slot-4.txt', retener: 200 });
    ok(r.regs.filter((x) => x.reclamado).length === 1, 'solo un proceso reclama el huérfano', r.regs.filter((x) => x.reclamado).length);
    r = await ronda('max-turnos.txt con 5: dos extra con holgura, 12 nuevos y 4 anteriores', { config: '5\nholgura_gib: 2\n', nuevos: 12, viejos: 4, libre: 6, maximo: 5 });

    console.log('\n## Formato de max-turnos.txt escrito a mano en Windows');
    const T = require(NUEVO);
    const d16 = carpeta();
    fs.writeFileSync(path.join(d16, 'max-turnos.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('4\r\nholgura_gib: 3\r\n', 'utf16le')]));
    const o16 = T.opcionesBase({ dir: d16 });
    console.log(`INFO  UTF-16LE con BOM (lo que escribe "Out-File" o "> archivo" en PowerShell 5.1): max ${o16.max}, holgura ${o16.holguraGib}`);
    const d8 = carpeta(); fs.writeFileSync(path.join(d8, 'max-turnos.txt'), '\uFEFF4\r\nholgura_gib: 3\r\n');
    console.log(`INFO  UTF-8 con BOM (Set-Content -Encoding UTF8 en PS 5.1): max ${T.opcionesBase({ dir: d8 }).max}`);
    const da = carpeta(); fs.writeFileSync(path.join(da, 'max-turnos.txt'), '4\r\n');
    console.log(`INFO  ASCII/ANSI (Set-Content sin -Encoding en PS 5.1): max ${T.opcionesBase({ dir: da }).max}`);
    const dc = carpeta('4\nholgura_gib: 2,5\n');
    console.log(`INFO  "holgura_gib: 2,5" (coma decimal): holgura ${T.opcionesBase({ dir: dc }).holguraGib}`);
  } catch (e) {
    fallos++;
    console.log(`FALLO ${e.stack || e.message}`);
  } finally {
    for (const d of carpetas) fs.rmSync(d, { recursive: true, force: true });
    console.log(`\nResultado: ${fallos ? `${fallos} fallos` : 'ok'} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
