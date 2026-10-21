#!/usr/bin/env node
// Genera el mailFilters.xml (formato de importación de filtros de Gmail) de la taxonomía 01–10 (#798) a partir de la
// salida de sql/filtros-gmail.sql y de los bancos confirmados de config/reglas-correo.json. Lo llama
// scripts\filtros-gmail.ps1. Solo imprime el número de filtros por etiqueta, nunca dominios ni criterios.
// Cada filtro solo aplica una etiqueta: nunca archivar, marcar leído, borrar, reenviar, importante ni «nunca spam», y
// nunca 01 Urgente, Hoy ni Esta semana.
// Uso: node scripts/filtros-gmail.js --datos <salida.txt> --xml <destino.xml> [--json <filtros.json>]
'use strict';

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..');
const MANUAL = /^01 ACCIÓN\/(Urgente|Hoy|Esta semana)$/;
const PERSONALES = ['gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.es', 'outlook.com', 'outlook.es', 'live.com',
  'msn.com', 'yahoo.com', 'yahoo.es', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com',
  'zoho.com', 'mail.com', 'yandex.com'];
const GRUPOS = {
  educacion: ['03 EDUCACIÓN/Cursos', ''],
  envios: ['06 COMPRAS Y SERVICIOS/Pedidos y envíos', ''],
  tienda: ['06 COMPRAS Y SERVICIOS/Pedidos y envíos', ' subject:(pedido OR orden OR order OR envío OR envio OR shipped OR entrega OR delivered OR tracking)'],
  reservas: ['06 COMPRAS Y SERVICIOS/Reservas', ' subject:(reserva OR booking OR itinerario OR itinerary OR vuelo OR flight OR hotel OR confirmación)'],
  impuestos: ['05 FINANZAS/Impuestos', ''],
  seguros: ['05 FINANZAS/Seguros', ''],
  suscripciones: ['07 CUENTAS Y SEGURIDAD/Suscripciones digitales', ' subject:(suscripción OR subscription OR membresía OR membership OR renovación OR renewal OR receipt OR recibo)'],
  plataformas: ['10 ARCHIVO Y CONTROL/Notificaciones automáticas', ''],
  empleo: ['02 TRABAJO/Carrera profesional', ''],
  redes: ['08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales', ''],
};
const FIJOS = [
  ['08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones', 'category:promotions'],
  ['08 INFORMACIÓN Y SUSCRIPCIONES/Redes sociales', 'category:social'],
  ['08 INFORMACIÓN Y SUSCRIPCIONES/Boletines', 'category:forums'],
  ['07 CUENTAS Y SEGURIDAD/Alertas de seguridad', 'from:(accounts.google.com OR accountprotection.microsoft.com)'],
  ['09 TRÁMITES Y DOCUMENTOS/Entidades públicas', 'from:(gov.co OR gob.mx OR gob.es OR gob.pe OR gob.cl OR gob.ar)'],
];

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];

const DOMINIO = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const filas = fs.readFileSync(args.datos, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => l.split('|'));
const propio = filas.find((f) => f[0] === 'propio')?.[2] ?? '';
const prohibido = (d) => d.length > 253 || !DOMINIO.test(d) || d === propio || PERSONALES.some((p) => d === p || d.endsWith(`.${p}`));

// etiqueta -> sufijo de criterio -> dominios
const porEtiqueta = new Map();
const anadir = (etiqueta, d, sufijo = '') => {
  if (MANUAL.test(etiqueta) || etiqueta.startsWith('01 ') || prohibido(d)) return;
  const m = porEtiqueta.get(etiqueta) ?? new Map();
  const s = m.get(sufijo) ?? new Set();
  s.add(d);
  m.set(sufijo, s);
  porEtiqueta.set(etiqueta, m);
};
for (const [tipo, etiqueta, valor] of filas) {
  if (tipo === 'dominio') anadir(etiqueta, valor);
  if (tipo === 'grupo' && GRUPOS[etiqueta]) anadir(GRUPOS[etiqueta][0], valor, GRUPOS[etiqueta][1]);
}
const config = JSON.parse(fs.readFileSync(path.join(RAIZ, 'config', 'reglas-correo.json'), 'utf8'));
for (const b of config.bancos || []) {
  for (const d of b.dominios || []) if (d.estado === 'confirmado') anadir('05 FINANZAS/Bancos', String(d.dominio).toLowerCase());
}

// Un filtro por etiqueta y bloque de dominios (criterio de como mucho ~900 caracteres).
const filtros = FIJOS.map(([etiqueta, query]) => ({ etiqueta, query }));
for (const [etiqueta, sufijos] of [...porEtiqueta].sort(([a], [b]) => a.localeCompare(b))) {
  for (const [sufijo, dominios] of sufijos) {
    let bloque = [];
    const cerrar = () => {
      if (bloque.length) filtros.push({ etiqueta, query: `from:(${bloque.map((d) => `@${d}`).join(' OR ')})${sufijo}` });
      bloque = [];
    };
    for (const d of [...dominios].sort()) {
      if (`from:(${[...bloque, d].map((x) => `@${x}`).join(' OR ')})${sufijo}`.length > 900) cerrar();
      bloque.push(d);
    }
    cerrar();
  }
}
for (const f of filtros) {
  if (MANUAL.test(f.etiqueta) || f.etiqueta.startsWith('01 ') || /[\r\n]/.test(f.query)) throw new Error('filtro no permitido');
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&apos;').replace(/"/g, '&quot;');
const ahora = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const entradas = filtros.map((f, i) => [
  '  <entry>',
  "    <category term='filter'></category>",
  '    <title>Mail Filter</title>',
  `    <id>tag:mail.google.com,2008:filter:mailhub${String(i + 1).padStart(4, '0')}</id>`,
  `    <updated>${ahora}</updated>`,
  '    <content></content>',
  `    <apps:property name='hasTheWord' value='${xml(f.query)}'/>`,
  `    <apps:property name='label' value='${xml(f.etiqueta)}'/>`,
  "    <apps:property name='sizeOperator' value='s_sl'/>",
  "    <apps:property name='sizeUnit' value='s_smb'/>",
  '  </entry>',
].join('\n'));
const documento = [
  "<?xml version='1.0' encoding='UTF-8'?>",
  "<feed xmlns='http://www.w3.org/2005/Atom' xmlns:apps='http://schemas.google.com/apps/2006'>",
  '  <title>Mail Filters</title>',
  '  <id>tag:mail.google.com,2008:filters:mailhub</id>',
  `  <updated>${ahora}</updated>`,
  '  <author><name>mailhub</name></author>',
  ...entradas,
  '</feed>',
  '',
].join('\n');
fs.writeFileSync(args.xml, documento, 'utf8');
if (args.json) fs.writeFileSync(args.json, JSON.stringify(filtros), 'utf8');

const cuenta = new Map();
for (const f of filtros) cuenta.set(f.etiqueta, (cuenta.get(f.etiqueta) ?? 0) + 1);
console.log(`Filtros: ${filtros.length}`);
for (const [etiqueta, n] of [...cuenta].sort(([a], [b]) => a.localeCompare(b))) console.log(`  ${n}  ${etiqueta}`);
