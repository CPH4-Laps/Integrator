// Valida los adjuntos fake con lectores independientes del generador: pdfjs-dist y SheetJS, que vienen
// dentro de la imagen de n8n. Se ejecuta en un contenedor efímero (ver tests/fixtures/README.md):
//
//   docker run --rm --entrypoint node -v "${PWD}:/repo:ro" -v mh-fixtures-cifrados:/cifrados:ro `
//     docker.n8n.io/n8nio/n8n:2.42.6 /repo/scripts/fake-mail/validar-binarios.mjs
//
// Solo lee: /repo/tests/fixtures/generados/adjuntos, /repo/tests/fixtures/generados/evaluacion (conjunto de #74)
// y, si existe, /cifrados/adjuntos.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PNPM = '/usr/local/lib/node_modules/n8n/node_modules/.pnpm';
const paquete = (prefijo, nombre) => {
  const carpeta = fs.readdirSync(PNPM).find((d) => d.startsWith(prefijo));
  if (!carpeta) throw new Error(`No encuentro ${prefijo} en ${PNPM}`);
  return path.join(PNPM, carpeta, 'node_modules', nombre);
};

// pdfjs crea un DOMMatrix al cargarse; para extraer texto no se renderiza nada, basta un sustituto.
globalThis.DOMMatrix ??= class DOMMatrix {
  constructor() { Object.assign(this, { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }); }
  multiplySelf() { return this; }
  preMultiplySelf() { return this; }
  translate() { return this; }
  scale() { return this; }
  invertSelf() { return this; }
};

const pdfjs = await import(pathToFileURL(path.join(paquete('pdfjs-dist@', 'pdfjs-dist'), 'legacy/build/pdf.mjs')).href);
const XLSX = (await import(pathToFileURL(path.join(paquete('@e965+xlsx@', '@e965/xlsx'), 'xlsx.mjs')).href));

const RAICES = ['/repo/tests/fixtures/generados/adjuntos', '/repo/tests/fixtures/generados/evaluacion', '/cifrados/adjuntos'].filter((r) => fs.existsSync(r));
const archivos = RAICES.flatMap((raiz) => fs.readdirSync(raiz).flatMap((escenario) => fs.readdirSync(path.join(raiz, escenario))
  .map((nombre) => ({ escenario, nombre, ruta: path.join(raiz, escenario, nombre) }))));

async function textoPdf(datos, password) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(datos), password, useSystemFonts: false, verbosity: 0 }).promise;
  const paginas = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const contenido = await (await doc.getPage(n)).getTextContent();
    paginas.push(contenido.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim());
  }
  return paginas;
}

let fallos = 0;
for (const a of archivos) {
  const datos = fs.readFileSync(a.ruta);
  const etiqueta = `${a.escenario}/${a.nombre}`.slice(0, 60).padEnd(60);
  const ext = path.extname(a.nombre).toLowerCase();
  try {
    if (ext === '.pdf') {
      try {
        const paginas = await textoPdf(datos);
        console.log(`${etiqueta} PDF ${paginas.length} pág.; caracteres de texto por página: ${paginas.map((p) => p.length).join(', ')}; «${paginas[0].slice(0, 70)}…»`);
      } catch (error) {
        if (error.name === 'PasswordException') {
          const paginas = await textoPdf(datos, 'fake1234');
          console.log(`${etiqueta} PDF CIFRADO: sin contraseña falla (${error.name}); con la contraseña fake: «${paginas[0].slice(0, 50)}…»`);
        } else {
          console.log(`${etiqueta} NO ES PDF (${error.name}: ${error.message}); empieza por ${JSON.stringify(datos.subarray(0, 2).toString('latin1'))}`);
        }
      }
    } else if (ext === '.xlsx') {
      const libro = XLSX.read(datos);
      console.log(`${etiqueta} XLSX hoja ${libro.SheetNames[0]}: ${XLSX.utils.sheet_to_csv(libro.Sheets[libro.SheetNames[0]]).replace(/\n/g, ' | ')}`);
    }
  } catch (error) {
    fallos++;
    console.log(`${etiqueta} ERROR ${error.name}: ${error.message}`);
  }
}
console.log(`\n${archivos.length} archivos revisados en ${RAICES.join(' y ')}; ${fallos} error(es) inesperados.`);
process.exitCode = fallos ? 1 : 0;
