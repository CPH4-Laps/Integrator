#!/usr/bin/env node
// Prueba de la infraestructura de pruebas compartida (#396): turnos entre procesos (máximo 3, candados huérfanos y
// envoltorio scripts/turno-prueba.ps1), entorno mailhub-pruebas (separado del stack real, arranque idempotente y
// concurrente, recuperación), bases t_<id> concurrentes y aisladas, y un n8n por prueba con ClamAV y Tika compartidos.
// Las partes que paran servicios del entorno solo se ejecutan si ninguna otra prueba lo está usando.
// Solo datos fake (example.test); el único adjunto que se escanea es un texto limpio creado dentro del contenedor.
// Uso: .\scripts\turno-prueba.ps1 -- node tests/lib/probar-entorno-compartido.js [--salida <archivo.txt>] [--solo-turnos]
'use strict';

const { execFile, spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('./entorno-compartido');
const T = require('./turnos');

const RAIZ = path.resolve(__dirname, '..', '..');
const TURNOS_JS = path.join(__dirname, 'turnos.js');
const ENTORNO_JS = path.join(__dirname, 'entorno-compartido.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-entorno-'));
const argumento = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');
const SOLO_TURNOS = process.argv.includes('--solo-turnos');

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
const segundos = (t) => ((Date.now() - t) / 1000).toFixed(1);

function ejecutar(cmd, args, { env, tiempo = 0 } = {}) {
  return new Promise((resolver) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: tiempo, windowsHide: true, env: env || process.env },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
  });
}
const docker = (args, o) => ejecutar('docker', args, o);
const sinTurnoHeredado = (extra = {}) => { const env = { ...process.env, ...extra }; delete env.MAILHUB_TURNO; return env; };

// Huella del stack real: id, estado y arranque de sus contenedores, y sus volúmenes y redes. No debe cambiar.
async function huellaStackReal() {
  const ids = (await docker(['ps', '-aq', '--filter', 'label=com.docker.compose.project=mailhub'])).out.split('\n').filter(Boolean);
  const cont = ids.length ? (await docker(['inspect', '-f', '{{.Name}} {{.Id}} {{.State.Status}} {{.State.StartedAt}}', ...ids])).out.trim().split('\n').sort() : [];
  const vols = (await docker(['volume', 'ls', '-q', '--filter', 'label=com.docker.compose.project=mailhub'])).out.trim().split('\n').filter(Boolean).sort();
  const redes = (await docker(['network', 'ls', '-q', '--filter', 'label=com.docker.compose.project=mailhub'])).out.trim().split('\n').filter(Boolean).sort();
  return { cont, vols, redes };
}

// ¿Hay otras pruebas usando el entorno? (n8n de prueba o bases t_* de procesos vivos que no son este)
async function otrosUsuarios() {
  const n8n = (await docker(['ps', '--filter', 'label=mailhub.pruebas=n8n', '--format', '{{.Names}} {{.Label "mailhub.pruebas.pid"}}'])).out
    .split('\n').filter(Boolean).filter((l) => Number(l.split(' ')[1]) !== process.pid);
  const b = await docker(['exec', E.contenedor('postgres'), 'psql', '-X', '-At', '-U', 'prueba', '-d', 'postgres', '-c',
    "SELECT datname || ' ' || coalesce(shobj_description(oid, 'pg_database'), '{}') FROM pg_database WHERE datname LIKE 't\\_%'"]);
  const bases = b.status === 0 ? b.out.split('\n').filter(Boolean).filter((l) => {
    try { const m = JSON.parse(l.slice(l.indexOf(' ') + 1)); return m.pid !== process.pid && T.pidVivo(Number(m.pid)); } catch { return false; }
  }) : [];
  return [...n8n, ...bases.map((l) => l.split(' ')[0])];
}

// Lanza "node -e <codigo>" y devuelve una promesa con el resultado (para procesos concurrentes).
function nodo(codigo, args = [], env) {
  return new Promise((resolver) => {
    const h = spawn(process.execPath, ['-e', codigo, ...args], { env: env || process.env, windowsHide: true });
    let out = '';
    let err = '';
    h.stdout.on('data', (d) => { out += d; });
    h.stderr.on('data', (d) => { err += d; });
    h.on('exit', (status) => resolver({ status, out, err }));
  });
}

let huellaInicial = null;
const pasos = {
  async turnosConcurrentes() {
    log('# Prueba del entorno de pruebas compartido (#396)');
    log('\n## Turnos: 6 procesos a la vez con 3 turnos (carpeta temporal)');
    const dir = path.join(TMP, 'turnos-a');
    const registro = path.join(TMP, 'registro-a.txt');
    const hijo = "const fs=require('fs');const c=fs.readFileSync(process.env.MAILHUB_TURNO.split('|')[0],'utf8');"
      + "fs.appendFileSync(process.argv[1],'inicio '+process.argv[2]+' '+Date.now()+' '+JSON.stringify(c)+'\\n');"
      + "setTimeout(()=>fs.appendFileSync(process.argv[1],'fin '+process.argv[2]+' '+Date.now()+'\\n'),2500)";
    const t = Date.now();
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => ejecutar(process.execPath, [TURNOS_JS, 'ejecutar', '--agente', `proceso-${i + 1}`,
      '--', process.execPath, '-e', hijo, registro, String(i + 1)], { env: sinTurnoHeredado({ MAILHUB_TURNOS_DIR: dir }) })));
    ok(rs.every((r) => r.status === 0), `los 6 terminan con codigo 0 en ${segundos(t)} s`, rs.map((r) => r.status).join(','));
    const eventos = fs.readFileSync(registro, 'utf8').trim().split('\n').map((l) => {
      const [tipo, n, ms, ...resto] = l.split(' ');
      return { tipo, n, ms: Number(ms), candado: resto.length ? JSON.parse(resto.join(' ')) : null };
    });
    let dentro = 0;
    let max = 0;
    for (const e of [...eventos].sort((a, b) => a.ms - b.ms || (a.tipo === 'fin' ? -1 : 1))) {
      dentro += e.tipo === 'inicio' ? 1 : -1;
      max = Math.max(max, dentro);
    }
    ok(max <= 3, `nunca mas de 3 dentro a la vez (maximo observado: ${max})`);
    ok(max === 3, 'con 6 esperando, entran 3 en paralelo (el semaforo no serializa de mas)', String(max));
    const inicios = eventos.filter((e) => e.tipo === 'inicio');
    ok(inicios.length === 6 && inicios.every((e) => /^agente: proceso-\d\npid: \d+\nhora: \d{4}-\d\d-\d\dT[\d:.]+Z\n/.test(e.candado)),
      'cada candado guarda el agente, el PID y la hora', inicios[0]?.candado.split('\n').slice(0, 3).join(' | '));
    ok(T.estado({ dir }).every((s) => s.libre), 'al terminar, los 3 turnos quedan libres');
  },

  async huerfanos() {
    log('\n## Candados huerfanos: PID muerto y mas de 45 minutos se reclaman; vivo y reciente, no');
    const dir = path.join(TMP, 'turnos-b');
    fs.mkdirSync(dir, { recursive: true });
    const muerto = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
    ok(!T.pidVivo(muerto), `PID ${muerto} de un proceso ya terminado`);
    const candado = (agente, pid, hora) => `agente: ${agente}\npid: ${pid}\nhora: ${hora}\nficha: ${crypto.randomBytes(8).toString('hex')}\ncomando: prueba\n`;
    fs.writeFileSync(path.join(dir, 'slot-1.txt'), candado('muerto', muerto, new Date().toISOString()));
    fs.writeFileSync(path.join(dir, 'slot-2.txt'), candado('viejo', process.pid, new Date(Date.now() - 46 * 60000).toISOString()));
    const vivo = candado('vivo', process.pid, new Date().toISOString());
    fs.writeFileSync(path.join(dir, 'slot-3.txt'), vivo);
    const a = await T.tomarTurno({ dir, agente: 'reclama-1', esperaMaxMs: 5000 });
    const b = await T.tomarTurno({ dir, agente: 'reclama-2', esperaMaxMs: 5000 });
    const motivos = [a.reclamado?.motivo, b.reclamado?.motivo].sort();
    ok(JSON.stringify(motivos) === JSON.stringify(['mas de 45 min', 'pid muerto']), 'reclama el del PID muerto y el de mas de 45 min',
      [a, b].map((x) => `${path.basename(x.archivo)} <- ${x.reclamado?.agente} (${x.reclamado?.motivo})`).join(', '));
    let sinTurno = null;
    const t = Date.now();
    try { await T.tomarTurno({ dir, agente: 'reclama-3', esperaMaxMs: 3000 }); } catch (e) { sinTurno = e.code; }
    ok(sinTurno === 'SIN_TURNO', `el cuarto espera: el candado vivo y reciente no se reclama (sin turno tras ${segundos(t)} s)`, sinTurno);
    ok(fs.readFileSync(path.join(dir, 'slot-3.txt'), 'utf8') === vivo, 'slot-3 (vivo) intacto');
    a.liberar();
    b.liberar();
    ok(!fs.existsSync(a.archivo) && !fs.existsSync(b.archivo) && fs.readdirSync(dir).length === 1, 'liberar borra solo los candados propios');

    // Candados escritos a mano por otros agentes (sin ficha), en texto libre con la hora local o en "clave: valor". Su
    // PID suele ser el de una consola de paso: solo caducan por antigüedad.
    const dir2 = path.join(TMP, 'turnos-b2');
    fs.mkdirSync(dir2, { recursive: true });
    const dos = (n) => String(n).padStart(2, '0');
    const local = (d) => `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())} ${dos(d.getHours())}:${dos(d.getMinutes())}`;
    const recienteMuerto = `qa-mailhub (PR #1 / HU #2, probar-10) PID ${muerto} desde ${local(new Date())}\n`;
    const manualMuerto = `agente: otro-agente\npid: ${muerto}\nhora: ${new Date().toISOString()}\n`;
    fs.writeFileSync(path.join(dir2, 'slot-1.txt'), recienteMuerto);
    fs.writeFileSync(path.join(dir2, 'slot-2.txt'), manualMuerto);
    fs.writeFileSync(path.join(dir2, 'slot-3.txt'), `otro-agente (probar-09) PID ${muerto} desde ${local(new Date(Date.now() - 46 * 60000))}\n`);
    const c = await T.tomarTurno({ dir: dir2, agente: 'reclama-libre', esperaMaxMs: 3000 });
    ok(path.basename(c.archivo) === 'slot-3.txt' && /escrito a mano/.test(c.reclamado?.motivo || '') && /otro-agente/.test(c.reclamado.agente),
      'escrito a mano en texto libre "<agente> PID <n> desde <hora local>" de mas de 45 min: se reclama por antiguedad',
      `${path.basename(c.archivo)} ${c.reclamado?.motivo}`);
    let libre = null;
    try { await T.tomarTurno({ dir: dir2, esperaMaxMs: 2500 }); } catch (e) { libre = e.code; }
    ok(libre === 'SIN_TURNO' && fs.readFileSync(path.join(dir2, 'slot-1.txt'), 'utf8') === recienteMuerto
      && fs.readFileSync(path.join(dir2, 'slot-2.txt'), 'utf8') === manualMuerto,
      'escritos a mano y recientes (texto libre o clave: valor) con el PID muerto: no se reclaman', libre);
    c.liberar();
  },

  async envoltorio() {
    log('\n## scripts/turno-prueba.ps1: espera turno, ejecuta, libera aunque falle y devuelve el codigo');
    const dir = path.join(TMP, 'turnos-c');
    // En archivo: PowerShell 5.1 quita las comillas dobles de los argumentos que pasa a programas nativos.
    const hijo = path.join(TMP, 'hijo-envoltorio.js');
    fs.writeFileSync(hijo, `require(${JSON.stringify(TURNOS_JS)}).tomarTurno().then((t) => { console.log('heredado=' + !!t.heredado + ' ' + require('path').basename(t.archivo)); process.exit(7); });\n`);
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'turno-prueba.ps1'),
      '-Agente', 'envoltorio', '--', 'node', hijo], { env: sinTurnoHeredado({ MAILHUB_TURNOS_DIR: dir }) });
    ok(r.status === 7, 'devuelve el codigo de salida del comando (7)', `${r.status} ${r.err}`);
    ok(/heredado=true slot-1\.txt/.test(r.out), 'una prueba envuelta que pide turno reutiliza el del envoltorio (no pide un segundo)', r.out);
    ok(/turno: slot-1\.txt tras/.test(r.err) && /turno: slot-1\.txt liberado/.test(r.err), 'informa del turno tomado y liberado', r.err);
    ok(T.estado({ dir }).every((s) => s.libre), 'turno liberado aunque el comando fallara');

    // Como lo llaman los agentes: en la misma sesion de PowerShell 5.1 y con la salida redirigida (2>&1 y *>).
    for (const redir of ['2>&1', `*> '${path.join(TMP, 'envoltorio-redirigido.txt')}'`]) {
      const orden = `& '${path.join(RAIZ, 'scripts', 'turno-prueba.ps1')}' -Agente envoltorio-redirigido -- node '${hijo}' ${redir}; exit $LASTEXITCODE`;
      const s = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', orden],
        { env: sinTurnoHeredado({ MAILHUB_TURNOS_DIR: dir }) });
      // Con 2>&1, PowerShell 5.1 puede sacar por stderr la ultima linea de node (la del turno liberado).
      const salida = redir === '2>&1' ? `${s.out}\n${s.err}` : fs.readFileSync(path.join(TMP, 'envoltorio-redirigido.txt'), 'utf8').replace(/\0/g, '');
      ok(s.status === 7 && /heredado=true slot-1\.txt/.test(salida) && /turno: slot-1\.txt liberado/.test(salida) && T.estado({ dir }).every((x) => x.libre),
        `con ${redir.split(' ')[0]} en la misma sesion: ejecuta el comando, devuelve su codigo (7) y libera el turno`,
        `codigo ${s.status}; ${salida.trim().split('\n').slice(0, 4).join(' | ')}${s.err ? ` | ${s.err.trim().slice(0, 300)}` : ''}`);
    }
  },

  async entornoSeparado() {
    if (SOLO_TURNOS) return;
    log('\n## Entorno mailhub-pruebas separado del stack real');
    huellaInicial = await huellaStackReal();
    log(`   stack real: ${huellaInicial.cont.length} contenedores, ${huellaInicial.vols.length} volumenes, ${huellaInicial.redes.length} redes`);
    const t = Date.now();
    const r = await E.asegurarEntorno({ servicios: ['postgres', 'clamav', 'tika'], log: (x) => log(`   ${x}`) });
    ok(r.estado.every((c) => c.sano), `postgres, ClamAV (freshclam, clamd, clamav-rest) y tika sanos en ${segundos(t)} s (${r.levantado ? 'levantado' : 'ya estaba'})`,
      r.estado.filter((c) => !c.sano).map((c) => c.nombre).join(', '));
    const ids = (await docker(['ps', '-aq', '--filter', 'label=com.docker.compose.project=mailhub-pruebas'])).out.split('\n').filter(Boolean);
    const info = (await docker(['inspect', '-f', '{{.Name}}|{{json .NetworkSettings.Ports}}|{{.HostConfig.Memory}}|{{if .Config.Healthcheck}}si{{end}}|{{.Config.Image}}|{{range .Mounts}}{{.Name}},{{end}}', ...ids]))
      .out.trim().split('\n').map((l) => { const [n, p, m, h, img, vols] = l.split('|'); return { n: n.slice(1), p, m: Number(m), h, img, vols: vols.split(',').filter(Boolean) }; });
    const publicados = info.filter((c) => Object.values(JSON.parse(c.p || '{}')).some((v) => v && v.some((b) => b.HostPort && b.HostIp !== '127.0.0.1')));
    ok(info.length >= 5 && info.every((c) => c.n.startsWith('mailhub-pruebas-')), `${info.length} contenedores, todos mailhub-pruebas-*`, info.map((c) => c.n).join(', '));
    ok(publicados.length === 0, 'ninguno publica puertos fuera de 127.0.0.1', publicados.map((c) => `${c.n} ${c.p}`).join('; '));
    ok(info.every((c) => c.m > 0 && c.h === 'si'), 'todos con limite de memoria y healthcheck', info.map((c) => `${c.n.replace('mailhub-pruebas-', '')}=${Math.round(c.m / 1048576)}MiB`).join(', '));
    ok(!info.some((c) => /ollama/i.test(c.img)), 'sin Ollama (la GPU es del stack real)');
    const vols = [...new Set(info.flatMap((c) => c.vols))].filter((v) => !/^[0-9a-f]{64}$/.test(v));
    ok(vols.length > 0 && vols.every((v) => v.startsWith('mailhub-pruebas-')), `volumenes con nombre propio: ${vols.join(', ')}`);
    const red = (await docker(['network', 'inspect', '-f', '{{.Internal}}', E.RED])).out.trim();
    ok(red === 'true', `${E.RED} es interna (sin salida a Internet)`);
  },

  async limiteAntivirus() {
    if (SOLO_TURNOS) return;
    log('\n## Tope del clamav-rest compartido igual que el del stack (#500)');
    const limites = ['docker-compose.yml', 'docker-compose.pruebas.yml', 'tests/lib/stack-prueba.js']
      .filter((f) => fs.existsSync(path.join(RAIZ, f)))
      .map((f) => [f, [...fs.readFileSync(path.join(RAIZ, f), 'utf8').matchAll(/APP_MAX_FILE_SIZE(?:: "|=)(\d+)/g)].map((m) => m[1])]);
    const valores = new Set(limites.flatMap(([, v]) => v));
    ok(valores.size === 1 && limites.every(([, v]) => v.length > 0), 'mismo APP_MAX_FILE_SIZE en el stack y en las pruebas',
      limites.map(([f, v]) => `${f}=${v.join(',') || 'ausente'}`).join(' '));
    const limite = Number([...valores][0]);
    const rest = E.contenedor('clamav-rest');
    const env = (await docker(['inspect', '-f', '{{range .Config.Env}}{{println .}}{{end}}', rest])).out;
    ok(env.includes(`APP_MAX_FILE_SIZE=${limite}\n`), `${rest} arrancado con APP_MAX_FILE_SIZE=${limite} (si no, aplicalo con "entorno-compartido.js recrear")`,
      (env.match(/APP_MAX_FILE_SIZE=\d+/) || ['sin APP_MAX_FILE_SIZE'])[0]);
    // Archivos fake de texto generados en memoria, desde un contenedor cliente aparte en la red de pruebas: dentro del
    // clamav-rest compartido (256 MiB) el cliente le quitaría la memoria. El máximo aceptado es el límite menos 1.
    const enviar = "const f=async(n)=>{const d=new FormData();d.append('FILES',new Blob([Buffer.alloc(n,97)]),'adjunto-fake.txt');"
      + "const r=await fetch('http://clamav-rest:8080/api/v1/scan',{method:'POST',body:d});return r.status;};"
      + "(async()=>{for(const n of process.argv.slice(1))console.log(n+'='+await f(Number(n)));})().catch((e)=>{console.log(e.message);process.exit(1);});";
    const imagen = (await docker(['inspect', '-f', '{{.Config.Image}}', rest])).out.trim();
    const r = await docker(['run', '--rm', '--network', E.RED, '--memory', '512m', '--cap-drop', 'ALL', '--label', 'mailhub.pruebas=prueba',
      '--label', `mailhub.pruebas.pid=${process.pid}`, '--label', `mailhub.pruebas.creado=${Date.now()}`,
      '--entrypoint', 'node', imagen, '-e', enviar, String(limite - 1), String(limite)], { tiempo: 300000 });
    ok(r.status === 0 && r.out.includes(`${limite - 1}=200`) && r.out.includes(`${limite}=413`),
      `${limite - 1} bytes -> 200 y ${limite} bytes -> 413`, (r.out || r.err).trim().replace(/\n/g, ', '));
  },

  async arranqueConcurrente() {
    if (SOLO_TURNOS) return;
    log('\n## Arranque idempotente y concurrente');
    const otros = await otrosUsuarios();
    if (otros.length) {
      log(`   (omitido: el entorno lo estan usando ${otros.join(', ')}; no se para postgres)`);
    } else {
      const parar = await docker(['stop', E.contenedor('postgres')]);
      ok(parar.status === 0, 'postgres del entorno parado (simula entorno caido)', parar.err);
      const codigo = `require(${JSON.stringify(ENTORNO_JS)}).asegurarEntorno({servicios:['postgres']}).then((r)=>console.log(JSON.stringify({levantado:r.levantado,ms:r.ms})),(e)=>{console.error(e.message);process.exit(1)})`;
      const t = Date.now();
      const rs = await Promise.all([nodo(codigo), nodo(codigo)]);
      const res = rs.map((r) => { try { return JSON.parse(r.out.trim().split('\n').pop()); } catch { return null; } });
      ok(rs.every((r) => r.status === 0) && res.every(Boolean), `los dos procesos terminan con el entorno sano en ${segundos(t)} s`, rs.map((r) => r.err).join(' '));
      ok(res.filter((x) => x?.levantado).length === 1, 'solo uno ejecuta docker compose up; el otro espera el candado y lo encuentra sano',
        JSON.stringify(res));
    }
    const nombres = ['postgres', 'freshclam', 'clamd', 'clamav-rest', 'tika'].map(E.contenedor);
    const huella = async () => (await docker(['inspect', '-f', '{{.Id}} {{.State.StartedAt}}', ...nombres])).out.trim();
    const antes = await huella();
    const t = Date.now();
    const r = await E.asegurarEntorno();
    const ms = Date.now() - t;
    ok(!r.levantado && ms < 5000, `con todo sano no llama a docker compose (${ms} ms)`);
    ok(antes === await huella(), 'ningun contenedor recreado ni reiniciado');
  },

  async basesConcurrentes() {
    if (SOLO_TURNOS) return;
    log('\n## Dos procesos crean bases a la vez');
    const codigo = `const E=require(${JSON.stringify(ENTORNO_JS)});const L=process.argv[1];(async()=>{const db=await E.crearBase('concurrente '+L);`
      + "await db.valor(\"INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'cuenta-\"+L+\"@example.test', 'personal')\");"
      + "const ve=await db.valor('SELECT string_agg(address, \\',\\' ORDER BY address) FROM mail.accounts','mail_reader');"
      + 'console.log(JSON.stringify({base:db.base,url:String(db),roles:db.roles,ve,mig:db.migraciones,ms:db.ms}))})().catch((e)=>{console.error(e.message);process.exit(1)})';
    const t = Date.now();
    const rs = await Promise.all(['a', 'b'].map((l) => nodo(codigo, [l])));
    const [A, B] = rs.map((r) => { try { return JSON.parse(r.out.trim().split('\n').pop()); } catch { return null; } });
    ok(rs.every((r) => r.status === 0) && A && B, `las dos crearBase terminan sin error en ${segundos(t)} s`, rs.map((r) => r.err.trim()).join(' | '));
    if (!A || !B) throw new Error('sin bases');
    const migraciones = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => /^\d{3}-.*\.sql$/.test(f));
    ok(A.base !== B.base && /^t_concurrente_a_[0-9a-f]{8}$/.test(A.base) && /^t_concurrente_b_[0-9a-f]{8}$/.test(B.base), `bases distintas: ${A.base} y ${B.base}`);
    ok(A.mig.length === migraciones.length && B.mig.length === migraciones.length, `init.sql y las ${migraciones.length} migraciones en cada una (${(A.ms / 1000).toFixed(1)} s y ${(B.ms / 1000).toFixed(1)} s)`);
    ok(new RegExp(`^postgresql://${A.base}_app:[^@]+@postgres:5432/${A.base}$`).test(A.url), `devuelve la cadena de conexion con el rol de la base (${A.url.replace(/:[^:@]+@/, ':***@')})`);
    ok(A.ve === 'cuenta-a@example.test' && B.ve === 'cuenta-b@example.test', 'cada una ve solo sus datos', `${A.ve} / ${B.ve}`);
    const pg = (base, q) => docker(['exec', E.contenedor('postgres'), 'psql', '-X', '-At', '-U', 'prueba', '-d', base, '-c', q]).then((r) => r.out.trim());
    ok(await pg('postgres', "SELECT count(*) FROM pg_roles WHERE rolname IN ('mail_app', 'mail_reader')") === '2', 'mail_app y mail_reader existen una sola vez (roles de grupo globales)');
    const roles = await pg('postgres', `SELECT string_agg(r.rolname || ':' || r.rolsuper || ':' || r.rolcanlogin || ':' || coalesce((SELECT string_agg(g.rolname, '+') `
      + `FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid), '-'), ' ' ORDER BY r.rolname) FROM pg_roles r WHERE r.rolname LIKE '${A.base}\\_%'`);
    ok(roles === `${A.base}_app:false:true:mail_app ${A.base}_n8n:false:true:- ${A.base}_reader:false:true:mail_reader`,
      'roles propios de la base: _app (miembro de mail_app), _reader (de mail_reader) y _n8n, ninguno superusuario', roles);
    const acl = await pg('postgres', `SELECT datname || ' ' || pg_get_userbyid(datdba) || ' ' || datacl::text FROM pg_database WHERE datname IN ('${A.base}', '${B.base}') ORDER BY 1`);
    ok(acl.split('\n').length === 2 && acl.split('\n').every((l) => {
      const base = l.split(' ')[0];
      return l.split(' ')[1] === `${base}_n8n` && l.includes(`${base}_app=Tc/`) && l.includes(`${base}_reader=Tc/`) && !/[{,]=/.test(l)
        && !/[{,]mail_(app|reader)=/.test(l) && (l.match(/=/g) || []).length === 3;
    }), 'GRANT por base: dueño <base>_n8n y CONNECT/TEMP solo para <base>_app y <base>_reader (ni PUBLIC ni mail_app ni mail_reader)', acl);
    const priv = "SELECT has_table_privilege('mail_app', 'mail.emails', 'INSERT') || ' ' || has_table_privilege('mail_reader', 'mail.emails', 'INSERT') || ' ' || has_table_privilege('mail_reader', 'mail.emails', 'SELECT')";
    ok(await pg(A.base, priv) === 'true false true' && await pg(B.base, priv) === 'true false true', 'en cada base: mail_app escribe y mail_reader solo lee (permisos de init.sql)');

    // Aislamiento con credenciales reales por TCP, desde otro contenedor de mailhub-pruebas-net (como un n8n de prueba).
    const caso = (n, rol, clave, base) => `printf '%s|' '${n}'; PGPASSWORD='${clave}' PGCONNECT_TIMEOUT=10 psql -X -h postgres -U ${rol} -d ${base} -Atc `
      + "'SELECT current_user || chr(47) || (SELECT string_agg(address, chr(44)) FROM mail.accounts)' 2>&1 | head -1";
    const casos = [
      caso('A_app en A', A.roles.mail_app.usuario, A.roles.mail_app.clave, A.base),
      caso('B_app en A', B.roles.mail_app.usuario, B.roles.mail_app.clave, A.base),
      caso('B_reader en A', B.roles.mail_reader.usuario, B.roles.mail_reader.clave, A.base),
      caso('B_n8n en A', B.roles.n8n.usuario, B.roles.n8n.clave, A.base),
      caso('A_app con clave de B', A.roles.mail_app.usuario, B.roles.mail_app.clave, A.base),
      caso('mail_app en A', 'mail_app', 'prueba-no-secreta-app', A.base),
      caso('mail_reader en A', 'mail_reader', 'prueba-no-secreta-reader', A.base),
    ];
    const ataque = await docker(['run', '--rm', '--network', E.RED, '--entrypoint', 'sh', E.imagenPostgres(), '-c', casos.join('; ')], { tiempo: 120000 });
    const res = Object.fromEntries(ataque.out.split('\n').filter((l) => l.includes('|')).map((l) => [l.slice(0, l.indexOf('|')), l.slice(l.indexOf('|') + 1).trim()]));
    log(`      ${Object.entries(res).map(([k, v]) => `${k}: ${v.replace(/^psql: error: connection to server at \S+ \([\d.]+\), port 5432 failed: /, '')}`).join('\n      ')}`);
    ok(res['A_app en A'] === `${A.base}_app/cuenta-a@example.test`, 'control: el rol de A entra en A por TCP y lee sus datos', res['A_app en A']);
    ok(['B_app en A', 'B_reader en A', 'B_n8n en A'].every((k) => /permission denied for database/.test(res[k] || '')),
      'con las credenciales de B (app, reader y n8n) no se entra en la base de A: permission denied for database');
    ok(/password authentication failed/.test(res['A_app con clave de B'] || ''), 'las contraseñas se comprueban por TCP (la de B no sirve para el rol de A)');
    ok(['mail_app en A', 'mail_reader en A'].every((k) => res[k] && !res[k].startsWith('mail_')), 'mail_app y mail_reader (globales) no entran en la base de A');

    await E.borrarBase(A.base);
    const quedan = await pg('postgres', `SELECT string_agg(datname, ',') FROM pg_database WHERE datname IN ('${A.base}', '${B.base}')`);
    ok(quedan === B.base && await pg(B.base, 'SELECT address FROM mail.accounts') === 'cuenta-b@example.test', 'borrarBase(A) borra solo A; B sigue con sus datos', quedan);
    ok(await pg('postgres', "SELECT count(*) FROM pg_roles WHERE rolname IN ('mail_app', 'mail_reader')") === '2', 'los roles de grupo siguen tras borrar una base');
    ok(await pg('postgres', `SELECT count(*) FROM pg_roles WHERE rolname LIKE '${A.base}\\_%'`) === '0'
      && await pg('postgres', `SELECT count(*) FROM pg_roles WHERE rolname LIKE '${B.base}\\_%'`) === '3', 'borrarBase(A) borra los 3 roles de A y ninguno de B');
    let negado = null;
    try { await E.borrarBase('postgres'); } catch (e) { negado = e.message; }
    ok(/negado/.test(negado || ''), 'borrarBase se niega con una base que no es t_<id>', negado);
    pasos.baseB = B.base;
  },

  async recuperacion() {
    if (SOLO_TURNOS) return;
    log('\n## Recuperacion: postgres matado y tika borrado');
    const otros = await otrosUsuarios();
    if (otros.length) {
      log(`   (omitido: el entorno lo estan usando ${otros.join(', ')})`);
      if (pasos.baseB) await E.borrarBase(pasos.baseB);
      return;
    }
    let r = await docker(['kill', E.contenedor('postgres')]);
    ok(r.status === 0, 'docker kill mailhub-pruebas-postgres-1', r.err);
    let t = Date.now();
    let s = await E.asegurarEntorno({ servicios: ['postgres'] });
    ok(s.levantado && s.estado.every((c) => c.sano), `postgres vuelve a estar sano en ${segundos(t)} s`);
    const fila = (await docker(['exec', E.contenedor('postgres'), 'psql', '-X', '-At', '-U', 'prueba', '-d', pasos.baseB, '-c', 'SELECT address FROM mail.accounts'])).out.trim();
    ok(fila === 'cuenta-b@example.test', 'la base existente sigue ahi con sus datos (volumen conservado)', fila);
    r = await docker(['rm', '-f', E.contenedor('tika')]);
    ok(r.status === 0, 'docker rm -f mailhub-pruebas-tika-1', r.err);
    t = Date.now();
    s = await E.asegurarEntorno({ servicios: ['tika'] });
    ok(s.levantado && s.estado.every((c) => c.sano), `tika recreado y sano en ${segundos(t)} s`);
    await E.borrarBase(pasos.baseB);
  },

  async n8nPorPrueba() {
    if (SOLO_TURNOS) return;
    log('\n## n8n por prueba con el ClamAV y el Tika compartidos');
    const t = Date.now();
    const db = await E.crearBase('n8n 09');
    const n8n = await E.arrancarN8n({ base: db, workflows: ['09-antivirus-adjuntos.json'], publicar: ['mhAntivirusAdj09'],
      servicios: ['postgres', 'clamav'], agente: 'probar-entorno-compartido', log: (x) => log(`   ${x}`) });
    let volumenes = [];
    try {
      ok(true, `base y n8n listos en ${segundos(t)} s (${n8n.contenedor}, ${n8n.turno})`);
      const i = (await docker(['inspect', '-f', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}|{{json .HostConfig.PortBindings}}|{{range .Mounts}}{{.Type}}={{.Name}}{{.Source}}>{{.Destination}};{{end}}', n8n.contenedor])).out.trim();
      const [redes, puertos, montajes] = i.split('|');
      ok(redes.trim() === E.RED, `unido solo a ${E.RED}`, redes);
      ok(puertos === '{}' || puertos === 'null', 'sin puertos publicados', puertos);
      ok(/bind=.*workflows>\/import\/workflows/.test(montajes), 'monta workflows/ de la rama actual en /import/workflows', montajes);
      volumenes = montajes.split(';').filter((m) => m.startsWith('volume=')).map((m) => m.slice(7).split('>')[0].replace(/\/var\/lib\/docker.*$/, ''));
      const local = crypto.createHash('sha256').update(fs.readFileSync(path.join(RAIZ, 'workflows', '09-antivirus-adjuntos.json'))).digest('hex');
      const dentro = (await n8n.exec(['sha256sum', '/import/workflows/09-antivirus-adjuntos.json'])).out.split(' ')[0];
      ok(dentro === local, 'el 09 montado es el de esta rama (mismo sha256)');
      ok(await db.valor('SELECT string_agg(id, \',\' ORDER BY id) FROM credentials_entity') === 'mailhubPgApp0001,mailhubPgRead001',
        'credenciales fijas mailhubPgApp0001 y mailhubPgRead001 importadas en su base');
      const tika = await n8n.exec(['node', '-e', "fetch('http://tika:9998/version').then((r)=>r.text()).then((t)=>console.log(t.trim()),(e)=>{console.log(e.message);process.exit(1)})"]);
      ok(tika.status === 0 && /Apache Tika/.test(tika.out), `llega al tika compartido: ${tika.out.trim()}`);

      const contenido = 'Factura fake FE-396 de Proveedor Inventado (example.test). Total 1.000,00 COP.\n';
      const f = await n8n.exec(['sh', '-c', `mkdir -p /home/node/.n8n-files/prueba-396 && printf '%s' '${contenido.trim()}' > /home/node/.n8n-files/prueba-396/factura.txt && sha256sum /home/node/.n8n-files/prueba-396/factura.txt && stat -c %s /home/node/.n8n-files/prueba-396/factura.txt`]);
      const [sha, , bytes] = f.out.trim().split(/\s+/);
      await db.valor("INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'prueba.396@example.test', 'personal');");
      const email = await db.valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
        VALUES ('gmail', 'prueba.396@example.test', 'prueba-396-1', 'proveedor@example.test', 'Factura fake 396', 'Correo fake (example.test).', true, now()) RETURNING id;`);
      await db.valor(`SELECT mail.register_attachments($j$${JSON.stringify({ email_id: Number(email), attachments: [{ part_index: 0, filename: 'factura.txt',
        declared_mime: 'text/plain', size_bytes: Number(bytes), sha256: sha, storage_path: 'prueba-396/factura.txt' }] })}$j$::jsonb);`, 'mail_app');
      const r = await n8n.ejecutarWorkflow('mhAntivirusAdj09');
      const [a] = await db.filas(`SELECT status, av_engine FROM mail.attachments WHERE email_id = ${email}`);
      ok(!r.error && a?.status === 'clean' && /^ClamAV \d/.test(a.av_engine || ''), `09 escanea con el ClamAV compartido en ${(r.ms / 1000).toFixed(1)} s: ${a?.status} (${a?.av_engine})`, r.error || '');
      const env = (await docker(['inspect', '-f', '{{range .Config.Env}}{{println .}}{{end}}', n8n.contenedor])).out;
      const conexiones = await db.valor(`SELECT string_agg(DISTINCT a.usename || ':' || r.rolsuper, ',' ORDER BY a.usename || ':' || r.rolsuper) FROM pg_stat_activity a
        JOIN pg_roles r ON r.rolname = a.usename WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()`);
      ok(env.includes(`DB_POSTGRESDB_USER=${db.roles.n8n.usuario}\n`) && conexiones.split(',').every((c) => c.endsWith(':false'))
        && conexiones.includes(`${db.roles.n8n.usuario}:false`),
      `n8n usa ${db.roles.n8n.usuario} (dueño de su base, sin superusuario); ninguna conexion de la prueba es de superusuario`, conexiones);
      const creds = await n8n.exec(['n8n', 'export:credentials', '--all', '--decrypted', '--output=/tmp/c.json']);
      const usuarios = (await n8n.exec(['node', '-e', "const c=require('/tmp/c.json');console.log(c.map((x)=>x.id+'='+x.data.user).sort().join(','));require('fs').rmSync('/tmp/c.json')"])).out.trim();
      ok(creds.status === 0 && usuarios === `mailhubPgApp0001=${db.roles.mail_app.usuario},mailhubPgRead001=${db.roles.mail_reader.usuario}`,
        'las credenciales fijas usan los roles de la base (_app y _reader)', usuarios || creds.err);
      const c = T.leer(path.join(process.env.MAILHUB_TURNOS_DIR || T.DIR_POR_DEFECTO, n8n.turno));
      ok(c && T.pidVivo(c.pid), `ocupa un turno real de la maquina: ${n8n.turno} (${c?.agente}, pid ${c?.pid})`);
    } finally {
      const p = await n8n.parar();
      const queda = (await docker(['ps', '-aq', '--filter', `name=^${n8n.contenedor}$`])).out.trim();
      const volsQuedan = [];
      for (const v of volumenes) if (v && (await docker(['volume', 'inspect', v])).status === 0) volsQuedan.push(v);
      ok(p && !queda && volsQuedan.length === 0, `parar(): docker rm -f -v sin dejar contenedor ni sus ${volumenes.length} volumenes anonimos`, [queda, ...volsQuedan].join(' '));
      await E.borrarBase(db);
    }
  },

  async stackRealIntacto() {
    if (SOLO_TURNOS || !huellaInicial) return;
    log('\n## Stack real intacto');
    const fin = await huellaStackReal();
    const igual = JSON.stringify(fin) === JSON.stringify(huellaInicial);
    ok(igual, `contenedores (mismo id, estado y arranque), volumenes y redes de mailhub sin cambios (${fin.cont.length}/${fin.vols.length}/${fin.redes.length})`,
      igual ? fin.cont.map((c) => c.split(' ').slice(0, 1).concat(c.split(' ')[2]).join(' ')).join(', ') : JSON.stringify({ antes: huellaInicial, despues: fin }));
  },
};

async function main() {
  const t = Date.now();
  try {
    for (const [nombre, paso] of Object.entries(pasos)) {
      if (typeof paso !== 'function') continue;
      try { await paso(); } catch (e) { ok(false, `paso ${nombre}`, e.stack || e); }
    }
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${segundos(t)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos === 0 ? 0 : 1);
}

main();
