// Uso: node scripts/guardia-dominios.js [directorio]
// Falla si un workflow (workflows/*.json) o un archivo de tests/fixtures contiene una dirección de correo o un
// Message-ID cuyo dominio no acaba en .test (#561): los datos fake usan example.test o un subdominio (RFC 2606), y
// tampoco valen otros reservados como news.example o proveedor.invalid. Sin argumentos revisa esos archivos tal como
// los ve git (versionados y nuevos no ignorados); con un directorio, todo lo que hay debajo (rutas relativas a él).
// Las excepciones de EXCEPCIONES valen solo en su archivo. También la ejecuta scripts/validate-workflows.js.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const RAIZ = path.join(__dirname, '..');
const CARPETAS = ['workflows', 'tests/fixtures'];
// local@dominio con un TLD solo de letras: así no cuentan los cid de Outlook (image001.png@01DC3F00.6A2B1C40) ni
// claves como "@odata.context", que no llevan parte local.
const DIRECCION = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,})(?![A-Za-z0-9-])/g;
const PERMITIDO = /\.test$/i;
const FILAS_DE_EJEMPLO = ['tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com'];
const EXCEPCIONES = [
  { archivo: 'workflows/01-ingesta-correo.json', direcciones: FILAS_DE_EJEMPLO,
    motivo: 'filas de ejemplo que el usuario renombra con su cuenta real (README, configuración de cuentas)' },
  { archivo: 'workflows/04-ejecutor-acciones.json', direcciones: FILAS_DE_EJEMPLO,
    motivo: 'filas de ejemplo que el usuario renombra con su cuenta real (README, configuración de cuentas)' },
  { archivo: 'workflows/02-normalizar-y-guardar.json', direcciones: ['a@b.com', 'c@d.com'],
    motivo: 'ejemplo de formato en un comentario del código de Normalizar' },
  { archivo: 'workflows/00-mailhub-gmail-completo.json', direcciones: ['a@b.com', 'c@d.com', ...FILAS_DE_EJEMPLO],
    motivo: 'comentario de Normalizar (a@b.com) y plantillas del 01 listadas en Comprobar cuenta / Histórico / Instrucciones (#765)' },
  { archivo: 'workflows/00-mailhub-gmail-cuenta.json', direcciones: ['a@b.com', 'c@d.com', ...FILAS_DE_EJEMPLO],
    motivo: 'la plantilla por cuenta (#797) lleva los mismos nodos que el 00: comentario de Normalizar y plantillas del 01' },
  { archivo: 'workflows/00-mailhub-outlook-cuenta.json', direcciones: ['a@b.com', 'c@d.com', ...FILAS_DE_EJEMPLO],
    motivo: 'la plantilla de Outlook (#893) lleva los mismos nodos que la de Gmail: comentario de Normalizar y plantillas del 01' },
];

const enCarpetas = (ruta) => (ruta.startsWith('workflows/') ? ruta.endsWith('.json') : ruta.startsWith('tests/fixtures/'));

function recorrer(directorio, salida = []) {
  for (const entrada of fs.readdirSync(directorio, { withFileTypes: true })) {
    const ruta = path.join(directorio, entrada.name);
    if (entrada.isDirectory()) recorrer(ruta, salida);
    else if (entrada.isFile()) salida.push(ruta);
  }
  return salida;
}

function archivosDelRepo() {
  try {
    const lista = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...CARPETAS],
      { cwd: RAIZ, encoding: 'utf8' });
    return [...new Set(lista.split('\0').filter(Boolean))].filter(enCarpetas).map((r) => path.join(RAIZ, r)).filter((r) => fs.existsSync(r));
  } catch {
    return CARPETAS.map((c) => path.join(RAIZ, c)).filter((c) => fs.existsSync(c)).flatMap((c) => recorrer(c))
      .filter((r) => enCarpetas(path.relative(RAIZ, r).replace(/\\/g, '/')));
  }
}

// Direcciones con dominio fuera de .test en el contenido de un archivo (ruta relativa con /). Los binarios no se revisan.
function revisarArchivo(datos, ruta) {
  if (datos.includes(0)) return [];
  const texto = datos.toString('utf8');
  const permitidas = new Set(EXCEPCIONES.filter((e) => e.archivo === ruta).flatMap((e) => e.direcciones));
  const hallazgos = [];
  for (const m of texto.matchAll(DIRECCION)) {
    const dominio = m[1].toLowerCase();
    if (PERMITIDO.test(dominio)) continue;
    const local = m[0].slice(0, m[0].length - m[1].length - 1).toLowerCase();
    if (permitidas.has(`${local}@${dominio}`)) continue;
    hallazgos.push({ ruta, linea: texto.slice(0, m.index).split('\n').length, direccion: `${local}@${dominio}` });
  }
  return hallazgos;
}

// Devuelve { revisados, hallazgos: [{ ruta, linea, direccion }] }.
function revisar(directorio) {
  const archivos = directorio ? recorrer(directorio) : archivosDelRepo();
  const hallazgos = [];
  for (const archivo of archivos) {
    const ruta = path.relative(directorio || RAIZ, archivo).replace(/\\/g, '/');
    hallazgos.push(...revisarArchivo(fs.readFileSync(archivo), ruta));
  }
  return { revisados: archivos.length, hallazgos };
}

const mensaje = (h) => `${h.ruta}:${h.linea}: ${h.direccion} no es de un dominio .test; los datos fake usan example.test `
  + 'o un subdominio (p. ej. noticias.example.test). Si es a propósito, añádelo a EXCEPCIONES de scripts/guardia-dominios.js con su motivo.';

module.exports = { revisar, revisarArchivo, mensaje, EXCEPCIONES };

if (require.main === module) {
  const directorio = process.argv[2] ? path.resolve(process.argv[2]) : null;
  const { revisados, hallazgos } = revisar(directorio);
  for (const h of hallazgos) console.log(`ERROR ${mensaje(h)}`);
  if (!hallazgos.length) console.log(`ok    solo dominios .test en las direcciones de ${revisados} workflows y fixtures`);
  process.exitCode = hallazgos.length ? 1 : 0;
}
