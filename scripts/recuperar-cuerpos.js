#!/usr/bin/env node
// Prepara el workflow de una sola vez que recupera los cuerpos recortados (#904) o guardados sin texto visible (#974)
// de una cuenta Gmail: lo importa y lo
// ejecuta scripts\recuperar-cuerpos.ps1 con "n8n execute" (otro proceso, sin reiniciar n8n). Toma del 00 exportado de
// esa cuenta su dirección y su credencial de Gmail, y copia tal cual el nodo «Normalizar» de workflows/02 para que el
// texto salga igual que al ingerir. Nunca imprime la dirección ni nada de la credencial; el archivo de salida lo borra
// quien llama.
// Uso:
//   node scripts/recuperar-cuerpos.js --actual <00-exportado.json> --salida <tmp.json> --id <id16> [--lote 25]
//        [--cuenta-salida <tmp.txt>]   (la dirección, para que el script cuente por el #id de la cuenta)
'use strict';

const fs = require('fs');
const path = require('path');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const leer = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
const fallar = (m) => { console.error(`ERROR: ${m}`); process.exit(1); };

if (!/^[A-Za-z0-9]{16}$/.test(args.id || '')) fallar('id de workflow no valido');
const lote = Number.parseInt(args.lote ?? '25', 10);
if (!(lote >= 1 && lote <= 50)) fallar('lote fuera de rango (1 a 50)');

let actual = leer(args.actual);
if (Array.isArray(actual)) actual = actual[0];
const asignacion = actual?.nodes?.find((n) => n.name === 'Cuenta: Gmail')?.parameters?.assignments?.assignments?.find((a) => a.name === '_account');
const cuenta = String(asignacion?.value ?? '').trim().toLowerCase();
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cuenta) || /(^|\.)(test|example|invalid|localhost)$/.test(cuenta.split('@')[1])) {
  fallar('el 00 exportado no tiene una cuenta Gmail configurada');
}
const usaGmail = (n) => n.type === 'n8n-nodes-base.gmailTrigger' || n.type === 'n8n-nodes-base.gmail'
  || (n.type === 'n8n-nodes-base.httpRequest' && n.parameters?.nodeCredentialType === 'gmailOAuth2');
const creds = actual.nodes.filter(usaGmail).map((n) => n.credentials?.gmailOAuth2).filter((c) => c?.id);
if (new Set(creds.map((c) => c.id)).size !== 1) fallar('el 00 exportado no tiene exactamente una credencial de Gmail');
const credencial = { gmailOAuth2: { id: creds[0].id, name: creds[0].name } };

const w02 = leer(path.join(__dirname, '..', 'workflows', '02-normalizar-y-guardar.json'));
const normalizar = w02.nodes.find((n) => n.name === 'Normalizar')?.parameters?.jsCode;
if (!normalizar || !/const MAX_BODY = \d+;/.test(normalizar)) fallar('workflows/02 no tiene el nodo Normalizar esperado');

const PG = { postgres: { id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)' } };
const id = (n) => `904a0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const code = (n, name, pos, jsCode, mode) => ({ id: id(n), name, type: 'n8n-nodes-base.code', typeVersion: 2, position: pos,
  parameters: { ...(mode ? { mode } : {}), jsCode } });
const pg = (n, name, pos, query, replacement) => ({ id: id(n), name, type: 'n8n-nodes-base.postgres', typeVersion: 2.6, position: pos,
  parameters: { operation: 'executeQuery', query, options: { queryReplacement: replacement } }, credentials: PG });
// Error técnico sin direcciones ni contenido: código HTTP y como mucho 200 caracteres del mensaje.
const tecnico = "const tecnico = (v) => String(v ?? '').replace(/[^\\s@<>\"']+@[^\\s@<>\"']+/g, '<direccion>').replace(/\\s+/g, ' ').trim().slice(0, 200);";

const nodos = [
  { id: id(1), name: 'Ejecutar', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
  code(2, 'Config', [200, 0], `return [{ json: { account: ${JSON.stringify(cuenta)}, lote: ${lote} } }];`),
  pg(3, 'Reservar', [400, 0], '-- Como mucho «lote» correos de esta cuenta en el tope de 20000 (050, #904) o sin texto visible (062, #974).\nSELECT mail.body_recovery_claim($1::jsonb) AS r;',
    '={{ JSON.stringify($json) }}'),
  code(4, 'Separar', [600, 0], [
    'const r = $json.r ?? {};',
    'return (r.correos ?? []).map((c) => ({ json: { email_id: c.email_id, message_id: c.message_id, account: r.account, kind: r.kind } }));',
  ].join('\n')),
  { id: id(5), name: 'Comprobar en Gmail', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [800, 0], onError: 'continueRegularOutput',
    parameters: { method: 'GET', url: "={{ 'https://gmail.googleapis.com/gmail/v1/users/me/messages/' + encodeURIComponent($json.message_id) + '?format=minimal&fields=id' }}",
      authentication: 'predefinedCredentialType', nodeCredentialType: 'gmailOAuth2',
      options: { batching: { batch: { batchSize: 1, batchInterval: 300 } }, timeout: 30000, response: { response: { fullResponse: true, neverError: true } } } },
    credentials: credencial },
  { id: id(6), name: '¿Existe?', type: 'n8n-nodes-base.if', typeVersion: 2.2, position: [1000, 0],
    parameters: { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
      conditions: [{ id: id(61), leftValue: '={{ Number($json.statusCode) }}', rightValue: 200, operator: { type: 'number', operation: 'equals' } }],
      combinator: 'and' }, options: {} } },
  { id: id(7), name: 'Obtener mensaje', type: 'n8n-nodes-base.gmail', typeVersion: 2.1, position: [1200, -100], onError: 'continueErrorOutput',
    retryOnFail: true, maxTries: 3, waitBetweenTries: 5000,
    parameters: { operation: 'get', messageId: "={{ $('Separar').item.json.message_id }}", simple: false, options: {} }, credentials: credencial },
  code(8, 'Cuenta', [1400, -200], [
    "const s = $('Separar').item.json;",
    "return { json: { ...$json, _provider: 'gmail', _account: s.account, _account_kind: s.kind } };",
  ].join('\n'), 'runOnceForEachItem'),
  code(9, 'Normalizar', [1600, -200], normalizar),
  code(10, 'Resultado', [1800, -200], [
    "const ids = new Map($('Separar').all().map((i) => [String(i.json.message_id), i.json.email_id]));",
    'return $input.all().map(({ json: e }) => ({ json: { email_id: ids.get(String(e.message_id)) ?? null, ok: true, body_text: e.body_text ?? null, snippet: e.snippet ?? null } }))',
    '  .filter((i) => i.json.email_id != null);',
  ].join('\n')),
  code(11, 'Fallo al obtener', [1400, 0], [
    tecnico,
    "const s = $('Separar').item.json;",
    'const texto = JSON.stringify($json);',
    'const http = /"(?:httpCode|status(?:Code)?)"\\s*:\\s*"?(\\d{3})/.exec(texto)?.[1];',
    "return { json: { email_id: s.email_id, ok: false, http_status: http ?? null, error: tecnico($json.error?.message ?? $json.message ?? 'error de Gmail') } };",
  ].join('\n'), 'runOnceForEachItem'),
  code(12, 'No disponible', [1200, 150], [
    tecnico,
    "const s = $('Separar').item.json;",
    "const cuerpo = typeof $json.body === 'string' ? $json.body : $json.body?.error?.message;",
    "return { json: { email_id: s.email_id, ok: false, http_status: $json.statusCode ?? null, error: tecnico(cuerpo ?? $json.error?.message ?? 'sin respuesta') } };",
  ].join('\n'), 'runOnceForEachItem'),
  pg(13, 'Guardar', [2000, 0], '-- Solo body_text (y el extracto vacío, 062), y solo si es más largo; o el estado del fallo (050, #904).\nSELECT (mail.body_recovery_finish($1::jsonb))->>\'status\' AS estado;',
    '={{ JSON.stringify($json) }}'),
];
const c = (a, ...ramas) => [a, { main: ramas.map((r) => (r ? [].concat(r).map((node) => ({ node, type: 'main', index: 0 })) : [])) }];
const connections = Object.fromEntries([
  c('Ejecutar', 'Config'),
  c('Config', 'Reservar'),
  c('Reservar', 'Separar'),
  c('Separar', 'Comprobar en Gmail'),
  c('Comprobar en Gmail', '¿Existe?'),
  c('¿Existe?', 'Obtener mensaje', 'No disponible'),
  c('Obtener mensaje', 'Cuenta', 'Fallo al obtener'),
  c('Cuenta', 'Normalizar'),
  c('Normalizar', 'Resultado'),
  c('Resultado', 'Guardar'),
  c('Fallo al obtener', 'Guardar'),
  c('No disponible', 'Guardar'),
]);
const workflow = { id: args.id, name: `Recuperar cuerpos (${actual.name ?? args.id})`.slice(0, 120), active: false,
  settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none', saveManualExecutions: false }, nodes: nodos, connections };
fs.writeFileSync(args.salida, JSON.stringify(workflow));
if (args['cuenta-salida']) fs.writeFileSync(args['cuenta-salida'], cuenta);
console.log(`Workflow ${args.id} preparado (${nodos.length} nodos, lote ${lote}).`);
