#!/usr/bin/env node
// Prueba la consulta del nodo buscar_correos del workflow 06 (#224) sobre una base con sql/init.sql y 60 correos
// fake example.test, como mail_reader. No llama a ningún modelo. Por defecto, base propia en el Postgres compartido
// de mailhub-pruebas (#396); con --efimero, un Postgres propio en tmpfs (tests/sql/base-prueba.js).
// Uso (Windows, Docker Desktop): node tests/sql/probar-buscar-correos-06.js [--efimero]
'use strict';

const fs = require('fs');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
let pg = null;
const WORKFLOW = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '06-asistente-local-ollama.json'), 'utf8'));
const CONSULTA = WORKFLOW.nodes.find((n) => n.name === 'buscar_correos').parameters.query.trim().replace(/;$/, '');
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const valor = (sql, rol) => pg.valor(sql, rol);

// 60 correos: fake.gmail 22 no leídos + 3 leídos, fake.outlook 5 (2 no leídos), fake.m365 30 leídos.
function semilla() {
  const correos = [];
  const hora = (i) => new Date(Date.UTC(2026, 9, 1, 8) + i * 3600e3).toISOString();
  let i = 0;
  for (let n = 1; n <= 22; n++) {
    correos.push({ provider: 'gmail', account: 'fake.gmail@example.test', message_id: `g-${n}`, subject: `Aviso fake ${n}`,
      from_addr: 'avisos@banco.example.test', from_name: 'Banco Fake', is_read: false, received_at: hora(i++),
      snippet: `Aviso fake número ${n}: movimiento en tu cuenta de ahorros, revisa el extracto adjunto. `.repeat(6).slice(0, 300) });
  }
  for (let n = 1; n <= 3; n++) {
    correos.push({ provider: 'gmail', account: 'fake.gmail@example.test', message_id: `g-leido-${n}`, subject: `Factura fake ${n}`,
      from_addr: 'facturacion@proveedor.example.test', from_name: 'Proveedor Fake', is_read: true, received_at: hora(i++) });
  }
  for (let n = 1; n <= 5; n++) {
    correos.push({ provider: 'outlook', account: 'fake.outlook@example.test', message_id: `o-${n}`, subject: `Factura fake outlook ${n}`,
      from_addr: 'cobros@proveedor.example.test', from_name: 'Proveedor Fake', is_read: n > 2, received_at: hora(i++) });
  }
  for (let n = 1; n <= 30; n++) {
    correos.push({ provider: 'outlook', account: 'fake.m365@example.test', account_kind: 'm365', message_id: `m-${n}`,
      subject: `Informe fake ${n}`, from_addr: 'informes@empresa.example.test', from_name: 'Empresa Fake', is_read: true, received_at: hora(i++) });
  }
  return correos.map((c) => `SELECT mail.upsert_email('${JSON.stringify(c)}');`).join('\n');
}

// Lo que manda el nodo: JSON.stringify de los $fromAI con sus valores por defecto.
const parametros = (p) => JSON.stringify({ q: '', account: '', from: '', unread_only: false, since: '', limit: 15, ...p });
const literal = (json) => `'${json.replace(/'/g, "''")}'::jsonb`;

function buscar(p) {
  const json = parametros(p);
  const resultado = JSON.parse(valor(`PREPARE buscar(jsonb) AS\n${CONSULTA};\nEXECUTE buscar(${literal(json)});`, 'mail_reader'));
  const filas = Number(valor(`PREPARE contar(jsonb) AS SELECT count(*) FROM (\n${CONSULTA}\n) t;\nEXECUTE contar(${literal(json)});`, 'mail_reader'));
  return { filas, resultado, json };
}

// mail.search_emails con el tope de 25 filas que aplica el nodo (#282): el mismo limit, pero como mucho 25.
const conTope = (json) => {
  const p = JSON.parse(json);
  return JSON.stringify({ ...p, limit: Math.min(Math.max(p.limit === null || p.limit === undefined ? 20 : Number(p.limit), 1), 25) });
};
const idsFuncion = (json) => valor(`SELECT coalesce(string_agg(id::text, ',' ORDER BY received_at DESC), '') FROM mail.search_emails(${literal(conTope(json))});`, 'mail_reader');
const totalSinLimite = (json) => valor(`SELECT count(*) FROM mail.search_emails(${literal(JSON.stringify({ ...JSON.parse(json), limit: 50 }))});`, 'mail_reader');

function caso(texto, p, esperado) {
  const { filas, resultado: r, json } = buscar(p);
  const ids = r.correos.map((c) => c.id).join(',');
  ok(filas === 1 && r.total_coincidencias === esperado.total && r.devueltos === esperado.devueltos && r.correos.length === r.devueltos,
    `${texto}: total_coincidencias ${r.total_coincidencias}, devueltos ${r.devueltos}`, `esperado ${JSON.stringify(esperado)}; filas ${filas}`);
  ok(ids === idsFuncion(json), '  correos = mail.search_emails con los mismos parámetros, en el mismo orden', `${ids}\n${idsFuncion(json)}`);
  if (esperado.total <= 50) ok(String(r.total_coincidencias) === totalSinLimite(json), '  total_coincidencias = mail.search_emails con limit 50');
  return r;
}

async function main() {
  console.log('## Los filtros de total_coincidencias son los de mail.search_emails');
  const init = fs.readFileSync(path.join(RAIZ, 'sql', 'init.sql'), 'utf8');
  const filtrosFuncion = init.match(/CREATE FUNCTION mail\.search_emails[\s\S]*?FROM mail\.emails e\s+(WHERE[\s\S]*?)\s+ORDER BY/)[1];
  const filtrosNodo = CONSULTA.match(/FROM mail\.emails e, f\s+(WHERE[\s\S]*?)\),\s+'devueltos'/)[1];
  const normalizar = (t) => t.replace(/\s+/g, ' ').trim();
  ok(normalizar(filtrosNodo) === normalizar(filtrosFuncion.replace(/\bp->>/g, 'f.p->>')),
    'el WHERE del recuento coincide con el de sql/init.sql (si cambia la función, esta prueba avisa)', `${normalizar(filtrosNodo)}\n${normalizar(filtrosFuncion)}`);

  pg = await P.prepararBase('buscar-06');
  console.log(`\n${pg.descripcion}, con sql/init.sql`);
  valor(semilla(), 'mail_app');
  console.log(`Datos fake: ${valor('SELECT count(*) FROM mail.emails;')} correos en ${valor('SELECT count(*) FROM mail.accounts;')} cuentas`);

  console.log('\n## Consulta del nodo como mail_reader');
  const r = caso('22 no leídos en fake.gmail, limit 15 (el caso de #224)', { account: 'fake.gmail@example.test', unread_only: true }, { total: 22, devueltos: 15 });
  ok(r.correos[0].subject === 'Aviso fake 22' && r.correos[14].subject === 'Aviso fake 8', '  devuelve los 15 más recientes (Aviso fake 22 … 8)');
  const funcion = JSON.parse(valor(`SELECT json_agg(s ORDER BY s.received_at DESC) FROM mail.search_emails(${literal(parametros({ account: 'fake.gmail@example.test', unread_only: true }))}) s;`, 'mail_reader'));
  const iguales = r.correos.every((c, k) => JSON.stringify(Object.keys(c)) === JSON.stringify(Object.keys(funcion[k]))
    && Object.keys(c).every((campo) => (campo === 'snippet' ? c.snippet === [...funcion[k].snippet].slice(0, 120).join('')
      : JSON.stringify(c[campo]) === JSON.stringify(funcion[k][campo]))));
  ok(iguales, '  cada correo tiene los campos de mail.search_emails, en el mismo orden y con los mismos valores salvo snippet', JSON.stringify(r.correos[0]));
  ok(funcion[0].snippet.length === 300 && r.correos.every((c) => c.snippet.length === 120),
    `  snippet recortado a 120 caracteres (#282): ${funcion[0].snippet.length} -> ${r.correos[0].snippet.length}, con acentos intactos`);
  caso('cuenta en mayúsculas', { account: 'FAKE.GMAIL@example.test', unread_only: true }, { total: 22, devueltos: 15 });
  caso('todas las cuentas, limit 15', {}, { total: 60, devueltos: 15 });
  caso('limit 50 se recorta a 25 (#282); el total no', { limit: 50 }, { total: 60, devueltos: 25 });
  caso('limit 100 también se queda en 25', { limit: 100 }, { total: 60, devueltos: 25 });
  caso('limit 25 devuelve 25', { limit: 25 }, { total: 60, devueltos: 25 });
  caso('limit 0 se sube a 1', { limit: 0 }, { total: 60, devueltos: 1 });
  caso('sin limit (null): 20 como mail.search_emails', { limit: null }, { total: 60, devueltos: 20 });
  caso('texto libre "factura"', { q: 'factura' }, { total: 8, devueltos: 8 });
  caso('remitente "proveedor", no leídos', { from: 'proveedor', unread_only: true }, { total: 2, devueltos: 2 });
  caso('desde una fecha', { since: '2026-10-03T14:00:00Z' }, { total: 6, devueltos: 6 });
  caso('cuenta inexistente', { account: 'nadie@example.test' }, { total: 0, devueltos: 0 });
  caso("texto con comillas y punto y coma (parámetro, no SQL)", { q: "o'brien'; DROP TABLE mail.emails; --" }, { total: 0, devueltos: 0 });
  ok(valor('SELECT count(*) FROM mail.emails;') === '60', '  mail.emails sigue con 60 correos');
}

(async () => {
  try {
    await main();
  } catch (error) {
    fallos++;
    console.log(`FALLO ${error.message}`);
  } finally {
    if (pg) {
      const r = await pg.retirar();
      ok(r.quedan.length === 0, 'sin restos de la prueba', `quedan: ${r.quedan.join(', ')}`);
    }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
