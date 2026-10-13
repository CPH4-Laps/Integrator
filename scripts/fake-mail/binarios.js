// Formatos binarios mínimos para los adjuntos fake (PNG, JPEG, PDF, ZIP, DOCX, XLSX, ICS), sin dependencias.
// Todo es determinista en cualquier máquina: el deflate es propio (no el zlib de Node, cuya salida puede
// variar entre versiones o CPU) y no se usa Date ni Math.random.
'use strict';

const crypto = require('crypto');

// ---------------------------------------------------------------------------
// CRC32, Adler-32 y deflate con Huffman fijo
// ---------------------------------------------------------------------------

const TABLA_CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crcByte = (crc, b) => (TABLA_CRC[(crc ^ b) & 0xff] ^ (crc >>> 8)) >>> 0;

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcByte(c, b);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(buf) {
  let a = 1;
  let b = 0;
  for (const x of buf) {
    a = (a + x) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

class EscritorBits {
  constructor() { this.bytes = []; this.acum = 0; this.n = 0; }
  // Bits menos significativos primero (orden de deflate).
  bits(valor, cantidad) {
    for (let i = 0; i < cantidad; i++) {
      this.acum |= ((valor >>> i) & 1) << this.n;
      if (++this.n === 8) { this.bytes.push(this.acum); this.acum = 0; this.n = 0; }
    }
  }
  // Códigos Huffman: el bit más significativo va primero.
  codigo(valor, longitud) {
    for (let i = longitud - 1; i >= 0; i--) this.bits((valor >>> i) & 1, 1);
  }
  fin() { if (this.n) this.bytes.push(this.acum); return Buffer.from(this.bytes); }
}

const LONGITUDES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const EXTRA_LONGITUD = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];

function simboloFijo(w, s) {
  if (s < 144) w.codigo(0x30 + s, 8);
  else if (s < 256) w.codigo(0x190 + s - 144, 9);
  else if (s < 280) w.codigo(s - 256, 7);
  else w.codigo(0xc0 + s - 280, 8);
}

// Deflate de un solo bloque con Huffman fijo: literales y repeticiones del byte anterior (distancia 1).
// Comprime bien las zonas planas de imágenes y es idéntico en cualquier plataforma.
function deflateFijo(datos) {
  const w = new EscritorBits();
  w.bits(1, 1);
  w.bits(1, 2);
  let i = 0;
  while (i < datos.length) {
    simboloFijo(w, datos[i]);
    let r = 0;
    while (r < 258 && i + 1 + r < datos.length && datos[i + 1 + r] === datos[i]) r++;
    if (r >= 3) {
      let k = LONGITUDES.length - 1;
      while (LONGITUDES[k] > r) k--;
      simboloFijo(w, 257 + k);
      w.bits(r - LONGITUDES[k], EXTRA_LONGITUD[k]);
      w.codigo(0, 5);
      i += 1 + r;
    } else {
      i += 1;
    }
  }
  simboloFijo(w, 256);
  return w.fin();
}

function zlibFijo(datos) {
  const cola = Buffer.alloc(4);
  cola.writeUInt32BE(adler32(datos));
  return Buffer.concat([Buffer.from([0x78, 0x01]), deflateFijo(datos), cola]);
}

// ---------------------------------------------------------------------------
// Lienzo en escala de grises y fuente de mapa de bits 5x7
// ---------------------------------------------------------------------------

const FUENTE = {
  0: [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e], 1: [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  2: [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f], 3: [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  4: [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02], 5: [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  6: [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e], 7: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  8: [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e], 9: [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  A: [0x0e, 0x11, 0x11, 0x11, 0x1f, 0x11, 0x11], B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e], D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f], F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f], H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e], J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11], L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11], N: [0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e], P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d], R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e], T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e], V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x15, 0x0a], X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x11, 0x0a, 0x04, 0x04, 0x04], Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  ' ': [0, 0, 0, 0, 0, 0, 0], '.': [0, 0, 0, 0, 0, 0x0c, 0x0c], ',': [0, 0, 0, 0, 0x0c, 0x04, 0x08],
  ':': [0, 0x0c, 0x0c, 0, 0x0c, 0x0c, 0], '-': [0, 0, 0, 0x1f, 0, 0, 0], '/': [0, 0x01, 0x02, 0x04, 0x08, 0x10, 0],
  $: [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04], '%': [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
  '#': [0x0a, 0x0a, 0x1f, 0x0a, 0x1f, 0x0a, 0x0a], '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
};

function lienzo(ancho, alto, fondo = 255) {
  return { ancho, alto, px: new Uint8Array(ancho * alto).fill(fondo) };
}

function rectangulo(l, x, y, w, h, valor) {
  for (let j = Math.max(0, y); j < Math.min(l.alto, y + h); j++) {
    for (let i = Math.max(0, x); i < Math.min(l.ancho, x + w); i++) l.px[j * l.ancho + i] = valor;
  }
}

// Texto en mayúsculas sin tildes (la fuente solo tiene A-Z, dígitos y algo de puntuación).
function texto(l, x, y, cadena, escala = 2, valor = 0) {
  const limpio = cadena.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  let cx = x;
  for (const ch of limpio) {
    const glifo = FUENTE[ch] || FUENTE[' '];
    glifo.forEach((fila, j) => {
      for (let i = 0; i < 5; i++) if (fila & (0x10 >> i)) rectangulo(l, cx + i * escala, y + j * escala, escala, escala, valor);
    });
    cx += 6 * escala;
  }
}

// Zona de ruido determinista: hace que la imagen no comprima y fija su tamaño en bytes.
function ruido(l, x, y, w, h, bytes) {
  let k = 0;
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) l.px[j * l.ancho + i] = bytes(k++);
}

// ---------------------------------------------------------------------------
// PNG (escala de grises de 8 bits o RGBA)
// ---------------------------------------------------------------------------

function trozoPng(tipo, datos) {
  const largo = Buffer.alloc(4);
  largo.writeUInt32BE(datos.length);
  const cuerpo = Buffer.concat([Buffer.from(tipo, 'latin1'), datos]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(cuerpo));
  return Buffer.concat([largo, cuerpo, crc]);
}

function png(l, { rgba = null } = {}) {
  const canales = rgba ? 4 : 1;
  const filas = Buffer.alloc((l.ancho * canales + 1) * l.alto);
  for (let j = 0; j < l.alto; j++) {
    const base = j * (l.ancho * canales + 1);
    for (let i = 0; i < l.ancho; i++) {
      if (rgba) rgba.forEach((v, c) => { filas[base + 1 + i * 4 + c] = v; });
      else filas[base + 1 + i] = l.px[j * l.ancho + i];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(l.ancho, 0);
  ihdr.writeUInt32BE(l.alto, 4);
  ihdr[8] = 8;
  ihdr[9] = rgba ? 6 : 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    trozoPng('IHDR', ihdr),
    trozoPng('IDAT', zlibFijo(filas)),
    trozoPng('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// JPEG baseline en escala de grises (tablas estándar del anexo K)
// ---------------------------------------------------------------------------

const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];
const CUANT_LUMINANCIA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29,
  51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98,
  112, 100, 103, 99];
const DC_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_VALORES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const AC_VALORES = [0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14,
  0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17,
  0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76,
  0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2,
  0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6,
  0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
  0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa];

function tablaHuffman(bits, valores) {
  const tabla = {};
  let codigo = 0;
  let k = 0;
  for (let largo = 1; largo <= 16; largo++) {
    for (let n = 0; n < bits[largo - 1]; n++) tabla[valores[k++]] = { codigo: codigo++, largo };
    codigo <<= 1;
  }
  return tabla;
}

class EscritorJpeg {
  constructor() { this.bytes = []; this.acum = 0; this.n = 0; }
  escribir(valor, largo) {
    for (let i = largo - 1; i >= 0; i--) {
      this.acum = (this.acum << 1) | ((valor >>> i) & 1);
      if (++this.n === 8) {
        this.bytes.push(this.acum);
        if (this.acum === 0xff) this.bytes.push(0);
        this.acum = 0;
        this.n = 0;
      }
    }
  }
  fin() { while (this.n) this.escribir(1, 1); return Buffer.from(this.bytes); }
}

const categoria = (v) => (v === 0 ? 0 : Math.floor(Math.log2(Math.abs(v))) + 1);

function jpegGris(l, calidad = 90) {
  const escala = calidad < 50 ? 5000 / calidad : 200 - 2 * calidad;
  const q = CUANT_LUMINANCIA.map((v) => Math.min(255, Math.max(1, Math.floor((v * escala + 50) / 100))));
  const dc = tablaHuffman(DC_BITS, DC_VALORES);
  const ac = tablaHuffman(AC_BITS, AC_VALORES);
  if (AC_VALORES.length !== 162) throw new Error('Tabla AC de JPEG incompleta');
  const cosenos = [];
  for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) cosenos[x * 8 + u] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  const cu = (u) => (u === 0 ? Math.SQRT1_2 : 1);

  const w = new EscritorJpeg();
  const valorEn = (x, y) => l.px[Math.min(l.alto - 1, y) * l.ancho + Math.min(l.ancho - 1, x)] - 128;
  let dcAnterior = 0;
  const bloque = new Float64Array(64);
  for (let by = 0; by < l.alto; by += 8) {
    for (let bx = 0; bx < l.ancho; bx += 8) {
      for (let v = 0; v < 8; v++) {
        for (let u = 0; u < 8; u++) {
          let s = 0;
          for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) s += valorEn(bx + x, by + y) * cosenos[x * 8 + u] * cosenos[y * 8 + v];
          bloque[v * 8 + u] = Math.round((0.25 * cu(u) * cu(v) * s) / q[v * 8 + u]);
        }
      }
      const diff = bloque[0] - dcAnterior;
      dcAnterior = bloque[0];
      const cat = categoria(diff);
      w.escribir(dc[cat].codigo, dc[cat].largo);
      if (cat) w.escribir(diff < 0 ? diff + (1 << cat) - 1 : diff, cat);
      let ceros = 0;
      for (let k = 1; k < 64; k++) {
        const c = bloque[ZIGZAG[k]];
        if (c === 0) { ceros++; continue; }
        while (ceros > 15) { w.escribir(ac[0xf0].codigo, ac[0xf0].largo); ceros -= 16; }
        const catAc = categoria(c);
        const sim = (ceros << 4) | catAc;
        w.escribir(ac[sim].codigo, ac[sim].largo);
        w.escribir(c < 0 ? c + (1 << catAc) - 1 : c, catAc);
        ceros = 0;
      }
      if (ceros) w.escribir(ac[0].codigo, ac[0].largo);
    }
  }

  const segmento = (marca, cuerpo) => {
    const cab = Buffer.alloc(4);
    cab.writeUInt16BE(marca, 0);
    cab.writeUInt16BE(cuerpo.length + 2, 2);
    return Buffer.concat([cab, cuerpo]);
  };
  const dht = (clase, bits, valores) => Buffer.from([clase, ...bits, ...valores]);
  const sof = Buffer.alloc(9);
  sof[0] = 8;
  sof.writeUInt16BE(l.alto, 1);
  sof.writeUInt16BE(l.ancho, 3);
  sof[5] = 1; sof[6] = 1; sof[7] = 0x11; sof[8] = 0;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segmento(0xffe0, Buffer.from([0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])),
    segmento(0xffdb, Buffer.from([0, ...ZIGZAG.map((i) => q[i])])),
    segmento(0xffc0, sof),
    segmento(0xffc4, Buffer.concat([dht(0x00, DC_BITS, DC_VALORES), dht(0x10, AC_BITS, AC_VALORES)])),
    segmento(0xffda, Buffer.from([1, 1, 0, 0, 63, 0])),
    w.fin(),
    Buffer.from([0xff, 0xd9]),
  ]);
}

// ---------------------------------------------------------------------------
// PDF 1.4 mínimo (texto con Helvetica, imagen escaneada y cifrado estándar RC4 de 40 bits)
// ---------------------------------------------------------------------------

const RELLENO_PDF = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
const md5 = (...partes) => crypto.createHash('md5').update(Buffer.concat(partes)).digest();

function rc4(clave, datos) {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + clave[i % clave.length]) & 0xff;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const salida = Buffer.alloc(datos.length);
  for (let k = 0, i = 0, j = 0; k < datos.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    [s[i], s[j]] = [s[j], s[i]];
    salida[k] = datos[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return salida;
}

const rellenarClave = (clave) => Buffer.concat([Buffer.from(clave, 'latin1'), RELLENO_PDF]).subarray(0, 32);
const escaparPdf = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

// objetos: lista de { dic, flujo? } numerados desde 1; el 1 es el catálogo.
function pdf(objetos, { id, claveUsuario = null, claveDueno = null } = {}) {
  const idBuf = Buffer.from(id, 'hex');
  let cifrado = null;
  let claveArchivo = null;
  if (claveUsuario != null) {
    const p = -44;
    const o = rc4(md5(rellenarClave(claveDueno ?? claveUsuario)).subarray(0, 5), rellenarClave(claveUsuario));
    const pBuf = Buffer.alloc(4);
    pBuf.writeInt32LE(p);
    claveArchivo = md5(rellenarClave(claveUsuario), o, pBuf, idBuf).subarray(0, 5);
    const u = rc4(claveArchivo, RELLENO_PDF);
    cifrado = `<< /Filter /Standard /V 1 /R 2 /O <${o.toString('hex')}> /U <${u.toString('hex')}> /P ${p} >>`;
  }
  const todos = cifrado ? [...objetos, { dic: cifrado, sinCifrar: true }] : objetos;

  const partes = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const desplazamientos = [];
  let posicion = partes[0].length;
  todos.forEach((obj, indice) => {
    const numero = indice + 1;
    let flujo = obj.flujo || null;
    if (flujo && claveArchivo && !obj.sinCifrar) {
      const extra = Buffer.from([numero & 0xff, (numero >> 8) & 0xff, (numero >> 16) & 0xff, 0, 0]);
      flujo = rc4(md5(claveArchivo, extra).subarray(0, 10), flujo);
    }
    const cuerpo = flujo
      ? Buffer.concat([Buffer.from(`${numero} 0 obj\n${obj.dic.replace('/Length ?', `/Length ${flujo.length}`)}\nstream\n`, 'latin1'), flujo, Buffer.from('\nendstream\nendobj\n', 'latin1')])
      : Buffer.from(`${numero} 0 obj\n${obj.dic}\nendobj\n`, 'latin1');
    desplazamientos.push(posicion);
    partes.push(cuerpo);
    posicion += cuerpo.length;
  });
  const xref = [`xref\n0 ${todos.length + 1}\n0000000000 65535 f \n`, ...desplazamientos.map((d) => `${String(d).padStart(10, '0')} 00000 n \n`)].join('');
  const trailer = `trailer\n<< /Size ${todos.length + 1} /Root 1 0 R /ID [<${id}> <${id}>]${cifrado ? ` /Encrypt ${todos.length} 0 R` : ''} >>\nstartxref\n${posicion}\n%%EOF\n`;
  partes.push(Buffer.from(xref + trailer, 'latin1'));
  return Buffer.concat(partes);
}

// Página A4 con texto. lineas: [{ x, y, tam, texto, negrita? }]; rayas: [[x1, y1, x2, y2]].
function pdfTexto({ lineas, rayas = [] }, opciones) {
  const ops = [];
  for (const [x1, y1, x2, y2] of rayas) ops.push(`${x1} ${y1} m ${x2} ${y2} l S`);
  for (const l of lineas) ops.push(`BT /${l.negrita ? 'F2' : 'F1'} ${l.tam || 10} Tf ${l.x} ${l.y} Td (${escaparPdf(l.texto)}) Tj ET`);
  const contenido = Buffer.from(ops.join('\n'), 'latin1');
  return pdf([
    { dic: '<< /Type /Catalog /Pages 2 0 R >>' },
    { dic: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { dic: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>' },
    { dic: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
    { dic: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>' },
    { dic: '<< /Length ? >>', flujo: contenido },
  ], opciones);
}

// Página A4 que solo contiene una imagen en escala de grises (simula un escaneo, sin capa de texto).
function pdfImagen(l, opciones) {
  const contenido = Buffer.from('q 595 0 0 842 0 0 cm /Im1 Do Q', 'latin1');
  return pdf([
    { dic: '<< /Type /Catalog /Pages 2 0 R >>' },
    { dic: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { dic: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>' },
    { dic: `<< /Type /XObject /Subtype /Image /Width ${l.ancho} /Height ${l.alto} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ? >>`, flujo: zlibFijo(Buffer.from(l.px)) },
    { dic: '<< /Length ? >>', flujo: contenido },
  ], opciones);
}

// Escaneo de varias páginas A4: una imagen en escala de grises por página, sin capa de texto.
function pdfImagenes(lienzos, opciones) {
  const n = lienzos.length;
  const pagina = (i) => 3 + i * 3;
  return pdf([
    { dic: '<< /Type /Catalog /Pages 2 0 R >>' },
    { dic: `<< /Type /Pages /Kids [${lienzos.map((_, i) => `${pagina(i)} 0 R`).join(' ')}] /Count ${n} >>` },
    ...lienzos.flatMap((l, i) => [
      { dic: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 ${pagina(i) + 1} 0 R >> >> /Contents ${pagina(i) + 2} 0 R >>` },
      { dic: `<< /Type /XObject /Subtype /Image /Width ${l.ancho} /Height ${l.alto} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ? >>`, flujo: zlibFijo(Buffer.from(l.px)) },
      { dic: '<< /Length ? >>', flujo: Buffer.from('q 595 0 0 842 0 0 cm /Im1 Do Q', 'latin1') },
    ]),
  ], opciones);
}

// TIFF baseline en escala de grises de 8 bits, sin comprimir (una tira).
function tiffGris(l) {
  const entradas = [[256, 3, l.ancho], [257, 3, l.alto], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, 0], [277, 3, 1],
    [278, 3, l.alto], [279, 4, l.ancho * l.alto]];
  const ifd = Buffer.alloc(2 + entradas.length * 12 + 4);
  const inicioDatos = 8 + ifd.length;
  ifd.writeUInt16LE(entradas.length, 0);
  entradas.forEach(([etiqueta, tipo, valor], i) => {
    const p = 2 + i * 12;
    ifd.writeUInt16LE(etiqueta, p);
    ifd.writeUInt16LE(tipo, p + 2);
    ifd.writeUInt32LE(1, p + 4);
    if (tipo === 3) ifd.writeUInt16LE(valor, p + 8);
    else ifd.writeUInt32LE(etiqueta === 273 ? inicioDatos : valor, p + 8);
  });
  const cabecera = Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]);
  return Buffer.concat([cabecera, ifd, Buffer.from(l.px)]);
}

// ---------------------------------------------------------------------------
// ZIP (sin compresión) con cifrado tradicional PKWARE opcional
// ---------------------------------------------------------------------------

const HORA_DOS = (10 << 11);
const FECHA_DOS = ((2026 - 1980) << 9) | (10 << 5) | 15;

// entradas: [{ nombre, datos }]. clave: contraseña ZipCrypto. relleno(i): bytes deterministas para la cabecera cifrada.
function zip(entradas, { clave = null, relleno = null } = {}) {
  const locales = [];
  const centrales = [];
  let posicion = 0;
  for (const e of entradas) {
    const nombre = Buffer.from(e.nombre, 'utf8');
    const crc = crc32(e.datos);
    let datos = e.datos;
    if (clave) {
      const k = [0x12345678, 0x23456789, 0x34567890];
      const actualizar = (b) => {
        k[0] = crcByte(k[0], b);
        k[1] = (Math.imul((k[1] + (k[0] & 0xff)) >>> 0, 134775813) + 1) >>> 0;
        k[2] = crcByte(k[2], k[1] >>> 24);
      };
      for (const b of Buffer.from(clave, 'latin1')) actualizar(b);
      const cifrar = (b) => {
        const t = (k[2] | 2) & 0xffff;
        const c = b ^ ((Math.imul(t, t ^ 1) >>> 8) & 0xff);
        actualizar(b);
        return c;
      };
      const cabecera = Buffer.from(Array.from({ length: 12 }, (_, i) => (i === 11 ? crc >>> 24 : relleno(i))));
      datos = Buffer.from([...cabecera, ...e.datos].map(cifrar));
    }
    const banderas = (clave ? 0x0001 : 0) | 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(banderas, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(HORA_DOS, 10);
    local.writeUInt16LE(FECHA_DOS, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(datos.length, 18);
    local.writeUInt32LE(e.datos.length, 22);
    local.writeUInt16LE(nombre.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(banderas, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(HORA_DOS, 12);
    central.writeUInt16LE(FECHA_DOS, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(datos.length, 20);
    central.writeUInt32LE(e.datos.length, 24);
    central.writeUInt16LE(nombre.length, 28);
    central.writeUInt32LE(posicion, 42);
    locales.push(local, nombre, datos);
    centrales.push(central, nombre);
    posicion += 30 + nombre.length + datos.length;
  }
  const directorio = Buffer.concat(centrales);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(entradas.length, 8);
  fin.writeUInt16LE(entradas.length, 10);
  fin.writeUInt32LE(directorio.length, 12);
  fin.writeUInt32LE(posicion, 16);
  return Buffer.concat([...locales, directorio, fin]);
}

// ---------------------------------------------------------------------------
// OOXML (DOCX y XLSX) e ICS
// ---------------------------------------------------------------------------

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const escaparXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const REL_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function docx(parrafos, filas) {
  const celda = (t) => `<w:tc><w:p><w:r><w:t xml:space="preserve">${escaparXml(t)}</w:t></w:r></w:p></w:tc>`;
  const documento = `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`
    + parrafos.map((p) => `<w:p><w:r><w:t xml:space="preserve">${escaparXml(p)}</w:t></w:r></w:p>`).join('')
    + `<w:tbl>${filas.map((f) => `<w:tr>${f.map(celda).join('')}</w:tr>`).join('')}</w:tbl><w:sectPr/></w:body></w:document>`;
  return zip([
    { nombre: '[Content_Types].xml', datos: Buffer.from(`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) },
    { nombre: '_rels/.rels', datos: Buffer.from(`${XML}<Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${REL_DOC}/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { nombre: 'word/document.xml', datos: Buffer.from(documento) },
  ]);
}

function xlsx(hoja, filas) {
  const columna = (i) => String.fromCharCode(65 + i);
  const celda = (v, i, r) => (typeof v === 'number'
    ? `<c r="${columna(i)}${r}"><v>${v}</v></c>`
    : `<c r="${columna(i)}${r}" t="inlineStr"><is><t>${escaparXml(v)}</t></is></c>`);
  const datos = filas.map((f, j) => `<row r="${j + 1}">${f.map((v, i) => celda(v, i, j + 1)).join('')}</row>`).join('');
  return zip([
    { nombre: '[Content_Types].xml', datos: Buffer.from(`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`) },
    { nombre: '_rels/.rels', datos: Buffer.from(`${XML}<Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${REL_DOC}/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { nombre: 'xl/workbook.xml', datos: Buffer.from(`${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL_DOC}"><sheets><sheet name="${escaparXml(hoja)}" sheetId="1" r:id="rId1"/></sheets></workbook>`) },
    { nombre: 'xl/_rels/workbook.xml.rels', datos: Buffer.from(`${XML}<Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${REL_DOC}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`) },
    { nombre: 'xl/worksheets/sheet1.xml', datos: Buffer.from(`${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${datos}</sheetData></worksheet>`) },
  ]);
}

function ics({ uid, inicio, fin, resumen, lugar, descripcion }) {
  const escaparIcs = (s) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  return Buffer.from([
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//mailhub//fixtures fake//ES', 'METHOD:PUBLISH',
    'BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20261015T150000Z', `DTSTART:${inicio}`, `DTEND:${fin}`,
    `SUMMARY:${escaparIcs(resumen)}`, `LOCATION:${escaparIcs(lugar)}`, `DESCRIPTION:${escaparIcs(descripcion)}`,
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n'), 'utf8');
}

module.exports = {
  crc32, zlibFijo, lienzo, rectangulo, texto, ruido, png, jpegGris, pdfTexto, pdfImagen, pdfImagenes, tiffGris, zip, docx, xlsx, ics,
};
