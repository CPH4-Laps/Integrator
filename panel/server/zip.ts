import { deflateRawSync, inflateRawSync } from 'node:zlib';

// Lo justo de ZIP para cambiar los enlaces de un .xlsx (#981): lee el directorio central (sin ZIP64 ni cifrado; con
// cualquiera de los dos devuelve null y el archivo se sirve tal cual) y vuelve a empaquetar con deflate.
export type Entrada = { nombre: string; datos: Buffer };

const MAX_TOTAL = 64 * 1024 * 1024;

export function leerZip(zip: Buffer): Entrada[] | null {
  let fin = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      fin = i;
      break;
    }
  }
  if (fin < 0) return null;
  const total = zip.readUInt16LE(fin + 10);
  let p = zip.readUInt32LE(fin + 16);
  if (total === 0xffff || p === 0xffffffff) return null;
  const entradas: Entrada[] = [];
  let acumulado = 0;
  for (let k = 0; k < total; k++) {
    if (p + 46 > zip.length || zip.readUInt32LE(p) !== 0x02014b50) return null;
    const banderas = zip.readUInt16LE(p + 8);
    const metodo = zip.readUInt16LE(p + 10);
    const comprimido = zip.readUInt32LE(p + 20);
    const tamano = zip.readUInt32LE(p + 24);
    const largoNombre = zip.readUInt16LE(p + 28);
    const largoExtra = zip.readUInt16LE(p + 30);
    const largoComentario = zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    const nombre = zip.subarray(p + 46, p + 46 + largoNombre).toString('utf8');
    p += 46 + largoNombre + largoExtra + largoComentario;
    if (banderas & 1 || comprimido === 0xffffffff || tamano === 0xffffffff || local === 0xffffffff) return null;
    acumulado += tamano;
    if (acumulado > MAX_TOTAL || local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) return null;
    const inicio = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const crudo = zip.subarray(inicio, inicio + comprimido);
    let datos: Buffer;
    if (metodo === 0) datos = Buffer.from(crudo);
    else if (metodo === 8) datos = inflateRawSync(crudo, { maxOutputLength: Math.max(tamano, 1) });
    else return null;
    if (datos.length !== tamano) return null;
    entradas.push({ nombre, datos });
  }
  return entradas;
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function escribirZip(entradas: Entrada[], fecha = new Date()): Buffer {
  const locales: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const hora = (fecha.getHours() << 11) | (fecha.getMinutes() << 5) | Math.floor(fecha.getSeconds() / 2);
  const dia = ((fecha.getFullYear() - 1980) << 9) | ((fecha.getMonth() + 1) << 5) | fecha.getDate();
  for (const { nombre, datos } of entradas) {
    const n = Buffer.from(nombre, 'utf8');
    const comp = deflateRawSync(datos, { level: 9 });
    const crc = crc32(datos);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x0800, 6);
    h.writeUInt16LE(8, 8);
    h.writeUInt16LE(hora, 10);
    h.writeUInt16LE(dia, 12);
    h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(comp.length, 18);
    h.writeUInt32LE(datos.length, 22);
    h.writeUInt16LE(n.length, 26);
    locales.push(h, n, comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10);
    c.writeUInt16LE(hora, 12);
    c.writeUInt16LE(dia, 14);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(datos.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + comp.length;
  }
  const tamCentral = central.reduce((a, b) => a + b.length, 0);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(entradas.length, 8);
  fin.writeUInt16LE(entradas.length, 10);
  fin.writeUInt32LE(tamCentral, 12);
  fin.writeUInt32LE(offset, 16);
  return Buffer.concat([...locales, ...central, fin]);
}
