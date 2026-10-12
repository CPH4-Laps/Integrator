// Uso (solo dentro de un contenedor): node fixtures-91.js <directorio>
// Escribe en <directorio> los adjuntos que inyecta el workflow 91 Prueba de adjuntos (#53, #54): el PDF limpio, el
// píxel, el falso PDF que empieza por MZ, el ZIP y el PDF cifrados, el PDF de 30 MiB y los archivos EICAR. Los
// genera el mismo código que el manifiesto (generar.js con la semilla por defecto, eicar.js), así que salen
// idénticos byte a byte y con el sha256 de tests/fixtures/manifiesto.json. Lo lanza scripts/fake-mail/fixtures-91.ps1
// con el Node de la imagen de n8n.
//
// Se niega a ejecutarse fuera de un contenedor: los cifrados y EICAR nunca deben tocar el disco de Windows.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { generar, SEMILLA_POR_DEFECTO } = require('./generar');
const eicar = require('./eicar');

// Rutas del generador (relativas a tests/fixtures). En <directorio> quedan como <ID>/<nombre>.
const ADJUNTOS = [
  'generados/adjuntos/ADJ-PDF-01/factura-FE-2026-0101.pdf',
  'generados/adjuntos/ADJ-PIXEL-01/pixel.png',
  'generados/adjuntos/ADJ-MZ-01/factura.pdf',
  'generados/adjuntos/ADJ-ZIP-CIFRADO-01/soportes-protegidos.zip',
  'generados/adjuntos/ADJ-PDF-CIFRADO-01/factura-FE-2026-0103-protegida.pdf',
  'generados/adjuntos/ADJ-GRANDE-01/informe-anual-grande.pdf',
];

const sha256 = (datos) => crypto.createHash('sha256').update(datos).digest('hex');

function main() {
  const directorio = process.argv[2];
  if (!directorio || process.argv.length > 3) throw new Error('Uso: node fixtures-91.js <directorio>');
  if (!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv')) {
    throw new Error('solo se ejecuta dentro de un contenedor: los cifrados y EICAR no deben tocar el disco del host.');
  }
  const { archivos, contenedor, grandes } = generar(SEMILLA_POR_DEFECTO);
  const salida = ADJUNTOS.map((relativa) => {
    const datos = archivos.get(relativa) ?? contenedor.get(relativa) ?? grandes.get(relativa);
    if (!datos) throw new Error(`el generador ya no produce ${relativa}`);
    return { nombre: relativa.replace(/^generados\/adjuntos\//, ''), datos };
  });
  salida.push(...eicar.archivos());
  for (const { nombre, datos } of salida) {
    const ruta = path.join(directorio, nombre);
    fs.mkdirSync(path.dirname(ruta), { recursive: true });
    fs.writeFileSync(ruta, datos);
    console.log(`${sha256(datos)}  ${String(datos.length).padStart(8)} bytes  ${ruta}`);
  }
  console.log(`\n${salida.length} archivos escritos en ${directorio}.`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}
