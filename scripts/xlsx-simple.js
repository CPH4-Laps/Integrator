'use strict';
// Escritor mínimo de .xlsx (SpreadsheetML dentro de un ZIP) sin dependencias, para scripts/informe-temas.js (#792).
// Solo lo necesario: varias hojas, texto en línea (inlineStr), números, estilos fijos (cabecera, enlace, ajuste, título),
// anchos de columna, autofiltro, fila de cabecera fija e hipervínculos externos. El ZIP usa deflate de zlib (Node 18+).
//
//   escribirXlsx(ruta, [{ nombre, filas: [[celda...]...], anchos: [n...], cabecera: índice de fila (0) o null,
//                         filtro: { desde, hasta, columnas } o null }])
//   celda: null | número | texto | { v, estilo: 'cabecera'|'enlace'|'ajuste'|'titulo', enlace: 'https://...' }

const fs = require('fs');
const zlib = require('zlib');

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(archivos) {
  const locales = [];
  const central = [];
  let offset = 0;
  const ahora = new Date();
  const hora = (ahora.getHours() << 11) | (ahora.getMinutes() << 5) | Math.floor(ahora.getSeconds() / 2);
  const fecha = ((ahora.getFullYear() - 1980) << 9) | ((ahora.getMonth() + 1) << 5) | ahora.getDate();
  for (const { nombre, datos } of archivos) {
    const n = Buffer.from(nombre, 'utf8');
    const crudo = Buffer.isBuffer(datos) ? datos : Buffer.from(datos, 'utf8');
    const comp = zlib.deflateRawSync(crudo, { level: 9 });
    const crc = crc32(crudo);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt16LE(hora, 10); h.writeUInt16LE(fecha, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18);
    h.writeUInt32LE(crudo.length, 22); h.writeUInt16LE(n.length, 26); h.writeUInt16LE(0, 28);
    locales.push(h, n, comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10); c.writeUInt16LE(hora, 12); c.writeUInt16LE(fecha, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(crudo.length, 24); c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + comp.length;
  }
  const tamCentral = central.reduce((a, b) => a + b.length, 0);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0); fin.writeUInt16LE(archivos.length, 8); fin.writeUInt16LE(archivos.length, 10);
  fin.writeUInt32LE(tamCentral, 12); fin.writeUInt32LE(offset, 16);
  return Buffer.concat([...locales, ...central, fin]);
}

// XML 1.0 no admite controles ni sustitutos sueltos; Excel corta las celdas a 32 767 caracteres.
const limpio = (t) => String(t ?? '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ' ')
  .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
  .slice(0, 32000);
const xml = (t) => limpio(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ESTILO = { cabecera: 1, enlace: 2, ajuste: 3, titulo: 4 };
function columna(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function nombresHoja(hojas) {
  const usados = new Set();
  return hojas.map((h) => {
    const base = String(h.nombre || 'Hoja').replace(/[\[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Hoja';
    let n = base;
    for (let k = 2; usados.has(n.toLowerCase()); k++) n = `${base.slice(0, 31 - String(k).length - 1)} ${k}`;
    usados.add(n.toLowerCase());
    return n;
  });
}

function hojaXml(h) {
  const enlaces = [];
  const filas = h.filas.map((fila, r) => {
    const celdas = fila.map((v, c) => {
      if (v === null || v === undefined || v === '') return '';
      const ref = `${columna(c)}${r + 1}`;
      const o = typeof v === 'object' ? v : { v };
      const s = ESTILO[o.estilo] || (o.enlace ? ESTILO.enlace : 0);
      const attr = s ? ` s="${s}"` : '';
      if (o.enlace) enlaces.push({ ref, url: o.enlace });
      if (typeof o.v === 'number' && Number.isFinite(o.v)) return `<c r="${ref}"${attr}><v>${o.v}</v></c>`;
      return `<c r="${ref}"${attr} t="inlineStr"><is><t xml:space="preserve">${xml(o.v)}</t></is></c>`;
    }).join('');
    return `<row r="${r + 1}">${celdas}</row>`;
  }).join('');
  const cols = (h.anchos || []).map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const vista = Number.isInteger(h.cabecera)
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${h.cabecera + 1}" topLeftCell="A${h.cabecera + 2}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
  const filtro = h.filtro && h.filtro.hasta > h.filtro.desde
    ? `<autoFilter ref="A${h.filtro.desde + 1}:${columna(h.filtro.columnas - 1)}${h.filtro.hasta + 1}"/>` : '';
  const hip = enlaces.length ? `<hyperlinks>${enlaces.map((e, i) => `<hyperlink ref="${e.ref}" r:id="rId${i + 1}"/>`).join('')}</hyperlinks>` : '';
  const doc = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `${vista}${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${filas}</sheetData>${filtro}${hip}</worksheet>`;
  const rels = enlaces.length
    ? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + enlaces.map((e, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xml(e.url)}" TargetMode="External"/>`).join('')
      + '</Relationships>'
    : null;
  return { doc, rels };
}

const ESTILOS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
  + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  + '<fonts count="4"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font>'
  + '<font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font></fonts>'
  + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
  + '<fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/><bgColor indexed="64"/></patternFill></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
  + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
  + '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>'
  + '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

function escribirXlsx(ruta, hojas) {
  const nombres = nombresHoja(hojas);
  const archivos = [];
  const tipos = [
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    ...hojas.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`),
  ];
  archivos.push({ nombre: '[Content_Types].xml', datos: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${tipos.join('')}</Types>` });
  archivos.push({ nombre: '_rels/.rels', datos: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' });
  const definidos = hojas.map((h, i) => (h.filtro && h.filtro.hasta > h.filtro.desde
    ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xml(nombres[i]).replace(/'/g, "''")}'!$A$${h.filtro.desde + 1}:$${columna(h.filtro.columnas - 1)}$${h.filtro.hasta + 1}</definedName>` : '')).join('');
  archivos.push({ nombre: 'xl/workbook.xml', datos: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets>${nombres.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>`
    + `${definidos ? `<definedNames>${definidos}</definedNames>` : ''}</workbook>` });
  archivos.push({ nombre: 'xl/_rels/workbook.xml.rels', datos: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + hojas.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
    + `<Relationship Id="rId${hojas.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` });
  archivos.push({ nombre: 'xl/styles.xml', datos: ESTILOS });
  hojas.forEach((h, i) => {
    const { doc, rels } = hojaXml(h);
    archivos.push({ nombre: `xl/worksheets/sheet${i + 1}.xml`, datos: doc });
    if (rels) archivos.push({ nombre: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`, datos: rels });
  });
  fs.writeFileSync(ruta, zip(archivos));
  return nombres;
}

module.exports = { escribirXlsx, crc32, zip };
