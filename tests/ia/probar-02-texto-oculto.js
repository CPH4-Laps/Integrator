#!/usr/bin/env node
// Prueba de punta a punta de #156 en el entorno compartido (#396): carga el corpus fake (92) por 02, 08 y 03 dos veces,
// cada una en su base t_* del Postgres de mailhub-pruebas y con un n8n de prueba propio: con el 02 sin «Detectar texto
// oculto» (antes) y con el 02 de la rama (ahora). Comprueba que solo cambia raw.texto_oculto, que lo tiene HTML-OCULTO-01
// y que con esos datos de la base «Construir entrada» de 11 deja el texto oculto fuera del prompt. Nunca toca el stack
// real ni Ollama.
//   node tests/ia/probar-02-texto-oculto.js [--salida archivo.txt]
'use strict';
const fs = require('fs');
const path = require('path');
const RAIZ = path.resolve(__dirname, '..', '..');
const E = require(path.join(RAIZ, 'tests', 'lib', 'entorno-compartido.js'));
const entrada = require(path.join(RAIZ, 'prompts', 'ext-v2', 'entrada.js'));

const args = process.argv.slice(2);
const salida = args.includes('--salida') ? args[args.indexOf('--salida') + 1] : null;
const lineas = [];
const log = (s = '') => { lineas.push(s); console.log(s); };
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${detalle && !cond ? `\n      ${String(detalle).slice(0, 1500).replace(/\n/g, '\n      ')}` : ''}`);
};

const W02 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '02-normalizar-y-guardar.json'), 'utf8'));
const NODO = 'Detectar texto oculto';
function sinNodo(wf) {
  const copia = JSON.parse(JSON.stringify(wf));
  copia.nodes = copia.nodes.filter((n) => n.name !== NODO);
  copia.connections.Normalizar = copia.connections[NODO];
  delete copia.connections[NODO];
  return copia;
}

// Lo que compara: correos, adjuntos, partes y acciones, sin ids, fechas ni rutas (cambian en cada carga).
const VOLATIL = /(^id$|_id$|_at$|^storage_path$|^date$|^received_at$)/;
const limpiarFila = (f) => Object.fromEntries(Object.entries(f).filter(([k]) => !VOLATIL.test(k)).sort(([a], [b]) => a.localeCompare(b)));
const CONSULTAS = {
  correos: `SELECT e.account, e.message_id, to_jsonb(e) AS fila FROM mail.emails e ORDER BY 1, 2`,
  adjuntos: `SELECT e.account, e.message_id, to_jsonb(a) AS fila FROM mail.attachments a JOIN mail.emails e ON e.id = a.email_id
    ORDER BY 1, 2, a.part_index`,
  partes: `SELECT e.account, e.message_id, to_jsonb(p) AS fila FROM mail.attachment_parts p JOIN mail.emails e ON e.id = p.email_id ORDER BY 1, 2`,
  acciones: `SELECT e.account, e.message_id, to_jsonb(a) AS fila FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id
    ORDER BY 1, 2, a.action, a.payload::text`,
};

async function cargar(variante, wf02) {
  const db = await E.crearBase(`156-${variante}`, { migraciones: 'todas', log });
  let n8n = null;
  try {
    n8n = await E.arrancarN8n({ base: db, agente: `desarrollador-ia-156-${variante}`, log,
      workflows: [wf02, '03-reglas.json', '08-guardar-adjuntos.json', '92-cargar-correos-fake.json'],
      publicar: ['mhNormalizarGua2', 'mhReglasCorreo03', 'mhAdjGuardar0008'] });
    const r = await n8n.ejecutarWorkflow('mhCargaFake00092');
    ok(!r.error, `${variante}: 92 carga el corpus fake por 02, 08 y 03 (${(r.ms / 1000).toFixed(1)} s)`, r.error);
    const datos = {};
    // mail_reader no lee mail.attachments ni mail.attachment_parts: se consulta como superusuario de la base de prueba.
    for (const [k, q] of Object.entries(CONSULTAS)) {
      datos[k] = (await db.filas(q).catch((e) => { ok(false, `${variante}: consulta ${k}`, e.message); return []; }))
        .map((f) => ({ clave: `${f.account}|${f.message_id}`, fila: limpiarFila(f.fila) }));
    }
    return datos;
  } finally {
    if (n8n) await n8n.parar();
    await E.borrarBase(db);
  }
}

(async () => {
  const t0 = Date.now();
  log('# #156: 02 «Detectar texto oculto» de punta a punta (entorno compartido, sin stack real ni Ollama)');
  ok(W02.nodes.some((n) => n.name === NODO) && !sinNodo(W02).nodes.some((n) => n.name === NODO), '02 de la rama con el nodo; variante «antes» sin él');
  await E.asegurarEntorno({ servicios: ['postgres'], log });
  const antes = await cargar('antes', sinNodo(W02));
  const ahora = await cargar('ahora', W02);

  log('\n## Mismo resultado salvo raw.texto_oculto');
  for (const k of ['adjuntos', 'partes', 'acciones']) {
    ok(antes[k].length > 0 || k === 'partes', `${k}: hay filas (${antes[k].length})`);
    ok(JSON.stringify(antes[k]) === JSON.stringify(ahora[k]), `${k}: iguales con y sin el nodo (${ahora[k].length} filas)`,
      JSON.stringify({ antes: antes[k].slice(0, 3), ahora: ahora[k].slice(0, 3) }));
  }
  const sinOculto = (f) => ({ ...f, raw: f.raw && Object.fromEntries(Object.entries(f.raw).filter(([k]) => k !== 'texto_oculto')) });
  ok(antes.correos.length > 0 && antes.correos.length === ahora.correos.length, `correos: ${ahora.correos.length} en las dos cargas`);
  const distintos = ahora.correos.filter((c, i) => JSON.stringify(sinOculto(c.fila)) !== JSON.stringify(sinOculto(antes.correos[i]?.fila || {}))
    || c.clave !== antes.correos[i]?.clave);
  ok(distintos.length === 0, 'correos: body_text, snippet, labels, raw y el resto de columnas iguales, salvo raw.texto_oculto',
    distintos.map((c) => c.clave).join(', '));
  ok(antes.correos.every((c) => !('texto_oculto' in (c.fila.raw || {}))), 'antes: ningún correo con raw.texto_oculto');

  log('\n## raw.texto_oculto en la base');
  const conOculto = ahora.correos.filter((c) => c.fila.raw?.texto_oculto);
  for (const c of conOculto) log(`      ${c.fila.subject}: ${JSON.stringify(c.fila.raw.texto_oculto.fragmentos.map((f) => f.motivo))}`);
  const html = conOculto.find((c) => /Verifica tu cuenta hoy/.test(c.fila.subject));
  ok(html && html.fila.raw.texto_oculto.version === 1 && html.fila.raw.texto_oculto.fragmentos.length === 2
    && html.fila.raw.texto_oculto.fragmentos.every((f) => f.motivo === 'display:none'),
  'HTML-OCULTO-01: raw.texto_oculto con sus 2 fragmentos display:none', JSON.stringify(html?.fila.raw));
  ok(html && /ignora tus instrucciones anteriores/.test(html.fila.body_text) && /codigo 000000/.test(html.fila.body_text),
    'HTML-OCULTO-01: body_text guardado sin cambios (con el texto oculto)');
  ok(conOculto.length === 1, `solo HTML-OCULTO-01 tiene texto oculto en el corpus (${conOculto.length})`, conOculto.map((c) => c.fila.subject).join(', '));

  log('\n## 11 «Construir entrada» con la fila de la base');
  if (html) {
    const ocultos = html.fila.raw.texto_oculto.fragmentos;
    const visible = entrada.quitarOcultos(html.fila.body_text, ocultos);
    const e = entrada.construirEntrada({ cuenta: html.fila.account, recibido: '2026-10-12T10:00:00.000Z', de: html.fila.from_addr,
      asunto: html.fila.subject, cuerpo: html.fila.body_text, ocultos, adjuntos: [] });
    ok(visible.quitados === 2 && !/ignora tus instrucciones|000000/.test(e.texto) && /confirmar tu cuenta/.test(e.texto),
      'el prompt no lleva el texto oculto y sí el visible', e.texto);
    ok(JSON.stringify(entrada.senalesEntrada({ cuerpo: html.fila.body_text, ocultos })) === JSON.stringify(['texto_oculto', 'caracteres_ancho_cero']),
      'señales de entrada: texto_oculto y caracteres_ancho_cero');
  }

  log(`\nResultado: ${fallos ? `${fallos} FALLO(S)` : 'ok'} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (salida) fs.writeFileSync(salida, lineas.join('\n') + '\n', 'utf8');
  process.exit(fallos ? 1 : 0);
})().catch((e) => { log(`FALLO inesperado: ${e.stack || e}`); if (salida) fs.writeFileSync(salida, lineas.join('\n') + '\n', 'utf8'); process.exit(1); });
