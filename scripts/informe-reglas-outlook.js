#!/usr/bin/env node
// Informe local de propuestas de reglas de Outlook (#902, migración 052) a partir del CSV que saca
// scripts\proponer-reglas-outlook.ps1 de mail.outlook_rule_proposals. Escribe reglas-outlook-<fecha>.html y .csv en la
// carpeta de informes (fuera de git) y solo imprime conteos: los remitentes y las carpetas son datos personales.
// Uso: node scripts/informe-reglas-outlook.js --csv <entrada.csv> --salida <carpeta> --fecha <yyyyMMdd-HHmm>
'use strict';

const fs = require('fs');
const path = require('path');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];

// CSV de psql (\copy ... WITH CSV HEADER): comillas dobles, comas y saltos de línea dentro de comillas.
function leerCsv(texto) {
  const filas = [];
  let fila = [];
  let campo = '';
  let dentro = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (dentro) {
      if (c === '"' && texto[i + 1] === '"') { campo += '"'; i++; } else if (c === '"') dentro = false; else campo += c;
    } else if (c === '"') dentro = true;
    else if (c === ',') { fila.push(campo); campo = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && texto[i + 1] === '\n') i++;
      fila.push(campo); filas.push(fila); fila = []; campo = '';
    } else campo += c;
  }
  if (campo || fila.length) { fila.push(campo); filas.push(fila); }
  const [cab, ...resto] = filas.filter((f) => f.length > 1);
  return resto.map((f) => Object.fromEntries(cab.map((k, j) => [k, f[j] ?? ''])));
}

const html = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const csvCampo = (s) => (/[",\n\r;]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s));

const filas = leerCsv(fs.readFileSync(args.csv, 'utf8').replace(/^\uFEFF/, ''));
fs.mkdirSync(args.salida, { recursive: true });
const base = path.join(args.salida, `reglas-outlook-${args.fecha}`);

const columnas = ['id', 'cuenta', 'tipo', 'valor', 'carpeta', 'n', 'total', 'pct', 'conflicto', 'carpetas', 'categoria'];
fs.writeFileSync(`${base}.csv`, `\uFEFF${columnas.join(';')}\r\n${filas.map((f) => columnas.map((k) => csvCampo(f[k])).join(';')).join('\r\n')}\r\n`);

const conflicto = (f) => f.conflicto === 't' || f.conflicto === 'true';
const tabla = (lista) => `<table><thead><tr><th>Id</th><th>Cuenta</th><th>Tipo</th><th>De (remitente o dominio)</th><th>Carpeta</th><th>Correos</th><th>% en esa carpeta</th><th>Carpetas distintas</th><th>Categoría 01–10</th></tr></thead><tbody>${
  lista.map((f) => `<tr class="${conflicto(f) ? 'conflicto' : ''}"><td>${html(f.id)}</td><td>#${html(f.cuenta)}</td><td>${html(f.tipo)}</td><td>${html(f.valor)}</td><td>${html(f.carpeta)}</td><td>${html(f.n)} de ${html(f.total)}</td><td>${html(f.pct)} %</td><td>${html(f.carpetas)}</td><td>${html(f.categoria || '—')}</td></tr>`).join('')
}</tbody></table>`;
const buenas = filas.filter((f) => !conflicto(f));
const malas = filas.filter(conflicto);
const pagina = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Propuestas de reglas de Outlook ${html(args.fecha)}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;max-width:1200px}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #ccc;padding:.3rem .5rem;text-align:left;font-size:.9rem}th{background:#f3f3f3}tr.conflicto td{background:#fff4e5}code{background:#f3f3f3;padding:0 .2rem}</style></head><body>
<h1>Propuestas de reglas de Outlook</h1>
<p>Generado el ${html(args.fecha)} a partir del índice remitente→carpeta de mailhub (solo remitentes, carpetas y número de correos; nunca su contenido). Ordenado por impacto (correos que cubriría). <strong>No se ha creado ninguna regla.</strong> Para aprobar algunas: <code>.\\scripts\\proponer-reglas-outlook.ps1 -Aplicar -Ids 1,2,3</code> (por defecto, reglas que solo asignan la categoría; <code>-Mover</code> para que Outlook las mueva a su carpeta al recibirlas).</p>
<h2>Propuestas (${buenas.length})</h2>${tabla(buenas)}
<h2>Conflictos: remitentes o dominios repartidos en varias carpetas (${malas.length})</h2><p>Menos del 60 % en la carpeta dominante: revísalos antes de crear una regla.</p>${tabla(malas)}
</body></html>`;
fs.writeFileSync(`${base}.html`, pagina);
const n = (t) => filas.filter((f) => f.tipo === t).length;
console.log(`propuestas=${filas.length} remitente=${n('remitente')} dominio=${n('dominio')} conflictos=${malas.length} correos_cubiertos=${buenas.reduce((s, f) => s + Number(f.n || 0), 0)}`);
console.log(`informe=${base}.html`);
console.log(`csv=${base}.csv`);
