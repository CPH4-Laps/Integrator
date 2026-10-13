'use strict';
// Adjuntos TIFF fake para la mitigación de #661 (libtiff vulnerable en la imagen de n8n): un TIFF válido sin texto, uno
// con texto, el mismo formato disfrazado de PNG, uno multipágina, uno malformado y un BigTIFF. Ninguno es un exploit:
// el malformado es solo una cabecera con un directorio truncado y desplazamientos fuera del archivo. Deterministas y sin
// datos reales. `ocr` es lo que «lee» glm-ocr falso y `vision` el JSON de qwen3.5:4b falso para las imágenes de control.
// Uso: node tests/tika/archivos-tiff.js <directorio>  (escribe los archivos y saca su manifiesto en JSON)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const b = require('../../scripts/fake-mail/binarios');

function hoja(ancho, alto, lineas) {
  const l = b.lienzo(ancho, alto, 255);
  lineas.forEach((t, i) => b.texto(l, 40, 40 + i * 110, t, 6, 0));
  return l;
}
function formas(ancho, alto, n) {
  const l = b.lienzo(ancho, alto, 236);
  for (let k = 0; k <= n; k++) b.rectangulo(l, 20 + k * 50, 30 + (k % 3) * 50, 36, 110 - k * 6, 50 + k * 25);
  return l;
}

// TIFF baseline de 8 bits en gris con una página (IFD) por lienzo, encadenadas.
function tiffPaginas(lienzos) {
  const etiquetas = (l, datos) => [[256, 3, l.ancho], [257, 3, l.alto], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, datos],
    [277, 3, 1], [278, 3, l.alto], [279, 4, l.ancho * l.alto]];
  const partes = [Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0])];
  let p = 8;
  lienzos.forEach((l, i) => {
    const n = etiquetas(l, 0).length;
    const tamIfd = 2 + n * 12 + 4;
    const datos = p + tamIfd;
    const siguiente = i + 1 < lienzos.length ? datos + l.ancho * l.alto : 0;
    const ifd = Buffer.alloc(tamIfd);
    ifd.writeUInt16LE(n, 0);
    etiquetas(l, datos).forEach(([etiqueta, tipo, valor], k) => {
      const q = 2 + k * 12;
      ifd.writeUInt16LE(etiqueta, q);
      ifd.writeUInt16LE(tipo, q + 2);
      ifd.writeUInt32LE(1, q + 4);
      if (tipo === 3) ifd.writeUInt16LE(valor, q + 8);
      else ifd.writeUInt32LE(valor, q + 8);
    });
    ifd.writeUInt32LE(siguiente, tamIfd - 4);
    partes.push(ifd, Buffer.from(l.px));
    p = datos + l.ancho * l.alto;
  });
  return Buffer.concat(partes);
}

// Cabecera TIFF correcta y un directorio que dice tener 9 entradas pero se corta en la tercera: ancho 0, alto 65535 y
// la tira de datos fuera del archivo. Ningún lector debería sacar nada de aquí.
function tiffMalformado() {
  const ifd = Buffer.alloc(2 + 3 * 12);
  ifd.writeUInt16LE(9, 0);
  [[256, 3, 0], [257, 3, 65535], [273, 4, 0x7ffffff0]].forEach(([etiqueta, tipo, valor], k) => {
    const q = 2 + k * 12;
    ifd.writeUInt16LE(etiqueta, q);
    ifd.writeUInt16LE(tipo, q + 2);
    ifd.writeUInt32LE(1, q + 4);
    if (tipo === 3) ifd.writeUInt16LE(valor, q + 8);
    else ifd.writeUInt32LE(valor, q + 8);
  });
  return Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]), ifd, Buffer.from('TIFF FICTICIO TRUNCADO #661 ', 'latin1')]);
}

// BigTIFF (versión 43): cabecera y nada más útil.
const bigTiff = () => Buffer.concat([Buffer.from([0x49, 0x49, 0x2b, 0, 8, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0, 0]),
  Buffer.from('BIGTIFF FICTICIO #661 '.repeat(4), 'latin1')]);
// El mismo en big-endian (MM\0+, #687).
const bigTiffMm = () => Buffer.concat([Buffer.from([0x4d, 0x4d, 0, 0x2b, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16]),
  Buffer.from('BIGTIFF MM FICTICIO #687 '.repeat(4), 'latin1')]);

const vision = (descripcion, texto_visible = '') => JSON.stringify({ descripcion, texto_visible });
const TEXTO_TIFF = ['RECIBO TIFF NO. 4401', 'FECHA: 13/10/2026', 'TOTAL $ 12.000'];
const TEXTO_DISFRAZADO = ['FACTURA DISFRAZADA', 'NO. FD-2026-0661', 'TOTAL $ 66.100'];
const PAGINA_1 = ['PAGINA UNO DEL TIFF', 'PEDIDO NO. 7001', 'TOTAL $ 1.000'];
const PAGINA_2 = ['PAGINA DOS DEL TIFF', 'PEDIDO NO. 7002', 'TOTAL $ 2.000'];

function archivos() {
  const a = {};
  const poner = (nombre, datos, extra = {}) => { a[nombre] = { datos, ...extra }; };
  // TIFF válido sin texto: el OCR (Tesseract) no lee nada y pasa a la visión, que lo bloquea.
  poner('plano.tif', tiffPaginas([formas(600, 400, 4)]), { formato: 'tiff' });
  // TIFF válido con texto: lo lee Tesseract en Tika.
  poner('recibo.tif', tiffPaginas([hoja(1000, 420, TEXTO_TIFF)]), { formato: 'tiff', texto: TEXTO_TIFF });
  // TIFF con nombre y MIME de PNG: el tipo sale de los magic bytes.
  poner('factura-disfrazada.png', tiffPaginas([hoja(1000, 420, TEXTO_DISFRAZADO)]), { formato: 'tiff', texto: TEXTO_DISFRAZADO, mime: 'image/png' });
  poner('foto-disfrazada.png', tiffPaginas([formas(620, 400, 3)]), { formato: 'tiff', mime: 'image/png' });
  // Dos páginas encadenadas.
  poner('multipagina.tif', tiffPaginas([hoja(1000, 420, PAGINA_1), hoja(1000, 420, PAGINA_2)]), { formato: 'tiff', texto: PAGINA_1, texto2: PAGINA_2 });
  poner('malformado.tif', tiffMalformado(), { formato: 'tiff' });
  poner('grande.tif', bigTiff(), { formato: 'bigtiff' });
  poner('grande-mm.tif', bigTiffMm(), { formato: 'bigtiff' });
  // Controles: siguen pasando por GraphicsMagick (JPEG y PNG de verdad).
  poner('control.png', b.png(formas(640, 480, 2)), { formato: 'png', medidas: '640x480', ocr: '', vision: vision('Formas grises sobre fondo claro (control PNG).') });
  poner('control-2.png', b.png(formas(660, 480, 5)), { formato: 'png', medidas: '660x480', ocr: '', vision: vision('Formas grises (control PNG del correo mixto).') });
  for (const x of Object.values(a)) x.sha256 = crypto.createHash('sha256').update(x.datos).digest('hex');
  return a;
}

module.exports = { archivos, tiffPaginas, TEXTO_TIFF, TEXTO_DISFRAZADO, PAGINA_1, PAGINA_2 };

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { console.error('Uso: node tests/tika/archivos-tiff.js <directorio>'); process.exit(2); }
  fs.mkdirSync(dir, { recursive: true });
  const manifiesto = {};
  for (const [nombre, x] of Object.entries(archivos())) {
    fs.writeFileSync(path.join(dir, nombre), x.datos);
    const { datos, ...resto } = x;
    manifiesto[nombre] = { bytes: datos.length, magic: datos.subarray(0, 8).toString('hex'), ...resto };
  }
  console.log(JSON.stringify(manifiesto, null, 2));
}
