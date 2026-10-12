// Uso (solo dentro de un contenedor): node eicar.js <directorio>
// Escribe en <directorio> el archivo de prueba EICAR (eicar.com, 68 bytes) y el mismo dentro de un ZIP sin
// compresión (eicar.zip). Lo lanza scripts/fake-mail/eicar.ps1 con el Node de la imagen de n8n (#18, #19).
//
// La firma se compone en tiempo de ejecución a partir de fragmentos: ningún archivo del repo la contiene entera
// (Microsoft Defender lo pondría en cuarentena) y scripts/guardia-eicar.js falla si alguno la contiene. El script
// se niega a escribir fuera de un contenedor para que esos archivos nunca toquen el disco de Windows.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { zip } = require('./binarios');

const FRAGMENTOS = ['X5O!P%@AP[4', '\\PZX54(P^)7CC)7}', '$EICAR-STANDARD-', 'ANTIVIRUS-TEST-', 'FILE!$H+H*'];
const SHA256_EICAR = '275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f';

const sha256 = (datos) => crypto.createHash('sha256').update(datos).digest('hex');

function firma() {
  const datos = Buffer.from(FRAGMENTOS.join(''), 'latin1');
  if (datos.length !== 68 || sha256(datos) !== SHA256_EICAR) throw new Error('los fragmentos no forman la firma EICAR');
  return datos;
}

function archivos() {
  const com = firma();
  return [
    { nombre: 'eicar.com', datos: com },
    { nombre: 'eicar.zip', datos: zip([{ nombre: 'eicar.com', datos: com }]) },
  ];
}

function main() {
  const directorio = process.argv[2];
  if (!directorio || process.argv.length > 3) throw new Error('Uso: node eicar.js <directorio>');
  if (!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv')) {
    throw new Error('solo se ejecuta dentro de un contenedor: el archivo EICAR no debe tocar el disco del host.');
  }
  fs.mkdirSync(directorio, { recursive: true });
  for (const { nombre, datos } of archivos()) {
    const ruta = path.join(directorio, nombre);
    fs.writeFileSync(ruta, datos);
    console.log(`${sha256(datos)}  ${datos.length} bytes  ${ruta}`);
  }
}

module.exports = { firma, archivos, SHA256_EICAR };

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}
