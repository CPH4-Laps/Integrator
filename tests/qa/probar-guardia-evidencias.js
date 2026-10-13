// Uso: node tests/qa/probar-guardia-evidencias.js
// Prueba scripts/guardia-evidencias.js (#435) con evidencias sintéticas en una carpeta temporal: texto correcto con
// acentos, bordes de tabla y listas de vocales acentuadas pasa; mojibake cp850 y cp1252, BOM, UTF-16 y UTF-8 inválido
// fallan. Comprueba también que la salida de la guardia y la de esta prueba se pueden guardar como evidencia (#497).
// Sin Docker.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const guardia = require('../../scripts/guardia-evidencias');

const RAIZ = path.join(__dirname, '..', '..');
const CP850 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀'
  + 'ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00AD±‗¾¶§÷¸°¨·¹³²■\u00A0';
const comoCp850 = (t) => [...Buffer.from(t, 'utf8')].map((b) => (b < 0x80 ? String.fromCharCode(b) : CP850[b - 0x80])).join('');
const comoCp1252 = (t) => new TextDecoder('windows-1252').decode(Buffer.from(t, 'utf8'));

const TEXTO = '# Evidencia issue #435 paso 01\nCanción, pingüino, acción y «comillas» — también ¿sí? ¡ñandú!\n';
const TABLA = '┌─────────┬────────┐\n│ (index) │ Values │\n├─────────┼────────┤\n│ ok      │ sí     │\n└─────────┴────────┘\n'
  + '═══ █ ─┐ ─┤ ├── └──\n';
const CORRUPTO = `ok    reproducido: los acentos quedan corruptos (p. ej. "bk-1  ${comoCp850('facturación')}@prov")\n`;

// Lista de vocales acentuadas como la de docs/spikes/90-grafo-entidades-poc.sql:60 ("õúù" parecía U+48D7, #497).
const ACENTOS = "SELECT translate(lower(x), 'áàâäãéèêëíìîïóòôöõúùûüñç', 'aaaaaeeeeiiiiooooouuuunc');\nÚÜÑ ÓÚÑ ±áéí\n";

let fallos = 0;
const salida = [];
function log(linea) {
  salida.push(linea);
  console.log(linea);
}
function ok(condicion, descripcion, detalle) {
  log(`${condicion ? 'ok  ' : 'FALLO'} ${descripcion}`);
  if (!condicion) {
    fallos++;
    if (detalle) log(`      ${detalle}`);
  }
}
const cita = (t) => guardia.escapar(t);

const casos = [
  { nombre: 'texto con acentos y bordes de tabla', bytes: Buffer.from(TEXTO + TABLA, 'utf8'), falla: null },
  { nombre: 'lista de vocales acentuadas en un translate() y mayúsculas acentuadas (#497)', bytes: Buffer.from(TEXTO + ACENTOS, 'utf8'), falla: null },
  { nombre: `mojibake cp850 (${cita(comoCp850('ó'))})`, bytes: Buffer.from(TEXTO + comoCp850('acción'), 'utf8'), falla: /"\\u251C\\u2502" es "ó".*cp850/ },
  { nombre: `mojibake cp850 de un guion largo (${cita(comoCp850('—'))})`, bytes: Buffer.from(comoCp850('a — b'), 'utf8'), falla: /"\\u00D4\\u00C7\\u00F6" es "—"/ },
  { nombre: `mojibake cp850 de una flecha (${cita(comoCp850('→'))})`, bytes: Buffer.from(comoCp850('09 → 10'), 'utf8'), falla: /"\\u00D4\\u00E5\\u00C6" es "→"/ },
  { nombre: `bordes de tabla rotos (${cita(comoCp850('─'))})`, bytes: Buffer.from(comoCp850(TABLA), 'utf8'), falla: /cp850/ },
  { nombre: `BOM en medio del texto leído como cp850 (${cita(comoCp850('\uFEFF'))})`, bytes: Buffer.from(`${TEXTO}${comoCp850('\uFEFFsalida')}`, 'utf8'), falla: /"\\u00B4\\u2557\\u2510" es "\\uFEFF"/ },
  { nombre: 'mojibake cp850 de un emoji', bytes: Buffer.from(comoCp850('listo 😀'), 'utf8'), falla: /es "😀".*cp850/ },
  { nombre: `mojibake cp1252 (${cita(comoCp1252('ó'))})`, bytes: Buffer.from(comoCp1252('acción'), 'utf8'), falla: /"\\u00C3\\u00B3" es "ó".*cp1252/ },
  { nombre: `mojibake cp1252 de un guion largo (${cita(comoCp1252('—'))})`, bytes: Buffer.from(comoCp1252('a — b'), 'utf8'), falla: /"\\u00E2\\u20AC\\u201D" es "—"/ },
  { nombre: 'UTF-8 con BOM', bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(TEXTO, 'utf8')]), falla: /BOM/ },
  { nombre: 'UTF-16 LE con BOM', bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(TEXTO, 'utf16le')]), falla: /UTF-16/ },
  { nombre: 'latin1 (UTF-8 inválido)', bytes: Buffer.from(TEXTO, 'latin1'), falla: /no es UTF-8/ },
  { nombre: 'mojibake intencionado de probar-backup', bytes: Buffer.from(TEXTO + CORRUPTO, 'utf8'), falla: null },
  {
    nombre: 'mojibake en otra línea del mismo archivo',
    bytes: Buffer.from(TEXTO + CORRUPTO + comoCp850('canción\n'), 'utf8'),
    falla: /línea 4: "\\u251C\\u2502" es "ó"/,
  },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-guardia-evidencias-'));
try {
  for (const caso of casos) {
    const motivo = guardia.revisarArchivo(caso.bytes);
    if (caso.falla) ok(motivo && caso.falla.test(motivo), `${caso.nombre}: la guardia lo señala`, motivo || 'no señaló nada');
    else ok(motivo === null, `${caso.nombre}: la guardia no lo señala`, motivo);
  }

  const carpeta = path.join(tmp, 'evidencias', '999');
  fs.mkdirSync(carpeta, { recursive: true });
  casos.forEach((caso, i) => fs.writeFileSync(path.join(carpeta, `0${i}-caso.txt`), caso.bytes));
  fs.writeFileSync(path.join(carpeta, '99-otro.log'), casos[1].bytes);
  const r = spawnSync('node', [path.join(RAIZ, 'scripts', 'guardia-evidencias.js'), tmp], { encoding: 'utf8' });
  const señalados = r.stdout.split('\n').filter((l) => l.startsWith('ERROR')).length;
  const esperados = casos.filter((c) => c.falla).length;
  ok(r.status === 1 && señalados === esperados,
    `por línea de comandos sale con 1 y señala ${esperados} archivos .txt (ni el .log ni los correctos)`, r.stdout + r.stderr);

  ok(guardia.revisarArchivo(Buffer.from(r.stdout, 'utf8')) === null,
    'la salida de la guardia con esos errores se puede guardar como evidencia .txt (cita el mojibake con escapes)',
    guardia.revisarArchivo(Buffer.from(r.stdout, 'utf8')));

  const spike = path.join(RAIZ, 'docs', 'spikes', '90-grafo-entidades-poc.sql');
  if (fs.existsSync(spike)) {
    ok(guardia.revisarArchivo(fs.readFileSync(spike)) === null, 'docs/spikes/90-grafo-entidades-poc.sql (translate con acentos): la guardia no lo señala',
      guardia.revisarArchivo(fs.readFileSync(spike)));
  }

  const repo = spawnSync('node', [path.join(RAIZ, 'scripts', 'guardia-evidencias.js')], { encoding: 'utf8' });
  ok(repo.status === 0, `evidencias del repo: ${repo.stdout.trim()}`, repo.stdout + repo.stderr);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const propia = guardia.revisarArchivo(Buffer.from(`${salida.join('\n')}\n`, 'utf8'));
ok(propia === null, 'la salida de esta prueba se puede guardar como evidencia .txt', propia);
console.log(fallos ? `\n${fallos} comprobaciones fallaron` : '\ntodas las comprobaciones pasan');
process.exitCode = fallos ? 1 : 0;
