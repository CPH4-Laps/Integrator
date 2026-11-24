#!/usr/bin/env node
// Prueba de #966 con datos fake (example.test), sin llamar nunca a Graph:
//   1. sin Docker: en el 00 de Outlook del repo, el trigger y el histórico traen el correo sin adjuntos y pasan por
//      «Adjuntos · ¿Con adjuntos?»; si el nodo no puede bajarlos (405 de un enlace de OneDrive), «Adjuntos · Por Graph»
//      lo manda al camino de Graph (#127), que baja solo los de archivo y anuncia los demás sin binario; los jsCode de
//      esos nodos y de «Histórico · Resumir fallo» (404 -> borrados) con un $ como el de n8n;
//   2. en una base efímera del entorno compartido (tests/lib/entorno-compartido.js) con todas las migraciones:
//      mail.history_failed de la 059 marca «borrado» los ids de Outlook que Graph ya no tiene y el histórico termina.
// Nunca toca el stack real. Uso: scripts\turno-prueba.ps1 -- node tests/n8n/probar-outlook-adjuntos-966.js [--sin-base]
'use strict';

const fs = require('fs');
const path = require('path');
const generador = require('../../scripts/generar-workflow-00');

const RAIZ = path.resolve(__dirname, '..', '..');
const W = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '00-mailhub-outlook-cuenta.json'), 'utf8'));
const CUENTA = 'buzon.fake966@example.test';
const H = (n) => `Histórico · ${n}`;
const A = (n) => `Adjuntos · ${n}`;
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const nodo = (nombre) => W.nodes.find((n) => n.name === nombre);
const destinos = (nombre, salida = 0) => (W.connections[nombre]?.main?.[salida] ?? []).map((c) => c.node);
// jsCode de un nodo Code (todos los ítems) con $input y $('...') de mentira. Devuelve { items } o { error }.
function ejecutar(nombre, items, nodos = {}) {
  const $input = { all: () => items, first: () => items[0] };
  const $ = (n) => ({ first: () => nodos[n]?.[0], all: () => nodos[n] ?? [] });
  try {
    return { items: new Function('$input', '$', nodo(nombre).parameters.jsCode)($input, $) };
  } catch (e) {
    return { error: e.message };
  }
}
// Expresión «={{ ... }}» de un IF con un $json dado.
const condicion = (nombre, json) => new Function('$json', `return (${/^=\{\{ ([\s\S]+) \}\}$/.exec(nodo(nombre).parameters.conditions.conditions[0].leftValue)[1]});`)(json);

const correo = (extra = {}) => ({
  id: 'AAMkAGfake966', subject: 'Factura fake 966', hasAttachments: true,
  from: { emailAddress: { address: 'avisos@tienda966.example.test', name: 'Tienda fake 966' } },
  body: { contentType: 'html', content: '<p>Hola</p>' }, ...extra,
});

function estatico() {
  console.log('\n## Estructura del 00 de Outlook del repo');
  ok(!generador.desactualizado(), 'los 00 del repo coinciden con lo que genera scripts/generar-workflow-00.js');
  const trig = nodo('Outlook');
  ok(trig?.parameters?.options?.downloadAttachments !== true && JSON.stringify(destinos('Outlook')) === JSON.stringify([A('¿Con adjuntos?')]),
    'el trigger ya no descarga adjuntos y va a «Adjuntos · ¿Con adjuntos?»', JSON.stringify(trig?.parameters?.options));
  const obt = nodo(H('Obtener mensaje'));
  ok(obt?.parameters?.options?.downloadAttachments !== true && JSON.stringify(destinos(obt.name)) === JSON.stringify([A('¿Con adjuntos?')])
    && JSON.stringify(destinos(obt.name, 1)) === JSON.stringify([H('Resumir fallo')]),
  'Histórico · Obtener mensaje: sin adjuntos, al mismo camino que el trigger y sus errores a Resumir fallo');
  ok(JSON.stringify(destinos(A('¿Con adjuntos?'))) === JSON.stringify([A('Obtener con el nodo')])
    && JSON.stringify(destinos(A('¿Con adjuntos?'), 1)) === '["Cuenta: Outlook"]', '¿Con adjuntos?: sí al nodo, no a Cuenta: Outlook');
  const con = nodo(A('Obtener con el nodo'));
  ok(con?.type === 'n8n-nodes-base.microsoftOutlook' && con.parameters.operation === 'get' && con.parameters.output === 'raw'
    && con.parameters.options.downloadAttachments === true && con.parameters.options.attachmentsPrefix === 'attachment_'
    && con.onError === 'continueErrorOutput', 'Obtener con el nodo: message get raw con los adjuntos de antes (attachment_) y salida de error',
  JSON.stringify(con));
  ok(JSON.stringify(destinos(con.name)) === '["Cuenta: Outlook"]' && JSON.stringify(destinos(con.name, 1)) === JSON.stringify([A('Por Graph')])
    && JSON.stringify(destinos(A('Por Graph'))) === '["Cuenta: Outlook"]', 'bien a Cuenta: Outlook; si falla, Por Graph y luego Cuenta: Outlook');
  ok(JSON.stringify(destinos(H('Anotar fallo'))) === JSON.stringify([H('¿Fallo?')]) && JSON.stringify(destinos(H('¿Fallo?'))) === '["Fallos de los tramos"]',
    'Anotar fallo -> ¿Fallo? -> Fallos de los tramos (solo borrados no deja la ejecución en error)');
  ok(condicion(H('¿Fallo?'), { message: 'Histórico de Outlook: x' }) === true && condicion(H('¿Fallo?'), { message: null }) === false,
    '¿Fallo?: solo con message');
  ok(/CASE WHEN nullif\(\$1::jsonb->>'error', ''\) IS NOT NULL THEN/.test(nodo(H('Anotar fallo')).parameters.query),
    'Anotar fallo: message nulo si no hay error');
  for (const n of ['Inline · Graph: lista de adjuntos', 'Inline · Graph: descargar']) {
    ok(nodo(n)?.retryOnFail === true && nodo(n).maxTries === 3, `${n}: reintenta 3 veces`);
  }
  const url = nodo('Inline · Graph: lista de adjuntos')?.parameters?.url ?? '';
  ok(/\$select=id,name,contentType,size,isInline,microsoft\.graph\.fileAttachment\/contentId&\$top=100$/.test(url) && !/,contentId&/.test(url),
    'lista de adjuntos: contentId con el tipo (sin él, Graph responde 400 a toda la colección)', url);
  ok(W.nodes.filter((n) => /microsoftOutlook/.test(n.type) && n.parameters?.options?.downloadAttachments === true).map((n) => n.name).join() === A('Obtener con el nodo'),
    'solo «Adjuntos · Obtener con el nodo» descarga adjuntos con el nodo de Outlook');

  console.log('\n## Condiciones y jsCode');
  ok(condicion(A('¿Con adjuntos?'), correo()) === true && condicion(A('¿Con adjuntos?'), correo({ hasAttachments: false })) === false,
    '¿Con adjuntos?: según hasAttachments');
  const sin = 'Inline · ¿Sin descargar?';
  ok(condicion(sin, correo({ _graph_inline: { pedir: true } })) === true, '¿Sin descargar?: sí con _graph_inline.pedir (de Por Graph)');
  ok(condicion(sin, correo()) === false, '¿Sin descargar?: no con hasAttachments y sin pedir (adjuntos ya bajados por el nodo)');
  ok(condicion(sin, correo({ hasAttachments: false, body: { contentType: 'html', content: '<img src="cid:logo">' } })) === true
    && condicion(sin, correo({ hasAttachments: false })) === false, '¿Sin descargar?: el caso de #127 (inline con cid: y hasAttachments = false) sigue igual');

  const fallo = correo({ error: 'Method not allowed - please check you are using the right HTTP method' });
  let r = ejecutar(A('Por Graph'), [{ json: fallo }]);
  const salida = r.items?.[0]?.json;
  ok(!r.error && r.items.length === 1 && salida.error === undefined && salida._graph_inline?.pedir === true && salida.id === fallo.id
    && salida.subject === fallo.subject && salida.hasAttachments === true, 'Por Graph: el mismo correo, sin «error» y con _graph_inline.pedir', JSON.stringify(r));

  const lista = { value: [
    { '@odata.type': '#microsoft.graph.referenceAttachment', id: 'ref1', name: 'enlace-onedrive-fake', contentType: null, size: 543, isInline: false },
    { '@odata.type': '#microsoft.graph.fileAttachment', id: 'fil1', name: 'factura-fake-966.pdf', contentType: 'application/pdf', size: 1200, isInline: false },
  ] };
  r = ejecutar('Inline · Partes inline', [{ json: { ...salida, ...lista } }]);
  const c = r.items?.find((it) => it.json._graph_rol === 'correo')?.json;
  const partes = r.items?.filter((it) => it.json._graph_rol === 'parte') ?? [];
  ok(!r.error && c?._graph_inline?.pedir === undefined && c._graph_inline.partes.length === 2
    && c._graph_inline.partes[0].sin_binario === 'missing_binary' && c._graph_inline.partes[1].sin_binario === null
    && partes.length === 1 && partes[0].json._graph_parte === 'fil1',
  'Partes inline: el enlace se anuncia sin binario, solo se baja el PDF y _graph_inline.pedir desaparece', JSON.stringify(r).slice(0, 600));

  console.log('\n## Histórico · Resumir fallo');
  const cfg = { [H('Config')]: [{ json: { provider: 'outlook', account: CUENTA } }] };
  const NO = 'The resource you are requesting could not be found';
  r = ejecutar(H('Resumir fallo'), [{ json: { id: 'id404a', error: NO } }, { json: { id: 'id404b', error: NO } }], cfg);
  ok(!r.error && r.items.length === 1 && r.items[0].json.error === null && r.items[0].json.fallos === 0
    && JSON.stringify(r.items[0].json.borrados) === '["id404a","id404b"]', 'solo 404: borrados y sin error', JSON.stringify(r));
  r = ejecutar(H('Resumir fallo'), [{ json: { id: 'id404a', error: NO } }, { json: { id: 'id429', error: 'The service is receiving too many requests from you (Retry-After 30 s) para ana.966@example.test' } }], cfg);
  ok(!r.error && r.items[0].json.error === 'The service is receiving too many requests from you (Retry-After 30 s) para <direccion>'
    && r.items[0].json.fallos === 1 && r.items[0].json.retry_after_s === 30 && JSON.stringify(r.items[0].json.borrados) === '["id404a"]',
  '404 y 429: el 404 a borrados; el 429 es el error, sin la dirección y con su Retry-After', JSON.stringify(r));
  r = ejecutar(H('Resumir fallo'), [{ json: { error: { message: 'listar: HTTP 503' } } }], cfg);
  ok(!r.error && r.items[0].json.error === 'listar: HTTP 503' && r.items[0].json.borrados.length === 0, 'un fallo al listar (sin id) sigue siendo un fallo');
  r = ejecutar(H('Resumir fallo'), [{ json: { id: 'id/../x', error: NO } }], cfg);
  ok(!r.error && r.items[0].json.borrados.length === 0 && r.items[0].json.fallos === 1, 'un id no válido no se da por borrado');
}

const sqlHistorico = String.raw`
\set ON_ERROR_STOP 1
BEGIN;
INSERT INTO mail.history_import (provider, account, state, pages) VALUES ('outlook', '${CUENTA}', 'importando', 1), ('gmail', '${CUENTA}', 'importando', 1);
INSERT INTO mail.history_import_ids (provider, account, message_id, state, tries) VALUES
  ('outlook', '${CUENTA}', 'Fake404a', 'pendiente', 3), ('outlook', '${CUENTA}', 'Fake404b', 'pedido', 6),
  ('outlook', '${CUENTA}', 'FakeOk01', 'pedido', 1), ('outlook', '${CUENTA}', 'FakeGuard', 'pedido', 1),
  ('gmail', '${CUENTA}', 'gmailfake1', 'pedido', 1);
SELECT mail.upsert_email('{"provider":"outlook","account":"${CUENTA}","message_id":"FakeGuard","subject":"Fake 966","from_addr":"avisos@tienda966.example.test","received_at":"2026-10-20T10:00:00Z"}');
SET ROLE mail_app;
SELECT 'solo_borrados|' || mail.history_failed('{"provider":"outlook","account":"${CUENTA}","error":null,"fallos":0,"borrados":["Fake404a","Fake404b","FakeGuard","Otro"]}')::text;
RESET ROLE;
SELECT 'estado1|' || string_agg(message_id || ':' || state, ',' ORDER BY message_id) FROM mail.history_import_ids WHERE provider = 'outlook';
SELECT 'cuenta1|' || errors_in_row || ':' || (retry_after IS NULL) || ':' || coalesce(last_error, '-') FROM mail.history_import WHERE provider = 'outlook';
SET ROLE mail_app;
SELECT 'con_error|' || mail.history_failed('{"provider":"outlook","account":"${CUENTA}","error":"HTTP 503","fallos":1,"borrados":[]}')::text;
SELECT 'gmail|' || mail.history_failed('{"provider":"gmail","account":"${CUENTA}","error":"x","fallos":1,"borrados":["gmailfake1"]}')::text;
RESET ROLE;
SELECT 'cuenta2|' || errors_in_row || ':' || (retry_after > now()) || ':' || last_error FROM mail.history_import WHERE provider = 'outlook';
SELECT 'gmail_ids|' || string_agg(message_id || ':' || state, ',') FROM mail.history_import_ids WHERE provider = 'gmail';
SELECT mail.upsert_email('{"provider":"outlook","account":"${CUENTA}","message_id":"FakeOk01","subject":"Fake 966 b","from_addr":"avisos@tienda966.example.test","received_at":"2026-10-20T11:00:00Z"}');
UPDATE mail.history_import SET retry_after = NULL WHERE provider = 'outlook';
SET ROLE mail_app;
SELECT 'paso|' || mail.history_step('{"provider":"outlook","account":"${CUENTA}","q":"inbox"}')::text;
RESET ROLE;
SELECT 'final|' || state || ':' || (finished_at IS NOT NULL) FROM mail.history_import WHERE provider = 'outlook';
ROLLBACK;
`;
const campo = (salida, clave) => (String(salida).match(new RegExp(`^${clave}\\|(.*)$`, 'm')) || [])[1] ?? '';

async function enBase() {
  console.log('\n## mail.history_failed de la 059 en una base efímera');
  const E = require(path.join(RAIZ, 'tests', 'lib', 'entorno-compartido'));
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('outlook-966', { migraciones: 'todas' });
  try {
    const v = (sql, rol) => db.valor(sql, rol);
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '059-historico-outlook-borrados';") === '1', '059 aplicada con init.sql y las demás');
    const s = await v(sqlHistorico);
    const b = JSON.parse(campo(s, 'solo_borrados') || '{}');
    ok(b.borrados === 2 && b.devueltos === 1 && b.errores_seguidos === 0, 'solo borrados: 2 marcados, el pedido sin correo vuelve a pendiente, sin contar fallo', campo(s, 'solo_borrados'));
    ok(campo(s, 'estado1') === 'Fake404a:borrado,Fake404b:borrado,FakeGuard:pedido,FakeOk01:pendiente',
      'el id con el correo ya guardado nunca pasa a borrado', campo(s, 'estado1'));
    ok(campo(s, 'cuenta1') === '0:true:-', 'solo borrados: ni errors_in_row, ni espera, ni last_error', campo(s, 'cuenta1'));
    ok(JSON.parse(campo(s, 'con_error') || '{}').errores_seguidos === 1 && campo(s, 'cuenta2') === '1:true:HTTP 503',
      'con error: como en la 049 (errors_in_row, espera y last_error)', `${campo(s, 'con_error')} | ${campo(s, 'cuenta2')}`);
    ok(JSON.parse(campo(s, 'gmail') || '{}').borrados === 0 && campo(s, 'gmail_ids') === 'gmailfake1:pendiente', 'Gmail ignora p.borrados (lo cierra su barrido)',
      `${campo(s, 'gmail')} | ${campo(s, 'gmail_ids')}`);
    ok(/"accion": "terminado"/.test(campo(s, 'paso')) && campo(s, 'final') === 'terminado:true',
      'con los 404 borrados y el resto importado, el histórico termina', `${campo(s, 'paso')} | ${campo(s, 'final')}`);
    ok(await v(`SELECT count(*) FROM mail.history_import WHERE account = '${CUENTA}';`) === '0', 'ROLLBACK: no queda nada de la cuenta fake');

    const leer = (...p) => fs.readFileSync(path.join(RAIZ, 'sql', ...p), 'utf8');
    await v(leer('deshacer', '059-historico-outlook-borrados.sql'));
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '059-historico-outlook-borrados';") === '0'
      && !/borrados/.test(await v("SELECT pg_get_functiondef('mail.history_failed(jsonb)'::regprocedure);")),
    'el deshacer vuelve a la de la 049 y quita la fila de schema_migrations');
    const mig = leer('migrations', '059-historico-outlook-borrados.sql');
    await v(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('059-historico-outlook-borrados');\n${mig}\nCOMMIT;\n`);
    await v(`BEGIN;\n${mig}\nROLLBACK;\n`);
    ok(/borrados/.test(await v("SELECT pg_get_functiondef('mail.history_failed(jsonb)'::regprocedure);"))
      && await v("SELECT has_function_privilege('mail_app', 'mail.history_failed(jsonb)', 'EXECUTE')::text || '|' || has_function_privilege('mail_reader', 'mail.history_failed(jsonb)', 'EXECUTE')::text;") === 'true|false',
    'la 059 se vuelve a aplicar (idempotente); la ejecuta mail_app y no mail_reader');
  } finally {
    await E.borrarBase(db);
  }
}

(async () => {
  estatico();
  if (!process.argv.includes('--sin-base')) await enBase();
  console.log(`\n${fallos ? `${fallos} FALLO(S)` : 'Todo correcto'}`);
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
