// Uso: node scripts/guardia-eicar.js [directorio]
// Falla si algún archivo contiene la firma EICAR completa, en claro o en base64 (#18, #20). Sin argumentos revisa
// los archivos del repo que ve git (versionados y nuevos no ignorados); con un directorio, todo lo que hay debajo.
// La firma la compone scripts/fake-mail/eicar.js por fragmentos, así que este archivo tampoco la contiene.
// También la ejecuta scripts/validate-workflows.js.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { firma } = require('./fake-mail/eicar');

const RAIZ = path.join(__dirname, '..');
const OMITIR = new Set(['.git', 'node_modules', 'backups', '.env']);

// En base64 la firma cambia según su posición módulo 3 dentro del archivo: se buscan los tres tramos alineados.
function patrones() {
  const datos = firma();
  const lista = [{ forma: 'en claro', bytes: datos }];
  for (let desde = 0; desde < 3; desde++) {
    const largo = Math.floor((datos.length - desde) / 3) * 3;
    lista.push({ forma: 'en base64', bytes: Buffer.from(datos.subarray(desde, desde + largo).toString('base64'), 'latin1') });
  }
  return lista;
}

function recorrer(directorio, salida = []) {
  for (const entrada of fs.readdirSync(directorio, { withFileTypes: true })) {
    if (OMITIR.has(entrada.name)) continue;
    const ruta = path.join(directorio, entrada.name);
    if (entrada.isDirectory()) recorrer(ruta, salida);
    else if (entrada.isFile()) salida.push(ruta);
  }
  return salida;
}

function archivosDelRepo() {
  try {
    const lista = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: RAIZ, encoding: 'utf8' });
    return [...new Set(lista.split('\0').filter(Boolean))].map((r) => path.join(RAIZ, r)).filter((r) => fs.existsSync(r));
  } catch {
    return recorrer(RAIZ);
  }
}

// Devuelve { revisados, hallazgos: [{ ruta, forma }] }.
function revisar(directorio) {
  const archivos = directorio ? recorrer(directorio) : archivosDelRepo();
  const buscar = patrones();
  const hallazgos = [];
  for (const ruta of archivos) {
    const contenido = fs.readFileSync(ruta);
    const encontrado = buscar.find((p) => contenido.includes(p.bytes));
    if (encontrado) hallazgos.push({ ruta: path.relative(directorio || RAIZ, ruta).replace(/\\/g, '/'), forma: encontrado.forma });
  }
  return { revisados: archivos.length, hallazgos };
}

const mensaje = (h) => `${h.ruta}: contiene la firma EICAR completa (${h.forma}). Microsoft Defender pondría el archivo en `
  + 'cuarentena. Compón la firma por fragmentos en tiempo de ejecución y genera los archivos solo dentro de un contenedor '
  + '(scripts/fake-mail/eicar.ps1, #18).';

module.exports = { revisar, mensaje };

if (require.main === module) {
  const directorio = process.argv[2] ? path.resolve(process.argv[2]) : null;
  const { revisados, hallazgos } = revisar(directorio);
  for (const h of hallazgos) console.log(`ERROR ${mensaje(h)}`);
  if (!hallazgos.length) console.log(`ok    sin la firma EICAR en ${revisados} archivos`);
  process.exitCode = hallazgos.length ? 1 : 0;
}
