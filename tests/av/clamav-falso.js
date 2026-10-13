// Uso (solo dentro de un contenedor): node clamav-falso.js [puerto]
// Doble de clamav-rest para tests/av/probar-91.js: responde con el contrato de benzino77/clamav-rest-api que usa 09
// (GET /api/v1/version y POST /api/v1/scan) sin levantar ClamAV (freshclam y clamd piden varios GB de RAM). El
// veredicto sale del contenido: la cadena de prueba EICAR (suelta o en un ZIP sin comprimir) es Eicar-Test-Signature;
// un ZIP con la marca de cifrado o un PDF con /Encrypt, Heuristics.Encrypted.*; el resto, limpio. El comportamiento
// del ClamAV real lo cubre tests/av/probar-09.js. Escribe una línea JSON por petición en la salida estándar.
'use strict';

const fs = require('fs');
const http = require('http');

if (!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv')) {
  console.error('clamav-falso.js solo se ejecuta dentro de un contenedor');
  process.exit(1);
}
const PUERTO = Number(process.argv[2] || 8080);
const MAX = 40 * 1024 * 1024;
// Solo un trozo de la firma, compuesto aquí: ningún archivo del repo la contiene entera (scripts/guardia-eicar.js).
const MARCA_EICAR = Buffer.from(['EICAR-STANDARD-', 'ANTIVIRUS-TEST-FILE'].join(''), 'latin1');
const ZIP_LOCAL = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function veredicto(cuerpo) {
  if (cuerpo.includes(MARCA_EICAR)) return ['Eicar-Test-Signature'];
  for (let p = cuerpo.indexOf(ZIP_LOCAL); p >= 0 && p + 8 <= cuerpo.length; p = cuerpo.indexOf(ZIP_LOCAL, p + 4)) {
    if (cuerpo.readUInt16LE(p + 6) & 1) return ['Heuristics.Encrypted.Zip'];
  }
  if (cuerpo.includes(Buffer.from('%PDF-')) && cuerpo.includes(Buffer.from('/Encrypt'))) return ['Heuristics.Encrypted.PDF'];
  return [];
}

function fechaClamav(d) {
  const dias = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const meses = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dos = (n) => String(n).padStart(2, '0');
  return `${dias[d.getUTCDay()]} ${meses[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} `
    + `${dos(d.getUTCHours())}:${dos(d.getUTCMinutes())}:${dos(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

function responder(res, codigo, cuerpo) {
  res.writeHead(codigo, { 'Content-Type': 'application/json', Connection: 'close' });
  res.end(JSON.stringify(cuerpo));
}

http.createServer((req, res) => {
  const trozos = [];
  let total = 0;
  req.on('data', (t) => {
    total += t.length;
    if (total <= MAX) trozos.push(t);
  });
  req.on('end', () => {
    const registro = { metodo: req.method, ruta: req.url, bytes: total };
    if (req.method === 'GET' && req.url === '/api/v1/version') {
      responder(res, 200, { success: true, data: { version: `ClamAV 1.5.4/99999/${fechaClamav(new Date())}` } });
    } else if (req.method === 'POST' && req.url === '/api/v1/scan') {
      if (total > MAX) {
        registro.veredicto = 'demasiado grande';
        responder(res, 413, { success: false, data: { error: 'File too large' } });
      } else {
        const virus = veredicto(Buffer.concat(trozos));
        registro.veredicto = virus.join(', ') || 'limpio';
        responder(res, 200, { success: true, data: { result: [{ name: 'archivo', is_infected: virus.length > 0, viruses: virus }] } });
      }
    } else {
      registro.veredicto = 'ruta desconocida';
      responder(res, 404, { success: false, data: { error: 'not found' } });
    }
    console.log(JSON.stringify(registro));
  });
}).listen(PUERTO, () => console.log(JSON.stringify({ escuchando: PUERTO })));
