// DOCX con macros fake para las pruebas del antivirus (#48, decisión D6): un .docm cuyo word/vbaProject.bin es un
// OLE2 (Compound File Binary, MS-CFB) con un proyecto VBA mínimo (MS-OVBA) y un módulo vacío "Sub Hola()".
// No ejecuta nada ni contiene código malicioso; basta para que ClamAV con AlertOLE2Macros dé
// Heuristics.OLE2.ContainsMacros. Se genera en memoria, dentro de los contenedores de prueba.
'use strict';

const b = require('../../scripts/fake-mail/binarios');

const SECTOR = 512;
const MINI = 64;
const CORTE_MINI = 4096;
const FIN = 0xfffffffe;
const LIBRE = 0xffffffff;
const SECTOR_FAT = 0xfffffffd;
const SIN_ENTRADA = 0xffffffff;

// Contenedor comprimido de MS-OVBA (2.4.1) usando solo literales: cada bloque de 8 bytes va precedido de un byte
// de banderas a 0. Un solo chunk: los intermedios tendrían que descomprimir exactamente 4096 bytes y, con literales,
// 4096 bytes no caben en los 4098 de un chunk; aquí solo se comprimen streams pequeños.
function comprimirOvba(datos) {
  if (datos.length > 3640) throw new Error('comprimirOvba: como mucho 3640 bytes (un chunk)');
  const cuerpo = [];
  for (let j = 0; j < datos.length; j += 8) cuerpo.push(Buffer.from([0x00]), datos.subarray(j, j + 8));
  const datosChunk = Buffer.concat(cuerpo);
  const cabecera = Buffer.alloc(2);
  cabecera.writeUInt16LE(((datosChunk.length + 2 - 3) & 0x0fff) | (0b011 << 12) | 0x8000);
  return Buffer.concat([Buffer.from([0x01]), cabecera, datosChunk]);
}

function registro(id, datos) {
  const r = Buffer.alloc(6);
  r.writeUInt16LE(id, 0);
  r.writeUInt32LE(datos.length, 2);
  return Buffer.concat([r, datos]);
}
const u16 = (v) => { const x = Buffer.alloc(2); x.writeUInt16LE(v); return x; };
const u32 = (v) => { const x = Buffer.alloc(4); x.writeUInt32LE(v); return x; };
const latin1 = (t) => Buffer.from(t, 'latin1');
const utf16 = (t) => Buffer.from(t, 'utf16le');

// Stream "dir" (MS-OVBA 2.3.4.2), sin referencias y con un módulo.
function streamDir(modulo) {
  const version = Buffer.concat([u16(0x0009), u32(4), u32(1), u16(0)]);
  return Buffer.concat([
    registro(0x0001, u32(1)), // PROJECTSYSKIND: Win32
    registro(0x0002, u32(0x409)), // PROJECTLCID
    registro(0x0014, u32(0x409)), // PROJECTLCIDINVOKE
    registro(0x0003, u16(1252)), // PROJECTCODEPAGE
    registro(0x0004, latin1('VBAProject')), // PROJECTNAME
    registro(0x0005, Buffer.alloc(0)), registro(0x0040, Buffer.alloc(0)), // PROJECTDOCSTRING
    registro(0x0006, Buffer.alloc(0)), registro(0x003d, Buffer.alloc(0)), // PROJECTHELPFILEPATH
    registro(0x0007, u32(0)), // PROJECTHELPCONTEXT
    registro(0x0008, u32(0)), // PROJECTLIBFLAGS
    version, // PROJECTVERSION (Reserved = 4, major, minor)
    registro(0x000c, Buffer.alloc(0)), registro(0x003c, Buffer.alloc(0)), // PROJECTCONSTANTS
    registro(0x000f, u16(1)), // PROJECTMODULES: 1
    registro(0x0013, u16(0xffff)), // PROJECTCOOKIE
    registro(0x0019, latin1(modulo)), registro(0x0047, utf16(modulo)), // MODULENAME
    registro(0x001a, latin1(modulo)), registro(0x0032, utf16(modulo)), // MODULESTREAMNAME
    registro(0x001c, Buffer.alloc(0)), registro(0x0048, Buffer.alloc(0)), // MODULEDOCSTRING
    registro(0x0031, u32(0)), // MODULEOFFSET: el código fuente empieza al principio del stream
    registro(0x001e, u32(0)), // MODULEHELPCONTEXT
    registro(0x002c, u16(0xffff)), // MODULECOOKIE
    Buffer.concat([u16(0x0021), u32(0)]), // MODULETYPE: procedural
    Buffer.concat([u16(0x002b), u32(0)]), // fin del módulo
    Buffer.concat([u16(0x0010), u32(0)]), // fin de dir
  ]);
}

// Escritor MS-CFB v3 (sectores de 512 bytes, mini stream para lo que ocupe menos de 4096 bytes).
// entradas: [{ nombre, datos }] o [{ nombre, hijos: [...] }] bajo la raíz.
function cfb(entradas) {
  const nodos = [{ nombre: 'Root Entry', tipo: 5, hijos: [] }];
  const agregar = (lista, padre) => {
    for (const e of lista) {
      const nodo = { nombre: e.nombre, tipo: e.hijos ? 1 : 2, datos: e.datos, hijos: [] };
      nodos.push(nodo);
      padre.hijos.push(nodos.length - 1);
      if (e.hijos) agregar(e.hijos, nodo);
    }
  };
  agregar(entradas, nodos[0]);

  // Hermanos como árbol binario ordenado (longitud y luego mayúsculas), todo en negro: válido para los lectores.
  const comparar = (a, c) => (a.length - c.length) || (a.toUpperCase() < c.toUpperCase() ? -1 : a.toUpperCase() > c.toUpperCase() ? 1 : 0);
  for (const nodo of nodos) {
    nodo.izq = SIN_ENTRADA; nodo.der = SIN_ENTRADA; nodo.hijo = SIN_ENTRADA;
  }
  const arbol = (indices) => {
    if (!indices.length) return SIN_ENTRADA;
    const orden = [...indices].sort((x, y) => comparar(nodos[x].nombre, nodos[y].nombre));
    const medio = orden.length >> 1;
    const raiz = orden[medio];
    nodos[raiz].izq = arbol(orden.slice(0, medio));
    nodos[raiz].der = arbol(orden.slice(medio + 1));
    return raiz;
  };
  for (const nodo of nodos) nodo.hijo = arbol(nodo.hijos);

  // Mini stream
  const miniPartes = [];
  const miniFat = [];
  for (const nodo of nodos.filter((n) => n.tipo === 2 && n.datos.length < CORTE_MINI)) {
    const n = Math.ceil(nodo.datos.length / MINI);
    nodo.inicio = n ? miniFat.length : FIN;
    for (let i = 0; i < n; i++) miniFat.push(i === n - 1 ? FIN : miniFat.length + 1);
    const relleno = Buffer.alloc(n * MINI);
    nodo.datos.copy(relleno);
    miniPartes.push(relleno);
  }
  const miniStream = Buffer.concat(miniPartes);

  // Reparto de sectores: FAT, directorio, mini FAT, mini stream y streams grandes.
  const bloques = [];
  const reservar = (bytes) => {
    const n = Math.ceil(bytes / SECTOR);
    const inicio = bloques.length;
    for (let i = 0; i < n; i++) bloques.push(null);
    return { inicio: n ? inicio : FIN, n };
  };
  const nDir = Math.ceil(nodos.length / 4);
  const grandes = nodos.filter((n) => n.tipo === 2 && n.datos.length >= CORTE_MINI);
  const totalSinFat = nDir + Math.ceil(miniFat.length * 4 / SECTOR) + Math.ceil(miniStream.length / SECTOR)
    + grandes.reduce((s, n) => s + Math.ceil(n.datos.length / SECTOR), 0);
  let nFat = 1;
  while (nFat * (SECTOR / 4) < totalSinFat + nFat) nFat++;
  if (nFat > 109) throw new Error('cfb: demasiado grande para la DIFAT de la cabecera');

  const fat = reservar(nFat * SECTOR);
  const dir = reservar(nDir * SECTOR);
  const mfat = reservar(miniFat.length * 4);
  const mstream = reservar(miniStream.length);
  for (const nodo of grandes) nodo.bloque = reservar(nodo.datos.length);

  const tablaFat = new Array(nFat * (SECTOR / 4)).fill(LIBRE);
  const cadena = ({ inicio, n }) => { for (let i = 0; i < n; i++) tablaFat[inicio + i] = i === n - 1 ? FIN : inicio + i + 1; };
  for (let i = 0; i < nFat; i++) tablaFat[fat.inicio + i] = SECTOR_FAT;
  cadena(dir); cadena(mfat); cadena(mstream);
  for (const nodo of grandes) { cadena(nodo.bloque); nodo.inicio = nodo.bloque.inicio; }
  nodos[0].inicio = mstream.inicio;
  nodos[0].tam = miniStream.length;

  const sectores = Buffer.alloc(bloques.length * SECTOR);
  const escribir = (bloque, datos) => { if (bloque.n) datos.copy(sectores, bloque.inicio * SECTOR); };
  const bufFat = Buffer.alloc(nFat * SECTOR);
  tablaFat.forEach((v, i) => bufFat.writeUInt32LE(v >>> 0, i * 4));
  escribir(fat, bufFat);

  const bufDir = Buffer.alloc(nDir * SECTOR);
  nodos.forEach((nodo, i) => {
    const o = i * 128;
    const nombre = utf16(nodo.nombre);
    if (nombre.length > 62) throw new Error(`cfb: nombre demasiado largo: ${nodo.nombre}`);
    nombre.copy(bufDir, o);
    bufDir.writeUInt16LE(nombre.length + 2, o + 64);
    bufDir[o + 66] = nodo.tipo;
    bufDir[o + 67] = 1; // negro
    bufDir.writeUInt32LE(nodo.izq >>> 0, o + 68);
    bufDir.writeUInt32LE(nodo.der >>> 0, o + 72);
    bufDir.writeUInt32LE(nodo.hijo >>> 0, o + 76);
    const inicio = nodo.tipo === 1 ? 0 : (nodo.inicio ?? FIN);
    bufDir.writeUInt32LE(inicio >>> 0, o + 116);
    bufDir.writeUInt32LE(nodo.tipo === 5 ? nodo.tam : nodo.tipo === 2 ? nodo.datos.length : 0, o + 120);
  });
  for (let i = nodos.length; i < nDir * 4; i++) {
    bufDir.writeUInt32LE(SIN_ENTRADA, i * 128 + 68);
    bufDir.writeUInt32LE(SIN_ENTRADA, i * 128 + 72);
    bufDir.writeUInt32LE(SIN_ENTRADA, i * 128 + 76);
  }
  escribir(dir, bufDir);

  const bufMfat = Buffer.alloc(mfat.n * SECTOR, 0xff);
  miniFat.forEach((v, i) => bufMfat.writeUInt32LE(v >>> 0, i * 4));
  escribir(mfat, bufMfat);
  escribir(mstream, miniStream);
  for (const nodo of grandes) escribir(nodo.bloque, nodo.datos);

  const cab = Buffer.alloc(SECTOR, 0);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(cab, 0);
  cab.writeUInt16LE(0x003e, 24); // versión menor
  cab.writeUInt16LE(0x0003, 26); // versión 3
  cab.writeUInt16LE(0xfffe, 28); // little endian
  cab.writeUInt16LE(9, 30); // sectores de 512
  cab.writeUInt16LE(6, 32); // mini sectores de 64
  cab.writeUInt32LE(nFat, 44);
  cab.writeUInt32LE(dir.inicio, 48);
  cab.writeUInt32LE(CORTE_MINI, 56);
  cab.writeUInt32LE(mfat.n ? mfat.inicio : FIN, 60);
  cab.writeUInt32LE(mfat.n, 64);
  cab.writeUInt32LE(FIN, 68); // sin sectores DIFAT extra
  cab.writeUInt32LE(0, 72);
  for (let i = 0; i < 109; i++) cab.writeUInt32LE(i < nFat ? fat.inicio + i : LIBRE, 76 + i * 4);
  return Buffer.concat([cab, sectores]);
}

function vbaProjectBin() {
  const modulo = 'Module1';
  const fuente = latin1('Attribute VB_Name = "Module1"\r\nSub Hola()\r\n    \' macro fake de prueba: no hace nada\r\nEnd Sub\r\n');
  const proyecto = latin1('ID="{00000000-0000-0000-0000-000000000000}"\r\nModule=Module1\r\nName="VBAProject"\r\n'
    + 'HelpContextID="0"\r\nVersionCompatible32="393222000"\r\nCMG=""\r\nDPB=""\r\nGC=""\r\n\r\n[Host Extender Info]\r\n'
    + '&H00000001={3832D640-CF90-11CF-8E43-00A0C911005A};VBE;&H00000000\r\n');
  return cfb([
    { nombre: 'PROJECT', datos: proyecto },
    { nombre: 'VBA', hijos: [
      { nombre: '_VBA_PROJECT', datos: Buffer.from([0xcc, 0x61, 0xff, 0xff, 0x00, 0x00, 0x00]) },
      { nombre: 'dir', datos: comprimirOvba(streamDir(modulo)) },
      { nombre: modulo, datos: comprimirOvba(fuente) },
    ] },
  ]);
}

function docmConMacros() {
  const xml = (t) => Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${t}`, 'utf8');
  return b.zip([
    { nombre: '[Content_Types].xml', datos: xml('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>') },
    { nombre: '_rels/.rels', datos: xml('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>') },
    { nombre: 'word/document.xml', datos: xml('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + '<w:body><w:p><w:r><w:t>Documento fake con una macro vacía (example.test)</w:t></w:r></w:p></w:body></w:document>') },
    { nombre: 'word/_rels/document.xml.rels', datos: xml('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>') },
    { nombre: 'word/vbaProject.bin', datos: vbaProjectBin() },
  ]);
}

module.exports = { docmConMacros, vbaProjectBin, cfb, comprimirOvba };
