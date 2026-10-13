#!/usr/bin/env node
// Medición del entorno compartido (#396) con una prueba representativa: tests/tika/probar-10.js (09 + 10 con ClamAV y
// Tika reales). Modo efímero: ejecuta probar-10.js tal cual (levanta su stack completo y lo borra). Modo compartido:
// la misma secuencia de ejecuciones de 09 y 10 sobre los mismos adjuntos fake, con una base t_<id> y un n8n propios y
// el ClamAV y el Tika compartidos; "Tika parado" se simula con una copia de 10 que apunta a un host inexistente (el Tika
// compartido no se para). Cada modo toma un turno. EICAR solo se genera dentro del contenedor de n8n. La base se clona de
// la plantilla de n8n (#465); con PRUEBAS_PLANTILLA_N8N=0 se crea vacia y su n8n migra, para medir el antes. Su n8n
// importa y publica en bloque (#556); con PRUEBAS_N8N_IMPORTAR_UNO_A_UNO=1, una invocacion de la CLI por paso.
// Uso: .\scripts\turno-prueba.ps1 -- node tests/lib/medir-entorno-compartido.js [--modo efimero|compartido|ambos]
//        [--semilla <volumen de firmas>] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('./entorno-compartido');
const T = require('./turnos');

const RAIZ = path.resolve(__dirname, '..', '..');
const FIXTURES = path.join(RAIZ, 'tests', 'fixtures', 'generados', 'adjuntos');
const argumento = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const MODO = argumento('--modo') || 'ambos';
const SEMILLA = argumento('--semilla') || 'mailhub-prueba-firmas';
const SALIDA = argumento('--salida');
const ID09 = 'mhAntivirusAdj09';
const ID10 = 'mhExtraerConte10';
const CUENTA = 'prueba.medir@example.test';

const lineas = [];
let fallos = 0;
const log = (t = '') => { const l = String(t).split(RAIZ).join('<repo>'); lineas.push(l); console.log(l); };
const ok = (c, texto, detalle) => { if (!c) fallos++; log(`${c ? 'ok   ' : 'FALLO'} ${texto}${detalle ? `: ${detalle}` : ''}`); };
const s = (ms) => (ms / 1000).toFixed(1);

function ejecutar(cmd, args, { tiempo = 0 } = {}) {
  return new Promise((resolver) => {
    execFile(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: tiempo, windowsHide: true },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
  });
}
const docker = (args, o) => ejecutar('docker', args, o);

const MIB = { B: 1 / 1048576, KiB: 1 / 1024, KB: 1 / 1024, MiB: 1, MB: 1, GiB: 1024, GB: 1024 };
const aMiB = (t) => { const m = /^([\d.]+)\s*([KMG]i?B|B)/.exec(t || ''); return m ? Number(m[1]) * MIB[m[2]] : 0; };

// Pico de memoria de los contenedores que crea esta prueba: los que cumplen el patron y no existian al empezar.
async function muestrear(patron) {
  const previos = new Set((await docker(['ps', '-a', '--format', '{{.Names}}'])).out.split('\n').filter(Boolean));
  const m = { picoMiB: 0, nombres: new Set(), seguir: true };
  m.bucle = (async () => {
    while (m.seguir) {
      const r = await docker(['stats', '--no-stream', '--format', '{{.Name}}\t{{.MemUsage}}']);
      const propios = r.out.split('\n').map((l) => l.split('\t')).filter(([n]) => n && patron.test(n) && !previos.has(n));
      propios.forEach(([n]) => m.nombres.add(n));
      m.picoMiB = Math.max(m.picoMiB, propios.reduce((a, [, u]) => a + aMiB(u), 0));
      await new Promise((r2) => setTimeout(r2, 2000));
    }
  })();
  return async () => { m.seguir = false; await m.bucle; return { picoMiB: Math.round(m.picoMiB), contenedores: m.nombres.size }; };
}

async function conTurno(agente, fn) {
  const turno = await T.tomarTurno({ agente, comando: `medir-entorno-compartido ${agente}`, alEsperar: () => log('   esperando turno...') });
  try { return await fn(turno); } finally { turno.liberar(); }
}

async function efimero() {
  log('\n## Modo efimero: node tests/tika/probar-10.js (stack completo propio)');
  const salida = path.join(os.tmpdir(), `mailhub-medir-10-${crypto.randomBytes(3).toString('hex')}.txt`);
  return conTurno('medir-efimero', async () => {
    const parar = await muestrear(/^mailhub-prueba-10-/);
    const t = Date.now();
    const r = await ejecutar(process.execPath, [path.join(RAIZ, 'tests', 'tika', 'probar-10.js'), '--semilla', SEMILLA, '--salida', salida], { tiempo: 3600000 });
    const total = Date.now() - t;
    const mem = await parar();
    const texto = fs.existsSync(salida) ? fs.readFileSync(salida, 'utf8') : r.out;
    fs.rmSync(salida, { force: true });
    if (SALIDA) fs.writeFileSync(SALIDA.replace(/(\.txt)?$/, '-probar-10.txt'), texto.split(RAIZ).join('<repo>'), 'utf8');
    const arranque = Number((/stack efimero healthy en ([\d.]+) s/.exec(texto) || [])[1]) * 1000;
    const resultado = (/Resultado: (.*)/.exec(texto) || [])[1];
    ok(r.status === 0, `probar-10 efimera: ${resultado}`, r.status ? texto.split('\n').filter((l) => /^FALLO/.test(l)).join(' | ').slice(0, 800) : '');
    log(`   total ${s(total)} s; arranque del stack propio (postgres, n8n, freshclam, clamd, clamav-rest, tika) ${s(arranque)} s`);
    log(`   contenedores propios de la prueba: ${mem.contenedores}; pico de memoria de esos contenedores: ${mem.picoMiB} MiB`);
    return { total, arranque, ok: r.status === 0, ...mem };
  });
}

async function compartido() {
  log('\n## Modo compartido: base t_<id> y n8n propios; ClamAV y Tika compartidos');
  const marcas = {};
  const t0 = Date.now();
  const r0 = await E.asegurarEntorno({ servicios: ['postgres', 'clamav', 'tika'], semilla: SEMILLA, log: (x) => log(`   ${x}`) });
  marcas.entorno = Date.now() - t0;
  log(`   entorno compartido: ${r0.levantado ? 'levantado' : 'ya estaba sano'} en ${s(marcas.entorno)} s`);
  if (!fs.existsSync(path.join(FIXTURES, 'ADJ-PDF-01'))) spawnSync(process.execPath, [path.join(RAIZ, 'scripts', 'fake-mail', 'generar.js')], { cwd: RAIZ });
  const fixture = (rel) => {
    const b = fs.readFileSync(path.join(FIXTURES, rel));
    return { filename: path.basename(rel), bytes: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex'), storage_path: `prueba-10/${rel}` };
  };
  const F = {
    pdf: fixture('ADJ-PDF-01/factura-FE-2026-0101.pdf'), escaneado: fixture('ADJ-PDF-ESCANEADO-01/factura-FE-2026-0102-escaneada.pdf'),
    docx: fixture('ADJ-DOCX-01/cotizacion-COT-2026-031.docx'), xlsx: fixture('ADJ-XLSX-01/montos-octubre.xlsx'),
    ics: fixture('ADJ-ICS-01/cita-mantenimiento.ics'), zip: fixture('ADJ-ZIP-01/soportes.zip'), txt: fixture('ADJ-21-ADJUNTOS-01/nota-01.txt'),
    jpg: fixture('ADJ-RECIBO-01/recibo-0815.jpg'), png: fixture('ADJ-CID-NOMBRE-01/firma.png'),
    orden: fixture('ADJ-CID-NOMBRE-01/orden-compra-OC-2026-077.pdf'), dup: fixture('ADJ-DUP-01/factura-FE-2026-0101.pdf'),
  };
  return conTurno('medir-compartido', async () => {
    const parar = await muestrear(/^mailhub-pruebas-n8n-/);
    let t = Date.now();
    const db = await E.crearBase('medir 10');
    marcas.base = Date.now() - t;
    t = Date.now();
    const n8n = await E.arrancarN8n({ base: db, workflows: ['09-antivirus-adjuntos.json', '10-extraer-contenido.json'], publicar: [ID09, ID10],
      servicios: ['postgres', 'clamav', 'tika'], agente: 'medir-compartido' });
    marcas.n8n = Date.now() - t;
    marcas.n8nResponde = n8n.msListo;
    marcas.plantilla = db.plantilla;
    marcas.importacion = n8n.importacion;
    let wf = 0;
    const run = async (id) => { const r = await n8n.ejecutarWorkflow(id); wf += r.ms; if (r.error) ok(false, `${id}`, r.error); return r; };
    const A = {};
    let sec = 0;
    const registrar = async (clave, a) => {
      sec++;
      const email = await db.valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
        VALUES ('gmail', '${CUENTA}', 'medir-${sec}-${clave}', 'proveedor@example.test', 'Medir ${clave}', 'Correo fake (example.test).', true, now()) RETURNING id;`);
      await db.valor(`SELECT mail.register_attachments($j$${JSON.stringify({ email_id: Number(email), attachments: [{ part_index: 0, filename: a.filename,
        declared_mime: 'application/octet-stream', size_bytes: a.bytes, sha256: a.sha256, storage_path: a.storage_path }] })}$j$::jsonb);`, 'mail_app');
      A[clave] = Number(await db.valor(`SELECT id FROM mail.attachments WHERE email_id = ${email}`));
    };
    const estado = async (clave) => (await db.filas(`SELECT status, status_reason, extraction_method FROM mail.attachments WHERE id = ${A[clave]}`))[0];
    const copia10 = (cambiar) => {
      const w = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '10-extraer-contenido.json'), 'utf8'));
      cambiar((nombre) => w.nodes.find((n) => n.name === nombre));
      return n8n.importarWorkflow(w);
    };
    const config = (cambio) => (n) => { const c = n('Config'); c.parameters.jsCode = cambio(c.parameters.jsCode); };
    try {
      t = Date.now();
      await db.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
      await n8n.exec(['mkdir', '-p', '/home/node/.n8n-files/prueba-10', '/tmp/t/tests/av', '/tmp/t/scripts/fake-mail']);
      await n8n.copiar(`${FIXTURES}${path.sep}.`, '/home/node/.n8n-files/prueba-10/');
      await docker(['exec', '-u', 'root', n8n.contenedor, 'chown', '-R', 'node:node', '/home/node/.n8n-files/prueba-10']);
      for (const rel of ['tests/av/macros.js', 'tests/av/archivos-09.js', 'scripts/fake-mail/binarios.js', 'scripts/fake-mail/eicar.js']) {
        await n8n.copiar(path.join(RAIZ, rel), `/tmp/t/${rel}`);
      }
      const g = await docker(['exec', '-u', 'node', n8n.contenedor, 'node', '/tmp/t/tests/av/archivos-09.js', '/home/node/.n8n-files/prueba-10-av', 'prueba-10-av']);
      const M = g.status === 0 ? JSON.parse(g.out) : {};
      marcas.datos = Date.now() - t;

      t = Date.now();
      for (const k of ['pdf', 'escaneado', 'docx', 'xlsx', 'ics', 'zip', 'txt', 'jpg', 'png']) await registrar(k, F[k]);
      await registrar('eicar', { ...M['eicar.com'], filename: 'eicar.com' });
      await registrar('vacio', { ...M['vacio.txt'], filename: 'vacio.txt' });
      await run(ID09);
      await registrar('orden', F.orden);
      await run(ID10);
      const e = {};
      for (const k of ['pdf', 'docx', 'xlsx', 'ics', 'escaneado', 'eicar', 'zip']) e[k] = await estado(k);
      ok(['pdf', 'docx', 'xlsx', 'ics'].every((k) => e[k].status === 'extracted') && e.escaneado.status_reason === 'pending_ocr'
        && e.eicar.status === 'infected' && e.zip.status === 'skipped', 'ejecucion 1: mismos veredictos que probar-10 (extracted, pending_ocr, infected, skipped)',
      Object.entries(e).map(([k, v]) => `${k}=${v.status}/${v.status_reason || '-'}`).join(' '));
      await run(ID10);
      await registrar('dup', F.dup);
      await registrar('dupIcs', F.ics);
      await run(ID09);
      await copia10((n) => { n('Extraer con Tika').parameters.url = 'http://tika-no-existe:9998/rmeta/html'; });
      await run(ID10);
      ok((await estado('dup')).status_reason === 'dedupe_sha256', 'duplicado reutiliza el texto sin Tika (dedupe_sha256)');
      await copia10(config((js) => js.replace('max_caracteres: 200000', 'max_caracteres: 300')));
      await run(ID10);
      ok((await estado('orden')).status_reason === 'truncado', 'orden de compra truncada a 300 caracteres');
      await registrar('caido', F.docx);
      await run(ID09);
      await copia10(config((js) => js.replace(/http:\/\/tika:9998/g, 'http://tika-no-existe:9998')));
      await run(ID10);
      await run(ID10);
      ok((await estado('caido')).status === 'clean', 'con Tika inaccesible el DOCX sigue clean (simulado sin parar el Tika compartido)');
      await n8n.importarWorkflow('10-extraer-contenido.json');
      await run(ID10);
      ok((await estado('caido')).status === 'extracted', 'con Tika de vuelta se extrae');
      marcas.carga = Date.now() - t;
    } finally {
      t = Date.now();
      await n8n.parar();
      await E.borrarBase(db);
      marcas.limpieza = Date.now() - t;
    }
    marcas.total = Date.now() - t0;
    marcas.wf = wf;
    Object.assign(marcas, await parar());
    log(`   total ${s(marcas.total)} s = entorno ${s(marcas.entorno)} + base ${s(marcas.base)} + n8n ${s(marcas.n8n)} + datos ${s(marcas.datos)}`
      + ` + ejecuciones ${s(marcas.carga)} (12 llamadas a 09/10: ${s(wf)}) + limpieza ${s(marcas.limpieza)}`);
    log(`   n8n respondio en ${s(marcas.n8nResponde)} s sobre una base ${marcas.plantilla ? `clonada de ${marcas.plantilla}` : 'sin plantilla (migra la base vacia)'};`
      + ` importar credenciales y workflows y publicarlos: ${s(marcas.importacion.ms)} s (${marcas.importacion.modo},`
      + ` ${marcas.importacion.execs} docker exec, ${marcas.importacion.cli} arranques de la CLI de n8n)`);
    log(`   contenedores propios de la prueba: ${marcas.contenedores} (n8n); pico de memoria de ese n8n: ${marcas.picoMiB} MiB`);
    return marcas;
  });
}

async function memoria() {
  const r = await docker(['stats', '--no-stream', '--format', '{{.Name}} {{.MemUsage}}']);
  return r.out.split('\n').filter((l) => /^mailhub-pruebas-/.test(l)).map((l) => l.replace(/ \/ .*/, '')).join(', ');
}

async function main() {
  log('# Medicion del entorno compartido (#396) con probar-10');
  log(`   ${new Date().toISOString()}; maquina: ${os.cpus().length} CPU, ${Math.round(os.totalmem() / 1073741824)} GiB; contenedores en marcha: `
    + `${(await docker(['ps', '-q'])).out.split('\n').filter(Boolean).length}`);
  const res = {};
  if (MODO === 'efimero' || MODO === 'ambos') res.efimero = await efimero();
  if (MODO === 'compartido' || MODO === 'ambos') res.compartido = await compartido();
  const mem = await memoria();
  if (mem) log(`\n   memoria del entorno compartido (una vez para todas las pruebas): ${mem}`);
  if (res.efimero && res.compartido) {
    const ahorro = res.efimero.total - res.compartido.total;
    log(`\n## Resumen: efimera ${s(res.efimero.total)} s frente a compartida ${s(res.compartido.total)} s `
      + `(${s(ahorro)} s menos, ${Math.round((100 * ahorro) / res.efimero.total)} %); memoria propia ${res.efimero.picoMiB} MiB frente a ${res.compartido.picoMiB} MiB`);
  }
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e.stack || e); process.exit(1); });
