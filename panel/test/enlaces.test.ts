import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mensajesDe, reescribir, reescribirArchivo, sustituir, type Encontrado, type Mensaje } from '../server/enlaces.js';
import { escribirZip, leerZip } from '../server/zip.js';

// Datos sinteticos (#981): cuentas example.test e ids inventados, nunca de un buzon real.
const A = 'lector.uno@example.test';
const B = 'lector.dos@example.test';
const BASE = 'http://127.0.0.1:5680';
const gmail = (id: string, cuenta?: string) => `https://mail.google.com/mail/u/0/${cuenta ? `?authuser=${encodeURIComponent(cuenta)}` : ''}#all/${id}`;
const BD: Encontrado[] = [
  { p: 'gmail', m: '18f0a1b2c3d4e5f6', cuenta: A, id: 101 },
  { p: 'gmail', m: '18f0a1b2c3d4e5f7', cuenta: A, id: 102 },
  { p: 'gmail', m: '18f0a1b2c3d4e5f7', cuenta: B, id: 202 },
  { p: 'outlook', m: 'AQMkADAwATM0MDAAMS1hYmNk/LTAwAi0wMAoARgAAA==', cuenta: 'buzon@example.test', id: 303 },
];
let llamadas: Mensaje[][] = [];
const resolver = async (m: Mensaje[]) => {
  llamadas.push(m);
  return BD.filter((e) => m.some((x) => x.p === e.p && x.m === e.m));
};

test('HTML: Gmail con y sin authuser al visor local; el id de la cuenta correcta; sin copia a /correo/sin-copia', async () => {
  llamadas = [];
  const html = [
    `<a href="${gmail('18f0a1b2c3d4e5f6', A)}" rel="noopener">uno</a>`,
    `<a href="${gmail('18f0a1b2c3d4e5f7', B)}">dos</a>`,
    `<a href="${gmail('18F0A1B2C3D4E5F6')}">mayusculas</a>`,
    `<a href="${gmail('0123456789abcdef', A)}">no guardado</a>`,
    '<a href="https://ejemplo.example.test/recurso">recurso externo</a>',
  ].join('\n');
  const r = await reescribir(html, resolver, '');
  assert.equal(llamadas.length, 1, 'una sola consulta a la base');
  assert.match(r.texto, /href="\/correo\/101" rel="noopener">uno/);
  assert.match(r.texto, /href="\/correo\/202">dos/);
  assert.match(r.texto, /href="\/correo\/101">mayusculas/);
  assert.match(r.texto, /href="\/correo\/sin-copia">no guardado/);
  assert.match(r.texto, /https:\/\/ejemplo\.example\.test\/recurso/, 'los enlaces a recursos no se tocan');
  assert.doesNotMatch(r.texto, /mail\.google\.com|authuser|example\.test%40|lector/);
  assert.deepEqual([r.cambiados, r.resueltos, r.sinCopia], [4, 3, 1]);
});

test('Outlook: webLink (ItemID) y enlace nuevo (/id/) al visor; sin id reconocible, a sin-copia', async () => {
  const id = encodeURIComponent('AQMkADAwATM0MDAAMS1hYmNk/LTAwAi0wMAoARgAAA==');
  const md = [
    `[a](https://outlook.live.com/owa/?ItemID=${id}&exvsurl=1&viewmodel=ReadMessageItem)`,
    `<a href="https://outlook.office365.com/owa/?ItemID=${id}&amp;exvsurl=1">b</a>`,
    `[c](https://outlook.live.com/mail/0/inbox/id/${id})`,
    '[d](https://outlook.live.com/mail/0/inbox)',
  ].join('\n');
  const r = await reescribir(md, resolver, BASE);
  assert.equal(r.texto.split('\n')[0], `[a](${BASE}/correo/303)`);
  assert.equal(r.texto.split('\n')[1], `<a href="${BASE}/correo/303">b</a>`);
  assert.equal(r.texto.split('\n')[2], `[c](${BASE}/correo/303)`);
  assert.equal(r.texto.split('\n')[3], `[d](${BASE}/correo/sin-copia)`);
  assert.doesNotMatch(r.texto, /outlook\./);
});

test('enlaces del visor con otro host o puerto se normalizan a la base; sin enlaces, sin consulta', async () => {
  llamadas = [];
  const r = await reescribir('<a href="http://localhost:5680/correo/77">x</a> <a href="http://127.0.0.1:5680/correo/sin-copia">y</a>', resolver, '');
  assert.equal(r.texto, '<a href="/correo/77">x</a> <a href="/correo/sin-copia">y</a>');
  assert.equal(llamadas.length, 0, 'sin ids del proveedor no se consulta la base');
  const nada = await reescribir('<p>sin enlaces</p>', resolver, '');
  assert.equal(nada.cambiados, 0);
});

test('si la base falla, nunca queda el enlace al proveedor: sin-copia?error=1', async () => {
  const r = await reescribir(`<a href="${gmail('18f0a1b2c3d4e5f6', A)}">x</a>`, async () => {
    throw new Error('sin base');
  }, '');
  assert.equal(r.texto, '<a href="/correo/sin-copia?error=1">x</a>');
  assert.equal(r.error, true);
});

test('mensajesDe: ids unicos y en minusculas', () => {
  const m = mensajesDe(`${gmail('18F0A1B2C3D4E5F6')} ${gmail('18f0a1b2c3d4e5f6', A)}`);
  assert.deepEqual(m, [{ p: 'gmail', m: '18f0a1b2c3d4e5f6' }]);
});

test('sustituir no inyecta nada: solo digitos y rutas fijas', () => {
  const r = sustituir(`"${gmail('18f0a1b2c3d4e5f6', '"><script>alert(1)</script>')}"`, BD, '');
  assert.equal(r.texto, '"/correo/101"');
});

test('xlsx: relaciones de hipervinculos al visor absoluto; el resto del ZIP intacto y legible', async () => {
  const rels = `<?xml version="1.0" encoding="UTF-8"?><Relationships><Relationship Id="rId1" Target="${gmail('18f0a1b2c3d4e5f6', A).replace(/&/g, '&amp;')}" TargetMode="External"/><Relationship Id="rId2" Target="https://ejemplo.example.test/r" TargetMode="External"/></Relationships>`;
  const hoja = '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Curso ficticio</t></is></c></row></sheetData></worksheet>';
  const original = escribirZip([
    { nombre: '[Content_Types].xml', datos: Buffer.from('<Types/>') },
    { nombre: 'xl/worksheets/sheet1.xml', datos: Buffer.from(hoja) },
    { nombre: 'xl/worksheets/_rels/sheet1.xml.rels', datos: Buffer.from(rels) },
  ]);
  const r = await reescribirArchivo('xlsx', original, resolver, BASE);
  assert.ok(r, 'el xlsx cambia');
  const entradas = leerZip(r.datos);
  assert.ok(entradas);
  assert.deepEqual(entradas.map((e) => e.nombre), ['[Content_Types].xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/_rels/sheet1.xml.rels']);
  assert.equal(entradas[1]!.datos.toString(), hoja);
  const nuevas = entradas[2]!.datos.toString();
  assert.match(nuevas, new RegExp(`Target="${BASE.replace(/\./g, '\\.')}/correo/101"`));
  assert.match(nuevas, /Target="https:\/\/ejemplo\.example\.test\/r"/);
  assert.doesNotMatch(nuevas, /mail\.google\.com/);
  assert.equal(await reescribirArchivo('xlsx', r.datos, resolver, BASE), null, 'una segunda pasada no cambia nada');
});

test('leerZip rechaza lo que no entiende (no es ZIP o esta cortado)', () => {
  assert.equal(leerZip(Buffer.from('no es un zip')), null);
  const z = escribirZip([{ nombre: 'a.xml', datos: Buffer.from('<a/>') }]);
  assert.equal(leerZip(z.subarray(0, z.length - 30)), null);
});
