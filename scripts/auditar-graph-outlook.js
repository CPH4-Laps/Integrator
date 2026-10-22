#!/usr/bin/env node
// Auditoría estática de todo lo que el 00 de Outlook (workflows/00-mailhub-outlook-cuenta.json) puede pedir a Graph
// (#902, migración 051): lista cada nodo que habla con Graph con su método y su URL, ejecuta «04 · Construir petición»
// con todas las acciones posibles y las dos «04 · Lista blanca Graph» con todas las peticiones prohibidas (mover,
// copiar, archivar, borrar, carpetas, reglas, reenviar, responder, enviar, borradores...) y comprueba que solo quedan
// GET de lectura, PATCH de categories y POST/PATCH de masterCategories (y PATCH isRead solo con outlook_marcar_leido).
// Sin red, sin n8n y sin datos de correo: ids y direcciones inventados (example.test).
// Uso: node scripts/auditar-graph-outlook.js [--detalle]     (validate-workflows.js lo llama sin --detalle)
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ARCHIVO = path.join(__dirname, '..', 'workflows', '00-mailhub-outlook-cuenta.json');
const GRAPH = 'https://graph.microsoft.com/v1.0/me';
const MSG = 'AAMkAGFrZTAwMQ-_fake=';
const URL_MSG = `${GRAPH}/messages/${encodeURIComponent(MSG)}`;
const TAX = '05 TRÁMITES/Facturas';

function auditar() {
  const w = JSON.parse(fs.readFileSync(ARCHIVO, 'utf8'));
  const fallos = [];
  const filas = [];
  const nodo = (nombre) => w.nodes.find((n) => n.name === nombre);
  const entradas = (nombre) => Object.entries(w.connections).flatMap(([de, s]) => (s.main || [])
    .flatMap((rama, salida) => (rama || []).filter((c) => c.node === nombre).map(() => ({ de, salida }))));

  // 1. Cada nodo que puede hablar con Graph.
  for (const n of w.nodes) {
    const p = n.parameters || {};
    if (n.type === 'n8n-nodes-base.microsoftOutlookTrigger') {
      filas.push([n.name, 'GET', `trigger: carpetas ${JSON.stringify(p.filters?.foldersToInclude)}`]);
      if (JSON.stringify(p.filters?.foldersToInclude) !== '["inbox"]') fallos.push(`${n.name}: el trigger no vigila solo la Bandeja de entrada`);
    } else if (n.type === 'n8n-nodes-base.microsoftOutlook') {
      filas.push([n.name, 'GET', `nodo Microsoft Outlook: ${p.resource}/${p.operation}`]);
      if (p.resource !== 'message' || p.operation !== 'get') fallos.push(`${n.name}: operación de Outlook no permitida (${p.resource}/${p.operation})`);
    } else if (n.type === 'n8n-nodes-base.httpRequest') {
      if (p.nodeCredentialType !== 'microsoftOutlookOAuth2Api') fallos.push(`${n.name}: nodo HTTP sin la credencial de Outlook (¿otro destino?)`);
      // Sin method, el nodo HTTP Request hace GET.
      const metodo = p.method ?? 'GET';
      filas.push([n.name, metodo, String(p.url).slice(0, 140)]);
      if (metodo === 'GET' && (p.sendBody || p.jsonBody || p.body)) fallos.push(`${n.name}: GET con cuerpo`);
      if (metodo !== 'GET') {
        const de = entradas(n.name);
        const solo = de.length > 0 && de.every((e) => e.de === '04 · ¿Permitida?' && e.salida === 0);
        if (!solo) fallos.push(`${n.name}: método dinámico sin pasar solo por «04 · ¿Permitida?» (${JSON.stringify(de)})`);
      }
    } else if (/gmail|imap|smtp|emailSend|microsoftGraph/i.test(n.type)) {
      fallos.push(`${n.name}: nodo de correo no esperado (${n.type})`);
    }
  }
  const leer = entradas('04 · HTTP: Outlook (leer)');
  if (!(leer.length && leer.every((e) => e.de === '04 · ¿Permitida? (leer)' && e.salida === 0))) fallos.push('«04 · HTTP: Outlook (leer)» no pasa solo por «04 · ¿Permitida? (leer)»');
  for (const [si, guarda] of [['04 · ¿Permitida?', '04 · Lista blanca Graph'], ['04 · ¿Permitida? (leer)', '04 · Lista blanca Graph (leer)']]) {
    const de = entradas(si);
    if (!(de.length && de.every((e) => e.de === guarda))) fallos.push(`«${si}» no recibe solo de «${guarda}»`);
    if (nodo(si)?.parameters?.conditions?.conditions?.[0]?.leftValue !== '={{ $json.bloqueado === false }}') fallos.push(`«${si}» no comprueba bloqueado === false`);
  }
  const urls = nodo('Carpetas · URLs')?.parameters?.jsCode ?? '';
  if (!urls.includes('mailFolders/i;')) fallos.push('«Carpetas · URLs» no limita las URL a mailFolders');

  // 2. Lo que «04 · Construir petición» produce para cada acción (con y sin outlook_marcar_leido).
  const ejecutar = (codigo, items) => {
    const $input = { all: () => items.map((json) => ({ json })) };
    return vm.runInNewContext(`(function () {\n${codigo}\n})()`, { $input, Buffer, encodeURIComponent, console: { log() {} } });
  };
  const construir = nodo('04 · Construir petición').parameters.jsCode;
  const email = { id: 1, message_id: MSG, from_addr: 'remitente@example.test', subject: 'x', thread_id: 't', internet_message_id: '<x@example.test>' };
  const acciones = [
    ['mark_read', {}], ['archive', {}], ['move', { destinationId: 'archive' }], ['copy', {}], ['delete', {}], ['trash', {}],
    ['forward', { to: ['otro@example.test'] }], ['draft_reply', { body: 'x' }], ['draft_new', { to: ['otro@example.test'], body: 'x' }],
    ['create_filter', { labelName: TAX, labelId: 'Label_1', query: 'x' }], ['check_label', { name: 'mailhub', labelId: 'Label_1' }],
    ['delete_label', { name: 'mailhub', labelId: 'Label_1' }], ['list_ids', {}], ['create_folder', { name: 'x' }],
    ['add_labels', { labelNames: [TAX], removeLabelNames: [] }], ['check_marca', {}], ['sync_labels', { names: [TAX] }],
    ['create_label', { name: TAX, color: 'preset3' }], ['patch_label', { name: TAX, labelId: 'abc-123', color: 'preset3' }],
  ];
  const producidas = [];
  for (const leido of [false, true]) {
    const items = acciones.map(([action, payload], i) => ({ id: i + 1, provider: 'outlook', account: 'cuenta@example.test', account_kind: 'personal',
      action, payload, email, outlook_marcar_leido: leido }));
    ejecutar(construir, items).forEach((r, i) => {
      const j = r.json;
      const accion = acciones[i][0];
      if (j.request) producidas.push({ accion, leido, item: j });
      filas.push([`Construir petición: ${accion}${leido ? ' (marcar_leido)' : ''}`, j.request?.method ?? '-', j.request ? j.request.url.replace(GRAPH, '') : `sin petición (${j.error})`]);
    });
  }
  const permitidas = new Set(['add_labels', 'check_marca', 'sync_labels', 'create_label', 'patch_label']);
  for (const p of producidas) {
    if (!permitidas.has(p.accion) && !(p.accion === 'mark_read' && p.leido)) fallos.push(`Construir petición produce una petición para ${p.accion}`);
  }

  // 3. Las dos listas blancas, con lo producido y con todo lo prohibido.
  const guardas = { leer: nodo('04 · Lista blanca Graph (leer)').parameters.jsCode, escribir: nodo('04 · Lista blanca Graph').parameters.jsCode };
  const pasa = (codigo, item) => ejecutar(codigo, [item])[0].json.bloqueado === false;
  const req = (method, url, body, extra = {}) => ({ action_id: 1, error: '', request: { method, url, ...(body === undefined ? {} : { body }) }, ...extra });
  const prohibidas = [
    req('POST', `${URL_MSG}/move`, { destinationId: 'archive' }), req('POST', `${URL_MSG}/copy`, { destinationId: 'inbox' }),
    req('DELETE', URL_MSG), req('POST', `${URL_MSG}/forward`, { toRecipients: [] }), req('POST', `${URL_MSG}/reply`, {}),
    req('POST', `${URL_MSG}/replyAll`, {}), req('POST', `${URL_MSG}/send`), req('POST', `${URL_MSG}/createReply`, {}),
    req('POST', `${URL_MSG}/createForward`, {}), req('POST', `${GRAPH}/messages`, { subject: 'x' }), req('POST', `${GRAPH}/sendMail`, {}),
    req('POST', `${GRAPH}/mailFolders`, { displayName: 'x' }), req('PATCH', `${GRAPH}/mailFolders/AAMkFolder`, { displayName: 'x' }),
    req('DELETE', `${GRAPH}/mailFolders/AAMkFolder`), req('POST', `${GRAPH}/mailFolders/inbox/childFolders`, { displayName: 'x' }),
    req('POST', `${GRAPH}/mailFolders/inbox/messages`, {}), req('POST', `${GRAPH}/mailFolders/inbox/messageRules`, {}),
    req('PATCH', `${GRAPH}/mailFolders/inbox/messageRules/1`, {}), req('POST', `${GRAPH}/mailFolders/AAMkFolder/move`, { destinationId: 'x' }),
    req('PATCH', URL_MSG, { parentFolderId: 'AAMkFolder' }), req('PATCH', URL_MSG, { categories: [TAX], isRead: true }),
    req('PATCH', URL_MSG, { isRead: true }), req('PATCH', URL_MSG, { isRead: false }, { permitir_leido: true }),
    req('PATCH', URL_MSG, { flag: { flagStatus: 'flagged' } }), req('PUT', URL_MSG, { categories: [] }),
    req('DELETE', `${GRAPH}/outlook/masterCategories/abc-123`), req('POST', `${GRAPH}/outlook/masterCategories`, { displayName: 'Mía', color: 'preset1' }),
    req('PATCH', `${GRAPH}/outlook/masterCategories/abc-123`, { displayName: 'Otra', color: 'preset1' }),
    req('GET', `${GRAPH}/mailFolders`), req('GET', `${URL_MSG}/attachments`), req('GET', `${URL_MSG}?$select=id,categories`, { x: 1 }),
    req('GET', `${URL_MSG}?$select=id,body`), req('GET', `${URL_MSG}?$select=id,categories,flag&$expand=attachments`), req('GET', URL_MSG),
    req('PATCH', `${URL_MSG}/move`, { categories: [] }), req('PATCH', `https://graph.microsoft.com/v1.0/users/otro@example.test/messages/${MSG}`, { categories: [] }),
    req('PATCH', `${GRAPH}/messages/a%2Fb/../move`, { categories: [] }), { action_id: 1, error: '', request: null }, { action_id: 1 },
  ];
  for (const it of prohibidas) {
    for (const [cual, codigo] of Object.entries(guardas)) {
      const r = ejecutar(codigo, [it])[0].json;
      const etiqueta = `${it.request?.method ?? '-'} ${String(it.request?.url ?? '(sin petición)').replace(GRAPH, '')}${it.request?.body ? ` ${JSON.stringify(it.request.body)}` : ''}`;
      if (r.bloqueado !== true || r.request !== null || !/^bloqueado: /.test(r.error)) fallos.push(`Lista blanca (${cual}) deja pasar: ${etiqueta}`);
    }
  }
  filas.push(['Lista blanca (las dos)', 'bloquea', `${prohibidas.length} peticiones prohibidas`]);
  const debenPasar = [
    ['leer', req('GET', `${URL_MSG}?$select=id,categories`)], ['leer', req('GET', `${GRAPH}/outlook/masterCategories`)],
    ['escribir', req('PATCH', URL_MSG, { categories: [TAX, 'Mía del usuario'] })],
    ['escribir', req('POST', `${GRAPH}/outlook/masterCategories`, { displayName: TAX, color: 'preset3' })],
    ['escribir', req('PATCH', `${GRAPH}/outlook/masterCategories/abc-123`, { color: 'preset3' })],
    ['escribir', req('PATCH', URL_MSG, { isRead: true }, { permitir_leido: true })],
  ];
  for (const [cual, it] of debenPasar) {
    if (!pasa(guardas[cual], it)) fallos.push(`Lista blanca (${cual}) bloquea una petición permitida: ${it.request.method} ${it.request.url.replace(GRAPH, '')}`);
  }
  for (const it of debenPasar.filter(([c]) => c === 'escribir').map(([, x]) => x)) {
    if (pasa(guardas.leer, it)) fallos.push(`Lista blanca (leer) deja pasar una escritura: ${it.request.method}`);
  }
  for (const p of producidas) {
    const cual = p.item.request.method === 'GET' ? 'leer' : 'escribir';
    const item = { ...p.item, permitir_leido: p.leido };
    if (!pasa(guardas[cual], item)) fallos.push(`Lista blanca (${cual}) bloquea lo que produce Construir petición para ${p.accion}`);
  }
  // 4. Marcados y anclados (051): «04 · Combinar categorías» con un mensaje sintético con bandera, completado, anclado y
  // sin marcar. Solo el último lleva a un PATCH de categories.
  const combinar = nodo('04 · Combinar categorías').parameters.jsCode;
  const add = producidas.find((p) => p.accion === 'add_labels' && !p.leido).item;
  const caso = (body, reqExtra = {}) => {
    const r = { ...add, request: { ...add.request, ...reqExtra } };
    const $ = () => ({ itemMatching: () => ({ json: r }) });
    const $input = { all: () => [{ json: { statusCode: 200, body: { id: MSG, categories: ['Mía del usuario'], ...body } } }] };
    return vm.runInNewContext(`(function () {\n${combinar}\n})()`, { $input, $ })[0].json;
  };
  const PIN = { singleValueExtendedProperties: [{ id: 'SystemTime 0x0F02', value: '4500-08-31T23:59:59Z' }] };
  for (const [texto, body] of [['bandera', { flag: { flagStatus: 'flagged' } }], ['bandera completada', { flag: { flagStatus: 'complete' } }],
    ['anclado', { flag: { flagStatus: 'notFlagged' }, ...PIN }]]) {
    const r = caso(body);
    filas.push([`Combinar categorías: correo con ${texto}`, r.request?.method ?? '-', r.omitido ? 'omitido (sin PATCH)' : 'PATCH']);
    if (!r.omitido || r.request?.method === 'PATCH') fallos.push(`Combinar categorías categoriza un correo con ${texto}`);
  }
  const libre = caso({ flag: { flagStatus: 'notFlagged' }, singleValueExtendedProperties: [{ id: 'SystemTime 0x0F02', value: '2026-10-22T00:00:00Z' }] });
  if (libre.request?.method !== 'PATCH' || JSON.stringify(libre.request.body) !== JSON.stringify({ categories: ['Mía del usuario', TAX] })) {
    fallos.push('Combinar categorías no categoriza un correo sin marcar (o no conserva las categorías del usuario)');
  }
  const sinAjuste = caso({ flag: { flagStatus: 'flagged' } }, { categorias: { ...add.request.categorias, respetar_marcados: false } });
  if (sinAjuste.request?.method !== 'PATCH') fallos.push('Combinar categorías no respeta no_etiquetar_marcados = false');
  const relectura = producidas.find((p) => p.accion === 'check_marca' && !p.leido).item;
  const rel = (() => {
    const $ = () => ({ itemMatching: () => ({ json: relectura }) });
    const $input = { all: () => [{ json: { statusCode: 200, body: { id: MSG, flag: { flagStatus: 'notFlagged' }, ...PIN } } }] };
    return vm.runInNewContext(`(function () {\n${combinar}\n})()`, { $input, $ })[0].json;
  })();
  if (rel.request || rel.marca?.anclado !== true || rel.marca?.flag !== 'notFlagged') fallos.push('la relectura (check_marca) no devuelve solo la bandera y el anclado');
  // 5. Índice remitente→carpeta (053): «Carpetas · URLs» solo deja GET de mailFolders y, en los de mensajes, solo con
  // $select=from,sender,parentFolderId,receivedDateTime; «Carpetas · Leer respuestas» solo devuelve agregados por
  // remitente, nunca ids, asuntos ni cuerpos.
  const M = 'https://graph.microsoft.com/v1.0/me/mailFolders/AAMkCarpeta/messages';
  const SOLO = '$select=from,sender,parentFolderId,receivedDateTime';
  const urlsIndice = [
    ['mensajes', `${M}?${SOLO}&$top=500`, true],
    ['mensajes', `${M}?%24select=from%2Csender%2CparentFolderId%2CreceivedDateTime&%24top=500&%24skip=500`, true],
    ['mensajes', `${M}?$select=id,subject&$top=500`, false],
    ['mensajes', `${M}?${SOLO},body&$top=500`, false],
    ['mensajes', `${M}?${SOLO}&$expand=attachments`, false],
    ['mensajes', `${M}/AAMkMsg/$value?${SOLO}`, false],
    ['carpetas', `${GRAPH}/messages?${SOLO}`, false],
    ['conocida', `${GRAPH}/mailFolders/inbox?$select=id,displayName`, true],
  ];
  const urlsCod = nodo('Carpetas · URLs').parameters.jsCode;
  for (const [kind, url, debe] of urlsIndice) {
    const sale = vm.runInNewContext(`(function () {\n${urlsCod}\n})()`, { $input: { first: () => ({ json: { paso: { urls: [{ url, kind, ref: 'AAMkCarpeta' }] } } }) } }).length === 1;
    if (sale !== debe) fallos.push(`Carpetas · URLs ${debe ? 'bloquea' : 'deja pasar'}: ${kind} ${url.replace('https://graph.microsoft.com/v1.0', '')}`);
  }
  const leerCod = nodo('Carpetas · Leer respuestas').parameters.jsCode;
  const pagina = { statusCode: 200, body: { value: [
    { id: 'AAMkMsg1', subject: 'Asunto secreto', bodyPreview: 'cuerpo', from: { emailAddress: { address: 'Remitente@Example.test', name: 'Nombre' } }, receivedDateTime: '2026-10-01T10:00:00Z' },
    { id: 'AAMkMsg2', from: { emailAddress: { address: 'remitente@example.test' } }, receivedDateTime: '2026-10-02T10:00:00Z' },
    { id: 'AAMkMsg3', sender: { emailAddress: { address: 'otro@example.test' } }, receivedDateTime: '2026-10-03T10:00:00Z' },
  ] } };
  const leido = vm.runInNewContext(`(function () {\n${leerCod}\n})()`, {
    $input: { all: () => [{ json: pagina }] },
    $: (n) => (n === 'Carpetas · Config' ? { first: () => ({ json: { provider: 'outlook', account: 'cuenta@example.test' } }) }
      : { itemMatching: () => ({ json: { url: `${M}?${SOLO}`, kind: 'mensajes', ref: 'AAMkCarpeta' } }) }),
  })[0].json;
  const texto = JSON.stringify(leido);
  const rem = leido.resultados[0].remitentes || [];
  if (/AAMkMsg|Asunto secreto|cuerpo|Nombre/.test(texto) || rem.length !== 2 || rem.find((x) => x.s === 'remitente@example.test')?.n !== 2) {
    fallos.push('Carpetas · Leer respuestas devuelve algo más que agregados por remitente');
  }
  filas.push(['Carpetas · URLs / Leer respuestas', 'GET', `${urlsIndice.length} URL probadas; solo agregados por remitente`]);
  return { fallos, filas, prohibidas: prohibidas.length };
}

module.exports = { auditar };

if (require.main === module) {
  const { fallos, filas } = auditar();
  if (process.argv.includes('--detalle')) for (const [n, m, u] of filas) console.log(`${String(m).padEnd(8)} ${n}  ${u}`);
  for (const f of fallos) console.log(`FALLO ${f}`);
  console.log(fallos.length ? `${fallos.length} FALLOS` : 'ok    00 de Outlook: solo GET de lectura, PATCH de categories y POST/PATCH de masterCategories (y PATCH isRead solo con outlook_marcar_leido)');
  process.exitCode = fallos.length ? 1 : 0;
}
