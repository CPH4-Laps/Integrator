#!/usr/bin/env node
// Turnos de prueba (#396): semáforo entre procesos para que como mucho haya 3 n8n de prueba a la vez en la máquina
// (o los que fije max-turnos.txt, ver más abajo).
// Cada turno es un candado C:\Code\Davi\turnos-prueba\slot-<n>.txt con el agente, el PID y la hora. Se toma creando
// el archivo de forma atómica (archivo temporal + link, que falla si ya existe) y se libera borrándolo solo si sigue
// siendo nuestro. Latido (#588): mientras dura el turno, un proceso vigilante (node turnos.js latido) renueva "hora"
// cada minuto. Está unido al dueño por una tubería: sigue latiendo aunque el dueño bloquee su bucle de eventos
// (execFileSync, spawnSync) y para en cuanto el dueño muere, aunque Windows reutilice su PID. Un candado con latido
// solo se reclama (bajo un mutex corto) si su PID murió o si el latido lleva 10 minutos parado, nunca por la duración
// de la prueba. Un candado sin latido (turnos.js anterior a #588) sigue las reglas de antes: PID muerto o más de
// 45 minutos; los escritos a mano, solo por antigüedad. Como "hora" se renueva, un turnos.js anterior tampoco reclama
// por antigüedad un candado con latido.
// Uso como biblioteca: const t = await tomarTurno({ agente }); try { ... } finally { t.liberar(); }
// Uso como envoltorio: node tests/lib/turnos.js ejecutar [--agente <nombre>] -- <comando> [args...]
//                      node tests/lib/turnos.js estado
// Variables: MAILHUB_TURNOS_DIR (carpeta), MAILHUB_TURNOS_MAX (3), MAILHUB_TURNOS_HOLGURA_GIB (3), MAILHUB_AGENTE
// (nombre en el candado), MAILHUB_TURNOS_CONTENEDOR (dónde leer /proc/meminfo; mailhub-pruebas-postgres-1),
// MAILHUB_TURNOS_LATIDO_MS (cada cuánto late; 60000).
// Turnos extra (#587): <carpeta>/max-turnos.txt puede subir el máximo (primera cifra, hasta 6; MAILHUB_TURNOS_MAX manda
// sobre él) y fijar "holgura_gib: N" (3 por defecto). Los turnos por encima de 3 solo se dan si la VM de Docker tiene al
// menos esa memoria disponible (MemAvailable de /proc/meminfo, leído en el Postgres compartido) y no hubo eventos OOM de
// Docker en 30 min; si no se puede medir, no se dan. Un turnos.js anterior solo mira slot-1..3, así que convive.
// Un proceso lanzado por "ejecutar" hereda MAILHUB_TURNO=<candado>|<ficha>: si pide turno, reutiliza el del padre
// (sin esto, envolver una prueba que ya pide turno podría bloquear la máquina con 3 envoltorios esperando).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const DIR_POR_DEFECTO = process.platform === 'win32' ? 'C:\\Code\\Davi\\turnos-prueba' : path.join(os.tmpdir(), 'turnos-prueba');
const MAX_POR_DEFECTO = 3;
const MAX_TOPE = 6;
const HOLGURA_GIB_POR_DEFECTO = 3;
const SIN_OOM_MS = 30 * 60 * 1000;
const CACHE_HOLGURA_MS = 15 * 1000;
const CONTENEDOR_MEMORIA = process.env.MAILHUB_TURNOS_CONTENEDOR || 'mailhub-pruebas-postgres-1';
const CADUCA_MS = 45 * 60 * 1000;
const LATIDO_MS = 60 * 1000;
const LATIDO_CADUCA_MS = 10 * 60 * 1000;
const AVISO_LARGO_MS = 3 * 60 * 60 * 1000;
const MUTEX_CADUCA_MS = 30 * 1000;

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// max-turnos.txt: "4" en la primera línea y, opcional, "holgura_gib: 3".
function leerConfig(dir) {
  let texto;
  try { texto = fs.readFileSync(path.join(dir, 'max-turnos.txt'), 'utf8'); } catch { return {}; }
  const max = Number((/^\s*(\d+)/.exec(texto) || [])[1]);
  const holgura = Number((/holgura_gib\s*[:=]\s*([\d.]+)/i.exec(texto) || [])[1]);
  return { max: max > 0 ? max : undefined, holguraGib: holgura > 0 ? holgura : undefined };
}
const opcionesBase = (o = {}) => {
  const dir = o.dir || process.env.MAILHUB_TURNOS_DIR || DIR_POR_DEFECTO;
  const conf = leerConfig(dir);
  return {
    dir,
    max: Math.min(MAX_TOPE, Number(o.max || process.env.MAILHUB_TURNOS_MAX || conf.max || MAX_POR_DEFECTO)),
    base: MAX_POR_DEFECTO,
    holguraGib: Number(o.holguraGib || process.env.MAILHUB_TURNOS_HOLGURA_GIB || conf.holguraGib || HOLGURA_GIB_POR_DEFECTO),
    medirHolgura: o.medirHolgura || medirHolgura,
    caducaMs: o.caducaMs ?? CADUCA_MS,
    latidoMs: Math.max(100, Number(o.latidoMs || process.env.MAILHUB_TURNOS_LATIDO_MS || LATIDO_MS)),
    latidoCaducaMs: o.latidoCaducaMs ?? LATIDO_CADUCA_MS,
  };
};

const docker = (args) => new Promise((resolver) => {
  execFile('docker', args, { encoding: 'utf8', timeout: 20000, windowsHide: true },
    (error, stdout, stderr) => resolver({ status: error ? 1 : 0, out: stdout || '', err: stderr || (error && error.message) || '' }));
});

// Memoria disponible de la VM de Docker (GiB) y contenedores con OOM en los últimos 30 min. null si no se pudo medir.
let cacheHolgura = null;
async function medirHolgura() {
  if (cacheHolgura && Date.now() - cacheHolgura.t < CACHE_HOLGURA_MS) return cacheHolgura.r;
  const m = await docker(['exec', CONTENEDOR_MEMORIA, 'cat', '/proc/meminfo']);
  const kb = Number((/^MemAvailable:\s+(\d+)/m.exec(m.out) || [])[1]);
  const ahora = Math.floor(Date.now() / 1000);
  const ev = await docker(['events', '--since', String(ahora - SIN_OOM_MS / 1000), '--until', String(ahora),
    '--filter', 'event=oom', '--format', '{{.Actor.Attributes.name}}']);
  const r = {
    libreGib: m.status === 0 && kb > 0 ? kb / 1048576 : null,
    oom: ev.status === 0 ? ev.out.split('\n').map((x) => x.trim()).filter(Boolean) : null,
    error: m.status !== 0 ? `sin /proc/meminfo de ${CONTENEDOR_MEMORIA}` : ev.status !== 0 ? 'sin docker events' : null,
  };
  cacheHolgura = { t: Date.now(), r };
  return r;
}

// ¿Se puede dar un turno extra? { ok, motivo, libreGib }
async function hayHolgura(o) {
  let h;
  try { h = await o.medirHolgura(); } catch (e) { h = { error: e.message }; }
  const libre = h?.libreGib;
  if (h?.error || libre == null || !Array.isArray(h.oom)) return { ok: false, motivo: `no se pudo medir la memoria (${h?.error || 'sin datos'})` };
  if (h.oom.length) return { ok: false, libreGib: libre, motivo: `OOM en los ultimos 30 min (${[...new Set(h.oom)].join(', ')})` };
  if (libre < o.holguraGib) return { ok: false, libreGib: libre, motivo: `${libre.toFixed(1)} GiB libres, minimo ${o.holguraGib}` };
  return { ok: true, libreGib: libre, motivo: `${libre.toFixed(1)} GiB libres` };
}

function pidVivo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Formato del candado: líneas "clave: valor" (legible a mano). La ficha distingue dos candados del mismo PID. Con latido,
// "hora" es el último latido, "tomado" la hora a la que se tomó y "latido" el intervalo en segundos.
function serializar(c) {
  return `agente: ${c.agente}\npid: ${c.pid}\nhora: ${c.hora}\nficha: ${c.ficha}\ncomando: ${c.comando || ''}\n`
    + `${c.latido ? `tomado: ${c.tomado}\nlatido: ${c.latido}\n` : ''}`;
}
function leer(archivo) {
  let texto;
  let mtime;
  try { texto = fs.readFileSync(archivo, 'utf8'); mtime = fs.statSync(archivo).mtimeMs; } catch { return null; }
  const c = { texto, mtime };
  for (const l of texto.split(/\r?\n/)) {
    const m = /^(agente|pid|hora|ficha|comando|tomado|latido):\s*(.*)$/.exec(l.trim());
    if (m) c[m[1]] = m[2].trim();
  }
  // Candados escritos a mano en texto libre ("qa-mailhub ... PID 13256 desde 2026-10-12 18:29", hora local).
  if (!c.pid) c.pid = (/\bPID[:\s]+(\d+)/i.exec(texto) || [])[1];
  if (!c.hora) c.hora = ((/(\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?)/.exec(texto) || [])[1] || '').replace(' ', 'T');
  if (!c.agente) c.agente = texto.split(/\r?\n/)[0].trim().slice(0, 120);
  c.pid = Number(c.pid);
  c.horaMs = Date.parse(c.hora);
  c.latido = Number(c.latido) > 0 ? Number(c.latido) : 0;
  c.tomadoMs = Date.parse(c.tomado);
  return c;
}
// Huérfano. Con latido: PID muerto o latido parado más de latidoCaducaMs; la duración de la prueba no cuenta. Sin latido:
// PID muerto o más viejo que caducaMs; sin PID legible solo cuenta la antigüedad (hora o, si no, el archivo). Los
// candados escritos a mano (sin ficha) suelen llevar el PID de una consola de paso que ya terminó mientras la prueba
// sigue: en esos, el PID no cuenta y solo caducan por antigüedad.
function motivoHuerfano(c, caducaMs, ahora = Date.now(), latidoCaducaMs = LATIDO_CADUCA_MS) {
  if (!c) return null;
  const desde = Number.isNaN(c.horaMs) ? c.mtime : c.horaMs;
  if (c.ficha && c.latido) {
    if (Number.isInteger(c.pid) && c.pid > 0 && !pidVivo(c.pid)) return 'pid muerto';
    return ahora - desde > latidoCaducaMs ? `sin latido desde hace ${Math.round((ahora - desde) / 60000)} min` : null;
  }
  const viejo = ahora - desde > caducaMs;
  if (!c.ficha) return viejo ? `mas de ${Math.round(caducaMs / 60000)} min (candado escrito a mano)` : null;
  if (!Number.isInteger(c.pid) || c.pid <= 0) return viejo ? `mas de ${Math.round(caducaMs / 60000)} min (sin PID legible)` : null;
  if (!pidVivo(c.pid)) return 'pid muerto';
  return viejo ? `mas de ${Math.round(caducaMs / 60000)} min` : null;
}

function crearAtomico(archivo, contenido) {
  const tmp = `${archivo}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, contenido);
  try { fs.linkSync(tmp, archivo); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } finally {
    try { fs.unlinkSync(tmp); } catch { /* ya no está */ }
  }
}

// Candado exclusivo entre procesos mientras dura fn. Se considera abandonado si su PID murió o tiene más de caducaMs.
async function conCandado(archivo, fn, { caducaMs = MUTEX_CADUCA_MS, esperaMaxMs = 60000, pausaMs = 100 } = {}) {
  fs.mkdirSync(path.dirname(archivo), { recursive: true });
  const ficha = crypto.randomBytes(8).toString('hex');
  const inicio = Date.now();
  for (;;) {
    if (crearAtomico(archivo, `pid: ${process.pid}\nhora: ${new Date().toISOString()}\nficha: ${ficha}\n`)) break;
    const c = leer(archivo);
    if (c && motivoHuerfano(c, caducaMs)) {
      // Renombrar es atómico; si lo renombrado ya no es lo que se vio abandonado (otro lo tomó entre medias), se devuelve.
      const lapida = `${archivo}.abandonado-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
      try { fs.renameSync(archivo, lapida); } catch { continue; }
      const movido = leer(lapida);
      if (movido && movido.texto !== c.texto) try { fs.linkSync(lapida, archivo); } catch { /* ocupado de nuevo */ }
      try { fs.unlinkSync(lapida); } catch { /* nada */ }
      continue;
    }
    if (Date.now() - inicio > esperaMaxMs) throw new Error(`no consigo ${archivo} en ${Math.round(esperaMaxMs / 1000)} s (lo tiene el pid ${c?.pid})`);
    await dormir(pausaMs + Math.random() * pausaMs);
  }
  try { return await fn(); } finally {
    const c = leer(archivo);
    if (c && c.ficha === ficha) try { fs.unlinkSync(archivo); } catch { /* ya no está */ }
  }
}

// Mutex corto para reclamar: sin él, dos procesos podrían reclamar el mismo huérfano y borrarse el candado nuevo.
const conMutex = (dir, fn) => conCandado(path.join(dir, 'reclamar.lock'), fn, { esperaMaxMs: 30000, pausaMs: 50 });

function slots(o) { return Array.from({ length: o.max }, (_, i) => path.join(o.dir, `slot-${i + 1}.txt`)); }

function estado(opciones) {
  const o = opcionesBase(opciones);
  return slots(o).map((archivo, i) => {
    const c = leer(archivo);
    const ahora = Date.now();
    const latidoHaceS = c?.latido ? Math.round((ahora - (Number.isNaN(c.horaMs) ? c.mtime : c.horaMs)) / 1000) : undefined;
    return { slot: path.basename(archivo), libre: !c, agente: c?.agente, pid: c?.pid, comando: c?.comando,
      hora: c?.latido && c.tomado ? c.tomado : c?.hora, latidoHaceS,
      largo: c?.latido && ahora - c.tomadoMs > AVISO_LARGO_MS ? `${Math.floor((ahora - c.tomadoMs) / 3600000)} h con turno` : undefined,
      huerfano: motivoHuerfano(c, o.caducaMs, ahora, o.latidoCaducaMs), extra: i >= o.base };
  });
}

// Renueva "hora" en el sitio (r+: nunca crea el archivo, así que no resucita un candado liberado o reclamado). La hora
// ISO siempre mide 24 caracteres: el candado no cambia de tamaño. false si el candado ya no es nuestro.
function renovar(archivo, ficha) {
  let fd;
  try { fd = fs.openSync(archivo, 'r+'); } catch { return false; }
  try {
    const texto = fs.readFileSync(fd, 'utf8');
    if (!texto.split('\n').includes(`ficha: ${ficha}`)) return false;
    const nuevo = Buffer.from(texto.replace(/^hora: .*$/m, `hora: ${new Date().toISOString()}`));
    fs.writeSync(fd, nuevo, 0, nuevo.length, 0);
    if (nuevo.length !== Buffer.byteLength(texto)) fs.ftruncateSync(fd, nuevo.length);
    return true;
  } catch {
    return true; // fallo pasajero (antivirus, lectura de otro proceso): se reintenta en el siguiente latido
  } finally {
    try { fs.closeSync(fd); } catch { /* nada */ }
  }
}

// Quita el latido de un candado nuestro: vuelve a las reglas de antes (PID muerto o 45 min) si no hay vigilante.
function quitarLatido(archivo, ficha) {
  const c = leer(archivo);
  if (!c || c.ficha !== ficha || !c.latido) return;
  const texto = c.texto.replace(/^(tomado|latido): .*\n/gm, '');
  try { const fd = fs.openSync(archivo, 'r+'); try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, texto, 0); } finally { fs.closeSync(fd); } } catch { /* nada */ }
}

// Vigilante: proceso aparte unido al dueño por su stdin. unref() para que no impida que el dueño termine.
function iniciarLatido(archivo, ficha, ms) {
  let hijo;
  try {
    hijo = spawn(process.execPath, [__filename, 'latido', archivo, ficha, String(ms)], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  } catch {
    quitarLatido(archivo, ficha);
    return null;
  }
  hijo.on('error', () => quitarLatido(archivo, ficha));
  hijo.stdin.on('error', () => {});
  hijo.unref();
  hijo.stdin.unref();
  return hijo;
}
function detenerLatido(hijo) {
  if (!hijo) return;
  try { hijo.stdin.destroy(); } catch { /* nada */ }
  try { hijo.kill(); } catch { /* ya terminó */ }
}

// Turno heredado de "ejecutar": válido si el candado sigue existiendo con esa ficha.
function turnoHeredado() {
  const v = process.env.MAILHUB_TURNO;
  if (!v) return null;
  const [archivo, ficha] = v.split('|');
  const c = leer(archivo);
  return c && c.ficha === ficha ? { archivo, ficha, heredado: true, liberar() {} } : null;
}

// Intenta tomar un turno libre o huérfano; devuelve el archivo o null. Los extra (por encima de o.base) solo con holgura
// de memoria: o.holgura guarda la última medición para el aviso de espera.
async function intentar(o, candado) {
  const contenido = serializar(candado);
  const huerfano = (c) => motivoHuerfano(c, o.caducaMs, Date.now(), o.latidoCaducaMs);
  const todos = slots(o);
  for (const archivo of todos.slice(0, o.base)) if (crearAtomico(archivo, contenido)) return { archivo };
  const extra = todos.slice(o.base);
  let extraOk = false;
  if (extra.some((a) => !fs.existsSync(a) || huerfano(leer(a)))) {
    o.holgura = await hayHolgura(o);
    extraOk = o.holgura.ok;
  }
  if (extraOk) for (const archivo of extra) if (crearAtomico(archivo, contenido)) return { archivo, extra: o.holgura };
  const candidatos = extraOk ? todos : todos.slice(0, o.base);
  const huerfanos = candidatos.map((a) => [a, leer(a)]).filter(([, c]) => huerfano(c));
  if (!huerfanos.length) return null;
  return conMutex(o.dir, async () => {
    for (const [archivo, visto] of huerfanos) {
      const ahora = leer(archivo);
      if (!ahora) { if (crearAtomico(archivo, contenido)) return { archivo }; continue; }
      if (ahora.texto !== visto.texto || !huerfano(ahora)) continue;
      // Renombrar y comparar: si entre la lectura y el renombrado el dueño lo liberó y otro lo tomó, se devuelve.
      const lapida = `${archivo}.reclamado-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
      try { fs.renameSync(archivo, lapida); } catch { continue; }
      const movido = leer(lapida);
      if (movido && movido.texto !== visto.texto) {
        try { fs.linkSync(lapida, archivo); } catch { /* ocupado de nuevo: ese proceso sigue dentro */ }
        try { fs.unlinkSync(lapida); } catch { /* nada */ }
        continue;
      }
      try { fs.unlinkSync(lapida); } catch { /* nada */ }
      if (crearAtomico(archivo, contenido)) return { archivo, reclamado: { ...visto, motivo: huerfano(visto) } };
    }
    return null;
  });
}

/**
 * Espera un turno libre. opciones: agente, comando, dir, max, caducaMs, esperaMaxMs (sin límite por defecto),
 * pid (PID que figura en el candado; por defecto el de este proceso), alEsperar(estado, holgura) cada ~30 s,
 * holguraGib y medirHolgura (async () => { libreGib, oom: [], error }) para los turnos extra.
 */
async function tomarTurno(opciones = {}) {
  const heredado = turnoHeredado();
  if (heredado && !opciones.dir) return heredado;
  const o = opcionesBase(opciones);
  fs.mkdirSync(o.dir, { recursive: true });
  const candado = {
    agente: String(opciones.agente || process.env.MAILHUB_AGENTE || `${os.userInfo().username}-${process.pid}`).replace(/\s+/g, ' '),
    pid: opciones.pid || process.pid,
    hora: new Date().toISOString(),
    ficha: crypto.randomBytes(8).toString('hex'),
    comando: String(opciones.comando || process.argv.slice(1).map((a) => path.basename(a)).join(' ')).replace(/\s+/g, ' ').slice(0, 300),
    latido: o.latidoMs / 1000,
  };
  const inicio = Date.now();
  let aviso = 0;
  for (;;) {
    candado.hora = new Date().toISOString();
    candado.tomado = candado.hora;
    const r = await intentar(o, candado);
    if (r) {
      const vigilante = iniciarLatido(r.archivo, candado.ficha, o.latidoMs);
      const turno = {
        archivo: r.archivo, ficha: candado.ficha, reclamado: r.reclamado, extra: r.extra, esperaMs: Date.now() - inicio,
        vigilante: vigilante?.pid,
        // Libera solo si el candado sigue siendo nuestro (pudo reclamarse si el latido se paró). El vigilante se para
        // antes de borrar, y renovar() no puede recrear un candado borrado.
        liberar() {
          detenerLatido(vigilante);
          const c = leer(r.archivo);
          if (c && c.ficha === candado.ficha) try { fs.unlinkSync(r.archivo); } catch { /* ya no está */ }
          process.removeListener('exit', turno.liberar);
        },
      };
      process.on('exit', turno.liberar);
      return turno;
    }
    if (opciones.esperaMaxMs !== undefined && Date.now() - inicio >= opciones.esperaMaxMs) {
      const e = new Error(`sin turno tras ${Math.round((Date.now() - inicio) / 1000)} s`);
      e.code = 'SIN_TURNO';
      throw e;
    }
    if (opciones.alEsperar && Date.now() - aviso > 30000) { aviso = Date.now(); opciones.alEsperar(estado(o), o.holgura); }
    await dormir(1000 + Math.random() * 1500);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------
function lanzar(cmd, args, env) {
  return new Promise((resolver) => {
    const opciones = { stdio: 'inherit', env, windowsHide: true };
    const terminar = (h) => h.on('exit', (code, signal) => resolver(code ?? (signal ? 1 : 0)));
    const hijo = spawn(cmd, args, opciones);
    hijo.on('error', (e) => {
      if (e.code !== 'ENOENT' || process.platform !== 'win32') { console.error(`turno: no se pudo ejecutar ${cmd}: ${e.message}`); resolver(127); return; }
      // .cmd, .bat y alias de cmd (npm, npx...): por cmd.exe.
      const h2 = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmd, ...args], opciones);
      h2.on('error', (e2) => { console.error(`turno: no se pudo ejecutar ${cmd}: ${e2.message}`); resolver(127); });
      terminar(h2);
    });
    terminar(hijo);
  });
}

async function cli(argv) {
  const [orden, ...resto] = argv;
  if (orden === 'latido') {
    // Vigilante de un turno: renueva hasta que el dueño cierre la tubería (liberar o muerte) o el candado deje de ser suyo.
    const [archivo, ficha, ms] = resto;
    if (!archivo || !ficha) return 2;
    process.on('SIGINT', () => {}); // Ctrl+C en la consola: el vigilante sigue mientras siga el dueño
    return new Promise((resolver) => {
      let fin = false;
      const terminar = () => { if (!fin) { fin = true; clearInterval(t); resolver(0); } };
      const latir = () => { if (!fin && !renovar(archivo, ficha)) terminar(); };
      const t = setInterval(latir, Math.max(100, Number(ms) || LATIDO_MS));
      for (const ev of ['end', 'close', 'error']) process.stdin.on(ev, terminar);
      process.stdin.resume();
      latir();
    });
  }
  if (orden === 'estado') {
    const o = opcionesBase();
    for (const s of estado()) {
      const extra = s.extra ? ` (extra: con ${o.holguraGib} GiB libres)` : '';
      const latido = s.latidoHaceS !== undefined ? ` (latido hace ${s.latidoHaceS} s${s.largo ? `; ${s.largo}` : ''})` : '';
      console.log(s.libre ? `${s.slot}: libre${extra}` : `${s.slot}: ${s.agente} pid ${s.pid} desde ${s.hora}${latido}${s.huerfano ? ` (huerfano: ${s.huerfano})` : ''}${extra} ${s.comando || ''}`);
    }
    if (o.max > o.base) {
      const h = await hayHolgura(o);
      console.log(`turnos extra ${h.ok ? 'disponibles' : 'parados'}: ${h.motivo}`);
    }
    return 0;
  }
  if (orden !== 'ejecutar') {
    console.error('Uso: node tests/lib/turnos.js ejecutar [--agente <nombre>] -- <comando> [args...] | estado');
    return 2;
  }
  const sep = resto.indexOf('--');
  const propias = sep >= 0 ? resto.slice(0, sep) : [];
  const comando = sep >= 0 ? resto.slice(sep + 1) : resto;
  if (!comando.length) { console.error('turno: falta el comando tras --'); return 2; }
  const i = propias.indexOf('--agente');
  const agente = i >= 0 ? propias[i + 1] : undefined;
  const textoComando = comando.join(' ');
  const t0 = Date.now();
  const turno = await tomarTurno({ agente, comando: textoComando,
    alEsperar: (e, h) => console.error(`turno: esperando (${e.map((s) => (s.libre ? `${s.slot} libre` : `${s.slot} ${s.agente}`)).join(', ')})`
      + `${h && !h.ok ? `; turno extra sin holgura: ${h.motivo}` : ''}`) });
  console.error(`turno: ${path.basename(turno.archivo)}${turno.heredado ? ' (heredado)' : ''} tras ${((Date.now() - t0) / 1000).toFixed(1)} s`
    + `${turno.extra ? ` (turno extra: ${turno.extra.motivo})` : ''}`
    + `${turno.reclamado ? ` (reclamado a ${turno.reclamado.agente}, pid ${turno.reclamado.pid}: ${turno.reclamado.motivo})` : ''}`);
  // Ctrl+C llega también al hijo: el envoltorio espera a que termine y libera el turno.
  const ignorar = () => {};
  process.on('SIGINT', ignorar);
  process.on('SIGTERM', ignorar);
  try {
    return await lanzar(comando[0], comando.slice(1), { ...process.env, MAILHUB_TURNO: `${turno.archivo}|${turno.ficha}` });
  } finally {
    turno.liberar();
    console.error(`turno: ${path.basename(turno.archivo)} liberado (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  }
}

module.exports = { tomarTurno, estado, conCandado, pidVivo, leer, motivoHuerfano, medirHolgura, hayHolgura, opcionesBase, renovar,
  DIR_POR_DEFECTO, CADUCA_MS, LATIDO_MS, LATIDO_CADUCA_MS };

if (require.main === module) cli(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.stack || e); process.exit(1); });
