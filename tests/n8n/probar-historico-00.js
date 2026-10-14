#!/usr/bin/env node
// Prueba del tramo «Histórico» del 00 Mailhub Gmail completo (#759), con datos fake:
//   1. sin Docker: estructura (mismo camino que el trigger desde «Cuenta: Gmail», mismas opciones de mensaje que el Gmail
//      Trigger, lotes de 20, errores a «Resumir fallo») y el jsCode de sus nodos Code con un $ como el de n8n;
//   2. en un n8n de prueba (tests/lib/entorno-compartido.js) con una copia del 00 en la que «Histórico · Listar página» y
//      «Histórico · Obtener mensaje» son nodos Code que devuelven un buzón fake de 35 correos en dos páginas (nunca se
//      llama a Google), sin los demás disparadores y sin 04 ni 13 tras la ingesta: cuatro ejecuciones de «Ejecutar ahora»
//      listan, importan 20 + 15 correos por 02 y 03, terminan y la cuarta ya no lista ni pide nada. Comprueba también que
//      la cuenta sale de los parámetros de «Cuenta: Gmail» ($('Cuenta: Gmail').params) dentro del task runner.
// Nunca toca el stack real. Uso: scripts\turno-prueba.ps1 -- node tests/n8n/probar-historico-00.js [--sin-n8n]
'use strict';

const fs = require('fs');
const path = require('path');
const generador = require('../../scripts/generar-workflow-00');

const RAIZ = path.resolve(__dirname, '..', '..');
const W00 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '00-mailhub-gmail-completo.json'), 'utf8'));
const CONFIGURADA = 'buzon.propio759@correo-propio.mailhub';
const H = (n) => `Histórico · ${n}`;
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const nodo = (w, nombre) => w.nodes.find((n) => n.name === nombre);
const destinos = (w, nombre, salida = 0) => (w.connections[nombre]?.main?.[salida] ?? []).map((c) => c.node);

// jsCode de un nodo Code (todos los ítems) con $input y $('...') de mentira. Devuelve { items } o { error }.
function ejecutar(w, nombre, items, nodos = {}) {
  const $input = { all: () => items, first: () => items[0] };
  const $ = (n) => ({ params: nodo(w, n)?.parameters, first: () => nodos[n]?.[0], all: () => nodos[n] ?? [] });
  try {
    return { items: new Function('$input', '$', nodo(w, nombre).parameters.jsCode)($input, $) };
  } catch (e) {
    return { error: e.message };
  }
}
function conCuenta(w, cuenta) {
  const c = JSON.parse(JSON.stringify(w));
  nodo(c, 'Cuenta: Gmail').parameters.assignments.assignments.find((a) => a.name === '_account').value = cuenta;
  const v = nodo(c, '04 · Por cuenta').parameters.rules.values.find((x) => x.outputKey !== 'invalida');
  v.outputKey = cuenta;
  v.conditions.conditions[0].rightValue = cuenta;
  return c;
}

function estatico() {
  console.log('\n## Estructura del tramo Histórico en el 00 del repo');
  ok(!generador.desactualizado(), 'el 00 del repo coincide con lo que genera scripts/generar-workflow-00.js');
  const w = W00;
  const trig = nodo(w, 'Gmail');
  const obt = nodo(w, H('Obtener mensaje'));
  ok(obt?.type === 'n8n-nodes-base.gmail' && obt.parameters.operation === 'get' && obt.parameters.simple === false
    && obt.parameters.options.downloadAttachments === trig.parameters.options.downloadAttachments
    && obt.parameters.options.dataPropertyAttachmentsPrefixName === trig.parameters.options.dataPropertyAttachmentsPrefixName,
  'Obtener mensaje: message get en raw (simple: false) con las mismas opciones de adjuntos que el Gmail Trigger', JSON.stringify(obt?.parameters));
  ok(obt?.onError === 'continueErrorOutput' && JSON.stringify(destinos(w, obt.name)) === '["Cuenta: Gmail"]'
    && JSON.stringify(destinos(w, obt.name, 1)) === JSON.stringify([H('Resumir fallo')]),
  'Obtener mensaje va a Cuenta: Gmail (el mismo camino que el trigger) y sus errores a Resumir fallo');
  ok(JSON.stringify(destinos(w, 'Cuenta: Gmail')) === '["Comprobar cuenta"]', 'Cuenta: Gmail sigue yendo solo a Comprobar cuenta');
  const lis = nodo(w, H('Listar página'));
  ok(lis?.parameters.nodeCredentialType === 'gmailOAuth2' && /^=\{\{ 'https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages\?q=' \+ encodeURIComponent/.test(lis.parameters.url)
    && lis.parameters.options.response.response.neverError === true, 'Listar página: users.messages.list con la credencial de Gmail y la respuesta completa');
  ok(['Siguiente paso', 'Guardar página', 'Anotar fallo'].every((x) => nodo(w, H(x))?.credentials?.postgres?.id === 'mailhubPgApp0001'),
    'los nodos Postgres del histórico usan mail_app (mailhubPgApp0001)');
  ok(JSON.stringify(destinos(w, H('Cada 2 minutos'))) === JSON.stringify([H('Config'), 'Comprobar fallos'])
    && nodo(w, H('Cada 2 minutos')).parameters.rule.interval[0].minutesInterval === 2, 'disparador cada 2 minutos, que acaba en Comprobar fallos');
  ok(destinos(w, 'Ejecutar ahora').includes(H('Config')), 'Ejecutar ahora también da un paso del histórico');
  ok(JSON.stringify(destinos(w, H('Anotar fallo'))) === '["Fallos de los tramos"]', 'un fallo del histórico deja la ejecución en error (Comprobar fallos)');

  console.log('\n## jsCode de los nodos del tramo');
  let r = ejecutar(w, H('Config'), []);
  ok(!r.error && r.items.length === 0, 'Config con la dirección de ejemplo del repo: nada (ni API ni base)', r.error);
  for (const c of ['', 'sin-arroba', 'a@b.test', 'a@example.com', '={{ $json.x }}']) {
    r = ejecutar(conCuenta(w, c), H('Config'), []);
    ok(!r.error && r.items.length === 0, `Config con ${JSON.stringify(c)}: nada`, r.error ?? JSON.stringify(r.items));
  }
  r = ejecutar(conCuenta(w, ` ${CONFIGURADA.toUpperCase()} `), H('Config'), []);
  const cfg = r.items?.[0]?.json;
  ok(cfg?.account === CONFIGURADA && cfg.lote === 20 && cfg.q === `${trig.parameters.filters.q} -in:drafts` && cfg.provider === 'gmail',
    'Config con una dirección configurada: la cuenta en minúsculas, lotes de 20 y la q del trigger sin borradores', JSON.stringify(cfg));
  const cfgNodo = { [H('Config')]: [{ json: cfg }] };
  r = ejecutar(w, H('Leer página'), [{ json: { statusCode: 200, body: { messages: [{ id: 'a1' }, { id: 'b2/../x' }, { id: 'c3' }], nextPageToken: 'tok', resultSizeEstimate: 7 } } }], cfgNodo);
  ok(JSON.stringify(r.items?.[0]?.json.ids) === '["a1","c3"]' && r.items[0].json.next_page_token === 'tok' && r.items[0].json.estimate === 7,
    'Leer página: solo ids alfanuméricos, el pageToken y el total estimado', JSON.stringify(r));
  r = ejecutar(w, H('Leer página'), [{ json: { statusCode: 200, body: { resultSizeEstimate: 0 } } }], cfgNodo);
  ok(JSON.stringify(r.items?.[0]?.json.ids) === '[]' && r.items[0].json.next_page_token === null, 'Leer página: buzón vacío');
  for (const s of [429, 500, 401, undefined]) {
    r = ejecutar(w, H('Leer página'), [{ json: { statusCode: s, body: { error: { message: 'x' } } } }], cfgNodo);
    ok(r.error === `listar: HTTP ${s ?? 'sin respuesta'}`, `Leer página con HTTP ${s}: error a la salida de error`, r.error);
  }
  r = ejecutar(w, H('Ids del lote'), [{ json: { paso: { accion: 'obtener', ids: ['a1', 'b 2', 'c3'] } } }]);
  ok(JSON.stringify(r.items) === '[{"json":{"id":"a1"}},{"json":{"id":"c3"}}]', 'Ids del lote: un ítem por id válido');
  for (const p of [{ accion: 'esperar', motivo: 'tope_24h' }, { accion: 'terminado' }, { accion: 'listar' }]) {
    r = ejecutar(w, H('Ids del lote'), [{ json: { paso: p } }]);
    ok(Array.isArray(r.items) && r.items.length === 0, `Ids del lote con ${p.accion}: nada`);
  }
  r = ejecutar(w, H('Resumir fallo'), [{ json: { error: { message: 'Not found para ana.759@example.test\n y más' } } }, { json: { error: 'otro' } }], cfgNodo);
  ok(r.items?.length === 1 && r.items[0].json.error === 'Not found para <direccion> y más' && r.items[0].json.fallos === 2 && r.items[0].json.account === CONFIGURADA,
    'Resumir fallo: un solo ítem, sin la dirección del texto', JSON.stringify(r));
}

// Copia del 00 para el n8n de prueba: buzón fake en lugar de Google, solo «Ejecutar ahora» y nada tras la ingesta.
function variante() {
  const w = conCuenta(W00, CONFIGURADA);
  w.id = 'mhPruebaHist0759';
  w.name = 'Prueba 759 historico';
  const quitar = new Set(w.nodes.filter((n) => ['n8n-nodes-base.gmailTrigger', 'n8n-nodes-base.scheduleTrigger'].includes(n.type)).map((n) => n.name));
  w.nodes = w.nodes.filter((n) => !quitar.has(n.name));
  for (const q of quitar) delete w.connections[q];
  w.connections['Ejecutar ahora'].main = [[{ node: H('Config'), type: 'main', index: 0 }, { node: 'Comprobar fallos', type: 'main', index: 0 }]];
  delete w.connections['Después de la ingesta'];
  const comoCode = (nombre, jsCode) => {
    const n = nodo(w, nombre);
    Object.assign(n, { type: 'n8n-nodes-base.code', typeVersion: 2, parameters: { jsCode }, credentials: undefined, retryOnFail: undefined });
  };
  comoCode(H('Listar página'), [
    "const p = $input.first().json.paso;",
    "const ids = (desde, n) => Array.from({ length: n }, (_, i) => `f759${(desde + i).toString(16).padStart(8, '0')}`);",
    "const body = p.page_token === 'tok2' ? { messages: ids(26, 10).map((id) => ({ id, threadId: id })), resultSizeEstimate: 35 }",
    "  : { messages: ids(1, 25).map((id) => ({ id, threadId: id })), nextPageToken: 'tok2', resultSizeEstimate: 35 };",
    'return [{ json: { statusCode: 200, body } }];',
  ].join('\n'));
  comoCode(H('Obtener mensaje'), [
    'return $input.all().map(({ json }, i) => ({ json: {',
    "  id: json.id, threadId: json.id, labelIds: ['INBOX', 'UNREAD', 'CATEGORY_UPDATES'], sizeEstimate: 900,",
    "  headers: { subject: 'Subject: Factura fake 759' },",
    "  from: { value: [{ address: 'avisos@tienda759.example.test', name: 'Tienda fake 759' }], text: 'Tienda fake 759 <avisos@tienda759.example.test>' },",
    "  to: { value: [{ address: 'otra.759@example.test', name: '' }], text: 'otra.759@example.test' },",
    "  subject: `Factura fake 759 ${i}`, date: new Date(Date.now() - i * 3600000).toISOString(), text: 'cuerpo fake 759', html: false,",
    "  messageId: `<${json.id}@tienda759.example.test>`,",
    '} }));',
  ].join('\n'));
  return w;
}

async function enN8n() {
  console.log('\n## En un n8n de prueba, con un buzón fake de 35 correos en dos páginas');
  const P = require('../sql/base-prueba');
  const pg = await P.prepararBase('historico-00-759', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
  let n8n = null;
  try {
    const w = variante();
    n8n = await P.arrancarN8n(pg, { workflows: [w], log: (x) => console.log(`      ${x}`) });
    const cuenta = (sql) => Number(pg.valor(sql));
    const estado = () => pg.filas(`SELECT h.state, h.page_token, h.pages, h.estimate, (SELECT count(*)::int FROM mail.history_import_ids i WHERE i.state = 'importado') AS importados
  FROM mail.history_import h WHERE h.account = '${CONFIGURADA}'`)[0];
    const ejecutados = (r) => Object.keys(r.runData);
    const items = (r, nombre) => (r.runData[nombre] ?? []).reduce((s, run) => s + (run.data?.main?.[0]?.length ?? 0), 0);

    let r = await n8n.ejecutarWorkflow(w.id);
    ok(!r.error, '1.ª ejecución sin error', r.error);
    ok(ejecutados(r).includes(H('Listar página')) && items(r, 'Cuenta: Gmail') === 20 && items(r, '02 · Guardar en bandeja') === 20,
      '1.ª: lista la página 1 y 20 correos pasan por Cuenta: Gmail y 02', `${ejecutados(r).filter((x) => /Hist|Cuenta|02/.test(x)).join(', ')} | ${items(r, 'Cuenta: Gmail')}`);
    let e = estado();
    ok(e?.state === 'listando' && e.page_token === 'tok2' && e.pages === 1 && e.estimate === 35, '1.ª: cursor en la página 2 (la cuenta salió de los parámetros de Cuenta: Gmail)', JSON.stringify(e));
    ok(cuenta(`SELECT count(*) FROM mail.emails WHERE account = '${CONFIGURADA}'`) === 20
      && cuenta(`SELECT count(*) FROM mail.rule_log WHERE account = '${CONFIGURADA}' AND mode = 'activo' AND rule = 'facturas'`) === 20
      && cuenta(`SELECT count(*) FROM mail.actions WHERE account = '${CONFIGURADA}' AND rule = 'facturas' AND action = 'add_labels' AND status = 'pending'`) === 20,
    '1.ª: 20 correos guardados y pasados por 03 (facturas, reglas activas): 20 acciones en la cola de 04');

    r = await n8n.ejecutarWorkflow(w.id);
    ok(!r.error && ejecutados(r).includes(H('Listar página')) && items(r, 'Cuenta: Gmail') === 15, '2.ª: lista la página 2 e importa los 15 que quedan', r.error ?? String(items(r, 'Cuenta: Gmail')));
    e = estado();
    ok(e?.state === 'importando' && e.page_token === null && e.pages === 2, '2.ª: sin más páginas', JSON.stringify(e));

    r = await n8n.ejecutarWorkflow(w.id);
    ok(!r.error && !ejecutados(r).includes(H('Listar página')) && !ejecutados(r).includes(H('Obtener mensaje')), '3.ª: concilia y termina sin listar ni pedir', r.error);
    ok(estado()?.state === 'terminado' && estado().importados === 35, '3.ª: terminado con los 35 importados', JSON.stringify(estado()));

    r = await n8n.ejecutarWorkflow(w.id);
    ok(!r.error && !ejecutados(r).includes(H('Listar página')) && !ejecutados(r).includes(H('Obtener mensaje')) && !ejecutados(r).includes('Cuenta: Gmail'),
      '4.ª: terminado, ni lista ni pide nada', r.error);
    ok(cuenta(`SELECT count(*) FROM mail.emails WHERE account = '${CONFIGURADA}'`) === 35
      && cuenta(`SELECT count(*) FROM (SELECT message_id FROM mail.emails GROUP BY 1 HAVING count(*) > 1) x`) === 0, '35 correos, sin duplicados');
    ok(cuenta("SELECT count(*) FROM mail.actions WHERE action = 'forward'") === 0, 'ningún reenvío encolado');
  } catch (err) {
    ok(false, err.message.split('\n')[0], err.stack);
  } finally {
    if (n8n) await n8n.parar();
    const { quedan } = await pg.retirar();
    ok(!quedan.length, 'sin restos (n8n, contenedor cliente, base y roles)', quedan.join(', '));
  }
}

(async () => {
  estatico();
  if (!process.argv.includes('--sin-n8n')) await enN8n();
  console.log(`\n${fallos ? `${fallos} FALLO(S)` : 'Todo correcto'}`);
  process.exitCode = fallos ? 1 : 0;
})();
