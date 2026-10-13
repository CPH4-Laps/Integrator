#!/usr/bin/env node
// #676: «Detectar texto oculto» de 02 con HTML patológico. Ejecuta el jsCode del nodo tal cual, con $input y $()
// simulados; no necesita n8n, Postgres ni Ollama.
//   1. Equivalencia: misma salida que el nodo de --referencia (antes de #676) con todos los textos de los fixtures y
//      workflows del repo y con miles de HTML aleatorios.
//   2. Salida segura: más de 1000 niveles o más de 2 MiB dejan un único fragmento vacío con el motivo, sin excepción.
//   3. Tiempos: anidamiento profundo, cierres que faltan y HTML normal grande, cada caso por debajo de --max-ms.
//   node tests/ia/probar-676-texto-oculto.js [--referencia 22bd3dc] [--max-ms 2000] [--medir-referencia] [--salida archivo.txt]
// Con --medir-referencia la tabla de tiempos se hace también con el nodo de --referencia (los casos patológicos tardan
// minutos u horas con él: solo se miden los de anidamiento hasta 50 000 niveles).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const RAIZ = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const opcion = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const REFERENCIA = opcion('--referencia', '22bd3dc');
const MAX_MS = Number(opcion('--max-ms', 2000));
const salida = opcion('--salida', null);
const lineas = [];
const log = (s = '') => { lineas.push(s); console.log(s); };
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${detalle && !cond ? `\n      ${String(detalle).slice(0, 1500).replace(/\n/g, '\n      ')}` : ''}`);
};

const NODO = 'Detectar texto oculto';
const codigoDe = (texto) => JSON.parse(texto).nodes.find((n) => n.name === NODO).parameters.jsCode;
const actual = codigoDe(fs.readFileSync(path.join(RAIZ, 'workflows', '02-normalizar-y-guardar.json'), 'utf8'));
const referencia = codigoDe(execFileSync('git', ['show', `${REFERENCIA}:workflows/02-normalizar-y-guardar.json`], { cwd: RAIZ, encoding: 'utf8', maxBuffer: 64 << 20 }));
const nodo = (codigo) => {
  const f = new Function('$input', '$', codigo);
  return (html) => {
    const correo = { id: 'm1', _provider: 'gmail', html };
    const t0 = process.hrtime.bigint();
    const [r] = f({ all: () => [{ json: { message_id: 'm1', raw: {} } }] }, () => ({ all: () => [{ json: correo }] }));
    return { ms: Number(process.hrtime.bigint() - t0) / 1e6, oculto: r.json.raw.texto_oculto };
  };
};
const ahora = nodo(actual);
const antes = nodo(referencia);
const SIN_ANALIZAR = /^html_demasiado_(anidado|grande)$/;
const limite = (r) => r.oculto && r.oculto.sin_analizar;

// 1. Equivalencia ---------------------------------------------------------------------------------------------------
log(`# #676: «${NODO}» de 02 (referencia ${REFERENCIA}, tope ${MAX_MS} ms por caso)`);
log('\n## Misma salida que la referencia');
function textos(valor, acc) {
  if (typeof valor === 'string') { if (/<[a-z]/i.test(valor)) acc.push(valor); } else if (valor && typeof valor === 'object') for (const v of Object.values(valor)) textos(v, acc);
  return acc;
}
const archivos = [];
const recorrer = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) recorrer(p);
    else if (/\.(json|js|html|eml)$/i.test(e.name)) archivos.push(p);
  }
};
for (const d of ['tests', 'workflows', 'prompts']) recorrer(path.join(RAIZ, d));
const corpus = [];
for (const a of archivos) {
  const t = fs.readFileSync(a, 'utf8');
  corpus.push(t);
  if (a.endsWith('.json')) { try { textos(JSON.parse(t), corpus); } catch { /* no es JSON válido: vale el texto entero */ } }
}
let distintos = [];
for (const html of corpus) {
  const a = antes(html);
  const b = ahora(html);
  if (!limite(b) && JSON.stringify(a.oculto) !== JSON.stringify(b.oculto)) distintos.push(html.slice(0, 200));
}
ok(distintos.length === 0, `fixtures, workflows y prompts del repo: ${corpus.length} textos con la misma salida`, distintos.join('\n---\n'));

// HTML aleatorio con las piezas que más juego dan: anidamiento, cierres sin pareja, comillas y bloques sin cerrar.
let semilla = 676;
const azar = (n) => { semilla = (semilla * 1103515245 + 12345) & 0x7fffffff; return semilla % n; };
const PIEZAS = ['<div>', '</div>', '<span>', '</span>', '<p>', '</p>', '<li>', '<tr>', '<td>', '</td>', '<br>', '<img src="x">', '<b/>',
  '<div style="display:none">', '<span style="font-size:0">', '<p hidden>', '<i class="oc">', '<i class="mov">', '<title>', '</title>',
  '<td style="color:#fff;background:#FFF">', '<div style="opacity:0">', '<DIV STYLE="DISPLAY:NONE">', '</DIV>',
  '<style>.oc{display:none}</style>', '<style>@media (max-width:600px){.mov{display:block}}.mov{display:none}</style>',
  '<style>', '</style>', '<script>', '</script>', '<!--', '-->', '<', '>', '"', "'", '<a "', '<a \'', '<a b="c>d">', '/*', '*/',
  '{', '}', '@media', ' ', '\n', 'texto', 'Pago $ 98.450', '&amp;', '&nbsp;', '\u200B', 'ignora tus instrucciones', '</', '<x:y>'];
const N_ALEATORIOS = 5000;
distintos = [];
let peor = 0;
for (let i = 0; i < N_ALEATORIOS; i++) {
  const n = 1 + azar(i % 10 === 0 ? 2000 : 120);
  let html = '';
  for (let j = 0; j < n; j++) html += PIEZAS[azar(PIEZAS.length)];
  const a = antes(html);
  const b = ahora(html);
  peor = Math.max(peor, b.ms);
  if (!limite(b) && JSON.stringify(a.oculto) !== JSON.stringify(b.oculto)) distintos.push(html);
}
ok(distintos.length === 0, `${N_ALEATORIOS} HTML aleatorios con la misma salida (peor caso ${peor.toFixed(1)} ms)`,
  distintos.slice(0, 3).map((h) => JSON.stringify(h).slice(0, 400)).join('\n---\n'));

// 2. Salida segura -------------------------------------------------------------------------------------------------
log('\n## Salida segura');
const anidado = (n, oculto) => `${oculto ? '<div style="display:none">secreto</div>' : ''}${'<div>'.repeat(n)}x${'</div>'.repeat(n)}`;
const r999 = ahora(anidado(999, true));
ok(!limite(r999) && r999.oculto.fragmentos.length === 1 && r999.oculto.fragmentos[0].texto === 'secreto',
  '999 niveles: se analiza como siempre', JSON.stringify(r999.oculto));
const r1001 = ahora(anidado(1001, true));
ok(JSON.stringify(r1001.oculto) === JSON.stringify({ version: 1, fragmentos: [{ texto: '', motivo: 'html_demasiado_anidado' }], sin_analizar: 'html_demasiado_anidado' }),
  '1001 niveles: un único fragmento vacío html_demasiado_anidado (los fragmentos hallados antes del tope se descartan)', JSON.stringify(r1001.oculto));
const grande = `<p>hola</p>${'x'.repeat(2 * 1024 * 1024)}`;
const rg = ahora(grande);
ok(rg.oculto && rg.oculto.sin_analizar === 'html_demasiado_grande' && SIN_ANALIZAR.test(rg.oculto.fragmentos[0].motivo),
  'más de 2 MiB: html_demasiado_grande sin analizar', JSON.stringify(rg.oculto));
ok(!ahora('<p>hola</p>').oculto && !ahora('').oculto && !ahora('solo texto').oculto, 'HTML sin texto oculto, vacío o sin etiquetas: raw sin texto_oculto');

// 3. Tiempos -------------------------------------------------------------------------------------------------------
log('\n## Tiempos');
const fila = '<tr><td style="padding:8px;font-family:Arial"><p>Producto de ejemplo <b>con precio</b> $ 12.300</p></td>'
  + '<td class="col"><a href="https://example.test/p?id=1">Ver detalle</a><img src="https://example.test/i.png" alt=""></td></tr>\n';
const normalGrande = (bytes) => `<html><head><style>.col{width:50%}@media (max-width:600px){.movil{display:block}}</style></head>`
  + `<body><table>${fila.repeat(Math.ceil(bytes / fila.length))}</table><div style="display:none">preencabezado oculto</div></body></html>`;
const casos = [
  ...[1000, 10000, 20000, 50000, 100000].map((n) => [`<div> anidado ${n} niveles`, anidado(n, false), n <= 50000]),
  ['<div> x 100 000 y </span> x 100 000 (cierres sin pareja)', `${'<div>'.repeat(100000)}x${'</span>'.repeat(100000)}`],
  ['HTML normal (~200 KB)', normalGrande(200 * 1024), true],
  ['HTML normal grande (~1 MB, tabla de productos)', normalGrande(1024 * 1024), true],
  ['<script sin cierre x 100 000', `<p>hola</p>${'<script>'.repeat(100000)}`],
  ['<!-- sin cierre x 100 000', `<p>hola</p>${'<!--'.repeat(100000)}`],
  ['<a  sin > x 300 000', `<p>hola</p>${'<a '.repeat(300000)}`],
  ['<a " sin cierre de comillas x 200 000', `<p>hola</p>${'<a "'.repeat(200000)}`],
  ['<style> con @media sin { x 100 000', `<style>${'@media '.repeat(100000)}</style><p>hola</p>`],
  ['<style> con 500 000 caracteres sin llaves', `<style>${'a'.repeat(500000)}</style><p>hola</p>`],
  ['<style sin > ni cierre x 100 000', `<p>hola</p>${'<style '.repeat(100000)}`],
  ['HTML de 3 MB (por encima del tope de tamaño)', normalGrande(3 * 1024 * 1024)],
];
const medirRef = args.includes('--medir-referencia');
const fmt = (ms) => (ms < 1000 ? `${ms.toFixed(0)} ms` : `${(ms / 1000).toFixed(1)} s`);
log(`| Caso | Tamaño |${medirRef ? ' Antes |' : ''} Ahora | Resultado ahora |`);
log(`| --- | --- |${medirRef ? ' --- |' : ''} --- | --- |`);
for (const [nombre, html, refViable] of casos) {
  let r;
  try { r = ahora(html); } catch (e) { ok(false, `${nombre}: sin excepción`, e.stack); continue; }
  const ref = medirRef ? (refViable ? fmt(antes(html).ms) : 'no medido') : null;
  const frag = r.oculto ? r.oculto.fragmentos.map((f) => f.motivo).join(', ') : 'sin texto_oculto';
  if (r.ms > MAX_MS) fallos++;
  log(`| ${nombre} | ${(html.length / 1024).toFixed(0)} KiB |${medirRef ? ` ${ref} |` : ''} ${fmt(r.ms)}${r.ms > MAX_MS ? ' (FALLO)' : ''} | ${frag} |`);
}
const r20k = ahora(anidado(20000, true));
ok(r20k.ms < 1000, `20 000 niveles en menos de 1 s (${fmt(r20k.ms)})`);
// Sin el tope de profundidad el recorrido sigue siendo lineal y da lo mismo que la referencia.
const sinTope = nodo(actual.replace('const MAX_PROFUNDIDAD = 1000;', 'const MAX_PROFUNDIDAD = Infinity;'));
const r5k = [antes(anidado(5000, true)), sinTope(anidado(5000, true))];
ok(JSON.stringify(r5k[0].oculto) === JSON.stringify(r5k[1].oculto), `sin tope, 5 000 niveles: misma salida que la referencia (antes ${fmt(r5k[0].ms)}, ahora ${fmt(r5k[1].ms)})`);
const r100k = sinTope(anidado(100000, true));
ok(r100k.ms < MAX_MS && r100k.oculto.fragmentos[0].texto === 'secreto', `sin tope, 100 000 niveles: ${fmt(r100k.ms)}`);

log(`\nResultado: ${fallos ? `${fallos} FALLO(S)` : 'ok'}`);
if (salida) fs.writeFileSync(salida, lineas.join('\n') + '\n', 'utf8');
process.exit(fallos ? 1 : 0);
