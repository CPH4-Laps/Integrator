'use strict';
// Aplica la regla del spike #22 a la salida real de parseRawEmail (Gmail) y a los items fake de Outlook,
// y la compara con manifiesto-spike22.json. Uso: node tests/fixtures/spike-22/probar-regla.js
const path = require('path');
const { adjuntosGmail, adjuntosOutlook } = require('./regla-has-attachments');

const salida = require(path.join(__dirname, 'salida-parseRawEmail.json'));
const outlook = require(path.join(__dirname, 'outlook-graph-fake.json'));
const manifiesto = require(path.join(__dirname, 'manifiesto-spike22.json'));

let fallos = 0;
const comprobar = (id, modo, obtenido, esperado, extra = '') => {
  const ok = obtenido === esperado;
  if (!ok) fallos += 1;
  console.log(`${ok ? 'OK   ' : 'FALLO'} ${id.padEnd(26)} ${modo.padEnd(13)} esperado=${esperado} obtenido=${obtenido}${extra}`);
};

for (const [id, esperado] of Object.entries(manifiesto.casos)) {
  const caso = salida.casos[id];
  if (!caso) { fallos += 1; console.log(`FALLO ${id}: no esta en salida-parseRawEmail.json`); continue; }
  const json = { ...caso.json_con_descarga, headers: { 'content-type': caso.content_type_cabecera } };
  const con = adjuntosGmail(json, caso.binary_con_descarga, true);
  const inline = con.attachments_meta.filter((a) => a.inline).map((a) => a.nombre).join(',');
  comprobar(id, 'con_descarga', con.has_attachments, esperado.con_descarga, inline ? ` inline=[${inline}]` : '');
  const sin = adjuntosGmail(json, caso.binary_sin_descarga, false);
  comprobar(id, 'sin_descarga', sin.has_attachments, esperado.sin_descarga);
}

for (const [id, esperado] of Object.entries(manifiesto.outlook)) {
  const item = outlook.items[id];
  const r = adjuntosOutlook(item.json, item.binary);
  const inline = r.attachments_meta.filter((a) => a.inline).map((a) => a.nombre);
  comprobar(id, 'outlook', r.has_attachments, esperado.esperado, inline.length ? ` inline=[${inline.join(',')}]` : '');
  if (esperado.inline_esperados && esperado.inline_esperados.join(',') !== inline.join(',')) {
    fallos += 1;
    console.log(`FALLO ${id} inline esperados=${esperado.inline_esperados} obtenidos=${inline}`);
  }
}

console.log(fallos === 0 ? 'Regla del spike #22: todos los casos coinciden con el manifiesto.' : `Regla del spike #22: ${fallos} fallo(s).`);
process.exit(fallos === 0 ? 0 : 1);
