#!/usr/bin/env node
// Genera workflows/00-mailhub-gmail-completo.json: todo mailhub para UNA cuenta Gmail en un solo workflow, sin Execute
// Workflow. Copia tal cual los nodos de 01 (fila de Gmail), 02, 08, 03, 04 (salida de Gmail), 13, 09, 10, 12, 14 y el
// resumen diario de 06, con el nombre prefijado por su tramo («09 · Config») y las referencias $('...') reescritas. Cada
// Execute Workflow pasa a ser un nodo NoOp con el nombre del trigger del subworkflow, y el bucle de 13 una rama por fase.
// Orden: con executionOrder v1, n8n termina cada rama hija antes de empezar la siguiente, de arriba abajo en el lienzo;
// así se encadenan tramos con varios nodos finales sin un nodo de unión. Este script comprueba ese orden.
// Si cambia alguno de esos workflows, se vuelve a generar; scripts/validate-workflows.js falla si el 00 no coincide.
// Cuentas Gmail extra (#797): workflows/00-mailhub-gmail-cuenta.json es la plantilla de una cuenta más, con solo lo que
// es de cada cuenta (trigger, 02, 08, 03, 04 de su cuenta e histórico); lo común (13, 09, 10, 12, 14, 06, 16 y 17) va
// solo en el 00 principal. La importa scripts\agregar-cuenta-gmail.ps1 con su id, credencial y dirección.
// Cuentas Outlook y M365 (#893): workflows/00-mailhub-outlook-cuenta.json es la plantilla de una cuenta Outlook, como la
// de una cuenta Gmail extra pero con la fila Outlook de 01 (trigger e imágenes inline por Graph), las acciones de 04 por
// Graph (categorías administradas en vez de etiquetas, nunca reenvíos) y el histórico por Graph. Lo común lo sigue
// haciendo el 00 principal de Gmail. La importa scripts\agregar-cuenta-outlook.ps1.
// Uso (desde la raíz del repo):
//   node scripts/generar-workflow-00.js               # escribe los tres workflows
//   node scripts/generar-workflow-00.js --comprobar   # sale con 1 si alguno de los del repo no coincide
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..');
const ARCHIVO = path.join(RAIZ, 'workflows', '00-mailhub-gmail-completo.json');
const ARCHIVO_CUENTA = path.join(RAIZ, 'workflows', '00-mailhub-gmail-cuenta.json');
const ID_CUENTA = 'mhGmailCuenta002';
const ARCHIVO_OUTLOOK = path.join(RAIZ, 'workflows', '00-mailhub-outlook-cuenta.json');
const ID_OUTLOOK = 'mhOutlookCta0001';
const CUENTA = 'tu.cuenta@example.test';
const FALLOS = 'Fallos de los tramos';
const COMPROBAR = 'Comprobar fallos';
// Tipos de nodo de los tramos aislados que, si no tienen ya su manejo de error, llevan el error a FALLOS.
const AISLABLES = new Set(['n8n-nodes-base.code', 'n8n-nodes-base.postgres', 'n8n-nodes-base.httpRequest', 'n8n-nodes-base.set',
  'n8n-nodes-base.readWriteFile', 'n8n-nodes-base.crypto', 'n8n-nodes-base.editImage', '@n8n/n8n-nodes-langchain.chainLlm']);
const FASES = ['09', '10', '10b', '10c', '12'];
const FASE_TRAMO = { '09': '09', 10: '10', '10b': '10', '10c': '10', 12: '12' };

const leer = (archivo) => JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8'));
const uuid = (texto) => {
  const h = crypto.createHash('sha256').update(`mailhub-00:${texto}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const nodoDe = (w, nombre) => {
  const n = w.nodes.find((x) => x.name === nombre);
  if (!n) throw new Error(`${w.name}: no existe el nodo «${nombre}»`);
  return JSON.parse(JSON.stringify(n));
};

// Cambia $('A') por $('B') en todos los textos de un valor (jsCode, consultas y expresiones).
function reescribir(valor, nombres, donde) {
  if (typeof valor === 'string') {
    return valor.replace(/\$\((['"])([^'"]+)\1\)/g, (m, q, nombre) => {
      if (!nombres.has(nombre)) throw new Error(`${donde}: referencia a un nodo que no se copia: ${m}`);
      return `$(${q}${nombres.get(nombre)}${q})`;
    });
  }
  if (Array.isArray(valor)) return valor.map((v) => reescribir(v, nombres, donde));
  if (valor && typeof valor === 'object') {
    return Object.fromEntries(Object.entries(valor).map(([k, v]) => [k, reescribir(v, nombres, donde)]));
  }
  return valor;
}

// 04 de una cuenta Outlook (#893, migración 049): las acciones de etiquetas de la taxonomía (add_labels, sync_labels,
// create_label y patch_label de la regla mailhub-etiquetas) pasan a categorías de Outlook, y ninguna cuenta Outlook
// reenvía. La reserva, el bloqueo m365 y el resto de Construir petición son los de 04.
const GRAPH_OUTLOOK = [
  '// Outlook (#893, migración 049): la taxonomía 01–10 son categorías de Outlook (masterCategories, color presetN). En un',
  '// correo, add_labels lee primero sus categorías (GET) y «04 · Combinar categorías» hace el PATCH solo con las',
  '// administradas que cambian: las del usuario se conservan. Carpetas intocables (#902, migración 051): nada que mueva,',
  '// archive, copie, borre, envíe, responda, cree borradores ni toque carpetas; marcar como leído, solo con',
  '// outlook_marcar_leido. «04 · Lista blanca Graph» lo vuelve a comprobar justo antes de llamar a Graph.',
  'const PRESET = /^preset([0-9]|1[0-9]|2[0-4])$/;',
  'const CATEGORIA = /^[A-Za-z0-9-]{1,64}$/;',
  '// Anclado («Pin» de Outlook): Graph no tiene la propiedad; Outlook pone PidTagRenewTime2 (SystemTime 0x0F02) en el año',
  "// 4500. Si un día Graph la rechaza, mail.settings.outlook_detectar_anclados = 'off' la quita y queda solo la bandera.",
  "const ANCLADO = `&$expand=${encodeURIComponent(\"singleValueExtendedProperties($filter=id eq 'SystemTime 0x0F02')\")}`;",
  "const leerMarca = (a) => `?$select=id,categories,flag${a.detectar_anclados === false ? '' : ANCLADO}`;",
  'function graphRequest(a, e) {',
  '  const id = e ? encodeURIComponent(e.message_id) : null;',
  '  const p = a.payload || {};',
  '  switch (a.action) {',
  "    case 'mark_read':",
  "      return a.outlook_marcar_leido === true ? { method: 'PATCH', url: `${GRAPH}/messages/${id}`, body: { isRead: true } } : null;",
  "    case 'add_labels': {",
  '      const poner = Array.isArray(p.labelNames) ? p.labelNames : null;',
  '      const quitar = Array.isArray(p.removeLabelNames) ? p.removeLabelNames : [];',
  '      if (!poner || !poner.every((n) => TAXONOMIA.test(n) && !MANUAL.test(n)) || !quitar.every((n) => TAXONOMIA.test(n))) return null;',
  '      // Con la bandera y el anclado (051): marcado o anclado, no se toca («04 · Combinar categorías»).',
  "      return { method: 'GET', url: `${GRAPH}/messages/${id}${leerMarca(a)}`, categorias: { poner, quitar, respetar_marcados: a.no_etiquetar_marcados !== false } };",
  '    }',
  '    // Relectura de la bandera y el anclado de un correo marcado (051): si ya no lo está, vuelve a categorizarse.',
  "    case 'check_marca':",
  "      return { method: 'GET', url: `${GRAPH}/messages/${id}${leerMarca(a)}`, marca: true };",
  "    case 'sync_labels':",
  "      return { method: 'GET', url: `${GRAPH}/outlook/masterCategories`, names: Array.isArray(p.names) ? p.names.filter((n) => TAXONOMIA.test(n)) : [] };",
  "    case 'create_label':",
  "      return TAXONOMIA.test(p.name || '') && PRESET.test(p.color || '')",
  "        ? { method: 'POST', url: `${GRAPH}/outlook/masterCategories`, body: { displayName: p.name, color: p.color } }",
  '        : null;',
  "    case 'patch_label':",
  "      return TAXONOMIA.test(p.name || '') && CATEGORIA.test(p.labelId || '') && PRESET.test(p.color || '')",
  "        ? { method: 'PATCH', url: `${GRAPH}/outlook/masterCategories/${encodeURIComponent(p.labelId)}`, body: { color: p.color } }",
  '        : null;',
  '    default:',
  '      return null;',
  '  }',
  '}',
  '',
].join('\n');
// Lista blanca de Graph del 04 de Outlook (#902, migración 051), en un nodo justo antes de cada nodo HTTP. Lo exporta
// también scripts/auditar-graph-outlook.js, que la prueba con todas las peticiones prohibidas.
const LISTA_BLANCA_GRAPH = (soloLectura) => [
  `// Lista blanca de Graph para Outlook (#902, migración 051), justo antes de ${soloLectura ? '«04 · HTTP: Outlook (leer)»' : '«04 · HTTP: Outlook»'}.`,
  '// Solo pasan GET de lectura (las categorías de un correo y las categorías maestras)'
    + (soloLectura ? '.' : ', PATCH de categories de un mensaje,'),
  ...(soloLectura ? [] : ['// POST y PATCH de categorías maestras de la taxonomía y, solo con outlook_marcar_leido, PATCH isRead.']),
  '// Nada que mueva, copie, archive, borre, envíe, responda, cree borradores o toque carpetas (mailFolders): todo lo',
  '// demás sale con bloqueado = true y un error «bloqueado: ...» hacia «04 · Resultado», sin llamar a Graph.',
  `const SOLO_LECTURA = ${soloLectura};`,
  "const ME = 'https://graph.microsoft.com/v1.0/me';",
  '// Lecturas de un correo: sus categorías, su bandera y (051) su anclado (PidTagRenewTime2), nada más.',
  "const LECTURAS = ['?$select=id,categories', '?$select=id,categories,flag',",
  "  `?$select=id,categories,flag&$expand=${encodeURIComponent(\"singleValueExtendedProperties($filter=id eq 'SystemTime 0x0F02')\")}`];",
  'const MENSAJE = /^https:\\/\\/graph\\.microsoft\\.com\\/v1\\.0\\/me\\/messages\\/[A-Za-z0-9_%.~-]{1,1600}$/;',
  'const MAESTRA = /^https:\\/\\/graph\\.microsoft\\.com\\/v1\\.0\\/me\\/outlook\\/masterCategories\\/[A-Za-z0-9-]{1,64}$/;',
  'const TAXONOMIA = /^(0[1-9]|10) [A-ZÁÉÍÓÚÑ ]{3,40}(\\/[^/\\r\\n]{1,60})?$/;',
  'const PRESET = /^preset([0-9]|1[0-9]|2[0-4])$/;',
  "const claves = (b) => (b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b).sort().join(',') : null);",
  'function permitida(j) {',
  '  const r = j.request;',
  "  if (!r || typeof r !== 'object' || typeof r.url !== 'string' || typeof r.method !== 'string') return false;",
  '  const { method, url, body } = r;',
  "  if (method === 'GET') {",
  '    if (body !== undefined && body !== null) return false;',
  '    if (url === `${ME}/outlook/masterCategories`) return true;',
  "    const q = url.indexOf('?');",
  '    return q > 0 && LECTURAS.includes(url.slice(q)) && MENSAJE.test(url.slice(0, q));',
  '  }',
  '  if (SOLO_LECTURA) return false;',
  "  if (method === 'PATCH' && MENSAJE.test(url)) {",
  '    const k = claves(body);',
  "    if (k === 'categories') {",
  "      return Array.isArray(body.categories) && body.categories.length <= 50 && body.categories.every((c) => typeof c === 'string' && c.length <= 255);",
  '    }',
  "    return k === 'isRead' && body.isRead === true && j.permitir_leido === true;",
  '  }',
  "  if (method === 'POST' && url === `${ME}/outlook/masterCategories`) {",
  "    return claves(body) === 'color,displayName' && TAXONOMIA.test(body.displayName) && PRESET.test(body.color);",
  '  }',
  "  if (method === 'PATCH' && MAESTRA.test(url)) return claves(body) === 'color' && PRESET.test(body.color);",
  '  return false;',
  '}',
  'return $input.all().map((item, i) => {',
  '  const j = item.json;',
  '  if (permitida(j)) return { json: { ...j, bloqueado: false }, pairedItem: { item: i } };',
  '  const r = j.request && typeof j.request === \'object\' ? j.request : {};',
  "  const ruta = String(r.url ?? '').replace(/^https:\\/\\/graph\\.microsoft\\.com\\/v1\\.0/, '').replace(/\\/messages\\/[^/?]+/, '/messages/{id}')",
  "    .replace(/\\?.*$/, '').slice(0, 80);",
  "  const metodo = String(r.method ?? '?').replace(/[^A-Z]/g, '').slice(0, 10);",
  '  return {',
  '    json: { ...j, request: null, bloqueado: true, error: `bloqueado: lista blanca de Graph (Outlook solo categorías): ${metodo} ${ruta}` },',
  '    pairedItem: { item: i },',
  '  };',
  '});',
].join('\n');

const RESULTADO_OUTLOOK = (construir) => [
  '// Outlook (#893, migración 049): sync_labels y create_label devuelven solo las categorías maestras administradas (la',
  '// lista que manda la base) con su color; nunca los nombres de las demás categorías del buzón.',
  'const etiquetas = (req, body) => {',
  "  if (req.action === 'sync_labels') {",
  '    const lista = new Set(Array.isArray(req.names) ? req.names : []);',
  '    return (Array.isArray(body?.value) ? body.value : [])',
  "      .filter((c) => typeof c?.id === 'string' && lista.has(String(c?.displayName ?? '')))",
  "      .map((c) => ({ id: c.id, name: c.displayName, color: typeof c.color === 'string' ? c.color : null }));",
  '  }',
  "  if (req.action === 'create_label' && typeof body?.id === 'string') {",
  "    return [{ id: body.id, name: body.displayName, color: typeof body.color === 'string' ? body.color : null }];",
  '  }',
  '  return undefined;',
  '};',
  '',
  'const describe = (value) => {',
  "  if (value == null) return '';",
  "  if (typeof value === 'string') return value;",
  '  return value.message ?? JSON.stringify(value);',
  '};',
  '',
  'return $input.all().map((item, index) => {',
  `  const req = $('${construir}').itemMatching(index).json;`,
  '  const res = item.json;',
  '  const status = Number(res.statusCode ?? 0);',
  '  // omitido (051): correo marcado con bandera o anclado justo antes de categorizarlo; marca: lo leído para la base.',
  '  const ok = !req.error && !res.error && !res.omitido && status >= 200 && status < 300;',
  '  const error = ok ? null : (req.error || describe(res.error) || res.omitido || `HTTP ${status}: ${describe(res.body?.error ?? res.body)}`);',
  "  const marca = res.marca && typeof res.marca === 'object' ? { marca: res.marca } : {};",
  '  return {',
  '    json: {',
  '      id: req.action_id,',
  '      ok,',
  '      error: error ? error.slice(0, 2000) : null,',
  '      result: ok ? { status, id: res.body?.id ?? null, labels: etiquetas(req, res.body), ...marca } : (marca.marca ? marca : null),',
  '    },',
  '  };',
  '});',
  '',
].join('\n');

function ajustarOutlook04(nodo) {
  const p = nodo('Construir petición').parameters;
  const ini = p.jsCode.indexOf('function graphRequest(a, e) {');
  const fin = p.jsCode.indexOf('\nreturn $input.all().map(');
  const antes = '  if (!SIN_CORREO.includes(a.action) && !a.email) {';
  if (ini < 0 || fin < ini || p.jsCode.split(antes).length !== 2 || !p.jsCode.includes("a.action === 'forward' && a.account_kind !== 'personal'")) {
    throw new Error('04: «Construir petición» ya no es el esperado');
  }
  p.jsCode = p.jsCode.slice(0, ini) + GRAPH_OUTLOOK + p.jsCode.slice(fin).replace(antes, [
    '  // Outlook (#893): ninguna cuenta Outlook reenvía, ni personal ni m365 (la credencial no tiene Mail.Send).',
    "  if (a.action === 'forward' && a.provider === 'outlook') {",
    "    return { json: { ...base, error: 'bloqueado: mailhub no reenvía desde Outlook (sin permiso Mail.Send)' } };",
    '  }',
    antes,
  ].join('\n'));
  const base = 'const base = { action_id: a.id, account: a.account, provider: a.provider, action: a.action };';
  if (p.jsCode.split(base).length !== 2) throw new Error('04: «Construir petición» ya no es el esperado (base)');
  p.jsCode = p.jsCode.replace(base, base.replace(' };', ', permitir_leido: a.outlook_marcar_leido === true };'));
  const reservar = nodo('Reservar acciones').parameters;
  const kind = 'SELECT c.*, acc.kind AS account_kind';
  if (reservar.query.split(kind).length !== 2) throw new Error('04: «Reservar acciones» ya no es el esperado (kind)');
  // nosemgrep: mailhub.sql-concatenado -- columnas fijas del generador en la consulta de 04, sin datos del correo ni de n8n
  reservar.query = reservar.query.replace(kind, `${kind}, acc.outlook_marcar_leido,\n       coalesce(acc.no_etiquetar_marcados, true) AS no_etiquetar_marcados,\n       coalesce((SELECT s.value FROM mail.settings s WHERE s.key = 'outlook_detectar_anclados'), 'on') <> 'off' AS detectar_anclados`);
  const r = nodo('Resultado').parameters;
  if (!r.jsCode.includes("$('04 · Construir petición').itemMatching(index)")) throw new Error('04: «Resultado» ya no es el esperado');
  r.jsCode = RESULTADO_OUTLOOK('04 · Construir petición');
}

// Histórico de Outlook (#893, migración 049): el de Gmail (026, 045) con Graph. Lista solo los ids de la Bandeja de
// entrada (la carpeta que vigila el trigger), del más reciente al más antiguo; el cursor es el @odata.nextLink. La
// reconciliación de 045 («after:<epoch> ...») pasa a un $filter por receivedDateTime. Cada correo se pide con el nodo
// Microsoft Outlook (raw, lo mismo que da el trigger) y sigue por el mismo camino que el trigger desde «Adjuntos».
function historicoOutlook({ H, yh, X0, agregar, code, nota, postgres, nuevoSi, conectar, aislados, nodos, ADJUNTOS, CUENTA_DE }) {
  const ID = '/^[A-Za-z0-9_=+\\/-]{1,512}$/';
  nota('Tramo histórico', [X0 - 40, yh - 160], '## Histórico de Outlook (#893)\nCada 2 min, un paso de `mail.history_step` (026, 045): listar una página de ids de la Bandeja de entrada con Graph, pedir hasta 20 correos o esperar (reglas no activas, lote en curso, reintento con `Retry-After` o tope de 24 h del freno).', 520, 120);
  const CADA2 = agregar({ name: H('Cada 2 minutos'), type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [-760, yh],
    parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 2 }] } } });
  code(H('Config'), [X0, yh], [
    `// La cuenta es la de «${CUENTA_DE}» (sus parámetros: este tramo no pasa por ese nodo antes de llamar a la API). Con`,
    '// la dirección de ejemplo, una plantilla del 01, un dominio reservado, una expresión o sin dirección no hace nada:',
    '// ni API ni base (#755, #765).',
    '// lote: como mucho 20 (con más, la regla del 50 % del freno podría saltar). reserva y acciones_por_correo: el margen',
    '// para no llegar nunca al tope de 300 acciones de reglas en 24 h (mail.history_step, 026). q: la carpeta.',
    'const RESERVADO = /(^|\\.)(test|example|invalid|localhost)$|(^|\\.)example\\.(com|net|org)$/;',
    "const PLANTILLA = ['tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com'];",
    `const asignaciones = $('${CUENTA_DE}').params?.assignments?.assignments ?? [];`,
    "const cuenta = String(asignaciones.find((a) => a.name === '_account')?.value ?? '').trim().toLowerCase();",
    'const dominio = /^[^@\\s=]+@([^@\\s]+)$/.exec(cuenta)?.[1];',
    'if (!dominio || PLANTILLA.includes(cuenta) || RESERVADO.test(dominio)) return [];',
    "return [{ json: { provider: 'outlook', account: cuenta, lote: 20, reserva: 40, acciones_por_correo: 3, q: 'inbox', por_pagina: 500 } }];",
  ].join('\n'));
  postgres(H('Siguiente paso'), [X0 + 220, yh], '-- Concilia y decide: listar, obtener (ids), esperar (motivo) o terminado (026).\nSELECT mail.history_step($1::jsonb) AS paso;');
  aislados.add(H('Siguiente paso'));
  nuevoSi(H('¿Listar?'), [X0 + 440, yh], 'condicion historico listar', "={{ $json.paso.accion === 'listar' }}");
  code(H('URL de la página'), [X0 + 660, yh - 100], [
    '// La página siguiente es el @odata.nextLink de Graph (solo si es de graph.microsoft.com); la primera, la Bandeja de',
    '// entrada con solo los ids, del más reciente al más antiguo. La reconciliación de 045 llega como «after:<epoch> inbox».',
    "const BASE = 'https://graph.microsoft.com/v1.0/';",
    'const paso = $json.paso ?? {};',
    "if (typeof paso.page_token === 'string' && paso.page_token.startsWith(BASE) && paso.page_token.length <= 4000) {",
    '  return [{ json: { url: paso.page_token } }];',
    '}',
    "const desde = /^after:(\\d{1,12})\\s/.exec(String(paso.q ?? ''))?.[1];",
    'const top = Math.min(Math.max(Number.parseInt(paso.por_pagina, 10) || 500, 1), 1000);',
    "const params = [['$select', 'id'], ['$top', String(top)]];",
    "if (desde) params.push(['$filter', `receivedDateTime ge ${new Date(Number(desde) * 1000).toISOString()}`]);",
    "params.push(['$orderby', 'receivedDateTime desc']);",
    "return [{ json: { url: `${BASE}me/mailFolders/inbox/messages?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}` } }];",
  ].join('\n'));
  nodos.find((n) => n.name === H('URL de la página')).onError = 'continueErrorOutput';
  agregar({ name: H('Listar página'), type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [X0 + 880, yh - 100],
    onError: 'continueErrorOutput', retryOnFail: true, maxTries: 3, waitBetweenTries: 5000,
    parameters: {
      method: 'GET',
      url: '={{ $json.url }}',
      authentication: 'predefinedCredentialType',
      nodeCredentialType: 'microsoftOutlookOAuth2Api',
      options: { response: { response: { fullResponse: true, neverError: true } } },
    } });
  code(H('Leer página'), [X0 + 1100, yh - 100], [
    '// Solo los ids (nunca asuntos ni remitentes: $select=id). Un 429, 5xx o token caducado va a la salida de error con el',
    '// Retry-After de Graph, si vino: mail.history_failed espera al menos eso (049) sin perder el cursor.',
    "const cfg = $('Histórico · Config').first().json;",
    'const r = $input.first().json;',
    'const estado = Number(r.statusCode);',
    'if (estado !== 200) {',
    "  const espera = Number.parseInt(String(r.headers?.['retry-after'] ?? ''), 10);",
    "  throw new Error(`listar: HTTP ${estado || 'sin respuesta'}${espera > 0 && espera < 100000 ? ` (Retry-After ${espera} s)` : ''}`);",
    '}',
    "const b = typeof r.body === 'object' && r.body ? r.body : {};",
    `const ids = (Array.isArray(b.value) ? b.value : []).map((m) => String(m?.id ?? '')).filter((id) => ${ID}.test(id));`,
    "const siguiente = b['@odata.nextLink'];",
    "const next = typeof siguiente === 'string' && siguiente.startsWith('https://graph.microsoft.com/v1.0/') ? siguiente : null;",
    'return [{ json: { ...cfg, ids, next_page_token: next, estimate: null } }];',
  ].join('\n'));
  nodos.find((n) => n.name === H('Leer página')).onError = 'continueErrorOutput';
  postgres(H('Guardar página'), [X0 + 1320, yh - 100], '-- Guarda los ids de la página y el cursor, y devuelve el siguiente paso (026, 049).\nSELECT mail.history_listed($1::jsonb) AS paso;');
  aislados.add(H('Guardar página'));
  code(H('Ids del lote'), [X0 + 1540, yh], [
    '// Un ítem por id que pedir (como mucho 20); con cualquier otro paso (esperar, terminado, listar otra vez) nada.',
    'const paso = $input.first()?.json?.paso ?? {};',
    "if (paso.accion !== 'obtener' || !Array.isArray(paso.ids)) return [];",
    `return paso.ids.filter((id) => ${ID}.test(id)).map((id) => ({ json: { id } }));`,
  ].join('\n'));
  // Sin adjuntos, como el trigger: los baja «Adjuntos · Obtener con el nodo» y, si no puede, Graph uno a uno (#966).
  agregar({ name: H('Obtener mensaje'), type: 'n8n-nodes-base.microsoftOutlook', typeVersion: 2, position: [X0 + 1760, yh],
    onError: 'continueErrorOutput', retryOnFail: true, maxTries: 3, waitBetweenTries: 5000,
    parameters: {
      resource: 'message',
      operation: 'get',
      messageId: { __rl: true, value: '={{ $json.id }}', mode: 'id' },
      output: 'raw',
      options: {},
    } });
  code(H('Resumir fallo'), [X0 + 1980, yh + 200], [
    '// Un solo fallo por ejecución para mail.history_failed, con el texto técnico sin direcciones (nunca el correo) y el',
    '// Retry-After de Graph, si vino. Un id que Graph ya no tiene (404 al pedirlo: borrado o movido a otra carpeta, que en',
    '// Outlook le cambia el id) va en «borrados» y no se reintenta (059, #966); si solo hay de esos, no es un fallo.',
    "const cfg = $('Histórico · Config').first().json;",
    `const ID = ${ID};`,
    'const NO_EXISTE = /could not be found|ErrorItemNotFound/i;',
    "const textoDe = (j) => String(j.error?.message ?? j.error ?? j.message ?? 'sin mensaje');",
    'const items = $input.all().map((it) => it.json ?? {});',
    "const esBorrado = (j) => typeof j.id === 'string' && ID.test(j.id) && NO_EXISTE.test(textoDe(j));",
    'const borrados = [...new Set(items.filter(esBorrado).map((j) => j.id))].slice(0, 20);',
    'const otros = items.filter((j) => !esBorrado(j));',
    'if (!otros.length) return [{ json: { provider: cfg.provider, account: cfg.account, error: null, fallos: 0, borrados } }];',
    'const original = textoDe(otros[0]);',
    'const espera = /Retry-After (\\d{1,5}) s/.exec(original)?.[1];',
    "// Por code points: un corte a mitad de un emoji haría rechazar el jsonb (#830).",
    "const texto = Array.from(original.replace(/[^\\s@<>\"']+@[^\\s@<>\"']+/g, '<direccion>').replace(/\\s+/g, ' ')).slice(0, 200).join('');",
    'return [{ json: { provider: cfg.provider, account: cfg.account, error: texto, fallos: otros.length, borrados, ...(espera ? { retry_after_s: Number(espera) } : {}) } }];',
  ].join('\n'));
  postgres(H('Anotar fallo'), [X0 + 2200, yh + 200], "-- Espera exponencial (o el Retry-After, si es más), da por borrados los ids que Graph ya no tiene y devuelve a\n-- pendiente lo pedido que no llegó (026, 049, 059). message: para «Comprobar fallos» (nada si solo hubo borrados).\nSELECT mail.history_failed($1::jsonb) AS fallo,\n       CASE WHEN nullif($1::jsonb->>'error', '') IS NOT NULL THEN 'Histórico de Outlook: ' || ($1::jsonb->>'error') END AS message;");
  aislados.add(H('Anotar fallo'));
  nuevoSi(H('¿Fallo?'), [X0 + 2420, yh + 200], 'condicion historico fallo', '={{ $json.message != null }}');
  conectar(CADA2, H('Config'));
  conectar(H('Config'), H('Siguiente paso'));
  conectar(H('Siguiente paso'), H('¿Listar?'));
  conectar(H('¿Listar?'), H('URL de la página'));
  conectar(H('¿Listar?'), H('Ids del lote'), { salida: 1 });
  conectar(H('URL de la página'), H('Listar página'));
  conectar(H('URL de la página'), H('Resumir fallo'), { salida: 1 });
  conectar(H('Listar página'), H('Leer página'));
  conectar(H('Listar página'), H('Resumir fallo'), { salida: 1 });
  conectar(H('Leer página'), H('Guardar página'));
  conectar(H('Leer página'), H('Resumir fallo'), { salida: 1 });
  conectar(H('Guardar página'), H('Ids del lote'));
  conectar(H('Ids del lote'), H('Obtener mensaje'));
  conectar(H('Obtener mensaje'), ADJUNTOS);
  conectar(H('Obtener mensaje'), H('Resumir fallo'), { salida: 1 });
  conectar(H('Resumir fallo'), H('Anotar fallo'));
  conectar(H('Anotar fallo'), H('¿Fallo?'));
  return CADA2;
}

// Adjuntos de Outlook (#966): el nodo Microsoft Outlook con downloadAttachments pide el $value de todos los adjuntos y
// Graph responde 405 al de un enlace de OneDrive o SharePoint (referenceAttachment): el correo entero fallaba, y en el
// trigger el poll se quedaba sin avanzar. El trigger y el histórico traen el correo sin adjuntos; si tiene, se bajan con
// el nodo (los mismos binarios que antes) y, si falla, el correo sigue sin binarios y «Inline · ¿Sin descargar?» pide
// a Graph la lista y baja uno a uno los de archivo (los demás se anuncian sin binario y 08 los registra unscannable).
function adjuntosOutlook({ agregar, code, nuevoSi, conectar, conexiones, nodos, CUENTA_DE }) {
  const A = (nombre) => `Adjuntos · ${nombre}`;
  const trigger = nodos.find((n) => n.name === 'Outlook');
  if (trigger?.parameters?.options?.downloadAttachments !== true
    || JSON.stringify(conexiones.Outlook?.main) !== JSON.stringify([[{ node: CUENTA_DE, type: 'main', index: 0 }]])) {
    throw new Error('Outlook: el trigger ya no es el esperado (adjuntos descargados, a Cuenta: Outlook)');
  }
  trigger.parameters.options = {};
  const pedir = nodos.find((n) => n.name === 'Inline · ¿Sin descargar?')?.parameters?.conditions?.conditions?.[0];
  const ORIGINAL = /^=\{\{ (\$json\.hasAttachments !== true && .+) \}\}$/.exec(pedir?.leftValue ?? '');
  if (!ORIGINAL) throw new Error('Outlook: «Inline · ¿Sin descargar?» ya no es el esperado');
  pedir.leftValue = `={{ $json._graph_inline?.pedir === true || (${ORIGINAL[1]}) }}`;
  for (const n of nodos.filter((x) => ['Inline · Graph: lista de adjuntos', 'Inline · Graph: descargar'].includes(x.name))) {
    Object.assign(n, { retryOnFail: true, maxTries: 3, waitBetweenTries: 5000 });
  }
  // contentId solo existe en fileAttachment: en el $select de la colección Graph responde 400 a cualquier correo; con el
  // tipo delante lo da en los de archivo y admite los de enlace.
  const lista = nodos.find((n) => n.name === 'Inline · Graph: lista de adjuntos').parameters;
  if (lista.url.split(',isInline,contentId&').length !== 2) throw new Error('Outlook: «Inline · Graph: lista de adjuntos» ya no es la esperada');
  lista.url = lista.url.replace(',isInline,contentId&', ',isInline,microsoft.graph.fileAttachment/contentId&');
  nuevoSi(A('¿Con adjuntos?'), [-2430, -420], 'condicion adjuntos outlook', '={{ $json.hasAttachments === true }}');
  agregar({ name: A('Obtener con el nodo'), type: 'n8n-nodes-base.microsoftOutlook', typeVersion: 2, position: [-2210, -520],
    onError: 'continueErrorOutput',
    parameters: {
      resource: 'message',
      operation: 'get',
      messageId: { __rl: true, value: '={{ $json.id }}', mode: 'id' },
      output: 'raw',
      options: { downloadAttachments: true, attachmentsPrefix: 'attachment_' },
    } });
  code(A('Por Graph'), [-1990, -420], [
    '// El nodo no pudo bajar algún adjunto (p. ej. 405 en el $value de un enlace de OneDrive): el correo sigue sin binarios',
    '// y «Inline · ¿Sin descargar?» pide a Graph la lista y baja uno a uno los de archivo (#966). La salida de error trae',
    '// el correo de entrada con «error»; _graph_inline lo sustituye «Inline · Partes inline» y 02 no lo guarda.',
    'return $input.all().map(({ json }) => {',
    '  const { error: _error, ...correo } = json;',
    '  return { json: { ...correo, _graph_inline: { pedir: true } } };',
    '});',
  ].join('\n'));
  conexiones.Outlook.main = [[]];
  conectar('Outlook', A('¿Con adjuntos?'));
  conectar(A('¿Con adjuntos?'), A('Obtener con el nodo'));
  conectar(A('¿Con adjuntos?'), CUENTA_DE, { salida: 1 });
  conectar(A('Obtener con el nodo'), CUENTA_DE);
  conectar(A('Obtener con el nodo'), A('Por Graph'), { salida: 1 });
  conectar(A('Por Graph'), CUENTA_DE);
  return A('¿Con adjuntos?');
}

// Carpetas de Outlook (#902, migraciones 051 y 053): inventario de SOLO LECTURA de las carpetas (GET de mailFolders:
// nombre, padre y totales) cada 6 h y el índice remitente→carpeta de las demás carpetas: GET de sus mensajes con solo
// from, sender, parentFolderId y receivedDateTime, agregados aquí por remitente (número y fechas). De esas carpetas no
// se guarda copia de ningún correo ni sus ids (decisión del usuario del 22-oct, 15:56).
function carpetasOutlook({ yc, X0, agregar, code, nota, postgres, nuevoSi, conectar, aislados, nodos, CUENTA_DE }) {
  const C = (nombre) => `Carpetas · ${nombre}`;
  const ID = '/^[A-Za-z0-9_=+\\/-]{1,512}$/';
  nota('Tramo carpetas', [X0 - 40, yc - 160], '## Carpetas de Outlook (#902)\nSolo lectura: cada 6 h el inventario de carpetas (`mail.mail_folders`) y el índice remitente→carpeta (`mail.outlook_sender_folders`: solo remitente, carpeta, número y fechas; nunca copia de ningún correo). Nunca mueve, crea, renombra ni borra carpetas.', 520, 140);
  const CADA5 = agregar({ name: C('Cada 5 minutos'), type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [-760, yc],
    parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 5 }] } } });
  code(C('Config'), [X0, yc], [
    `// La cuenta es la de «${CUENTA_DE}». Con la dirección de ejemplo, una plantilla, un dominio reservado o sin dirección`,
    '// no hace nada: ni API ni base (#755, #765).',
    'const RESERVADO = /(^|\\.)(test|example|invalid|localhost)$|(^|\\.)example\\.(com|net|org)$/;',
    "const PLANTILLA = ['tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com'];",
    `const asignaciones = $('${CUENTA_DE}').params?.assignments?.assignments ?? [];`,
    "const cuenta = String(asignaciones.find((a) => a.name === '_account')?.value ?? '').trim().toLowerCase();",
    'const dominio = /^[^@\\s=]+@([^@\\s]+)$/.exec(cuenta)?.[1];',
    'if (!dominio || PLANTILLA.includes(cuenta) || RESERVADO.test(dominio)) return [];',
    "return [{ json: { provider: 'outlook', account: cuenta } }];",
  ].join('\n'));
  postgres(C('Siguiente paso'), [X0 + 220, yc], '-- Listar carpetas o el índice de remitentes (solo GET) o esperar (051, 053).\nSELECT mail.outlook_carpetas_paso($1::jsonb) AS paso;');
  aislados.add(C('Siguiente paso'));
  nuevoSi(C('¿Listar?'), [X0 + 440, yc], 'condicion carpetas listar', "={{ $json.paso.accion === 'listar' }}");
  code(C('URLs'), [X0 + 660, yc - 100], [
    '// Solo GET de carpetas (mailFolders) de Graph; en las de mensajes, solo con $select=from,sender,parentFolderId,',
    '// receivedDateTime (ni asunto, ni cuerpo, ni $expand). Cualquier otra URL que llegara de la base se descarta aquí.',
    'const RE = /^https:\\/\\/graph\\.microsoft\\.com\\/v1\\.0\\/[^?#]*mailFolders/i;',
    "const SOLO = '$select=from,sender,parentFolderId,receivedDateTime';",
    'const decod = (u) => { try { return decodeURIComponent(u); } catch { return null; } };',
    'const mensajesOk = (u) => {',
    '  const d = decod(u);',
    "  return d !== null && d.toLowerCase().includes(SOLO.toLowerCase()) && !/\\$expand|body|subject|attachments|uniquebody|\\/\\$value/i.test(d);",
    '};',
    'const paso = $input.first()?.json?.paso ?? {};',
    'return (Array.isArray(paso.urls) ? paso.urls : [])',
    "  .filter((u) => typeof u?.url === 'string' && u.url.length <= 4000 && RE.test(u.url) && ['conocida', 'carpetas', 'mensajes'].includes(u.kind))",
    "  .filter((u) => u.kind !== 'mensajes' || mensajesOk(u.url))",
    '  .slice(0, 10)',
    '  .map((u) => ({ json: { url: u.url, kind: u.kind, ref: u.ref ?? null } }));',
  ].join('\n'));
  agregar({ name: C('Listar'), type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [X0 + 880, yc - 100],
    onError: 'continueErrorOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 5000,
    parameters: {
      method: 'GET',
      url: '={{ $json.url }}',
      authentication: 'predefinedCredentialType',
      nodeCredentialType: 'microsoftOutlookOAuth2Api',
      options: { response: { response: { fullResponse: true, neverError: true } } },
    } });
  code(C('Leer respuestas'), [X0 + 1100, yc - 100], [
    '// Carpetas: id, nombre, padre y totales. Mensajes: solo agregados por remitente (dirección en minúsculas, número y',
    '// primera y última fecha); nunca ids, asuntos ni cuerpos. Un 4xx/5xx va a la base con su código de Graph y su',
    '// Retry-After: la URL sigue en la cola y se espera (051).',
    `const cfg = $('${C('Config')}').first().json;`,
    `const ID = ${ID};`,
    'const DIR = /^[^@\\s]{1,200}@[^@\\s]{1,119}$/;',
    'const FECHA = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,7})?Z$/;',
    'const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);',
    'const resultados = $input.all().map((item, i) => {',
    `  const u = $('${C('URLs')}').itemMatching(i).json;`,
    '  const r = item.json;',
    '  const status = Number(r.statusCode) || 0;',
    "  const b = r.body && typeof r.body === 'object' ? r.body : {};",
    '  const out = { url: u.url, kind: u.kind, ref: u.ref, status };',
    '  if (status !== 200) {',
    "    const espera = Number.parseInt(String(r.headers?.['retry-after'] ?? ''), 10);",
    '    if (espera > 0 && espera < 100000) out.retry_after_s = espera;',
    "    const codigo = String(b.error?.code ?? '');",
    '    if (/^[A-Za-z_.]{1,60}$/.test(codigo)) out.codigo = codigo;',
    '    return out;',
    '  }',
    "  const lista = u.kind === 'conocida' ? [b] : (Array.isArray(b.value) ? b.value : []);",
    "  if (u.kind === 'mensajes') {",
    '    const agregados = new Map();',
    '    for (const m of lista) {',
    "      const dir = String(m?.from?.emailAddress?.address ?? m?.sender?.emailAddress?.address ?? '').trim().toLowerCase();",
    '      if (!DIR.test(dir)) continue;',
    "      const f = FECHA.test(String(m?.receivedDateTime ?? '')) ? m.receivedDateTime : null;",
    '      const a = agregados.get(dir) ?? { s: dir, n: 0, primero: null, ultimo: null };',
    '      a.n += 1;',
    '      if (f && (!a.primero || f < a.primero)) a.primero = f;',
    '      if (f && (!a.ultimo || f > a.ultimo)) a.ultimo = f;',
    '      agregados.set(dir, a);',
    '    }',
    '    out.remitentes = [...agregados.values()];',
    '  } else {',
    "    out.carpetas = lista.filter((c) => ID.test(String(c?.id ?? ''))).map((c) => ({",
    "      id: c.id, nombre: Array.from(String(c.displayName ?? '')).slice(0, 255).join(''),",
    "      padre: ID.test(String(c.parentFolderId ?? '')) ? c.parentFolderId : null,",
    '      hijas: n(c.childFolderCount), total: n(c.totalItemCount), no_leidos: n(c.unreadItemCount), oculta: c.isHidden === true,',
    '    }));',
    '  }',
    "  const next = b['@odata.nextLink'];",
    "  if (typeof next === 'string' && next.startsWith('https://graph.microsoft.com/v1.0/') && next.length <= 4000) out.next = next;",
    '  return out;',
    '});',
    'return [{ json: { ...cfg, resultados } }];',
  ].join('\n'));
  nodos.find((n) => n.name === C('Leer respuestas')).onError = 'continueErrorOutput';
  postgres(C('Guardar'), [X0 + 1320, yc - 100], '-- Guarda el inventario, las subcarpetas y los agregados por remitente de cada página (051, 053).\nSELECT mail.outlook_carpetas_guardar($1::jsonb) AS guardado;');
  aislados.add(C('Guardar'));
  code(C('Resumir fallo'), [X0 + 1540, yc + 200], [
    '// Un solo fallo por ejecución para mail.outlook_carpetas_fallo, con el texto técnico sin direcciones.',
    `const cfg = $('${C('Config')}').first().json;`,
    'const j = $input.first()?.json ?? {};',
    "const original = String(j.error?.message ?? j.error ?? j.message ?? 'sin mensaje');",
    "const texto = Array.from(original.replace(/[^\\s@<>\"']+@[^\\s@<>\"']+/g, '<direccion>').replace(/\\s+/g, ' ')).slice(0, 200).join('');",
    'return [{ json: { provider: cfg.provider, account: cfg.account, error: texto } }];',
  ].join('\n'));
  postgres(C('Anotar fallo'), [X0 + 1760, yc + 200], "-- Espera tras un fallo (051). message: para «Comprobar fallos».\nSELECT mail.outlook_carpetas_fallo($1::jsonb) AS fallo, 'Carpetas de Outlook: ' || ($1::jsonb->>'error') AS message;");
  aislados.add(C('Anotar fallo'));
  conectar(CADA5, C('Config'));
  conectar(C('Config'), C('Siguiente paso'));
  conectar(C('Siguiente paso'), C('¿Listar?'));
  conectar(C('¿Listar?'), C('URLs'));
  conectar(C('URLs'), C('Listar'));
  conectar(C('Listar'), C('Leer respuestas'));
  conectar(C('Listar'), C('Resumir fallo'), { salida: 1 });
  conectar(C('Leer respuestas'), C('Guardar'));
  conectar(C('Leer respuestas'), C('Resumir fallo'), { salida: 1 });
  conectar(C('Resumir fallo'), C('Anotar fallo'));
  return CADA5;
}

function generar({ extra = false, outlook = false } = {}) {
  if (outlook) extra = true;
  const NOMBRE = outlook ? '00 Mailhub Outlook cuenta' : extra ? '00 Mailhub Gmail cuenta 2' : '00 Mailhub Gmail completo';
  const PROVEEDOR = outlook ? 'Outlook' : 'Gmail';
  const CUENTA_DE = `Cuenta: ${PROVEEDOR}`;
  const nodos = [];
  const conexiones = {};
  const aislados = new Set();
  const agregar = (n) => {
    if (nodos.some((x) => x.name === n.name)) throw new Error(`nodo repetido: ${n.name}`);
    nodos.push({ ...n, id: uuid(n.name) });
    return n.name;
  };
  // entrada: el índice de entrada del nodo destino (un Merge tiene dos); se conserva el de los workflows copiados (#929).
  const conectar = (desde, hacia, { salida = 0, tipo = 'main', entrada = 0 } = {}) => {
    const ramas = ((conexiones[desde] ??= {})[tipo] ??= []);
    while (ramas.length <= salida) ramas.push([]);
    ramas[salida].push({ node: hacia, type: tipo, index: entrada });
  };
  const noop = (nombre, posicion) => agregar({ name: nombre, type: 'n8n-nodes-base.noOp', typeVersion: 1, position: posicion, parameters: {} });
  const code = (nombre, posicion, jsCode) => agregar({ name: nombre, type: 'n8n-nodes-base.code', typeVersion: 2, position: posicion, parameters: { jsCode } });
  const nota = (nombre, posicion, content, width = 600, height = 120) =>
    agregar({ name: nombre, type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: posicion, parameters: { width, height, content } });

  let y = 0;
  const X0 = 0;
  // Copia los nodos de un workflow a la banda siguiente del lienzo. entradas: triggers que pasan a ser un NoOp con el
  // nombre dado (el destino de lo que antes era un Execute Workflow). alias: referencias a nodos quitados que pasan a
  // otro nodo. sustituir: conexiones hacia un nodo quitado que van a otro nodo del 00. aislar: los errores van a FALLOS.
  function copiar(archivo, prefijo, { quitar = [], entradas = {}, alias = {}, renombrar = {}, sustituir = {}, aislar = false, ajustar } = {}) {
    const w = leer(archivo);
    const quedan = w.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote' && !quitar.includes(n.name));
    const nombres = new Map(quedan.map((n) => [n.name, `${prefijo} · ${entradas[n.name] ?? renombrar[n.name] ?? n.name}`]));
    for (const [de, a] of Object.entries(alias)) nombres.set(de, nombres.get(a));
    const xs = quedan.map((n) => n.position[0]);
    const ys = quedan.map((n) => n.position[1]);
    const [x0, y0] = [Math.min(...xs), Math.min(...ys)];
    const banda = y;
    nota(`Tramo ${prefijo}`, [X0 - 40, banda - 160], `## ${w.name}\nCopia de \`${archivo}\` (scripts/generar-workflow-00.js).`, 520, 120);
    for (const n of quedan) {
      const nuevo = entradas[n.name] !== undefined
        ? { name: nombres.get(n.name), type: 'n8n-nodes-base.noOp', typeVersion: 1, parameters: {} }
        : { ...JSON.parse(JSON.stringify(n)), name: nombres.get(n.name), parameters: reescribir(n.parameters, nombres, `${archivo} «${n.name}»`) };
      nuevo.position = [X0 + n.position[0] - x0, banda + n.position[1] - y0];
      if (aislar && AISLABLES.has(nuevo.type) && !nuevo.onError) {
        nuevo.onError = 'continueErrorOutput';
        aislados.add(nuevo.name);
      }
      agregar(nuevo);
    }
    for (const [origen, salidas] of Object.entries(w.connections)) {
      if (!nombres.has(origen) || alias[origen]) continue;
      for (const [tipo, ramas] of Object.entries(salidas)) {
        ramas.forEach((rama, i) => (rama || []).forEach((c) => {
          const destino = nombres.get(c.node) ?? sustituir[c.node];
          if (destino && !alias[c.node]) conectar(nombres.get(origen), destino, { salida: i, tipo, entrada: c.index ?? 0 });
        }));
      }
    }
    if (ajustar) ajustar((nombre) => nodos.find((n) => n.name === `${prefijo} · ${nombre}`));
    y = banda + Math.max(...ys) - y0 + 420;
    return (nombre) => `${prefijo} · ${nombre}`;
  }

  // 01: solo la fila de Gmail (o la de Outlook personal, con sus nodos de Graph para las imágenes inline), con la cuenta
  // de ejemplo.
  const w01 = leer('01-ingesta-correo.json');
  const trigger = nodoDe(w01, outlook ? 'Outlook: tu@outlook.com' : w01.nodes.find((n) => n.type === 'n8n-nodes-base.gmailTrigger').name);
  const cuenta = nodoDe(w01, w01.connections[trigger.name].main[0][0].node);
  const asignacion = (nombre) => cuenta.parameters.assignments.assignments.find((a) => a.name === nombre);
  if (asignacion('_provider').value !== (outlook ? 'outlook' : 'gmail') || asignacion('_account_kind').value !== 'personal'
    || asignacion('_attachments_downloaded').value !== true || trigger.parameters.options.downloadAttachments !== true) {
    throw new Error(`01: la fila de ${PROVEEDOR} ya no es la esperada (${PROVEEDOR.toLowerCase()}, personal, adjuntos descargados)`);
  }
  asignacion('_account').value = CUENTA;
  const GUARDA_NOMBRE = 'Comprobar cuenta';
  let CUENTA_NODO;
  if (outlook) {
    // La fila entera (trigger, Cuenta y los nodos de Graph de #127), tal cual, sin la dirección en los nombres. Sus
    // nodos no se nombran entre sí: los dos que iban a «Comprobar cuenta» de 01 van a la guarda del 00.
    const FILA = {
      'Outlook: tu@outlook.com': 'Outlook',
      'Cuenta: tu@outlook.com': CUENTA_DE,
      '¿Inline sin descargar? tu@outlook.com': 'Inline · ¿Sin descargar?',
      'Graph: lista de adjuntos tu@outlook.com': 'Inline · Graph: lista de adjuntos',
      'Con la lista: tu@outlook.com': 'Inline · Con la lista',
      'Partes inline: tu@outlook.com': 'Inline · Partes inline',
      '¿Descargar? tu@outlook.com': 'Inline · ¿Descargar?',
      'Graph: descargar tu@outlook.com': 'Inline · Graph: descargar',
      'Con las descargas: tu@outlook.com': 'Inline · Con las descargas',
      'Juntar inline: tu@outlook.com': 'Inline · Juntar inline',
    };
    const deFila = w01.nodes.filter((n) => n.name.endsWith('tu@outlook.com')).map((n) => n.name).sort();
    if (JSON.stringify(deFila) !== JSON.stringify(Object.keys(FILA).sort())) throw new Error('01: la fila de Outlook ya no es la esperada');
    const fin = nodoDe(w01, 'Juntar inline: tu@outlook.com').position;
    const dx = -540 - fin[0];
    const dy = -trigger.position[1];
    for (const [de, a] of Object.entries(FILA)) {
      const n = de === trigger.name ? trigger : de === cuenta.name ? cuenta : nodoDe(w01, de);
      if (JSON.stringify(n.parameters).includes('$(')) throw new Error(`01: «${de}» nombra otro nodo`);
      agregar({ ...n, name: a, position: [n.position[0] + dx, n.position[1] + dy] });
    }
    for (const de of Object.keys(FILA)) {
      (w01.connections[de]?.main ?? []).forEach((rama, i) => (rama || []).forEach((c) => {
        const destino = c.node === 'Comprobar cuenta' ? GUARDA_NOMBRE : FILA[c.node];
        if (!destino) throw new Error(`01: «${de}» va a un nodo de fuera de la fila: ${c.node}`);
        conectar(FILA[de], destino, { salida: i, entrada: c.index ?? 0 });
      }));
    }
    CUENTA_NODO = CUENTA_DE;
  } else {
    const GMAIL = agregar({ ...trigger, name: 'Gmail', position: [-760, 0] });
    CUENTA_NODO = agregar({ ...cuenta, name: CUENTA_DE, position: [-540, 0] });
    conectar(GMAIL, CUENTA_NODO);
  }
  // Ninguna prueba ejecuta el 00 con datos fake: aquí se rechaza cualquier dominio reservado, no solo CUENTA.
  const GUARDA = code(GUARDA_NOMBRE, [-320, 0], [
    `// Para antes de guardar nada si «${CUENTA_DE}» sigue con la dirección de ejemplo del 00, con una plantilla del 01`,
    '// (gmail/outlook/empresa) o con un dominio reservado (RFC 2606 y 6761): mail.upsert_email crearía una cuenta que no',
    '// es la tuya con tu correo dentro (#755, #765).',
    'const RESERVADO = /(^|\\.)(test|example|invalid|localhost)$|(^|\\.)example\\.(com|net|org)$/;',
    "const PLANTILLA = ['tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com'];",
    'for (const { json } of $input.all()) {',
    "  const cuenta = String(json._account ?? '').trim().toLowerCase();",
    '  const dominio = /^[^@\\s]+@([^@\\s]+)$/.exec(cuenta)?.[1];',
    '  if (!dominio) {',
    `    throw new Error('«${CUENTA_DE}» no tiene una dirección válida en _account: escribe la tuya, en minúsculas. No se ha guardado nada.');`,
    '  }',
    '  if (PLANTILLA.includes(cuenta) || RESERVADO.test(dominio)) {',
    '    throw new Error(`«' + CUENTA_DE + '» sigue con una dirección de ejemplo (@${dominio}) en _account: escribe tu dirección de ' + PROVEEDOR
      + ', en minúsculas, en _account y en la salida de «04 · Por cuenta» (condición y nombre). No se ha guardado nada.`);',
    '  }',
    '}',
    'return $input.all();',
  ].join('\n'));
  if (!outlook) conectar(CUENTA_NODO, GUARDA);

  // 02 con 08 (una ejecución por correo en 02: aquí todos los correos a la vez; 08 ya los separa por email_id) y 03.
  const n02 = copiar('02-normalizar-y-guardar.json', '02', {
    quitar: ['Guardar adjuntos', 'Aplicar reglas'],
    entradas: { 'Llamado desde ingesta': 'Llamado desde ingesta' },
    sustituir: { 'Guardar adjuntos': '08 · Llamado desde 02', 'Aplicar reglas': '03 · Llamado tras guardar' },
  });
  const n08 = copiar('08-guardar-adjuntos.json', '08', { entradas: { 'Llamado desde 02': 'Llamado desde 02' }, aislar: true });
  // Como el Execute Workflow de 02 (continuar si falla): las reglas siguen después de 08, haya ido bien o no.
  const seguir = nodos.find((n) => n.name === n02('Seguir con reglas'));
  seguir.position = [nodos.find((n) => n.name === n02('Preparar adjuntos')).position[0] + 220, y - 300];
  conectar(n02('Preparar adjuntos'), n02('Seguir con reglas'));
  copiar('03-reglas.json', '03', {
    entradas: { 'Llamado tras guardar': 'Llamado tras guardar' },
    // En Outlook las categorías solo son las de la taxonomía (04 · Encolar categorías): las reglas no ponen otras.
    // Carpetas intocables (#902, migración 051): en Outlook las reglas no encolan ninguna acción; marcar como leído, solo
    // con outlook_marcar_leido y en la Bandeja de entrada (la base lo vuelve a comprobar).
    ajustar: outlook && ((nodo) => {
      const p = nodo('Construir acciones').parameters;
      const ini = p.jsCode.indexOf("  const labels = list(e.provider === 'gmail' ? e.add_labels_gmail : e.add_labels_outlook);");
      const fin = p.jsCode.indexOf('\n  return {\n    json: {\n      email_id');
      if (ini < 0 || fin < ini || !p.jsCode.slice(ini, fin).includes("actions.push({ action: 'archive', rule: e.rule });")) {
        throw new Error('03: «Construir acciones» ya no es el esperado');
      }
      p.jsCode = p.jsCode.slice(0, ini) + [
        '  // Outlook (#893, #902, migración 051): las reglas no encolan nada en Outlook: ni categorías (solo la taxonomía, que',
        '  // pone 04 · Encolar categorías) ni archivar, mover, reenviar o borradores (las carpetas no se tocan). Marcar como',
        '  // leído, solo con outlook_marcar_leido y en la Bandeja de entrada.',
        '  if (e.mark_read === true && e.is_read !== true && e.outlook_marcar_leido === true && e.outlook_en_bandeja === true) {',
        "    actions.push({ action: 'mark_read', rule: e.rule });",
        '  }',
        '',
      ].join('\n') + p.jsCode.slice(fin);
      const avisos = 'notifications: e.notify ? ';
      if (p.jsCode.split(avisos).length !== 2) throw new Error('03: «Construir acciones» ya no es el esperado (avisos)');
      // Los correos de otras carpetas (solo lectura) no avisan: son antiguos y solo sirven para guías e informes.
      p.jsCode = p.jsCode.replace(avisos, 'notifications: e.notify && e.outlook_en_bandeja === true ? ');
      const q = nodo('Cargar correo').parameters;
      const fwd = "coalesce((SELECT s.value = 'on' FROM mail.settings s WHERE s.key = 'forwards_enabled'), false) AS forwards_enabled";
      if (q.query.split(fwd).length !== 2) throw new Error('03: «Cargar correo» ya no es el esperado');
      q.query = q.query.replace(fwd, `${fwd},\n       a.outlook_marcar_leido, mail.outlook_en_bandeja(e.id, e.account) AS outlook_en_bandeja`);
    }),
  });

  const DESPUES = code('Después de la ingesta', [-540, y - 200], extra
    ? '// Un solo ítem para lo que sigue a la ingesta: la cola de acciones de esta cuenta (04). Adjuntos y embeddings los\n// procesa el tramo 13 del 00 principal.\nreturn [{ json: {} }];'
    : '// Un solo ítem para lo que sigue a la ingesta: la cola de acciones (04) y el lote de adjuntos y embeddings (13).\nreturn [{ json: {} }];');

  // 04: la salida de Gmail; Construir petición (bloqueo de reenvíos m365) y la reserva (D35, modo estricto) son las de 04.
  // Encolar etiquetas recorre todas las cuentas en cada llamada: solo el 00 principal la lleva (#859).
  // Outlook (#893): la salida de Outlook personal de 04 con las peticiones de Graph de categorías (049) en vez de
  // etiquetas, y sin Encolar etiquetas (las categorías de esta cuenta las encola su propio «04 · Encolar categorías»).
  const CUENTA_EXPR = `={{ String($('${CUENTA_DE}').params.assignments.assignments.find((a) => a.name === '_account')?.value ?? '').trim().toLowerCase() }}`;
  const n04 = copiar('04-ejecutor-acciones.json', '04', {
    quitar: outlook
      ? ['Ejecutar ahora', 'HTTP: tu.cuenta@gmail.com', 'HTTP: tu.cuenta@gmail.com (leer)', '¿Leer de Gmail?', 'HTTP: tu@empresa.com', 'Encolar etiquetas']
      : ['Ejecutar ahora', 'HTTP: tu@outlook.com', 'HTTP: tu@empresa.com', ...(extra ? ['Encolar etiquetas'] : [])],
    entradas: { 'Cada minuto': 'Entrada' },
    renombrar: outlook
      ? { 'HTTP: tu@outlook.com': 'HTTP: Outlook' }
      : { 'HTTP: tu.cuenta@gmail.com': 'HTTP: Gmail', 'HTTP: tu.cuenta@gmail.com (leer)': 'HTTP: Gmail (leer)' },
    aislar: true,
    ajustar: (nodo) => {
      const reglas = nodo('Por cuenta').parameters.rules;
      const [invalida, gmail, deOutlook] = reglas.values;
      if (invalida.outputKey !== 'invalida' || gmail.outputKey !== 'tu.cuenta@gmail.com' || deOutlook.outputKey !== 'tu@outlook.com') {
        throw new Error('04: «Por cuenta» ya no es el esperado');
      }
      const propia = outlook ? deOutlook : gmail;
      propia.conditions.conditions[0].rightValue = CUENTA;
      propia.outputKey = CUENTA;
      reglas.values = [invalida, propia];
      const sin = nodo('Sin nodo HTTP').parameters.assignments.assignments[0];
      if (!sin.value.includes('"04 Ejecutor de acciones"')) throw new Error('04: «Sin nodo HTTP» ya no es el esperado');
      sin.value = sin.value.replace('"04 Ejecutor de acciones"', `"${NOMBRE}"`);
      // Cada workflow de Gmail reserva solo las acciones de su cuenta (#797, mail.claim_actions de 035).
      const reservar = nodo('Reservar acciones').parameters;
      if (!reservar.query.includes('mail.claim_actions(20)')) throw new Error('04: «Reservar acciones» ya no es el esperado');
      reservar.query = `-- Solo las acciones de la cuenta de «${CUENTA_DE}» (#797).\n${reservar.query.replace('mail.claim_actions(20)', 'mail.claim_actions(20, $1)')}`;
      reservar.options = { ...(reservar.options || {}), queryReplacement: CUENTA_EXPR };
      if (outlook) ajustarOutlook04(nodo);
    },
  });
  conexiones[n04('Por cuenta')].main = [
    [{ node: n04('Resultado'), type: 'main', index: 0 }],
    [{ node: n04(outlook ? '¿Leer de Outlook?' : '¿Leer de Gmail?'), type: 'main', index: 0 }],
    [{ node: n04('Sin nodo HTTP'), type: 'main', index: 0 }],
  ];
  if (outlook) {
    // GET (categorías del correo y categorías maestras) por «HTTP: Outlook (leer)», sin cuerpo; lo demás, por «HTTP:
    // Outlook». Tras leer las de un correo, «Combinar categorías» prepara el PATCH (o nada si no cambian).
    const w04 = leer('04-ejecutor-acciones.json');
    const posDe = (nombre) => nodos.find((n) => n.name === n04(nombre)).position;
    const [px, py] = posDe('Por cuenta');
    const leerGmail = nodoDe(w04, '¿Leer de Gmail?');
    const si04 = (nombre, posicion, expr) => {
      const p = JSON.parse(JSON.stringify(leerGmail.parameters));
      p.conditions.conditions[0].id = uuid(`condicion 04 ${nombre}`);
      p.conditions.conditions[0].leftValue = expr;
      return agregar({ ...leerGmail, name: n04(nombre), position: posicion, parameters: p });
    };
    si04('¿Leer de Outlook?', [px + 140, py - 100], "={{ $json.request.method === 'GET' }}");
    const http = nodoDe(w04, 'HTTP: tu@outlook.com');
    agregar({ ...http, name: n04('HTTP: Outlook (leer)'), position: [px + 300, py - 260],
      parameters: { method: 'GET', url: '={{ $json.request.url }}', authentication: 'predefinedCredentialType',
        nodeCredentialType: 'microsoftOutlookOAuth2Api', options: http.parameters.options } });
    code(n04('Combinar categorías'), [px + 520, py - 260], [
      '// Categorías de un correo de Outlook (049): con las que tiene ahora, un PATCH que quita las administradas que ya no',
      '// tocan y añade las nuevas; las demás (del usuario) se conservan. Si no cambia nada, no se llama a Graph.',
      '// Marcados y anclados (051): si el correo tiene bandera (flagged o complete) o está anclado justo ahora, no se',
      '// añade ni se quita nada y la base lo anota (omitido). La relectura (check_marca), la lectura de las categorías',
      '// maestras (sync_labels) y las lecturas fallidas pasan a «04 · Resultado».',
      "const FLAGS = ['notFlagged', 'flagged', 'complete'];",
      '// Anclado: PidTagRenewTime2 (SystemTime 0x0F02) en el año 4000 o después.',
      'const anclado = (b) => (Array.isArray(b?.singleValueExtendedProperties) ? b.singleValueExtendedProperties : [])',
      "  .some((p) => /0x0F02$/i.test(String(p?.id ?? '')) && Number(String(p?.value ?? '').slice(0, 4)) >= 4000);",
      'const marcaDe = (b) => ({ flag: FLAGS.includes(b?.flag?.flagStatus) ? b.flag.flagStatus : null, anclado: anclado(b) });',
      'return $input.all().map((item, i) => {',
      `  const req = $('${n04('Construir petición')}').itemMatching(i).json;`,
      '  const r = item.json;',
      "  const leido = Number(r.statusCode) === 200 && r.body && typeof r.body === 'object';",
      '  if (req.request?.marca) {',
      '    return { json: leido ? { statusCode: 200, body: { id: r.body.id ?? null }, marca: marcaDe(r.body) } : r, pairedItem: { item: i } };',
      '  }',
      '  const cat = req.request?.categorias;',
      '  if (!cat || !leido || !Array.isArray(r.body.categories)) return { json: r, pairedItem: { item: i } };',
      '  const marca = marcaDe(r.body);',
      "  if (cat.respetar_marcados !== false && (marca.flag === 'flagged' || marca.flag === 'complete' || marca.anclado)) {",
      '    return {',
      "      json: { statusCode: 200, body: { id: r.body.id ?? null }, marca, omitido: 'omitido: correo marcado con bandera o anclado en Outlook (no se categoriza)' },",
      '      pairedItem: { item: i },',
      '    };',
      '  }',
      "  const actuales = r.body.categories.filter((c) => typeof c === 'string');",
      '  const nuevas = [...new Set([...actuales.filter((c) => !cat.quitar.includes(c)), ...cat.poner])];',
      '  if (nuevas.length === new Set(actuales).size && nuevas.every((c) => actuales.includes(c))) {',
      '    return { json: { statusCode: 200, body: { id: r.body.id ?? null }, marca }, pairedItem: { item: i } };',
      '  }',
      "  const url = req.request.url.split('?')[0];",
      "  return { json: { ...req, request: { method: 'PATCH', url, body: { categories: nuevas } } }, pairedItem: { item: i } };",
      '});',
    ].join('\n'));
    nodos.find((n) => n.name === n04('Combinar categorías')).onError = 'continueErrorOutput';
    aislados.add(n04('Combinar categorías'));
    si04('¿Cambian?', [px + 740, py - 260], "={{ $json.request?.method === 'PATCH' }}");
    // Lista blanca de Graph (#902, migración 051) justo antes de cada nodo HTTP: lo que no está en ella va a Resultado
    // como error («bloqueado: ...», sin reintento) y nunca llega a Graph.
    code(n04('Lista blanca Graph (leer)'), [px + 140, py - 420], LISTA_BLANCA_GRAPH(true));
    si04('¿Permitida? (leer)', [px + 300, py - 420], '={{ $json.bloqueado === false }}');
    code(n04('Lista blanca Graph'), [px + 960, py - 100], LISTA_BLANCA_GRAPH(false));
    si04('¿Permitida?', [px + 1100, py - 100], '={{ $json.bloqueado === false }}');
    conectar(n04('¿Leer de Outlook?'), n04('Lista blanca Graph (leer)'));
    conectar(n04('¿Leer de Outlook?'), n04('Lista blanca Graph'), { salida: 1 });
    conectar(n04('Lista blanca Graph (leer)'), n04('¿Permitida? (leer)'));
    conectar(n04('¿Permitida? (leer)'), n04('HTTP: Outlook (leer)'));
    conectar(n04('¿Permitida? (leer)'), n04('Resultado'), { salida: 1 });
    conectar(n04('HTTP: Outlook (leer)'), n04('Combinar categorías'));
    conectar(n04('Combinar categorías'), n04('¿Cambian?'));
    conectar(n04('¿Cambian?'), n04('Lista blanca Graph'));
    conectar(n04('¿Cambian?'), n04('Resultado'), { salida: 1 });
    conectar(n04('Lista blanca Graph'), n04('¿Permitida?'));
    conectar(n04('¿Permitida?'), n04('HTTP: Outlook'));
    conectar(n04('¿Permitida?'), n04('Resultado'), { salida: 1 });
    // Tras reservar, como «Encolar etiquetas» en el 00 principal: lo que encola sale en la ejecución siguiente. Solo
    // recorre esta cuenta (#859, #889).
    const reservar = nodos.find((n) => n.name === n04('Reservar acciones'));
    agregar({ ...nodoDe(w04, 'Encolar etiquetas'), name: n04('Encolar categorías'), position: [reservar.position[0], reservar.position[1] + 180],
      onError: 'continueErrorOutput',
      parameters: { operation: 'executeQuery', options: { queryReplacement: CUENTA_EXPR },
        query: '-- Taxonomía 01–10 como categorías de Outlook con color (#893, migración 049): crear las que falten, colorearlas y\n'
          + '-- un PATCH por correo que solo añade o quita categorías administradas, dentro del tope de etiquetas de 24 h de la\n'
          + '-- cuenta. Solo esta cuenta (#859, #889). Sin los correos marcados con bandera o anclados, que relee cada 6 h (051).\n'
          + 'SELECT mail.outlook_encolar_categorias($1, 20) AS categorias;' } });
    aislados.add(n04('Encolar categorías'));
    conectar(n04('Entrada'), n04('Encolar categorías'));
  }
  const cadaMinuto = nodoDe(leer('04-ejecutor-acciones.json'), 'Cada minuto');
  const MINUTO = agregar({ ...cadaMinuto, name: n04('Cada minuto'), position: [-760, nodos.find((n) => n.name === n04('Entrada')).position[1]] });

  const w13 = leer('13-orquestador-lotes.json');
  const n13 = (nombre) => `13 · ${nombre}`;
  const si = nodoDe(w13, '¿Lease tomado?');
  let CADA15;
  let n14;
  let n06;
  let n16;
  let n17;
  // Lo común a todas las cuentas, solo en el 00 principal.
  if (!extra) {
    // 13: lease y una ronda por fase, en orden (09, 10, 10b, 10c y 12), con «Contar trabajo» y «Decidir» de 13 en cada una.
    const y13 = y;
    nota('Tramo 13', [X0 - 40, y13 - 160], '## 13 Orquestador de lotes\nLease `orquestador_lotes` de 13 y una ronda por fase y ejecución, en orden: 09, 10 (Tika), 10b (OCR), 10c (visión) y 12.', 520, 120);
    const de13 = (nombre, nuevo, posicion) => {
      const n = nodoDe(w13, nombre);
      const nombres = new Map([['Config', n13('Config')]]);
      agregar({ ...n, name: nuevo, position: posicion, onError: 'continueErrorOutput',
        parameters: reescribir(n.parameters, nombres, `13 «${nombre}»`) });
      aislados.add(nuevo);
      return nuevo;
    };
    CADA15 = agregar({ ...nodoDe(w13, 'Cada 15 minutos'), name: n13('Cada 15 minutos'), position: [-760, y13] });
    de13('Config', n13('Config'), [X0, y13]);
    de13('Tomar lease', n13('Tomar lease'), [X0 + 220, y13]);
    agregar({ ...nodoDe(w13, '¿Lease tomado?'), name: n13('¿Lease tomado?'), position: [X0 + 440, y13] });
    de13('Preparar lote', n13('Preparar lote'), [X0 + 660, y13]);
    conectar(n13('Config'), n13('Tomar lease'));
    conectar(n13('Tomar lease'), n13('¿Lease tomado?'));
    conectar(n13('¿Lease tomado?'), n13('Preparar lote'));
    FASES.forEach((fase, k) => {
      const fy = y13 + k * 180;
      code(n13(`Fase ${fase}`), [X0 + 880, fy],
        `// Una ronda de la fase ${fase} por ejecución (el bucle de 13 pasa a una rama por fase, en orden).\nconst l = JSON.parse(JSON.stringify($json.lote13));\nl.fase = l.fases.findIndex((f) => f.fase === '${fase}');\nreturn l.fase < 0 ? [] : [{ json: { lote13: l } }];`);
      aislados.add(n13(`Fase ${fase}`));
      nodos.find((n) => n.name === n13(`Fase ${fase}`)).onError = 'continueErrorOutput';
      de13('Contar trabajo', n13(`Contar trabajo ${fase}`), [X0 + 1100, fy]);
      de13('Decidir', n13(`Decidir ${fase}`), [X0 + 1320, fy]);
      const cond = JSON.parse(JSON.stringify(si.parameters));
      cond.conditions.conditions[0].id = uuid(`condicion ${fase}`);
      cond.conditions.conditions[0].leftValue = "={{ $json.accion === 'ejecutar' }}";
      agregar({ ...si, name: n13(`¿Ejecutar ${fase}?`), position: [X0 + 1540, fy], parameters: cond });
      conectar(n13('Preparar lote'), n13(`Fase ${fase}`));
      conectar(n13(`Fase ${fase}`), n13(`Contar trabajo ${fase}`));
      conectar(n13(`Contar trabajo ${fase}`), n13(`Decidir ${fase}`));
      conectar(n13(`Decidir ${fase}`), n13(`¿Ejecutar ${fase}?`));
      conectar(n13(`¿Ejecutar ${fase}?`), `${FASE_TRAMO[fase]} · Llamado desde el orquestador`);
    });
    const ry = y13 + FASES.length * 180;
    code(n13('Reunir lote'), [X0 + 880, ry],
      `// Junta en lote13 lo que decidió cada fase para «Cerrar lote», que guarda last_stats y suelta el lease.\nconst l = JSON.parse(JSON.stringify($('${n13('Preparar lote')}').first().json.lote13));\nfor (const [fase, nodo] of ${JSON.stringify(FASES.map((f) => [f, n13(`Decidir ${f}`)]))}) {\n  const d = $(nodo).isExecuted ? $(nodo).all()[0]?.json : null;\n  if (!d) continue;\n  const st = { ...(d.lote13?.stats?.[fase] ?? {}) };\n  delete st.antes;\n  if (d.accion === 'ejecutar') st.motivo = 'una_ronda';\n  l.stats[fase] = st;\n}\nreturn [{ json: { lote13: l } }];`);
    nodos.find((n) => n.name === n13('Reunir lote')).onError = 'continueErrorOutput';
    aislados.add(n13('Reunir lote'));
    de13('Cerrar lote', n13('Cerrar lote'), [X0 + 1100, ry]);
    conectar(n13('Preparar lote'), n13('Reunir lote'));
    conectar(n13('Reunir lote'), n13('Cerrar lote'));
    y = ry + 600;

    const llamado = { 'Llamado desde el orquestador': 'Llamado desde el orquestador' };
    copiar('09-antivirus-adjuntos.json', '09', { quitar: ['Ejecutar ahora'], entradas: llamado, aislar: true });
    // «Ejecutar ahora» de 10 elige el modo manual (tika); aquí 13 siempre pasa el modo de OCR y visión.
    copiar('10-extraer-contenido.json', '10', { quitar: ['Ejecutar ahora'], entradas: llamado, alias: { 'Ejecutar ahora': 'Llamado desde el orquestador' }, aislar: true });
    copiar('12-embeddings.json', '12', { quitar: ['Ejecutar ahora'], entradas: llamado, aislar: true });
    n14 = copiar('14-retencion-adjuntos.json', '14', { quitar: ['Ejecutar ahora'], aislar: true });
    n06 = copiar('06-asistente-local-ollama.json', '06', {
      quitar: ['Chat', 'Agente de correo', 'Ollama (chat)', 'Memoria', 'buscar_correos', 'leer_correo', 'listar_cuentas', 'Generar ahora'],
      aislar: true,
    });
    n16 = copiar('16-correos-interesantes.json', '16', { quitar: ['Ejecutar ahora'], aislar: true });
    n17 = copiar('17-taxonomia-ia.json', '17', { quitar: ['Ejecutar ahora'], aislar: true });
  }
  const AHORA = agregar({ ...nodoDe(w13, 'Ejecutar ahora'), name: 'Ejecutar ahora', position: [-760, -200] });

  const H = (nombre) => `Histórico · ${nombre}`;
  const yh = y;
  const postgres = (nombre, posicion, query) => agregar({ name: nombre, type: 'n8n-nodes-base.postgres', typeVersion: 2.6, position: posicion,
    credentials: { postgres: { id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)' } }, onError: 'continueErrorOutput',
    parameters: { operation: 'executeQuery', query, options: { queryReplacement: '={{ JSON.stringify($json) }}' } } });
  const nuevoSi = (nombre, posicion, condicion, expr) => {
    const p = JSON.parse(JSON.stringify(si.parameters));
    p.conditions.conditions[0].id = uuid(condicion);
    p.conditions.conditions[0].leftValue = expr;
    return agregar({ ...si, name: nombre, position: posicion, parameters: p });
  };
  let CADA2;
  let CADA5;
  const C = (nombre) => `Carpetas · ${nombre}`;
  let ADJUNTOS = CUENTA_NODO;
  if (outlook) {
    ADJUNTOS = adjuntosOutlook({ agregar, code, nuevoSi, conectar, conexiones, nodos, CUENTA_DE });
    CADA2 = historicoOutlook({ H, yh, X0, agregar, code, nota, postgres, nuevoSi, conectar, aislados, nodos, ADJUNTOS, CUENTA_DE });
    CADA5 = carpetasOutlook({ yc: yh + 600, X0, agregar, code, nota, postgres, nuevoSi, conectar, aislados, nodos, CUENTA_NODO, CUENTA_DE });
  } else {
  // Histórico de Gmail (#759): lotes de 20 por el mismo camino que el trigger (Cuenta: Gmail, Comprobar cuenta, 02, 08,
  // 03, 04 y 13). El cursor, la conciliación con lo ya guardado y el ritmo según el freno de #670 están en la base (026).
  nota('Tramo histórico', [X0 - 40, yh - 160], '## Histórico de Gmail (#759)\nCada 2 min, un paso de `mail.history_step` (026): listar una página, pedir hasta 20 correos o esperar (reglas no activas, lote en curso, reintento o tope de 24 h del freno).', 520, 120);
  CADA2 = agregar({ name: H('Cada 2 minutos'), type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [-760, yh],
    parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 2 }] } } });
  code(H('Config'), [X0, yh], [
    '// La cuenta es la de «Cuenta: Gmail» (sus parámetros: este tramo no pasa por ese nodo antes de llamar a la API). Con',
    '// la dirección de ejemplo, una plantilla del 01, un dominio reservado, una expresión o sin dirección no hace nada:',
    '// ni API ni base (#755, #765).',
    '// lote: como mucho 20 (con más, la regla del 50 % del freno podría saltar). reserva y acciones_por_correo: el margen',
    '// para no llegar nunca al tope de 300 acciones de reglas en 24 h (mail.history_step, 026).',
    'const RESERVADO = /(^|\\.)(test|example|invalid|localhost)$|(^|\\.)example\\.(com|net|org)$/;',
    "const PLANTILLA = ['tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com'];",
    "const asignaciones = $('Cuenta: Gmail').params?.assignments?.assignments ?? [];",
    "const cuenta = String(asignaciones.find((a) => a.name === '_account')?.value ?? '').trim().toLowerCase();",
    'const dominio = /^[^@\\s=]+@([^@\\s]+)$/.exec(cuenta)?.[1];',
    'if (!dominio || PLANTILLA.includes(cuenta) || RESERVADO.test(dominio)) return [];',
    "return [{ json: { provider: 'gmail', account: cuenta, lote: 20, reserva: 40, acciones_por_correo: 3, q: '-in:sent -in:chats -in:drafts', por_pagina: 500 } }];",
  ].join('\n'));
  postgres(H('Siguiente paso'), [X0 + 220, yh], '-- Concilia y decide: listar, obtener (ids), esperar (motivo) o terminado (026).\nSELECT mail.history_step($1::jsonb) AS paso;');
  aislados.add(H('Siguiente paso'));
  const siListar = JSON.parse(JSON.stringify(si.parameters));
  siListar.conditions.conditions[0].id = uuid('condicion historico listar');
  siListar.conditions.conditions[0].leftValue = "={{ $json.paso.accion === 'listar' }}";
  agregar({ ...si, name: H('¿Listar?'), position: [X0 + 440, yh], parameters: siListar });
  agregar({ name: H('Listar página'), type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [X0 + 660, yh - 100],
    onError: 'continueErrorOutput', retryOnFail: true, maxTries: 3, waitBetweenTries: 5000,
    parameters: {
      method: 'GET',
      url: "={{ 'https://gmail.googleapis.com/gmail/v1/users/me/messages?q=' + encodeURIComponent($json.paso.q) + '&maxResults=' + $json.paso.por_pagina + ($json.paso.page_token ? '&pageToken=' + encodeURIComponent($json.paso.page_token) : '') }}",
      authentication: 'predefinedCredentialType',
      nodeCredentialType: 'gmailOAuth2',
      options: { response: { response: { fullResponse: true, neverError: true } } },
    } });
  code(H('Leer página'), [X0 + 880, yh - 100], [
    '// Solo los ids (nunca asuntos ni remitentes: users.messages.list no los da). Un 429, 5xx o token caducado va a la',
    '// salida de error: mail.history_failed espera 2, 4, 8... hasta 60 min sin perder el cursor.',
    "const cfg = $('Histórico · Config').first().json;",
    'const r = $input.first().json;',
    'const estado = Number(r.statusCode);',
    "if (estado !== 200) throw new Error(`listar: HTTP ${estado || 'sin respuesta'}`);",
    "const b = typeof r.body === 'object' && r.body ? r.body : {};",
    "const ids = (Array.isArray(b.messages) ? b.messages : []).map((m) => String(m?.id ?? '')).filter((id) => /^[A-Za-z0-9]{1,64}$/.test(id));",
    'return [{ json: { ...cfg, ids, next_page_token: b.nextPageToken ?? null, estimate: Number.isSafeInteger(b.resultSizeEstimate) ? b.resultSizeEstimate : null } }];',
  ].join('\n'));
  nodos.find((n) => n.name === H('Leer página')).onError = 'continueErrorOutput';
  postgres(H('Guardar página'), [X0 + 1100, yh - 100], '-- Guarda los ids de la página y el cursor, y devuelve el siguiente paso (026).\nSELECT mail.history_listed($1::jsonb) AS paso;');
  aislados.add(H('Guardar página'));
  code(H('Ids del lote'), [X0 + 1320, yh], [
    '// Un ítem por id que pedir (como mucho 20); con cualquier otro paso (esperar, terminado, listar otra vez) nada.',
    'const paso = $input.first()?.json?.paso ?? {};',
    "if (paso.accion !== 'obtener' || !Array.isArray(paso.ids)) return [];",
    'return paso.ids.filter((id) => /^[A-Za-z0-9]{1,64}$/.test(id)).map((id) => ({ json: { id } }));',
  ].join('\n'));
  agregar({ name: H('Obtener mensaje'), type: 'n8n-nodes-base.gmail', typeVersion: 2.1, position: [X0 + 1540, yh],
    onError: 'continueErrorOutput', retryOnFail: true, maxTries: 3, waitBetweenTries: 5000,
    parameters: {
      operation: 'get',
      messageId: '={{ $json.id }}',
      simple: false,
      options: { downloadAttachments: true, dataPropertyAttachmentsPrefixName: 'attachment_' },
    } });
  code(H('Resumir fallo'), [X0 + 1760, yh + 200], [
    '// Un solo fallo por ejecución para mail.history_failed, con el texto técnico sin direcciones (nunca el correo).',
    "const cfg = $('Histórico · Config').first().json;",
    'const j = $input.first()?.json ?? {};',
    "// Por code points: un corte a mitad de un emoji haría rechazar el jsonb (#830).",
    "const texto = Array.from(String(j.error?.message ?? j.error ?? j.message ?? 'sin mensaje').replace(/[^\\s@<>\"']+@[^\\s@<>\"']+/g, '<direccion>').replace(/\\s+/g, ' ')).slice(0, 200).join('');",
    'return [{ json: { provider: cfg.provider, account: cfg.account, error: texto, fallos: $input.all().length } }];',
  ].join('\n'));
  postgres(H('Anotar fallo'), [X0 + 1980, yh + 200], "-- Espera exponencial y devuelve a pendiente lo pedido que no llegó (026). message: para «Comprobar fallos».\nSELECT mail.history_failed($1::jsonb) AS fallo, 'Histórico de Gmail: ' || ($1::jsonb->>'error') AS message;");
  aislados.add(H('Anotar fallo'));
  conectar(CADA2, H('Config'));
  conectar(H('Config'), H('Siguiente paso'));
  conectar(H('Siguiente paso'), H('¿Listar?'));
  conectar(H('¿Listar?'), H('Listar página'));
  conectar(H('¿Listar?'), H('Ids del lote'), { salida: 1 });
  conectar(H('Listar página'), H('Leer página'));
  conectar(H('Listar página'), H('Resumir fallo'), { salida: 1 });
  conectar(H('Leer página'), H('Guardar página'));
  conectar(H('Leer página'), H('Resumir fallo'), { salida: 1 });
  conectar(H('Guardar página'), H('Ids del lote'));
  conectar(H('Ids del lote'), H('Obtener mensaje'));
  conectar(H('Obtener mensaje'), CUENTA_NODO);
  conectar(H('Obtener mensaje'), H('Resumir fallo'), { salida: 1 });
  conectar(H('Resumir fallo'), H('Anotar fallo'));
  }
  y = yh + (outlook ? 1200 : 600);

  noop(FALLOS, [-760, y]);
  conectar(outlook ? H('¿Fallo?') : H('Anotar fallo'), FALLOS);
  code(COMPROBAR, [-540, y],
    `// Los tramos 04, 08, 09, 10, 12, 13, 14 y 06 llevan sus errores a «${FALLOS}» para no frenar a los demás. Si alguno\n// falló, la ejecución termina en error aquí, cuando ya ha corrido todo, para que quede en Executions.\nif (!$('${FALLOS}').isExecuted) return [];\nconst j = $('${FALLOS}').first()?.json ?? {};\nconst mensaje = String(j.error?.message ?? j.error ?? j.message ?? 'sin mensaje').slice(0, 300);\nthrow new Error(\`Falló algún tramo (los demás siguieron). Busca en esta ejecución los nodos con salida de error. Primer error: \${mensaje}\`);`);
  // Todos los nodos aislables tienen una sola salida: la de error es la segunda.
  for (const nombre of aislados) conectar(nombre, FALLOS, { salida: 1 });

  // Disparadores. Los hermanos se ejecutan de arriba abajo: la ingesta, luego lo que sigue y por último COMPROBAR.
  conectar(GUARDA, n02('Llamado desde ingesta'));
  conectar(GUARDA, DESPUES);
  conectar(GUARDA, COMPROBAR);
  conectar(DESPUES, n04('Entrada'));
  if (!extra) conectar(DESPUES, n13('Config'));
  conectar(MINUTO, n04('Entrada'));
  conectar(MINUTO, COMPROBAR);
  if (!extra) {
    conectar(CADA15, n13('Config'));
    conectar(CADA15, COMPROBAR);
  }
  conectar(AHORA, n04('Entrada'));
  if (!extra) conectar(AHORA, n13('Config'));
  conectar(AHORA, H('Config'));
  if (outlook) {
    conectar(AHORA, C('Config'));
    conectar(CADA5, COMPROBAR);
  }
  conectar(AHORA, COMPROBAR);
  conectar(CADA2, COMPROBAR);
  const periodicos = extra ? [] : [n14('Cada hora'), n14('A las 03:00'), n06('Cada día 07:00'), n16('Cada 3 minutos'), n17('Cada 2 minutos')];
  for (const t of periodicos) conectar(t, COMPROBAR);

  if (outlook) {
    nota('Instrucciones', [-800, -560], [
      '## 00 Mailhub Outlook cuenta (#893)',
      'Lo que es de cada cuenta Outlook.com o Microsoft 365: trigger (Bandeja de entrada), imágenes inline por Graph, 02, 08, 03, 04 (solo las acciones de esta cuenta, por Graph) e histórico. Lo común (13, 09, 10, 12, 14, 06, 16 y 17) lo hace el 00 principal de Gmail para todas las cuentas. Plantilla de scripts/generar-workflow-00.js.',
      '',
      `- **No se configura a mano:** \`scripts\\agregar-cuenta-outlook.ps1 -Credencial '<nombre de la credencial>' [-Tipo personal|m365]\` pide la dirección por consola, la pone en \`_account\` (y el tipo en \`_account_kind\`) de \`${CUENTA_DE}\` y en \`04 · Por cuenta\`, asigna la credencial **Microsoft Outlook OAuth2** a \`Outlook\`, a los nodos \`Inline · Graph\`, \`04 · HTTP: Outlook\`, \`04 · HTTP: Outlook (leer)\`, \`Histórico · Listar página\` e \`Histórico · Obtener mensaje\`, importa con su id (\`mhOutlookCta000N\`) y publica. Con \`${CUENTA}\` no guarda nada (\`Comprobar cuenta\`).`,
      '- **Categorías (migración 049):** cada minuto, `04 · Encolar categorías` (solo esta cuenta) crea las categorías 01–10 que falten con su color (masterCategories, `presetN`) y encola por correo lo que hay que añadir y quitar; `04 · HTTP: Outlook (leer)` lee las categorías del correo y `04 · Combinar categorías` hace un PATCH que solo toca categorías administradas (las tuyas se conservan). Tope de etiquetas de la cuenta (3000/24 h) y freno de 300/24 h, como en Gmail.',
      '- **Carpetas intocables (#902, migración 051):** en Outlook mailhub solo lee y pone o quita sus categorías 01–10 en la Bandeja de entrada. Lista blanca en la base (trigger de `mail.actions`), en 03 (no encola nada) y en `04 · Lista blanca Graph` justo antes de cada nodo HTTP: GET de lectura, PATCH de `categories`, POST/PATCH de `masterCategories` y, solo con `outlook_marcar_leido`, PATCH `isRead`. Nunca mueve, archiva, copia, borra, reenvía, responde, crea borradores ni crea, renombra o borra carpetas. Un 404 (correo que moviste de carpeta o borraste) no se reintenta: mailhub no lo sigue.',
      '- **Marcados y anclados (051):** ni se añaden ni se quitan categorías en un correo con bandera (`flag.flagStatus` flagged o complete) o anclado (PidTagRenewTime2): se mira al encolar (la bandera del raw) y justo antes del PATCH (`04 · HTTP: Outlook (leer)` lee `flag` y el anclado); cada 6 h se releen (`check_marca`) y, desmarcado, vuelve a categorizarse. Ajuste `no_etiquetar_marcados` por cuenta (activado en Outlook).',
      '- **Carpetas · Cada 5 minutos:** inventario de solo lectura de tus carpetas cada 6 h (`mail.mail_folders`). Y el índice remitente→carpeta de las demás carpetas (`mail.outlook_sender_folders`, migración 053): solo remitente, carpeta, número y fechas, nunca copia de ningún correo; da la carpeta sugerida y su categoría a lo que entra en la Bandeja de entrada (`scripts\\proponer-reglas-outlook.ps1`: propuestas de reglas, informe local).',
      '- **Adjuntos (#966):** el trigger y el histórico traen el correo sin adjuntos; si tiene, `Adjuntos · Obtener con el nodo` los baja y, si no puede (un enlace de OneDrive o SharePoint da 405), `Adjuntos · Por Graph` lo manda a `Inline · Graph`, que baja uno a uno los de archivo; los demás quedan registrados sin binario (unscannable).',
      '- **Histórico:** la Bandeja de entrada por Graph, 20 correos cada 2 min con las reglas activas; ante 429/5xx espera al menos el `Retry-After`; un id que Graph ya no tiene (404) queda `borrado` (059). Cada 6 h vuelve a mirar lo reciente (045).',
      `- Un fallo en 04 u 08 no frena al resto: va a \`${FALLOS}\` y la ejecución acaba en error en \`${COMPROBAR}\`. Para parar: \`scripts\\reglas-modo.ps1 -Pausar\`.`,
    ].join('\n'), 1100, 340);
  } else if (extra) {
    nota('Instrucciones', [-800, -560], [
      '## 00 Mailhub Gmail cuenta extra (#797)',
      'Lo que es de cada cuenta Gmail: trigger, 02, 08, 03, 04 (solo las acciones de esta cuenta) e histórico. Lo común (13, 09, 10, 12, 14, 06, 16, 17 y `04 · Encolar etiquetas`) lo hace el 00 principal para todas las cuentas. Plantilla de scripts/generar-workflow-00.js.',
      '',
      `- **No se configura a mano:** \`scripts\\agregar-cuenta-gmail.ps1 -Credencial '<nombre de la credencial>'\` pide la dirección por consola, la pone en \`_account\` de \`Cuenta: Gmail\` y en \`04 · Por cuenta\`, asigna la credencial a \`Gmail\`, \`04 · HTTP: Gmail\`, \`04 · HTTP: Gmail (leer)\`, \`Histórico · Listar página\` e \`Histórico · Obtener mensaje\`, importa con su id (\`mhGmailCuenta00N\`) y publica. Con \`${CUENTA}\` no guarda nada (\`Comprobar cuenta\`).`,
      '- **Misma taxonomía, topes propios:** las etiquetas 01–10 las encola cada minuto `04 · Encolar etiquetas` del 00 principal para todas las cuentas (#859: aquí no está, recorrería todas las cuentas otra vez); cada cuenta tiene su tope de etiquetas (3000/24 h), su freno de 300/24 h y su histórico en `mail.history_import`.',
      `- Un fallo en 04 u 08 no frena al resto: va a \`${FALLOS}\` y la ejecución acaba en error en \`${COMPROBAR}\`. Para parar: \`scripts\\reglas-modo.ps1 -Pausar\`.`,
    ].join('\n'), 1100, 300);
  } else {
    nota('Instrucciones', [-800, -560], [
      '## 00 Mailhub Gmail completo (una sola cuenta Gmail)',
      'Todo mailhub en un solo workflow, sin subworkflows. Cada tramo es una copia de su workflow (scripts/generar-workflow-00.js).',
      '',
      `- **Configurar:** credencial **Gmail OAuth2** en \`Gmail\`, \`04 · HTTP: Gmail\`, \`04 · HTTP: Gmail (leer)\`, \`Histórico · Listar página\` y \`Histórico · Obtener mensaje\`; tu dirección, en minúsculas, en \`_account\` de \`Cuenta: Gmail\` y en la salida \`${CUENTA}\` de \`04 · Por cuenta\` (condición y nombre).`,
      `- **Comprobar cuenta (#755, #765):** para la ejecución sin guardar nada si \`_account\` sigue siendo \`${CUENTA}\`, una plantilla del 01 (\`tu.cuenta@gmail.com\`, \`tu@outlook.com\`, \`tu@empresa.com\`) o un dominio reservado (\`.test\`, \`.example\`, \`.invalid\`, \`.localhost\`, \`example.com\`). \`scripts\\diagnostico.ps1\` avisa si \`Gmail\` o \`04 · HTTP: Gmail\` no tienen credencial.`,
      '- **Con correo nuevo (cada 2 min):** 02 normaliza y guarda → 08 guarda los adjuntos → 03 aplica las reglas (simulacro, límite y freno de #670) → 04 ejecuta las acciones en Gmail → 13 reserva el lease y hace una ronda de 09 (antivirus), 10 (Tika), 10b (OCR), 10c (visión) y 12 (embeddings).',
      '- **Histórico (#759, migración 026):** cada 2 min, `Histórico · Cada 2 minutos` lista los ids del buzón (`-in:sent -in:chats -in:drafts`, cursor en `mail.history_import`) y pide hasta 20 correos por ejecución, que siguen el mismo camino desde `Cuenta: Gmail`. Solo con las reglas activas, un lote a la vez y por debajo del tope de 300 acciones en 24 h del freno (espera, no descarta nada). Al terminar ya no llama a la API. La credencial de Gmail también va en `Histórico · Listar página` y `Histórico · Obtener mensaje`. Progreso: `scripts\\diagnostico.ps1`; para pararlo: `scripts\\reglas-modo.ps1 -Pausar`.',
      '- **Etiquetas en Gmail (#796, migración 035):** cada minuto, tras reservar acciones, `04 · Encolar etiquetas` lleva cada correo a la taxonomía 01–10 del usuario (con colores): un `messages.modify` por correo que añade las nuevas y quita las que ya no tocan (también las antiguas `mailhub/*`, que luego se borran vacías). Solo etiquetas administradas (`mail.gmail_managed_labels`), nunca archivar, papelera, leído ni reenvío, y dentro del tope de etiquetas de 24 h (3000). Nunca pone 01 Urgente, Hoy ni Esta semana. `04 · HTTP: Gmail (leer)` lee, comprueba y borra etiquetas.',
      '- **IA local:** cada 3 min, el tramo 16 marca cursos y becas gratis, herramientas gratis y webinars (#774, migración 030; int-v3: una promoción disfrazada de «gratis» no cuenta, #871); cada 2 min, el tramo 17 pone el contexto de lo que las reglas no cubren (Trabajo, Educación, Personal, Trámites...) y `01 ACCIÓN/Pendiente de respuesta` (#796; prompt tax-v3 con la taxonomía 01–10 completa y definida y las señales del remitente, #871, #958). Ninguno empieza si 13 tiene su lease, y 16 y 17 nunca van a la vez a Ollama (`mail.try_lease_exclusivo`, 038, #818). Informe local: `scripts\\\\informe-interesantes.ps1`.',
      '- **Programado:** cada minuto, la cola de acciones (04); cada 15 min, el lote de 13; cada hora, el aviso de reenvíos retenidos (14); a las 03:00, la retención de binarios (14); a las 07:00, el resumen diario con Ollama (06).',
      '- Las reservas son las mismas funciones de la base (`claim_*`, `try_lease`): es seguro aunque siga publicado algún workflow separado, pero se duplicaría trabajo. **Antes de publicar el 00, despublica 02, 03, 04, 08, 09, 10, 12, 13 y 14, y no publiques 01** (docs/guia-prueba-real.md).',
      '- **Más cuentas Gmail (#797):** cada cuenta extra tiene su propio workflow (`scripts\\\\agregar-cuenta-gmail.ps1`); este 04 reserva solo las acciones de la cuenta de `Cuenta: Gmail`.',
      `- Un fallo en 04, 08, 09, 10, 12, 13, 14, 06, 16 o 17 no frena al resto: va a \`${FALLOS}\` y la ejecución acaba en error en \`${COMPROBAR}\`.`,
    ].join('\n'), 1100, 440);
  }

  const workflow = {
    id: outlook ? ID_OUTLOOK : extra ? ID_CUENTA : 'mhGmailCompleto0',
    name: NOMBRE,
    active: false,
    // 18 guarda en mail.n8n_errors, redactado, cada ejecución que termina en error (#832).
    settings: { executionOrder: 'v1', errorWorkflow: 'mhRegistroErr018' },
    nodes: nodos,
    connections: conexiones,
  };
  comprobarEstructura(workflow, [
    [GUARDA, [n02('Llamado desde ingesta'), DESPUES, COMPROBAR]],
    [DESPUES, extra ? [n04('Entrada')] : [n04('Entrada'), n13('Config')]],
    [AHORA, outlook ? [n04('Entrada'), H('Config'), C('Config'), COMPROBAR]
      : extra ? [n04('Entrada'), H('Config'), COMPROBAR] : [n04('Entrada'), n13('Config'), H('Config'), COMPROBAR]],
    [CADA2, [H('Config'), COMPROBAR]],
    [H('Obtener mensaje'), [ADJUNTOS, H('Resumir fallo')]],
    ...(outlook ? [[CADA5, [C('Config'), COMPROBAR]]] : []),
    [MINUTO, [n04('Entrada'), COMPROBAR]],
    [n04('Entrada'), outlook ? [n04('Reservar acciones'), n04('Encolar categorías')]
      : extra ? [n04('Reservar acciones')] : [n04('Reservar acciones'), n04('Encolar etiquetas')]],
    [n02('Preparar adjuntos'), [n08('Llamado desde 02'), n02('Seguir con reglas')]],
    ...(outlook ? [[n04('¿Leer de Outlook?'), [n04('Lista blanca Graph (leer)'), n04('Lista blanca Graph')]]] : []),
    ...(extra ? [] : [
      [CADA15, [n13('Config'), COMPROBAR]],
      [n13('Preparar lote'), [...FASES.map((f) => n13(`Fase ${f}`)), n13('Reunir lote')]],
    ]),
    ...periodicos.map((t) => [t, [...Object.values(conexiones[t].main[0]).map((c) => c.node).filter((h) => h !== COMPROBAR), COMPROBAR]]),
  ]);
  if (extra && nodos.some((n) => /^(09|10|12|13|14|06|16|17) · /.test(n.name) || n.name === n04('Encolar etiquetas'))) {
    throw new Error('la plantilla por cuenta lleva tramos comunes');
  }
  if (outlook && nodos.some((n) => /gmail/i.test(n.type) || n.parameters?.nodeCredentialType === 'gmailOAuth2')) {
    throw new Error('la plantilla de Outlook lleva nodos o peticiones de Gmail');
  }
  // Graph admite como mucho 4 peticiones a la vez por buzón (HTTP 429 «MailboxConcurrency»): cada nodo HTTP de Outlook
  // las hace de una en una, con una pausa, en vez de todas a la vez (#902).
  if (outlook) {
    for (const n of nodos.filter((x) => x.type === 'n8n-nodes-base.httpRequest' && x.parameters?.nodeCredentialType === 'microsoftOutlookOAuth2Api')) {
      n.parameters.options = { ...(n.parameters.options || {}), batching: { batch: { batchSize: 1, batchInterval: 300 } } };
    }
  }
  return `${JSON.stringify(workflow, null, 2)}\n`;
}

// Comprueba que no queda ningún subworkflow, que toda referencia $('...') apunta a un nodo del 00 y que los hijos de
// cada nodo de reparto están, de arriba abajo, en el orden en que tienen que ejecutarse.
function comprobarEstructura(w, repartos) {
  const nombres = new Set(w.nodes.map((n) => n.name));
  for (const n of w.nodes) {
    if (/executeWorkflow/.test(n.type)) throw new Error(`queda un subworkflow: ${n.name}`);
    for (const m of JSON.stringify(n.parameters).matchAll(/\$\((?:'|\\")([^'"\\]+)(?:'|\\")\)/g)) {
      if (!nombres.has(m[1])) throw new Error(`«${n.name}» referencia un nodo inexistente: ${m[1]}`);
    }
  }
  // Un Merge con todas sus ramas en la entrada 0 sale vacío o incompleto (#929): tiene que recibir por la 0 y la 1.
  for (const n of w.nodes.filter((x) => x.type === 'n8n-nodes-base.merge')) {
    const entradas = new Set(Object.values(w.connections).flatMap((s) => (s.main || []).flat().filter((c) => c && c.node === n.name).map((c) => c.index)));
    if (!entradas.has(0) || !entradas.has(1)) throw new Error(`«${n.name}» (Merge) no recibe sus dos entradas: ${[...entradas].join(', ')}`);
  }
  const pos = new Map(w.nodes.map((n) => [n.name, n.position]));
  for (const [padre, esperado] of repartos) {
    const hijos = [...new Set(Object.values(w.connections[padre] ?? {}).flat().flat().filter(Boolean).map((c) => c.node))]
      .filter((h) => esperado.includes(h));
    const orden = [...hijos].sort((a, b) => pos.get(a)[1] - pos.get(b)[1] || pos.get(a)[0] - pos.get(b)[0]);
    if (JSON.stringify(orden) !== JSON.stringify(esperado)) {
      throw new Error(`orden de las ramas de «${padre}»: ${orden.join(' > ')} (se esperaba ${esperado.join(' > ')})`);
    }
  }
}

const ARCHIVOS = [[ARCHIVO, {}], [ARCHIVO_CUENTA, { extra: true }], [ARCHIVO_OUTLOOK, { outlook: true }]];
const distinto = (archivo, opciones) => {
  const actual = fs.existsSync(archivo) ? fs.readFileSync(archivo, 'utf8').replace(/\r\n/g, '\n') : null;
  return actual !== generar(opciones);
};
// Los archivos del repo que no coinciden con lo que genera este script (vacío si los dos coinciden).
const desactualizados = () => ARCHIVOS.filter(([a, o]) => distinto(a, o)).map(([a]) => path.basename(a));
const desactualizado = () => desactualizados().length > 0;

module.exports = { generar, desactualizado, desactualizados, ARCHIVO, ARCHIVO_CUENTA, ID_CUENTA, ARCHIVO_OUTLOOK, ID_OUTLOOK };

if (require.main === module) {
  if (process.argv.includes('--comprobar')) {
    const mal = desactualizados();
    console.log(mal.length ? `${mal.join(', ')} no coincide: ejecuta node scripts/generar-workflow-00.js`
      : 'workflows/00-mailhub-gmail-completo.json, 00-mailhub-gmail-cuenta.json y 00-mailhub-outlook-cuenta.json coinciden con lo que genera este script');
    process.exitCode = mal.length ? 1 : 0;
  } else {
    for (const [archivo, opciones] of ARCHIVOS) {
      fs.writeFileSync(archivo, generar(opciones));
      console.log(`Escrito ${path.relative(RAIZ, archivo)}`);
    }
  }
}
