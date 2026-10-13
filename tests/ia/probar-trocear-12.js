#!/usr/bin/env node
// Prueba sin stack ni red de los cortes del workflow 12 (#503, #504): ejecuta el jsCode real de «Trocear» (y el recorte
// de mensajes de «Reunir» y «Resumen») de workflows/12-embeddings.json con entradas fake y comprueba que:
//   - ningún trozo ni asunto lleva la mitad suelta de un par sustituto (lo que Postgres rechaza en $1::jsonb);
//   - ningún corte parte un grafema (emoji con tono, familia con ZWJ, bandera, tecla, letra con marca combinada);
//   - el asunto se queda en 200 grafemas como mucho;
//   - una fuente sin texto visible tras la limpieza no entra en el lote y sale en descartadas (para marcarla), y no
//     impide que las demás entren.
// Con --ref <commit> ejecuta el código de esa versión (para ver que la prueba falla con la anterior).
// Uso: node tests/ia/probar-trocear-12.js [--ref <commit>] [--salida <archivo.txt>]
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const ARCHIVO = 'workflows/12-embeddings.json';
const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const REF = argumento('--ref');
const SALIDA = argumento('--salida');
const wf = JSON.parse(REF
  ? execFileSync('git', ['show', `${REF}:${ARCHIVO}`], { cwd: RAIZ, maxBuffer: 1 << 26 }).toString('utf8')
  : fs.readFileSync(path.join(RAIZ, ARCHIVO), 'utf8'));
const codigo = (nombre) => wf.nodes.find((n) => n.name === nombre).parameters.jsCode;

let fallos = 0;
const lineas = [];
const log = (t = '') => { lineas.push(t); console.log(t); };
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${detalle}` : ''}`);
}

const CFG = { trozo_max: 1200, solape: 150, max_trozos_fuente: 200, lote: 500, modelo: 'qwen3-embedding:0.6b' };
function trocear(fuentes) {
  const $ = () => ({ first: () => ({ json: CFG }) });
  const $input = { all: () => fuentes.map((f, n) => ({ json: { email_id: String(n + 1), attachment_id: null, source: 'body', ...f } })) };
  return new Function('$', '$input', codigo('Trocear'))($, $input)[0].json;
}

const SUELTA = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const seg = new Intl.Segmenter('es', { granularity: 'grapheme' });
const grafemas = (s) => Array.from(seg.segment(s), (x) => x.segment);
// JSON.stringify escribe una mitad suelta como \udXXX: es lo que Postgres rechaza en ::jsonb.
const jsonbAdmite = (x) => !/\\ud[89a-f][0-9a-f]{2}/i.test(JSON.stringify(x));

const E = '\u{1F600}';
const FAMILIA = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
const BANDERA = '\u{1F1E8}\u{1F1F4}';
const TONO = '\u{1F44D}\u{1F3FD}';
const TECLA = '1\uFE0F\u20E3';
const SUBRAYADA = 'a\u0332';
const casos = [
  // Los 7 de QA (#503, evidencias/85/20261012-qa-fuente-trocear-pares-sustitutos.txt).
  ['QA: asunto de 199 letras + emoji (corte del título en 200)', 'x'.repeat(199) + E + ' resto', 'Cuerpo normal de example.test.'],
  ['QA: asunto «a» + 150 emojis', 'a' + E.repeat(150), 'Cuerpo normal.'],
  ['QA: asunto de 150 emojis (alineado)', E.repeat(150), 'Cuerpo normal.'],
  ['QA: cuerpo «a» + 1500 emojis sin espacios', 'Asunto normal', 'a' + E.repeat(1500)],
  ['QA: cuerpo de 1500 emojis sin espacios (alineado)', 'Asunto normal', E.repeat(1500)],
  ['QA: cuerpo con emojis separados por espacios', 'Asunto normal', ('hola ' + E + ' ').repeat(500)],
  ['QA: asunto de 250 caracteres con acentos (BMP)', 'ñ'.repeat(250), 'Cuerpo normal.'],
  // Grafemas de varios puntos de código: cortar por puntos de código no basta.
  ['cuerpo «a» + 400 familias (ZWJ) sin espacios', 'Asunto normal', 'a' + FAMILIA.repeat(400)],
  ['cuerpo «a» + 900 banderas sin espacios', 'Asunto normal', 'a' + BANDERA.repeat(900)],
  ['cuerpo de 900 banderas sin espacios (alineado)', 'Asunto normal', BANDERA.repeat(900)],
  ['cuerpo «a» + 1300 pulgares con tono de piel', 'Asunto normal', 'a' + TONO.repeat(1300)],
  ['cuerpo «a» + 1300 teclas «1️⃣»', 'Asunto normal', 'a' + TECLA.repeat(1300)],
  ['cuerpo de 2000 letras con marca combinada (a + U+0332)', 'Asunto normal', SUBRAYADA.repeat(2000)],
  ['asunto de 199 letras + bandera', 'x'.repeat(199) + BANDERA + ' resto', 'Cuerpo normal.'],
  ['asunto de 120 familias (ZWJ)', FAMILIA.repeat(120), 'Cuerpo normal.'],
  // Mitades sueltas ya en la entrada (Postgres no las guarda, pero pueden llegar de otra fuente).
  ['mitades sueltas en la entrada', 'Asunto \uD83D roto', 'Texto \uD83D con mitades \uDE00 sueltas de example.test.'],
];

log(`# Cortes de «Trocear» (12) por grafemas: ${REF ? `código de ${REF}` : `${ARCHIVO} de la rama`}`);
log('');
for (const [nombre, title, content] of casos) {
  let r;
  try { r = trocear([{ title, content }]); } catch (e) { ok(false, nombre, `excepción: ${e.message}`); continue; }
  const textos = r.trozos.map((t) => t.content);
  const sueltos = textos.filter((t) => SUELTA.test(t)).length;
  // La limpieza de «Trocear» quita los invisibles (también el ZWJ de las familias) y las mitades sueltas: valen los
  // grafemas del texto con y sin ellos, pero no los trozos de un grafema.
  const bruto = `${title}\n${content}`.normalize('NFKC');
  const fuente = new Set([...grafemas(bruto), ...grafemas(bruto.replace(/[\u200B-\u200F\u2060-\u2064\uFEFF\u00AD]/g, '')
    .replace(new RegExp(SUELTA.source, 'g'), ''))]);
  const rotos = [];
  for (const t of textos) {
    const [cabecera, ...resto] = t.split('\n');
    for (const g of grafemas(`${cabecera.replace(/^Asunto: /, '')}\n${resto.join('\n')}`)) if (!fuente.has(g) && g !== '\n') rotos.push(g);
  }
  const titulo = textos[0]?.split('\n')[0].replace(/^Asunto: /, '') ?? '';
  const largo = Array.from(titulo).length;
  const mayor = Math.max(0, ...textos.map((t) => Array.from(t.split('\n').slice(1).join('\n')).length));
  ok(r.trozos.length > 0 && sueltos === 0 && jsonbAdmite(r) && rotos.length === 0 && largo <= 200 && mayor <= CFG.trozo_max,
    nombre, `${r.trozos.length} trozos de hasta ${mayor} puntos de código; ${sueltos} con mitad suelta; ${rotos.length} grafemas partidos`
      + `${rotos.length ? ` (p. ej. ${JSON.stringify(rotos[0])})` : ''}; asunto de ${largo} puntos de código`);
}

log('');
log('## Fuentes sin texto visible: no entran y se descartan para marcarlas (#504)');
const invisibles = '\u200B\u2060\u00AD\uFEFF\u200B';
let r = trocear([{ title: 'Solo invisibles', content: invisibles }, { title: 'Vacío', content: '' },
  { title: 'Normal', content: 'Texto visible de example.test.' }]);
const desc = r.descartadas ?? [];
ok(r.fuentes.length === 1 && r.fuentes[0].email_id === '3' && desc.map((d) => d.email_id).join() === '1,2'
  && desc.every((d) => /sin texto visible/.test(d.motivo ?? '')),
'las fuentes solo con invisibles o vacías salen en descartadas con su motivo (no se saltan en silencio) y la tercera entra en el lote',
JSON.stringify({ fuentes: r.fuentes.map((f) => f.email_id), descartadas: desc }));
ok(jsonbAdmite(r), 'el plan entero se puede enviar como jsonb');
ok(r.cortes === 'grafemas', 'Trocear informa de que corta por grafemas (Intl.Segmenter disponible)', String(r.cortes));

log('');
log('## Recorte de mensajes de «Reunir» y «Resumen» (acaban en last_stats, jsonb)');
for (const nodo of ['Reunir', 'Resumen']) {
  const def = codigo(nodo).match(/const entero = [\s\S]*?;\n(?!\s+\.)/)?.[0];
  if (!def) { ok(false, `${nodo}: no encuentro entero()`); continue; }
  const entero = new Function(`${def}\nreturn entero;`)();
  const salidas = [entero(`a${E.repeat(300)}`, 200), entero(E.repeat(300), 200), entero(`x\uD83D${'y'.repeat(300)}`, 200)];
  ok(salidas.every((s) => !SUELTA.test(s) && Array.from(s).length <= 200 && jsonbAdmite(s)),
    `${nodo}: entero() corta en 200 puntos de código sin mitades sueltas`, salidas.map((s) => Array.from(s).length).join(', '));
}

log('');
log(fallos ? `FALLOS: ${fallos}` : 'TODO OK');
if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`);
process.exitCode = fallos ? 1 : 0;
