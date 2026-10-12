// Uso (solo dentro de un contenedor): node archivos-09.js <directorio> <prefijo-relativo>
// Escribe en <directorio> los adjuntos fake de la prueba del workflow 09 (#48) e imprime un manifiesto JSON
// { nombre: { storage_path, bytes, sha256 } } con storage_path = <prefijo-relativo>/<nombre>.
// EICAR se compone en memoria (scripts/fake-mail/eicar.js) y solo se escribe aquí, dentro del contenedor.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const b = require('../../scripts/fake-mail/binarios');
const { firma } = require('../../scripts/fake-mail/eicar');
const { docmConMacros } = require('./macros');

const sha256 = (datos) => crypto.createHash('sha256').update(datos).digest('hex');
const unico = (texto) => Buffer.from(`${texto}\nmarca ${crypto.randomBytes(16).toString('hex')} (example.test)\n`, 'utf8');
const MIB = 1024 * 1024;

// ZIP con entradas deflate (como zipDeflate de cliente.js): pequeño por fuera y grande al descomprimir.
function zipDeflate(entradas) {
  const locales = [];
  const centrales = [];
  let posicion = 0;
  for (const e of entradas) {
    const comprimido = zlib.deflateRawSync(e.datos, { level: 9 });
    const n = Buffer.from(e.nombre, 'utf8');
    const crc = b.crc32(e.datos);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comprimido.length, 18); local.writeUInt32LE(e.datos.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(comprimido.length, 20); central.writeUInt32LE(e.datos.length, 24);
    central.writeUInt16LE(n.length, 28); central.writeUInt32LE(posicion, 42);
    locales.push(local, n, comprimido);
    centrales.push(central, n);
    posicion += 30 + n.length + comprimido.length;
  }
  const tamCentral = centrales.reduce((s, x) => s + x.length, 0);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0); fin.writeUInt16LE(entradas.length, 8); fin.writeUInt16LE(entradas.length, 10);
  fin.writeUInt32LE(tamCentral, 12); fin.writeUInt32LE(posicion, 16);
  return Buffer.concat([...locales, ...centrales, fin]);
}

function archivos() {
  const factura = { lineas: [{ x: 72, y: 760, tam: 14, texto: `Factura FAC-2026-0048 (ficticia) ${crypto.randomBytes(4).toString('hex')}` }] };
  const pdf = b.pdfTexto(factura, { id: crypto.randomBytes(16).toString('hex') });
  const com = firma();
  return {
    'limpio.pdf': pdf,
    'limpio-copia.pdf': pdf,
    'reenvio.txt': unico('Adjunto limpio de un correo con reenvio pendiente'),
    'eicar.com': com,
    'eicar.zip': b.zip([{ nombre: 'eicar.com', datos: com }]),
    'cifrado.zip': b.zip([{ nombre: 'factura.pdf', datos: pdf }], { clave: 'fake1234', relleno: (i) => (i * 7 + 1) & 0xff }),
    'cifrado.pdf': b.pdfTexto(factura, { id: crypto.randomBytes(16).toString('hex'), claveUsuario: 'fake1234', claveDueno: 'dueno-fake' }),
    'macros.docm': docmConMacros(),
    'vacio.txt': Buffer.alloc(0),
    'grande.bin': crypto.randomBytes(26 * 1024 * 1024),
    'integridad.txt': unico('Registrado con otro sha256'),
    'caido.txt': unico('Se escanea con el antivirus caido'),
    'eicar-caida.zip': b.zip([{ nombre: 'otro.com', datos: com }]),
    'control.txt': unico('Control sin veredicto previo'),
    'mitad.txt': unico('El antivirus cae a mitad del lote'),
    'cortado.txt': unico('clamav-rest corta la conexion una vez (#231)'),
    'cortado-dos.txt': unico('clamav-rest corta la conexion dos veces seguidas (#231)'),
    // Secuencia de #231: un escaneo grande y después partes.zip (184 KB que se descomprimen a 120 MiB).
    'grande-24mib.bin': crypto.randomBytes(24 * MIB),
    'partes.zip': zipDeflate(Array.from({ length: 5 }, (_, i) => ({ nombre: `parte-${i}.txt`, datos: Buffer.alloc(24 * MIB, `parte ${i}\n`) }))),
  };
}

function main() {
  const [directorio, prefijo] = process.argv.slice(2);
  if (!directorio || !prefijo) throw new Error('Uso: node archivos-09.js <directorio> <prefijo-relativo>');
  if (!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv')) {
    throw new Error('solo se ejecuta dentro de un contenedor: el archivo EICAR no debe tocar el disco del host.');
  }
  fs.mkdirSync(directorio, { recursive: true });
  const manifiesto = {};
  for (const [nombre, datos] of Object.entries(archivos())) {
    fs.writeFileSync(path.join(directorio, nombre), datos);
    manifiesto[nombre] = { storage_path: `${prefijo}/${nombre}`, bytes: datos.length, sha256: sha256(datos) };
  }
  console.log(JSON.stringify(manifiesto));
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
