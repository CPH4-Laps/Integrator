#!/usr/bin/env node
// Mide durante un rato si la VM de Docker aguanta un cuarto turno de pruebas (#587). Solo lectura: cada --intervalo
// segundos lee /proc/meminfo dentro del Postgres compartido (es la memoria de la VM), `docker stats` de todos los
// contenedores y el estado de los turnos; al final cuenta los OOM de Docker de las ultimas 24 h y el OOMKilled de los
// servicios compartidos. No ocupa turno, no levanta ni para nada y no entra en ninguna base de datos.
//
// Recomendacion: libre_con_3 = MemAvailable - pico_n8n * (3 - turnos ocupados en esa muestra), minimo de todas las
// muestras (exacto cuando habia 3 ocupados). Recomienda 4 turnos si no hubo OOM en 24 h y
// libre_con_3 - pico_n8n >= --margen-gib; la holgura_gib propuesta para max-turnos.txt es pico_n8n + margen.
// Uso: node tests/lib/medir-capacidad-turnos.js [--minutos 20] [--intervalo 15] [--margen-gib 1] [--salida <archivo.txt>]
'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const T = require('./turnos');

const argumento = (n, def) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : def; };
const MINUTOS = Number(argumento('--minutos', 20));
const INTERVALO_S = Number(argumento('--intervalo', 15));
const MARGEN_GIB = Number(argumento('--margen-gib', 1));
const SALIDA = argumento('--salida', null);
const CONTENEDOR = process.env.MAILHUB_TURNOS_CONTENEDOR || 'mailhub-pruebas-postgres-1';
const COMPARTIDOS = ['postgres-1', 'clamd-1', 'clamav-rest-1', 'freshclam-1', 'tika-1'].map((s) => `mailhub-pruebas-${s}`);
const BASE = 3;
const GIB = 1024 ** 3;

const lineas = [];
const log = (t = '') => { const l = String(t).split(os.homedir()).join('~'); lineas.push(l); console.log(l); };
const docker = (args, timeout = 60000) => new Promise((res) => {
  execFile('docker', args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (e, out, err) => res({ ok: !e, out: out || '', err: (err || e?.message || '').trim() }));
});
const UNIDADES = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, kib: 1024, mib: 1024 ** 2, gib: GIB };
const bytes = (t) => { const m = /^([\d.]+)\s*([a-z]+)$/i.exec(String(t).trim()); return m ? Number(m[1]) * (UNIDADES[m[2].toLowerCase()] || NaN) : NaN; };
const gib = (b) => (b / GIB).toFixed(2);
const grupo = (nombre) => {
  if (COMPARTIDOS.includes(nombre)) return 'compartidos';
  if (/^mailhub-pruebas-.*n8n/.test(nombre)) return 'n8n de prueba';
  if (/^mailhub-pruebas-/.test(nombre)) return 'auxiliares de prueba';
  if (/^mailhub-/.test(nombre)) return 'stack real';
  return 'otros';
};

async function muestra() {
  const hora = new Date();
  const [mem, stats] = await Promise.all([
    docker(['exec', CONTENEDOR, 'cat', '/proc/meminfo'], 20000),
    docker(['stats', '--no-stream', '--format', '{{.Name}}|{{.MemUsage}}|{{.CPUPerc}}']),
  ]);
  const kb = (campo) => { const m = new RegExp(`^${campo}:\\s+(\\d+) kB`, 'm').exec(mem.out); return m ? Number(m[1]) * 1024 : NaN; };
  const contenedores = stats.out.split(/\r?\n/).filter(Boolean).map((l) => {
    const [nombre, uso, cpu] = l.split('|');
    return { nombre, grupo: grupo(nombre), mem: bytes(uso.split('/')[0]), cpu: parseFloat(cpu) || 0 };
  });
  let ocupados = null;
  try { ocupados = T.estado().filter((s) => !s.libre).length; } catch { /* sin carpeta de turnos */ }
  return { hora, total: kb('MemTotal'), libre: kb('MemAvailable'), contenedores, ocupados, error: mem.ok ? (stats.ok ? null : stats.err) : mem.err };
}

(async () => {
  if (!(MINUTOS > 0) || !(INTERVALO_S >= 5) || !(MARGEN_GIB >= 0)) {
    console.error('uso: node tests/lib/medir-capacidad-turnos.js [--minutos 20] [--intervalo 15 (>=5)] [--margen-gib 1] [--salida <archivo>]');
    process.exit(2);
  }
  const info = await docker(['info', '--format', '{{.NCPU}}']);
  const ncpu = Number(info.out.trim()) || os.cpus().length;
  const t0 = Date.now();
  const fin = t0 + MINUTOS * 60000;
  log('# Capacidad de turnos de prueba (#587), solo lectura');
  log(`# inicio ${new Date(t0).toISOString()} | ${MINUTOS} min cada ${INTERVALO_S} s | ${ncpu} CPU en la VM | margen ${MARGEN_GIB} GiB | memoria leida en ${CONTENEDOR}`);
  const muestras = [];
  let siguienteAviso = t0;
  while (Date.now() < fin) {
    const inicio = Date.now();
    const m = await muestra();
    if (m.error || !(m.libre > 0)) log(`   ${m.hora.toISOString()} muestra descartada: ${m.error || 'sin MemAvailable'}`);
    else muestras.push(m);
    if (Date.now() >= siguienteAviso && muestras.length) {
      const u = muestras[muestras.length - 1];
      const cpu = u.contenedores.reduce((s, c) => s + c.cpu, 0) / ncpu;
      console.log(`   ${u.hora.toISOString()} libre ${gib(u.libre)} GiB, turnos ocupados ${u.ocupados ?? '?'}, CPU ${cpu.toFixed(0)} % (${muestras.length} muestras)`);
      siguienteAviso += 60000;
    }
    await new Promise((r) => setTimeout(r, Math.max(0, INTERVALO_S * 1000 - (Date.now() - inicio))));
  }
  if (!muestras.length) { log('\nSin muestras validas: no se puede recomendar nada (queda 3).'); process.exit(1); }

  const total = muestras[0].total;
  const libreMin = muestras.reduce((a, m) => (m.libre < a.libre ? m : a));
  const picoN8n = {};
  const picoGrupo = {};
  let cpuPico = 0;
  let cpuSuma = 0;
  for (const m of muestras) {
    const porGrupo = {};
    for (const c of m.contenedores) {
      porGrupo[c.grupo] = (porGrupo[c.grupo] || 0) + c.mem;
      if (c.grupo === 'n8n de prueba') picoN8n[c.nombre] = Math.max(picoN8n[c.nombre] || 0, c.mem);
    }
    for (const [g, v] of Object.entries(porGrupo)) picoGrupo[g] = Math.max(picoGrupo[g] || 0, v);
    const cpu = m.contenedores.reduce((s, c) => s + c.cpu, 0) / ncpu;
    cpuPico = Math.max(cpuPico, cpu);
    cpuSuma += cpu;
  }
  const pico = Math.max(0, ...Object.values(picoN8n));
  const conTres = muestras.filter((m) => m.ocupados >= BASE);
  const ocupadosMax = Math.max(...muestras.map((m) => m.ocupados ?? 0));
  const estimada = muestras.map((m) => ({ m, libre3: m.libre - pico * Math.max(0, BASE - (m.ocupados ?? 0)) }))
    .reduce((a, x) => (x.libre3 < a.libre3 ? x : a));

  const desde = Math.floor(Date.now() / 1000) - 86400;
  const ev = await docker(['events', '--since', String(desde), '--until', String(Math.floor(Date.now() / 1000)), '--filter', 'event=oom', '--format', '{{.Time}} {{.Actor.Attributes.name}}']);
  const oom = ev.out.split(/\r?\n/).filter(Boolean).map((l) => { const [s, n] = l.split(' '); return `${new Date(Number(s) * 1000).toISOString()} ${n}`; });
  const insp = await docker(['inspect', '--format', '{{.Name}} {{.State.OOMKilled}} {{.RestartCount}}', ...COMPARTIDOS]);

  log(`\n## Resultado (${muestras.length} muestras en ${((Date.now() - t0) / 60000).toFixed(1)} min)`);
  log(`memoria de la VM: ${gib(total)} GiB; pico usado ${gib(total - libreMin.libre)} GiB a las ${libreMin.hora.toISOString()} (libre minima ${gib(libreMin.libre)} GiB con ${libreMin.ocupados ?? '?'} turnos ocupados)`);
  log(`CPU de los contenedores sobre ${ncpu} CPU: pico ${cpuPico.toFixed(0)} %, media ${(cpuSuma / muestras.length).toFixed(0)} %`);
  log(`turnos ocupados: maximo ${ocupadosMax}; muestras con ${BASE} ocupados: ${conTres.length} (${(conTres.length * INTERVALO_S / 60).toFixed(1)} min)`);
  log('pico de memoria por grupo:');
  for (const [g, v] of Object.entries(picoGrupo).sort((a, b) => b[1] - a[1])) log(`   ${g}: ${gib(v)} GiB`);
  log(`pico por n8n de prueba (${Object.keys(picoN8n).length}):`);
  for (const [n, v] of Object.entries(picoN8n).sort((a, b) => b[1] - a[1])) log(`   ${n}: ${gib(v)} GiB`);
  log(`OOM de Docker en 24 h: ${ev.ok ? (oom.length ? oom.join('; ') : 'ninguno') : `no se pudo leer (${ev.err})`}`);
  log(`servicios compartidos (nombre, OOMKilled, reinicios): ${insp.out.trim().split(/\r?\n/).map((l) => l.replace(/^\//, '')).join('; ') || insp.err}`);

  const libre3 = estimada.libre3;
  const queda = libre3 - pico;
  const recomienda = ev.ok && !oom.length && pico > 0 && queda >= MARGEN_GIB * GIB ? 4 : BASE;
  const holgura = Math.ceil((pico / GIB + MARGEN_GIB) * 2) / 2;
  log('\n## Recomendacion');
  log(`libre con ${BASE} turnos ocupados (minimo): ${gib(libre3)} GiB ${conTres.length ? '(medida con 3 ocupados o estimada)' : '(estimada: nunca hubo 3 ocupados)'} = ${gib(estimada.m.libre)} libres - ${gib(pico)} x ${Math.max(0, BASE - (estimada.m.ocupados ?? 0))} n8n que faltaban a las ${estimada.m.hora.toISOString()}`);
  log(`con un cuarto n8n quedarian ${gib(libre3)} - ${gib(pico)} = ${gib(queda)} GiB (margen pedido ${MARGEN_GIB} GiB)${pico ? '' : '; sin n8n de prueba medido no se puede estimar'}`);
  log(`recomendacion: ${recomienda} turnos${recomienda > BASE ? `; en C:\\Code\\Davi\\turnos-prueba\\max-turnos.txt: "4" y "holgura_gib: ${holgura}"` : ''}`);
  if (recomienda > BASE) log('el cuarto turno solo se da si en ese momento hay holgura_gib libres y ningun OOM en 30 min (tests/lib/turnos.js)');
  if (SALIDA) fs.writeFileSync(path.resolve(SALIDA), `${lineas.join('\n')}\n`, 'utf8');
})();
