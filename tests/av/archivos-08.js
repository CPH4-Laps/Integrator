// Uso (solo dentro de un contenedor): node archivos-08.js <directorio>
// Escribe en <directorio> los adjuntos fake de la prueba del workflow 08 (#44) e imprime un manifiesto JSON
// { nombre: { bytes, sha256 } }. EICAR y la cabecera MZ se componen en memoria y solo se escriben aquí, dentro del
// contenedor; el ejecutable es falso (solo la marca MZ y texto).
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const b = require('../../scripts/fake-mail/binarios');
const { firma } = require('../../scripts/fake-mail/eicar');

const sha256 = (datos) => crypto.createHash('sha256').update(datos).digest('hex');
const unico = (texto) => Buffer.from(`${texto}\nmarca ${crypto.randomBytes(16).toString('hex')} (example.test)\n`, 'utf8');
const pdf = (texto) => b.pdfTexto({ lineas: [{ x: 72, y: 760, tam: 14, texto: `${texto} ${crypto.randomBytes(4).toString('hex')}` }] },
  { id: crypto.randomBytes(16).toString('hex') });
const MIB = 1024 * 1024;
// ZIP sin compresión de 25 MiB exactos con EICAR y un relleno aleatorio (#339).
const zipEicar25 = () => {
  const entradas = (n) => [{ nombre: 'eicar.com', datos: firma() }, { nombre: 'relleno.bin', datos: crypto.randomBytes(n) }];
  const datos = b.zip(entradas(25 * MIB - b.zip(entradas(0)).length));
  if (datos.length !== 25 * MIB) throw new Error(`el ZIP de 25 MiB con EICAR mide ${datos.length} bytes`);
  return datos;
};
const imagen = (ancho, alto) => {
  const l = b.lienzo(ancho, alto);
  const semilla = crypto.randomBytes(ancho * alto);
  b.ruido(l, 0, 0, ancho, alto, (k) => semilla[k]);
  return b.png(l);
};

function archivos() {
  const lista = {
    'factura.pdf': pdf('Factura FAC-2026-0044 (ficticia)'),
    'otro.pdf': pdf('Documento con nombre hostil (ficticio)'),
    'vacio.txt': Buffer.alloc(0),
    'grande-30mb.bin': crypto.randomBytes(30 * 1024 * 1024),
    'exacto-25mib.bin': crypto.randomBytes(25 * 1024 * 1024),
    'casi-25mib.bin': crypto.randomBytes(25 * 1024 * 1024 - 1),
    'parte-20mb-1.bin': crypto.randomBytes(20 * 1024 * 1024),
    'parte-20mb-2.bin': crypto.randomBytes(20 * 1024 * 1024),
    'parte-20mb-3.bin': crypto.randomBytes(20 * 1024 * 1024),
    'pixel.png': imagen(1, 1),
    'icono.png': imagen(60, 60),
    'logo.png': imagen(300, 100),
    'logo-remitente.png': imagen(300, 100),
    'mz-falso.bin': Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.from('Cabecera MZ falsa de la prueba de 08 (example.test); no es un programa.\n'),
      Buffer.alloc(256)]),
    'script.js': Buffer.from("console.log('prueba de 08 (example.test)');\n"),
    'script.ps1': Buffer.from("Write-Output 'prueba de 08 (example.test)'\n"),
    'pagina.html': Buffer.from('<!doctype html>\n<html><body><p>Prueba de 08 (example.test)</p></body></html>\n'),
    'imagen.svg': Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>\n'),
    'html-como-pdf.bin': Buffer.from('<html><body>No soy un PDF (example.test)</body></html>\n'),
    'eicar.com': firma(),
    'sin-escritura.txt': unico('Se intenta guardar con la carpeta en solo lectura'),
    'limite-25mib.bin': crypto.randomBytes(25 * MIB),
    'limite-25mib-mas-1.bin': crypto.randomBytes(25 * MIB + 1),
    'limite-25mib-eicar.zip': zipEicar25(),
  };
  for (let k = 1; k <= 21; k++) lista[`pequeno-${String(k).padStart(2, '0')}.txt`] = unico(`Adjunto pequeno ${k} de 21`);
  return lista;
}

function main() {
  const [directorio] = process.argv.slice(2);
  if (!directorio) throw new Error('Uso: node archivos-08.js <directorio>');
  if (!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv')) {
    throw new Error('solo se ejecuta dentro de un contenedor: el archivo EICAR no debe tocar el disco del host.');
  }
  fs.mkdirSync(directorio, { recursive: true });
  const manifiesto = {};
  for (const [nombre, datos] of Object.entries(archivos())) {
    fs.writeFileSync(path.join(directorio, nombre), datos);
    manifiesto[nombre] = { bytes: datos.length, sha256: sha256(datos) };
  }
  console.log(JSON.stringify(manifiesto));
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
