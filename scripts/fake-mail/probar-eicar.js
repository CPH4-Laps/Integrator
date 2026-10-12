#!/usr/bin/env node
// Prueba de scripts/fake-mail/eicar.ps1 y scripts/guardia-eicar.js (#18, #19, #20) con un contenedor efímero de la
// imagen de n8n (sin red) y un volumen de prueba propio montado donde el stack monta mail_files. No toca el stack
// ni sus volúmenes. Comprueba también que en Windows no se escribe nada y que Defender no registra detecciones.
// Uso (Windows, Docker Desktop): node scripts/fake-mail/probar-eicar.js
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SHA256_EICAR } = require('./eicar');

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = 'docker.n8n.io/n8nio/n8n:2.42.6';
const SUFIJO = crypto.randomBytes(4).toString('hex');
const NOMBRE = `mailhub-prueba-eicar-${SUFIJO}`;
const VOLUMEN = `mailhub-prueba-eicar-${SUFIJO}`;
const ARCHIVOS = '/home/node/.n8n-files';
const FIXTURES = `${ARCHIVOS}/fixtures`;
const GUARDIA = '/tmp/mailhub-prueba-guardia';
const DATOS = '/tmp/mailhub-prueba-guardia-datos';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-eicar-'));
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const nota = (texto) => console.log(`      ${texto}`);

const docker = (args) => spawnSync('docker', args, { encoding: 'utf8' });
const salida = (r) => `${r.stdout || ''}${r.stderr || ''}`.trim();
const enContenedor = (args, usuario) => docker(['exec', ...(usuario ? ['-u', usuario] : []), NOMBRE, ...args]);

function ps(...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', 'fake-mail', 'eicar.ps1'), '-Container', NOMBRE, ...args], { encoding: 'utf8' });
  return { status: r.status, out: salida(r) };
}

function defender() {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    '$s = Get-MpComputerStatus; $d = @(Get-MpThreatDetection); '
    + '[pscustomobject]@{ activo = [bool]$s.AntivirusEnabled; tiempoReal = [bool]$s.RealTimeProtectionEnabled; '
    + "detecciones = $d.Count; eicar = @($d | Where-Object { $_.Resources -match 'eicar|mailhub' }).Count } | ConvertTo-Json -Compress"],
  { encoding: 'utf8' });
  try { return JSON.parse(r.stdout); } catch { return null; }
}

// Lee los archivos generados dentro del contenedor (sin sacarlos) y devuelve tamaños, sha256 y la entrada del ZIP.
const INSPECCIONAR = [
  "const fs = require('fs'), c = require('crypto'), d = process.argv[1];",
  "const h = (b) => c.createHash('sha256').update(b).digest('hex');",
  "const com = fs.readFileSync(d + '/eicar.com'), z = fs.readFileSync(d + '/eicar.zip');",
  'const n = z.readUInt16LE(26), e = z.readUInt16LE(28), t = z.readUInt32LE(18);',
  'const entrada = z.subarray(30 + n + e, 30 + n + e + t);',
  'console.log(JSON.stringify({ com: com.length, comSha: h(com), zip: z.length, zipSha: h(z),',
  "  firmaZip: z.readUInt32LE(0).toString(16), nombre: z.toString('latin1', 30, 30 + n), metodo: z.readUInt16LE(8),",
  "  entradaSha: h(entrada), uid: fs.statSync(d + '/eicar.com').uid, archivos: fs.readdirSync(d).sort(),",
  "  tmp: fs.readdirSync('/tmp').filter((x) => x.startsWith('mailhub-eicar-')) }));",
].join('\n');

function inspeccionar() {
  const r = enContenedor(['node', '-e', INSPECCIONAR, FIXTURES]);
  if (r.status !== 0) throw new Error(`no se pudieron leer los archivos en el contenedor: ${salida(r)}`);
  return JSON.parse(r.stdout);
}

// Solo nombres: no se lee el contenido de ningún archivo.
function nombresEicar(directorio, salida = []) {
  for (const e of fs.readdirSync(directorio, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const ruta = path.join(directorio, e.name);
    if (e.isDirectory()) nombresEicar(ruta, salida);
    else if (/^eicar\.(com|zip)$/i.test(e.name)) salida.push(ruta);
  }
  return salida;
}

const restosEnWindows = () => [
  ...fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith('mailhub-eicar-')).map((x) => path.join(os.tmpdir(), x)),
  ...nombresEicar(RAIZ),
];

function arrancar() {
  let r = docker(['volume', 'create', VOLUMEN]);
  if (r.status !== 0) throw new Error(`docker volume create falló: ${salida(r)}`);
  r = docker(['run', '-d', '--name', NOMBRE, '--network', 'none', '-v', `${VOLUMEN}:${ARCHIVOS}`,
    '--entrypoint', 'sleep', IMAGEN, '900']);
  if (r.status !== 0) throw new Error(`docker run falló: ${salida(r)}`);
  // Igual que bootstrap.ps1 con mail_files: un volumen nuevo es de root.
  r = enContenedor(['chown', 'node:node', ARCHIVOS], 'root');
  if (r.status !== 0) throw new Error(`chown falló: ${salida(r)}`);
}

function limpiar() {
  docker(['rm', '-f', NOMBRE]);
  docker(['volume', 'rm', VOLUMEN]);
  fs.rmSync(TMP, { recursive: true, force: true });
}

function main() {
  const antes = defender();
  console.log(`Contenedor efímero ${IMAGEN} (${NOMBRE}, --network none) con el volumen de prueba ${VOLUMEN} en ${ARCHIVOS}`);
  nota(antes ? `Defender antes: antivirus ${antes.activo ? 'activo' : 'INACTIVO'}, tiempo real ${antes.tiempoReal ? 'activo' : 'INACTIVO'}, `
    + `${antes.detecciones} detecciones en el historial` : 'Defender: Get-MpComputerStatus no disponible');

  console.log('\n## Guardia sobre el repo (criterio 1)');
  let r = spawnSync('node', [path.join(RAIZ, 'scripts', 'validate-workflows.js')], { encoding: 'utf8' });
  const linea = (r.stdout.match(/^ok +sin la firma EICAR.*$/m) || [''])[0];
  ok(r.status === 0 && linea, `validate-workflows.js pasa y revisa la firma EICAR: "${linea.trim()}"`, salida(r));
  r = spawnSync('node', [path.join(RAIZ, 'scripts', 'guardia-eicar.js')], { encoding: 'utf8' });
  ok(r.status === 0, `guardia-eicar.js sobre el repo: ${r.stdout.trim()}`, salida(r));

  console.log('\n## Fuera de un contenedor');
  const fuera = path.join(TMP, 'fuera');
  r = spawnSync('node', [path.join(__dirname, 'eicar.js'), fuera], { encoding: 'utf8' });
  ok(r.status === 1 && /solo se ejecuta dentro de un contenedor/.test(r.stderr) && !fs.existsSync(fuera),
    'eicar.js se niega a ejecutarse en Windows y no crea nada', salida(r));

  arrancar();
  try {
    console.log('\n## Generación en el volumen (criterio 2)');
    for (const destino of ['/tmp/fuera', `${ARCHIVOS}/../fuera`, '/home/node/.n8n/fixtures']) {
      r = ps('-Destino', destino);
      ok(r.status !== 0 && /Destino no admitido/.test(r.out), `eicar.ps1 rechaza el destino ${destino}`, r.out);
    }
    r = ps();
    r.out.split('\n').forEach((l) => nota(`> ${l.trim()}`));
    ok(r.status === 0, 'eicar.ps1 genera los archivos', r.out);
    const uno = inspeccionar();
    const uidNode = Number(enContenedor(['id', '-u', 'node']).stdout.trim());
    ok(uno.archivos.join(',') === 'eicar.com,eicar.zip', `en ${FIXTURES} hay ${uno.archivos.join(' y ')}`, JSON.stringify(uno));
    ok(uno.com === 68 && uno.comSha === SHA256_EICAR, `eicar.com: 68 bytes con el sha256 de EICAR (${SHA256_EICAR.slice(0, 16)}...)`, JSON.stringify(uno));
    ok(uno.firmaZip === '4034b50' && uno.nombre === 'eicar.com' && uno.metodo === 0 && uno.entradaSha === SHA256_EICAR,
      `eicar.zip (${uno.zip} bytes): un ZIP con eicar.com sin comprimir y el mismo sha256`, JSON.stringify(uno));
    ok(uno.uid === uidNode, 'los archivos son del usuario node (n8n puede leerlos y neutralizarlos)', JSON.stringify(uno));
    ok(uno.tmp.length === 0, 'no quedan scripts temporales en /tmp del contenedor', JSON.stringify(uno.tmp));

    r = ps();
    const dos = inspeccionar();
    ok(r.status === 0 && dos.comSha === uno.comSha && dos.zipSha === uno.zipSha,
      `repetir es idempotente: mismos archivos (eicar.zip ${uno.zipSha.slice(0, 16)}...)`, r.out);

    console.log('\n## Nada en Windows (criterio 3)');
    const restos = restosEnWindows();
    ok(restos.length === 0, 'ni en %TEMP% ni en el repo hay eicar.com, eicar.zip ni carpetas mailhub-eicar-*', restos.join('\n'));

    console.log('\n## Guardia con archivos de prueba dentro del contenedor (criterio 4)');
    const copia = path.join(TMP, 'guardia');
    fs.mkdirSync(path.join(copia, 'fake-mail'), { recursive: true });
    fs.copyFileSync(path.join(RAIZ, 'scripts', 'guardia-eicar.js'), path.join(copia, 'guardia-eicar.js'));
    for (const f of ['eicar.js', 'binarios.js']) fs.copyFileSync(path.join(__dirname, f), path.join(copia, 'fake-mail', f));
    r = docker(['cp', copia, `${NOMBRE}:${GUARDIA}`]);
    if (r.status !== 0) throw new Error(`docker cp falló: ${salida(r)}`);
    const sembrar = (codigo) => enContenedor(['node', '-e', `const fs = require('fs'), f = require('${GUARDIA}/fake-mail/eicar.js').firma(), d = '${DATOS}';\n${codigo}`]);
    const guardia = () => enContenedor(['node', `${GUARDIA}/guardia-eicar.js`, DATOS]);

    r = sembrar("fs.mkdirSync(d + '/sub', { recursive: true }); fs.writeFileSync(d + '/limpio.txt', 'texto fake sin firma');"
      + " fs.writeFileSync(d + '/fragmentos.js', require('fs').readFileSync('" + GUARDIA + "/fake-mail/eicar.js'));");
    ok(r.status === 0, 'directorio de prueba con un archivo limpio y una copia de eicar.js (solo fragmentos)', salida(r));
    r = guardia();
    ok(r.status === 0, `sin la firma completa la guardia pasa: ${r.stdout.trim()}`, salida(r));

    r = sembrar("fs.writeFileSync(d + '/claro.txt', Buffer.concat([Buffer.from('prefijo '), f, Buffer.from(' sufijo')]));"
      + " for (const k of [0, 1, 2]) fs.writeFileSync(d + '/sub/base64-' + k + '.json', JSON.stringify({ data: Buffer.concat([Buffer.alloc(k, 65), f]).toString('base64') }));");
    ok(r.status === 0, 'se añaden la firma en claro y en base64 en las tres alineaciones', salida(r));
    r = guardia();
    const errores = r.stdout.split('\n').filter((l) => l.startsWith('ERROR'));
    errores.forEach((l) => nota(`> ${l.slice(0, 150)}${l.length > 150 ? '...' : ''}`));
    ok(r.status === 1 && errores.length === 4
      && errores.some((l) => /claro\.txt: .*\(en claro\)/.test(l))
      && [0, 1, 2].every((k) => errores.some((l) => l.includes(`sub/base64-${k}.json`) && l.includes('(en base64)'))),
    'la guardia falla y señala los cuatro archivos', salida(r));
    ok(errores.every((l) => /Compón la firma por fragmentos/.test(l) && /eicar\.ps1/.test(l)), 'con un mensaje claro de cómo corregirlo', errores.join('\n'));

    r = enContenedor(['rm', '-rf', DATOS, GUARDIA], 'root');
    ok(r.status === 0, 'se borran los archivos de prueba de la guardia del contenedor', salida(r));
  } finally {
    limpiar();
  }

  console.log('\n## Limpieza');
  ok(!docker(['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n').includes(NOMBRE), `contenedor ${NOMBRE} eliminado`);
  ok(!docker(['volume', 'ls', '--format', '{{.Name}}']).stdout.split('\n').includes(VOLUMEN), `volumen ${VOLUMEN} eliminado`);
  ok(restosEnWindows().length === 0 && !fs.existsSync(TMP), 'sin restos en Windows');

  const despues = defender();
  if (antes && despues) {
    nota(`Defender después: ${despues.detecciones} detecciones en el historial (${despues.eicar} con "eicar" o "mailhub" en la ruta)`);
    ok(despues.detecciones === antes.detecciones && despues.eicar === 0 && despues.tiempoReal,
      'Defender activo y sin detecciones nuevas durante la prueba', JSON.stringify({ antes, despues }));
  } else {
    nota('Defender: no se pudo consultar el historial; compruébalo a mano en Seguridad de Windows > Historial de protección');
  }

  console.log(`\nResultado: ${fallos ? `${fallos} fallo(s)` : 'ok'}`);
  process.exitCode = fallos ? 1 : 0;
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  limpiar();
  process.exitCode = 1;
}
