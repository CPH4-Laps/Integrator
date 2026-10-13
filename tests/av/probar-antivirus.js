#!/usr/bin/env node
// Prueba de los servicios de antivirus (#39): levanta freshclam, clamd y clamav-rest del docker-compose.yml real en un
// proyecto efímero (mailhub-prueba-av-<hex>) con su propio volumen de firmas, comprueba aislamiento, puertos,
// endurecimiento, detección, límites, memoria y fail-closed, y al terminar lo elimina todo (contenedores, redes y el
// volumen de firmas). No toca el stack ni sus volúmenes. EICAR solo existe dentro del contenedor cliente.
// Por defecto usa el entorno de pruebas compartido (#396): comprueba el ClamAV de mailhub-pruebas (mismas imágenes,
// .conf y redes que el perfil av) y, para el fail-closed, un clamav-rest propio que llega a clamd por un proxy que la
// prueba para y arranca (tests/lib/stack-prueba.js); el compartido no se para nunca. Con --efimero levanta el perfil av
// en un proyecto efímero como antes (arranque en frío incluido).
// Uso (Windows, Docker Desktop): node tests/av/probar-antivirus.js [--efimero] [--semilla <volumen>] [--salida <archivo.txt>]
//   --semilla: copia las firmas de un volumen existente en vez de descargarlas (arranque en frío sin descarga).
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');
const EC = require('../lib/entorno-compartido');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const PROYECTO = `mailhub-prueba-av-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-av-'));
const ENV = path.join(TMP, 'prueba.env');
let VOLUMEN = `${PROYECTO}_clam_db`;
let RED = `${PROYECTO}_av_net`;
let RED_CLAMD = `${PROYECTO}_clamd_net`;
const C = { freshclam: `${PROYECTO}-freshclam-1`, clamd: `${PROYECTO}-clamd-1`, rest: `${PROYECTO}-clamav-rest-1` };
const COMPARTIDO = !efimero();
let S = null;
// Lo que el fail-closed para: en modo compartido, el proxy de clamd de la prueba (no el clamd compartido).
const PARAR = { clamd: C.clamd };
let PREFIJO_CLIENTE = PROYECTO;
const LIMITE_CLAMD_MIB = 3 * 1024;

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SEMILLA = argumento('--semilla');
const SALIDA = argumento('--salida');

const IMG = {};

let fallos = 0;
const lineas = [];
function log(texto = '') {
  const limpio = String(texto).split(TMP).join('<tmp>').split(RAIZ).join('<repo>');
  lineas.push(limpio);
  console.log(limpio);
}
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const segundos = (t) => ((Date.now() - t) / 1000).toFixed(1);

function ejecutar(cmd, args, { entrada, tiempo = 0 } = {}) {
  return new Promise((resolver) => {
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: tiempo, windowsHide: true },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, opciones) => ejecutar('docker', args, opciones);
const compose = (args, opciones) => docker(['compose', '--project-directory', RAIZ, '-f', COMPOSE, '--env-file', ENV, '-p', PROYECTO, '--profile', 'av', ...args], opciones);

async function salud(contenedor) {
  const r = await docker(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', contenedor]);
  return r.status === 0 ? r.out.trim() : 'ausente';
}

function mib(valor) {
  const m = /([\d.]+)\s*([KMG]i?B|B)/.exec(valor || '');
  if (!m) return 0;
  return Number(m[1]) * ({ B: 1 / 1048576, KiB: 1 / 1024, KB: 1 / 1024, MiB: 1, MB: 1, GiB: 1024, GB: 1024 }[m[2]] || 0);
}

// Muestrea docker stats (y el uso de /tmp de clamd) mientras se ejecuta una promesa; devuelve el pico en MiB.
async function conMuestreo(promesa, contenedores) {
  const pico = {};
  let fin = false;
  const resultado = promesa.finally(() => { fin = true; });
  while (!fin) {
    const r = await docker(['stats', '--no-stream', '--format', '{{.Name}};{{.MemUsage}}', ...contenedores]);
    for (const l of r.out.split('\n').filter(Boolean)) {
      const [nombre, uso] = l.split(';');
      pico[nombre] = Math.max(pico[nombre] || 0, mib(uso.split('/')[0]));
    }
    if (contenedores.includes(C.clamd)) {
      const df = await docker(['exec', C.clamd, 'df', '-m', '/tmp']);
      const usado = Number((df.out.trim().split('\n').pop() || '').split(/\s+/)[2]);
      if (usado >= 0) pico.tmp_clamd = Math.max(pico.tmp_clamd || 0, usado);
    }
    if (r.status !== 0) await dormir(1000);
  }
  return { resultado: await resultado, pico };
}

function cliente(...args) {
  return docker(['run', '--rm', '--name', `${PREFIJO_CLIENTE}-cliente-${crypto.randomBytes(2).toString('hex')}`, '--network', RED,
    '-v', `${path.join(RAIZ, 'scripts', 'fake-mail')}:/s:ro`, '-v', `${path.join(RAIZ, 'tests', 'av')}:/t:ro`,
    '--entrypoint', 'node', IMG.n8n, '/t/cliente.js', 'http://clamav-rest:8080', ...args]);
}
const jsonLineas = (texto) => texto.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

async function esperarSalud(contenedores, objetivo, maxMs) {
  const t = Date.now();
  const momento = {};
  while (Date.now() - t < maxMs && Object.keys(momento).length < contenedores.length) {
    for (const c of contenedores) if (!momento[c] && (await salud(c)) === objetivo) momento[c] = segundos(t);
    await dormir(1000);
  }
  return momento;
}

const pasos = {
  async preparar() {
    log(`# Prueba de antivirus (#39): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, ''].join('\n'));
    const imagenes = (await compose(['config', '--images'])).out.split('\n').map((x) => x.trim());
    IMG.clamav = imagenes.find((x) => x.startsWith('clamav/clamav:'));
    IMG.rest = imagenes.find((x) => x.startsWith('benzino77/clamav-rest-api:'));
    IMG.n8n = imagenes.find((x) => /\/n8n:/.test(x));
    log(`Imagenes: ${IMG.clamav}, ${IMG.rest}; cliente ${IMG.n8n}`);
    if (!IMG.clamav || !IMG.rest || !IMG.n8n) throw new Error(`imagenes no encontradas en docker compose config: ${imagenes.join(', ')}`);
    const servicios = await compose(['config', '--services']);
    ok(/freshclam/.test(servicios.out) && /clamd/.test(servicios.out) && /clamav-rest/.test(servicios.out), 'el perfil av define freshclam, clamd y clamav-rest', servicios.err);
    const sinPerfil = await docker(['compose', '--project-directory', RAIZ, '-f', COMPOSE, '--env-file', ENV, '-p', PROYECTO, 'config', '--services']);
    ok(!/clam/.test(sinPerfil.out), 'sin --profile av no se define ningun servicio de antivirus', sinPerfil.out.trim().split('\n').join(', '));
    if (COMPARTIDO) {
      const pruebas = (await docker(['compose', '-f', path.join(RAIZ, 'docker-compose.pruebas.yml'), 'config', '--images'])).out.split('\n').map((x) => x.trim());
      ok(pruebas.includes(IMG.clamav) && pruebas.includes(IMG.rest), 'docker-compose.pruebas.yml usa las mismas imagenes de ClamAV que el perfil av',
        pruebas.filter((x) => /clam/.test(x)).join(', '));
      return;
    }
    if (SEMILLA) {
      await docker(['volume', 'create', '--label', `com.docker.compose.project=${PROYECTO}`, '--label', 'com.docker.compose.volume=clam_db', VOLUMEN]);
      const r = await docker(['run', '--rm', '-v', `${SEMILLA}:/de:ro`, '-v', `${VOLUMEN}:/a`, '--entrypoint', 'cp', IMG.clamav, '-a', '/de/.', '/a/']);
      ok(r.status === 0, `firmas copiadas de ${SEMILLA} (sin descarga)`, r.err);
    }
  },

  async arranqueEnFrio() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: ClamAV de mailhub-pruebas y clamav-rest propio con clamd parable');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-antivirus', servicios: ['clamav'], parables: ['clamd'], n8n: false, semilla: SEMILLA,
        log: (x) => log(`   ${x}`) });
      Object.assign(C, { freshclam: EC.contenedor('freshclam'), clamd: S.real.clamd, rest: S.C.rest });
      PARAR.clamd = S.C.clamd;
      RED = S.red;
      RED_CLAMD = 'mailhub-pruebas-clamd';
      PREFIJO_CLIENTE = S.prefijo;
      VOLUMEN = (await docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Destination "/var/lib/clamav"}}{{.Name}}{{end}}{{end}}', C.clamd])).out.trim();
      ok(true, `stack de la prueba listo en ${segundos(t)} s (firmas en ${VOLUMEN})`);
      const estados = await Promise.all(Object.values(C).map(async (c) => `${c.replace('mailhub-pruebas-', '')} ${await salud(c)}`));
      ok(estados.every((x) => x.endsWith('healthy') && !x.endsWith('unhealthy')), 'freshclam, clamd y clamav-rest sanos', estados.join(', '));
      const logs = await docker(['logs', C.freshclam]);
      const descargas = `${logs.out}${logs.err}`.match(/(main|daily|bytecode)\.c[vl]d (updated|database is up-to-date)[^\n]*/g) || [];
      ok(new Set(descargas.map((x) => x.split('.')[0])).size === 3, 'freshclam compartido deja main, daily y bytecode en las firmas (log)',
        descargas.slice(-3).join('\n'));
      return;
    }
    log(`\n## Arranque en frio${SEMILLA ? ' (firmas copiadas)' : ' (descarga real de firmas)'}`);
    const t = Date.now();
    const up = compose(['up', '-d', '--wait', '--wait-timeout', '1200', 'freshclam', 'clamd', 'clamav-rest'], { tiempo: 1300000 });
    const vigilar = (async () => {
      const momento = {};
      let fin = false;
      up.finally(() => { fin = true; });
      while (!fin) {
        for (const c of Object.values(C)) if (!momento[c] && (await salud(c)) === 'healthy') momento[c] = segundos(t);
        await dormir(1000);
      }
      for (const c of Object.values(C)) if (!momento[c] && (await salud(c)) === 'healthy') momento[c] = segundos(t);
      return momento;
    })();
    const { resultado, pico } = await conMuestreo(up, Object.values(C));
    const momento = await vigilar;
    ok(resultado.status === 0, `docker compose up --wait en ${segundos(t)} s`, resultado.status ? resultado.err : '');
    log(`      sano a los: freshclam ${momento[C.freshclam] || '?'} s, clamd ${momento[C.clamd] || '?'} s, clamav-rest ${momento[C.rest] || '?'} s`);
    log(`      pico de RAM al arrancar: ${Object.entries(pico).map(([k, v]) => `${k.replace(`${PROYECTO}-`, '')} ${Math.round(v)} MiB`).join(', ')}`);
    const logs = await docker(['logs', C.freshclam]);
    const texto = `${logs.out}${logs.err}`;
    const descargas = texto.match(/(main|daily|bytecode)\.c[vl]d (updated|database is up-to-date)[^\n]*/g) || [];
    ok(descargas.length >= 3, 'freshclam deja main, daily y bytecode en clam_db (log)', descargas.join('\n'));
    const ordenClamd = await docker(['inspect', '-f', '{{.State.StartedAt}}', C.clamd]);
    log(`      clamd arranco despues de que freshclam estuviera sano (depends_on: service_healthy): ${ordenClamd.out.trim()}`);
  },

  async firmasEImagenes() {
    log('\n## Tamano de imagenes y firmas');
    for (const img of [IMG.clamav, IMG.rest]) {
      const r = await docker(['image', 'inspect', '-f', '{{.Size}} {{index .RepoDigests 0}}', img]);
      const [bytes, digest] = r.out.trim().split(' ');
      log(`      ${img}: ${(Number(bytes) / 1e6).toFixed(1)} MB (${digest})`);
    }
    const r = await docker(['run', '--rm', '--network', 'none', '-v', `${VOLUMEN}:/db:ro`, '--entrypoint', 'ls', IMG.clamav, '-ln', '/db']);
    const archivos = r.out.split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 9 && /\.c[vl]d$/.test(p[8]));
    const total = archivos.reduce((s, p) => s + Number(p[4]), 0);
    for (const p of archivos) log(`      ${p[8]}: ${(Number(p[4]) / 1e6).toFixed(1)} MB`);
    ok(total > 50e6, `firmas en ${VOLUMEN}: ${(total / 1e6).toFixed(1)} MB`);
  },

  async aislamiento() {
    log('\n## Salida a Internet');
    for (const c of [C.clamd]) {
      const ip = await docker(['exec', c, 'nc', '-z', '-w', '5', '1.1.1.1', '443'], { tiempo: 20000 });
      ok(ip.status !== 0, `${c.replace(`${PROYECTO}-`, '')}: sin conexion a 1.1.1.1:443`, `${ip.out}${ip.err}`.trim());
      const dns = await docker(['exec', c, 'nc', '-z', '-w', '5', 'database.clamav.net', '443'], { tiempo: 20000 });
      ok(dns.status !== 0, `${c.replace(`${PROYECTO}-`, '')}: sin conexion a database.clamav.net:443`, `${dns.out}${dns.err}`.trim());
    }
    const sonda = `const net = require('net'); const dns = require('dns');
      const tcp = (host) => new Promise((r) => { const s = net.connect({ host, port: 443, timeout: 5000 });
        s.on('connect', () => { s.destroy(); r('conecta'); }); s.on('timeout', () => { s.destroy(); r('timeout'); }); s.on('error', (e) => r(e.code)); });
      (async () => { const a = await tcp('1.1.1.1'); const b = await new Promise((r) => dns.lookup('database.clamav.net', (e) => r(e ? e.code : 'resuelve')));
        console.log(JSON.stringify({ ip: a, dns: b })); })();`;
    const r = await docker(['exec', '-i', C.rest, 'node', '-'], { entrada: sonda, tiempo: 30000 });
    const res = jsonLineas(r.out)[0] || {};
    ok(res.ip && res.ip !== 'conecta' && res.dns !== 'resuelve', 'clamav-rest: sin conexion a 1.1.1.1:443 ni DNS externo', JSON.stringify(res));
    const fc = await docker(['exec', C.freshclam, 'nc', '-z', '-w', '10', 'database.clamav.net', '443'], { tiempo: 30000 });
    ok(fc.status === 0, 'freshclam: conecta con database.clamav.net:443', `${fc.out}${fc.err}`.trim());

    log('\n## Separacion de redes (n8n no llega a clamd)');
    const ipClamd = (await docker(['inspect', '-f', `{{(index .NetworkSettings.Networks "${RED_CLAMD}").IPAddress}}`, C.clamd])).out.trim();
    // En modo compartido la red de los n8n es mailhub-pruebas-net (la privada de la prueba lleva el proxy de clamd).
    const redN8n = COMPARTIDO ? EC.RED : RED;
    const sondaRed = `const net = require('net');
      const tcp = (host, port) => new Promise((r) => { const s = net.connect({ host, port, timeout: 5000 });
        s.on('connect', () => { s.destroy(); r('conecta'); }); s.on('timeout', () => { s.destroy(); r('timeout'); }); s.on('error', (e) => r(e.code)); });
      (async () => console.log(JSON.stringify({ clamd: await tcp('clamd', 3310), clamdIp: await tcp('${ipClamd}', 3310), rest: await tcp('clamav-rest', 8080) })))();`;
    const red = await docker(['run', '--rm', '-i', '--name', `${PREFIJO_CLIENTE}-cliente-red`, '--network', redN8n, '--entrypoint', 'node', IMG.n8n, '-'],
      { entrada: sondaRed, tiempo: 60000 });
    const rr = jsonLineas(red.out)[0] || {};
    const nombreRed = COMPARTIDO ? redN8n : 'av_net';
    ok(rr.rest === 'conecta', `desde ${nombreRed} (la red de n8n) se llega a clamav-rest:8080`, JSON.stringify(rr));
    ok(rr.clamd && rr.clamd !== 'conecta' && rr.clamdIp && rr.clamdIp !== 'conecta',
      `desde ${nombreRed} no se llega a clamd:3310 ni por nombre ni por IP (${ipClamd})`, JSON.stringify(rr));
    const fcClamd = await docker(['exec', C.freshclam, 'nc', '-z', '-w', '5', ipClamd, '3310'], { tiempo: 20000 });
    ok(fcClamd.status !== 0, 'freshclam no llega a clamd:3310 (clamd recarga las firmas del volumen)', `${fcClamd.out}${fcClamd.err}`.trim());
  },

  async puertosYEndurecimiento() {
    log('\n## Puertos publicados y endurecimiento');
    let revisar = Object.values(C);
    if (COMPARTIDO) {
      revisar = [C.freshclam, C.clamd, S.real.rest, C.rest];
    } else {
      const ps = await compose(['ps', '--format', 'json']);
      const filas = ps.out.trim().startsWith('[') ? JSON.parse(ps.out) : jsonLineas(ps.out);
      const publicados = filas.flatMap((f) => (f.Publishers || []).filter((p) => p.PublishedPort).map((p) => `${f.Service}:${p.PublishedPort}`));
      ok(filas.length === 3 && publicados.length === 0, `docker compose ps: ${filas.length} servicios, ninguno publica puertos`, publicados.join(', '));
    }
    for (const c of revisar) {
      const p = await docker(['port', c]);
      ok(p.out.trim() === '', `docker port ${c.replace(`${PROYECTO}-`, '')}: vacio`, p.out);
      const i = await docker(['inspect', '-f', '{{.Config.User}}|{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.CapDrop}}|{{.HostConfig.SecurityOpt}}|{{.HostConfig.Memory}}|{{.HostConfig.NanoCpus}}|{{.HostConfig.PidsLimit}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}', c]);
      const [usuario, ro, caps, sec, mem, cpus, pids, redes] = i.out.trim().split('|');
      const id = await docker(['exec', c, 'id', '-u']);
      ok(ro === 'true' && /ALL/.test(caps) && /no-new-privileges/.test(sec) && Number(mem) > 0 && Number(pids) > 0 && id.out.trim() !== '0',
        `${c.replace(`${PROYECTO}-`, '')}: uid ${id.out.trim()} (${usuario || 'imagen'}), read_only, cap_drop ALL, no-new-privileges, ${Number(mem) / 1048576} MiB, ${Number(cpus) / 1e9} CPU, pids ${pids}, redes ${redes.trim().replace(new RegExp(`${PROYECTO}_`, 'g'), '')}`);
    }
  },

  async deteccion() {
    log(`\n## Version y deteccion por REST (cliente en ${COMPARTIDO ? 'la red privada de la prueba' : 'av_net'}, imagen de n8n)`);
    const r = await cliente('casos');
    const res = jsonLineas(r.out);
    const version = res.find((x) => x.caso === 'version');
    const cadena = version?.cuerpo?.data?.version || '';
    ok(version?.http === 200 && /^ClamAV [\d.]+\/\d+\/\w{3} \w{3} +\d+ [\d:]+ \d{4}/.test(cadena), 'GET /api/v1/version: motor, base y fecha', cadena.trim());
    for (const x of res.filter((y) => y.caso !== 'version')) {
      ok(x.cumple, `${x.caso.padEnd(26)} ${String(x.http).padEnd(4)} ${x.apto ? 'apto' : 'no apto'} ${x.virus || ''} (${x.ms} ms)`, x.cumple ? '' : `esperado ${x.espera}; ${JSON.stringify(x.detalle || x.error || '')}`);
    }
    ok(res.length === 18, `${res.length - 1} casos ejecutados`, r.err);
  },

  async memoria() {
    log('\n## Memoria durante un lote');
    const lote = await conMuestreo(cliente('lote', '100', '4'), [C.clamd, C.rest]);
    const l = jsonLineas(lote.resultado.out)[0] || {};
    ok(l.fallos === 0, `lote de ${l.total} escaneos (concurrencia ${l.concurrencia}): ${l.ms_total} ms, mediana ${l.ms_mediana} ms, p95 ${l.ms_p95} ms`, lote.resultado.err);
    ok(lote.pico[C.clamd] < LIMITE_CLAMD_MIB, `clamd pico ${Math.round(lote.pico[C.clamd])} MiB (< 3 GB); clamav-rest pico ${Math.round(lote.pico[C.rest])} MiB`);
    const pesado = await conMuestreo(cliente('pesado', '8'), [C.clamd, C.rest]);
    const p = jsonLineas(pesado.resultado.out)[0] || { resultados: [] };
    ok(p.resultados.length === 8 && p.resultados.every((x) => x.apto), `8 ZIP distintos con 90 MiB dentro a la vez: todos aptos en ${p.ms_total} ms`, JSON.stringify(p.resultados.filter((x) => !x.apto)));
    ok(pesado.pico[C.clamd] < LIMITE_CLAMD_MIB, `clamd pico ${Math.round(pesado.pico[C.clamd])} MiB (< 3 GB), /tmp de clamd pico ${pesado.pico.tmp_clamd} MiB`);
    const reposo = await docker(['stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}}', ...Object.values(C)]);
    log(`      en reposo: ${reposo.out.trim().split('\n').map((x) => x.replace(`${PROYECTO}-`, '')).join('; ')}`);
  },

  async failClosed() {
    log(`\n## Fail-closed${COMPARTIDO ? ' (se para el proxy de clamd de la prueba; el clamd compartido sigue en marcha)' : ''}`);
    let t = Date.now();
    await docker(['stop', PARAR.clamd]);
    log(`      clamd parado (${segundos(t)} s)`);
    let res = jsonLineas((await cliente('caido')).out);
    ok(res.length === 3 && res.every((x) => !x.apto), 'con clamd parado ningun archivo es apto (tampoco el limpio)', res.map((x) => `${x.caso} ${x.http} ${x.error || ''}`).join('; '));
    t = Date.now();
    let m = await esperarSalud([C.rest], 'unhealthy', 180000);
    ok(m[C.rest], `clamav-rest pasa a unhealthy a los ${m[C.rest] || '?'} s (su healthcheck consulta a clamd)`);

    t = Date.now();
    await docker(['start', PARAR.clamd]);
    m = await esperarSalud([PARAR.clamd], 'healthy', 300000);
    ok(m[PARAR.clamd], `${COMPARTIDO ? 'clamd vuelve (proxy arrancado)' : 'arranque en caliente de clamd (firmas ya descargadas)'}: sano a los ${m[PARAR.clamd] || '?'} s`);
    m = await esperarSalud([C.rest], 'healthy', 120000);
    ok(m[C.rest], `clamav-rest vuelve a healthy sin reiniciarlo (${segundos(t)} s desde el arranque de clamd)`);
    res = jsonLineas((await cliente('caido')).out);
    const pdf = res.find((x) => x.caso === 'limpio-pdf');
    const eicar = res.find((x) => x.caso === 'eicar-com');
    ok(pdf?.apto && eicar && !eicar.apto && eicar.virus === 'Eicar-Test-Signature', 'recuperado: limpio-pdf apto y eicar.com detectado', JSON.stringify(res));

    await docker(['stop', C.rest]);
    res = jsonLineas((await cliente('caido')).out);
    ok(res.length === 3 && res.every((x) => !x.apto && x.http === null), 'con clamav-rest parado: error de conexion y ningun archivo apto', res.map((x) => `${x.caso} ${x.error}`).join('; '));
    await docker(['start', C.rest]);
    m = await esperarSalud([C.rest], 'healthy', 120000);
    ok(m[C.rest], `clamav-rest vuelve a healthy a los ${m[C.rest] || '?'} s`);
  },
};

async function limpiar() {
  log('\n## Limpieza');
  const clientes = await docker(['ps', '-aq', '--filter', `name=${PREFIJO_CLIENTE}-cliente`]);
  for (const id of clientes.out.split('\n').filter(Boolean)) await docker(['rm', '-f', id]);
  if (COMPARTIDO) {
    const r = S ? await S.limpiar() : { ok: true, quedan: [] };
    ok(r.ok, 'sin contenedores ni red de la prueba en el entorno compartido (ClamAV compartido y sus firmas siguen en marcha)', r.quedan.join(', '));
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }
  const down = await compose(['down', '--remove-orphans', '--timeout', '10']);
  const vol = await docker(['volume', 'rm', VOLUMEN]);
  const quedan = [
    ...(await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
  ].filter(Boolean);
  ok(down.status === 0 && quedan.length === 0, `sin contenedores, redes ni volumenes de ${PROYECTO} (volumen de firmas borrado: ${vol.status === 0 ? 'si' : 'no'})`, quedan.join(', '));
  fs.rmSync(TMP, { recursive: true, force: true });
}

async function main() {
  const t = Date.now();
  let interrumpido = false;
  process.on('SIGINT', () => { interrumpido = true; log('Interrumpido: limpiando...'); });
  try {
    for (const [nombre, paso] of Object.entries(pasos)) {
      if (interrumpido) break;
      try { await paso(); } catch (error) { ok(false, `paso ${nombre}`, error.stack || error); if (nombre === 'arranqueEnFrio' || nombre === 'preparar') break; }
    }
  } finally {
    await limpiar();
  }
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${segundos(t)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos === 0 ? 0 : 1);
}

if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status !== 0) {
  console.error('Docker no responde');
  process.exit(1);
}
main();
