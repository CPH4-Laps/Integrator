// Uso (solo dentro de un contenedor): node archivos-09.js <directorio> <prefijo-relativo>
// Escribe en <directorio> los adjuntos fake de la prueba del workflow 09 (#48) e imprime un manifiesto JSON
// { nombre: { storage_path, bytes, sha256 } } con storage_path = <prefijo-relativo>/<nombre>.
// EICAR se compone en memoria (scripts/fake-mail/eicar.js) y solo se escribe aquí, dentro del contenedor.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const b = require('../../scripts/fake-mail/binarios');
const { firma } = require('../../scripts/fake-mail/eicar');
const { docmConMacros } = require('./macros');

const sha256 = (datos) => crypto.createHash('sha256').update(datos).digest('hex');
const unico = (texto) => Buffer.from(`${texto}\nmarca ${crypto.randomBytes(16).toString('hex')} (example.test)\n`, 'utf8');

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
