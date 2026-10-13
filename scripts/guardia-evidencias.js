// Uso: node scripts/guardia-evidencias.js [directorio]
// Falla si alguna evidencia evidencias/**/*.txt no está en UTF-8 sin BOM o tiene acentos rotos (mojibake): texto UTF-8
// que la consola de PowerShell 5.1 leyó como cp850 (ó → "├│", — → "ÔÇö") o un editor como cp1252 (ó → "Ã³", — → "â€”")
// antes de guardarlo (#435). Sin argumentos revisa las evidencias que ve git; con un directorio, los .txt que hay debajo.
// También la ejecuta scripts/validate-workflows.js.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const RAIZ = path.join(__dirname, '..');

// Líneas que muestran el mojibake a propósito: la corrupción es lo que la evidencia demuestra. Sin ruta, valen para
// cualquier evidencia.
const EXCEPCIONES = [
  { linea: 'reproducido: los acentos quedan corruptos', motivo: 'salida de tests/sql/probar-backup.js con la copia UTF-16' },
  {
    ruta: 'evidencias/227/20261012-0236-01-copia-antigua-utf16-rechazada.txt',
    linea: 'pinguino@personas.example.test',
    motivo: 'asunto tal como quedó en una copia antigua UTF-16',
  },
];

const CP850 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀'
  + 'ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00AD±‗¾¶§÷¸°¨·¹³²■\u00A0';
const CP1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ';

function tabla(altos) {
  const mapa = new Map();
  [...altos].forEach((c, i) => mapa.set(c, 0x80 + i));
  return mapa;
}
const CODIFICACIONES = [
  { nombre: 'cp850', bytes: tabla(CP850) },
  { nombre: 'cp1252', bytes: tabla(CP1252 + [...Array(96)].map((_, i) => String.fromCharCode(0xa0 + i)).join('')) },
];

// Carácter que una salida de consola puede contener y que, roto, da la secuencia: en 3 bytes, puntuación general,
// flechas, símbolos técnicos, bordes de caja y símbolos (U+2000–U+2BFF: "—" → "ÔÇö", "→" → "ÔåÆ") y el BOM de un
// archivo concatenado (U+FEFF); en 4 bytes, emoji. Una lista de vocales acentuadas como "õúù" (U+48D7) o "ÚÜÑ"
// (U+96A5) no cuenta (#497).
const plausible = (c) => {
  const cp = c.codePointAt(0);
  return cp <= 0xff || (cp >= 0x2000 && cp <= 0x2bff) || cp === 0xfeff || (cp >= 0x1f000 && cp <= 0x1faff);
};

// Busca la primera secuencia de caracteres que, vuelta a los bytes de la codificación, forma un carácter UTF-8 válido
// de varios bytes. En las de 2 bytes solo se aceptan C2 y C3 (U+0080–U+00FF): así los bordes de tabla legítimos como
// "─┐" (C4 BF en cp850) no cuentan como mojibake.
function buscarMojibake(texto, { nombre, bytes }) {
  const cs = [...texto];
  const byte = (c) => (c === undefined ? -1 : c.charCodeAt(0) < 0x80 ? c.charCodeAt(0) : bytes.has(c) ? bytes.get(c) : -1);
  for (let i = 0; i < cs.length; i++) {
    const b0 = byte(cs[i]);
    const n = b0 >= 0xc2 && b0 <= 0xc3 ? 1 : b0 >= 0xe0 && b0 <= 0xef ? 2 : b0 >= 0xf0 && b0 <= 0xf4 ? 3 : 0;
    if (!n) continue;
    const seq = [b0];
    for (let k = 1; k <= n; k++) {
      const b = byte(cs[i + k]);
      if (b < 0x80 || b > 0xbf) break;
      seq.push(b);
    }
    if (seq.length !== n + 1) continue;
    const correcto = Buffer.from(seq).toString('utf8');
    if (correcto.includes('\uFFFD') || [...correcto].length !== 1 || !plausible(correcto)) continue;
    const antes = cs.slice(0, i).join('');
    return { codificacion: nombre, roto: cs.slice(i, i + n + 1).join(''), correcto, linea: antes.split('\n').length };
  }
  return null;
}

// La secuencia rota se cita con escapes (\u251C\u2502): así la salida de la guardia también se puede guardar como
// evidencia .txt sin que la guardia la rechace.
const escapar = (t) => [...t].map((c) => (c.charCodeAt(0) < 0x80 ? c
  : `\\u${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`)).join('');

function sinExcepciones(texto, ruta) {
  const aplicables = EXCEPCIONES.filter((e) => !e.ruta || e.ruta === ruta);
  return texto.split('\n').map((l) => (aplicables.some((e) => l.includes(e.linea)) ? '' : l)).join('\n');
}

function revisarArchivo(contenido, ruta) {
  if (contenido[0] === 0xef && contenido[1] === 0xbb && contenido[2] === 0xbf) return 'empieza con BOM; guárdalo en UTF-8 sin BOM';
  if ((contenido[0] === 0xff && contenido[1] === 0xfe) || (contenido[0] === 0xfe && contenido[1] === 0xff) || contenido.includes(0)) {
    return 'está en UTF-16 (BOM FF FE o bytes NUL), típico de "> archivo" en PowerShell 5.1; guárdalo en UTF-8 sin BOM';
  }
  const texto = contenido.toString('utf8');
  if (!Buffer.from(texto, 'utf8').equals(contenido)) return 'no es UTF-8 válido';
  const revisable = sinExcepciones(texto, ruta);
  for (const codificacion of CODIFICACIONES) {
    const m = buscarMojibake(revisable, codificacion);
    if (m) {
      const correcto = /^[\p{L}\p{N}\p{P}\p{S}]$/u.test(m.correcto) ? m.correcto : escapar(m.correcto);
      return `línea ${m.linea}: "${escapar(m.roto)}" es "${correcto}" en UTF-8 leído como ${m.codificacion} (mojibake); `
        + 'repara el archivo o vuelve a generarlo leyendo la salida como UTF-8';
    }
  }
  return null;
}

function recorrer(directorio, salida = []) {
  for (const entrada of fs.readdirSync(directorio, { withFileTypes: true })) {
    const ruta = path.join(directorio, entrada.name);
    if (entrada.isDirectory()) recorrer(ruta, salida);
    else if (entrada.isFile() && entrada.name.endsWith('.txt')) salida.push(ruta);
  }
  return salida;
}

function evidenciasDelRepo() {
  try {
    const lista = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'evidencias/*.txt'],
      { cwd: RAIZ, encoding: 'utf8' });
    return [...new Set(lista.split('\0').filter(Boolean))].map((r) => path.join(RAIZ, r)).filter((r) => fs.existsSync(r));
  } catch {
    const carpeta = path.join(RAIZ, 'evidencias');
    return fs.existsSync(carpeta) ? recorrer(carpeta) : [];
  }
}

// Devuelve { revisados, hallazgos: [{ ruta, motivo }] }.
function revisar(directorio) {
  const archivos = directorio ? recorrer(directorio) : evidenciasDelRepo();
  const hallazgos = [];
  for (const archivo of archivos) {
    const ruta = path.relative(directorio || RAIZ, archivo).replace(/\\/g, '/');
    const motivo = revisarArchivo(fs.readFileSync(archivo), ruta);
    if (motivo) hallazgos.push({ ruta, motivo });
  }
  return { revisados: archivos.length, hallazgos };
}

const mensaje = (h) => `${h.ruta}: ${h.motivo}.`;

module.exports = { revisar, revisarArchivo, mensaje, escapar };

if (require.main === module) {
  const directorio = process.argv[2] ? path.resolve(process.argv[2]) : null;
  const { revisados, hallazgos } = revisar(directorio);
  for (const h of hallazgos) console.log(`ERROR ${mensaje(h)}`);
  if (!hallazgos.length) console.log(`ok    ${revisados} evidencias .txt en UTF-8 sin BOM ni mojibake`);
  process.exitCode = hallazgos.length ? 1 : 0;
}
