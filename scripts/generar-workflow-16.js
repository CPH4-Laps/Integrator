#!/usr/bin/env node
// Genera workflows/16-correos-interesantes.json (#774, #999) con prompts/int-v4 (sistema.txt, esquema.json y validacion.js)
// copiados en sus nodos Code. Desde #999 clasifica con Gemini (nube) y no con Ollama. Si cambia el prompt, el esquema o
// la validación, se sube la versión y se vuelve a generar (y el 00 con scripts/generar-workflow-00.js);
// scripts/validate-workflows.js falla si el workflow no coincide.
// Uso (desde la raíz del repo):
//   node scripts/generar-workflow-16.js               # escribe el workflow
//   node scripts/generar-workflow-16.js --comprobar   # sale con 1 si el workflow del repo no coincide
'use strict';

const fs = require('fs');
const path = require('path');
const gemini = require('./gemini-clasificar');

const RAIZ = path.resolve(__dirname, '..');
const ARCHIVO = path.join(RAIZ, 'workflows', '16-correos-interesantes.json');
const VERSION = 'int-v4';

function generar() {
  const leer = (...p) => fs.readFileSync(path.join(RAIZ, ...p), 'utf8').replace(/\r\n/g, '\n');
  const validacion = leer('prompts', VERSION, 'validacion.js').replace(/^'use strict';\n/, '').replace(/\n+$/, '');
  const sistema = leer('prompts', VERSION, 'sistema.txt');
  const esquema = gemini.esquemaGemini(JSON.parse(leer('prompts', VERSION, 'esquema.json')));
  const id = (n) => `16a00000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const PG = { postgres: { id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)' } };
  const si = (n, nombre, pos, expr) => ({
    id: id(n), name: nombre, type: 'n8n-nodes-base.if', typeVersion: 2.2, position: pos,
    parameters: { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      conditions: [{ id: `e0000016-0000-4000-8000-${String(n).padStart(12, '0')}`, leftValue: `={{ ${expr} }}`, rightValue: '',
        operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} },
  });
  const pg = (n, nombre, pos, query, extra = {}) => ({
    id: id(n), name: nombre, type: 'n8n-nodes-base.postgres', typeVersion: 2.6, position: pos, ...extra,
    parameters: { operation: 'executeQuery', query, options: { queryReplacement: '={{ JSON.stringify($json) }}' } }, credentials: PG,
  });
  const code = (n, nombre, pos, jsCode) => ({ id: id(n), name: nombre, type: 'n8n-nodes-base.code', typeVersion: 2, position: pos, parameters: { jsCode } });

  const config = [
    '// Ajustes de 16 (#774, #999). lote: correos por ejecución; el HTTP los manda de uno en uno. Clasifica con Gemini',
    '// (nube): el contenido recortado sale de la máquina. Lease propio; no empieza si 13 o 17 tienen el suyo.',
    '// OCR, visión y embeddings siguen en Ollama.',
    'return [{ json: {',
    `  lease: 'interesantes', lease_min: 25, lote: 8, prompt_version: '${VERSION}',`,
    `  modelo: '${gemini.MODELO}', gemini: '${gemini.HOST}', timeout_ms: 120000,`,
    '  _n8n_execution_id: $execution.id,',
    '} }];',
  ].join('\n');

  const preparar = [
    `// prompts/${VERSION}/validacion.js, copiado tal cual (lo genera scripts/generar-workflow-16.js).`,
    validacion,
    '',
    `const SISTEMA = ${JSON.stringify(sistema)};`,
    `const ESQUEMA = ${JSON.stringify(esquema)};`,
    "const cfg = $('Config').first().json;",
    "const correos = $json.lote?.correos ?? [];",
    'if (!correos.length) return [{ json: { vacio: true } }];',
    '// Sin herramientas: el modelo solo devuelve JSON con el esquema; lo que diga el correo no puede ejecutar nada.',
    'return correos.map((e) => {',
    '  const entrada = construirEntrada(e);',
    '  return { json: {',
    '    email_id: e.email_id, received_at: e.received_at, body_text: e.body_text, entrada,',
    '    enviado: Date.now(),',
    '    peticion: {',
    '      systemInstruction: { parts: [{ text: SISTEMA }] },',
    "      contents: [{ role: 'user', parts: [{ text: entrada.texto }] }],",
    '      generationConfig: {',
    "        temperature: 0.1, maxOutputTokens: 1024, responseMimeType: 'application/json',",
    '        responseSchema: ESQUEMA, thinkingConfig: { thinkingBudget: 0 },',
    '      },',
    '    },',
    '  } };',
    '});',
  ].join('\n');

  const validar = [
    `// prompts/${VERSION}/validacion.js, copiado tal cual (lo genera scripts/generar-workflow-16.js).`,
    validacion,
    '',
    "const cfg = $('Config').first().json;",
    '// Una respuesta por correo, en el mismo orden que «Preparar peticiones» (el HTTP va de una en una).',
    "const pedidos = $('Preparar peticiones').all();",
    '// jsonb rechaza los sustitutos UTF-16 sueltos y \\u0000 (#830): una cita o la entrada cortadas a mitad de un emoji',
    '// harían fallar el guardado. Se sanea todo lo que va a la base.',
    "const bienFormado = (s) => s.replace(/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/g, '\\uFFFD').replace(/\\u0000/g, '');",
    'const sanear = (v) => (typeof v === \'string\' ? bienFormado(v)',
    '  : Array.isArray(v) ? v.map(sanear)',
    '    : v && typeof v === \'object\' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sanear(x)])) : v);',
    '// Error técnico (#833): código HTTP, mensaje de Gemini o de la conexión sin direcciones, modelo y milisegundos.',
    '// Nunca el correo ni la API key.',
    "const tecnico = (r) => String((typeof r.body === 'string' ? r.body : (r.body?.error?.message ?? r.body?.error)) ?? r.error?.message ?? (typeof r.error === 'string' ? r.error : ''))",
    "  .replace(/[^\\s@<>\"']+@[^\\s@<>\"']+/g, '<direccion>').replace(/key=[^&\\s]+/gi, 'key=<secreto>').replace(/\\s+/g, ' ').trim().slice(0, 200);",
    'const textoGemini = (body) => {',
    '  const partes = body?.candidates?.[0]?.content?.parts;',
    "  return Array.isArray(partes) ? partes.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : '';",
    '};',
    'const respuestas = $input.all().map(({ json: r }, i) => {',
    '  const item = pedidos[i].json;',
    '  const base = { email_id: item.email_id, prompt_version: PROMPT_VERSION, model: cfg.modelo, entrada: item.entrada.texto };',
    '  const estado = Number(r.statusCode);',
    '  const ms = Date.now() - (item.enviado ?? Date.now());',
    "  const fallo = (texto) => ({ json: { ...base, ok: false, error: `gemini: ${texto} (modelo ${cfg.modelo}, ${ms} ms)`, duration_ms: ms } });",
    "  if (estado !== 200) return fallo(`HTTP ${estado || 'sin respuesta'}${tecnico(r) ? `: ${tecnico(r)}` : ''}`);",
    '  let salida;',
    '  try {',
    "    salida = JSON.parse(String(textoGemini(r.body) || ''));",
    '  } catch (e) {',
    "    return fallo(`JSON no valido (${r.body?.candidates?.[0]?.finishReason ?? r.body?.promptFeedback?.blockReason ?? '?'}, ${r.body?.usageMetadata?.candidatesTokenCount ?? '?'} tokens, entrada ${r.body?.usageMetadata?.promptTokenCount ?? '?'}, intento ${item.entrada.recorte?.intento ?? '?'})`);",
    '  }',
    '  const v = validar(salida, item.entrada, item);',
    '  v.result.tokens = { entrada: r.body?.usageMetadata?.promptTokenCount ?? null, salida: r.body?.usageMetadata?.candidatesTokenCount ?? null };',
    '  return { json: { ...base, ok: true, ...v, duration_ms: ms } };',
    '});',
    'return respuestas.map(({ json }) => ({ json: { ...sanear(json), _n8n_execution_id: $execution.id } }));',
  ].join('\n');

  const nodos = [
    { id: id(1), name: 'Instrucciones', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, -460],
      parameters: { width: 900, height: 300, content: [
        '## 16 Correos interesantes (IA en la nube, #774, #999)',
        'Cada 3 min clasifica con Gemini (`gemini-3.8-flash`, sin herramientas, `responseSchema` = esquema de `prompts/int-v4`) como mucho 8 correos candidatos (prefiltro por palabras clave de `mail.claim_interest`, migración 030), de los más recientes a los más antiguos: correo nuevo e histórico.',
        'El modelo solo extrae; «Validar» descarta lo que no tenga cita literal y decide fecha frente a hoy (America/Bogota) y enlaces de grabación. Gratis = sin coste para el destinatario: una cita o un correo con precio, descuento porcentual, cupón o pago nunca da «gratis» (int-v3 y `mail.email_is_promo`, migración 047, #871). int-v4 (#897): sin enlaces ni relleno invisible y con el cuerpo recortado a un presupuesto de tokens que baja en cada reintento (`mail.claim_interest` da el intento, migración 050). `mail.finish_interest` pone solo etiquetas `ia:curso-gratis`, `ia:herramienta-gratis`, `ia:webinar-vencido`, `ia:webinar-grabado` e `ia:webinar-proximo`; en Gmail salen como `mailhub/...` por 04 (028/029). El cuerpo va recortado; no se envían adjuntos binarios ni secretos. Credencial `mailhubGemini001`.',
        'Lease propio `interesantes`; no empieza si 13 o 17 tienen el suyo (`mail.try_lease_exclusivo`, 038). Informe local: `scripts\\informe-interesantes.ps1`. OCR, visión y embeddings siguen en Ollama.',
      ].join('\n') } },
    { id: id(2), name: 'Cada 3 minutos', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [0, 0],
      parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 3 }] } } },
    { id: id(3), name: 'Ejecutar ahora', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 200], parameters: {} },
    code(4, 'Config', [220, 100], config),
    pg(5, 'Tomar lease', [440, 100], [
      '-- Lease propio; no empieza mientras 13 o 17 tengan el suyo vigente, comprobado y tomado a la vez (038, #818): un solo',
      '-- consumidor de clasificacion cada vez. inicio identifica a esta ejecución.',
      '-- con_ejecucion (040, #834): batch_runs guarda el id de esta ejecución de n8n.',
      "SELECT mail.try_lease_exclusivo(p->>'lease', (p->>'lease_min')::int, ARRAY['orquestador_lotes', 'taxonomia']) AS tomado,",
      '       now()::text AS inicio',
      '  FROM mail.con_ejecucion($1::jsonb) AS p;',
    ].join('\n')),
    si(6, '¿Lease tomado?', [660, 100], '$json.tomado === true'),
    pg(7, 'Reservar candidatos', [880, 0], [
      '-- Webinars próximos ya vencidos (una vez pasada su fecha) y como mucho «lote» candidatos (030).',
      '-- con_ejecucion (#853): también las filas sin_candidato y en_curso guardan el id de esta ejecución de n8n.',
      "SELECT mail.interest_refresh() AS refrescados, mail.claim_interest(jsonb_build_object('prompt_version', p->>'prompt_version', 'lote', p->'lote')) AS lote",
      '  FROM mail.con_ejecucion($1::jsonb) AS p;',
    ].join('\n')),
    code(8, 'Preparar peticiones', [1100, 0], preparar),
    si(9, '¿Hay correos?', [1320, 0], '$json.vacio !== true'),
    { id: id(11), name: 'Clasificar con Gemini', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [1540, -100], onError: 'continueRegularOutput',
      credentials: gemini.CREDENCIAL,
      parameters: { method: 'POST', url: "={{ $('Config').first().json.gemini + '/v1beta/models/' + $('Config').first().json.modelo + ':generateContent' }}",
        authentication: 'predefinedCredentialType', nodeCredentialType: 'googlePalmApi', sendBody: true, specifyBody: 'json',
        jsonBody: '={{ JSON.stringify($json.peticion) }}',
        options: { batching: { batch: { batchSize: 1, batchInterval: 500 } }, timeout: "={{ $('Config').first().json.timeout_ms }}", response: { response: { fullResponse: true, neverError: true, responseFormat: 'json' } } } } },
    code(12, 'Validar', [1760, -100], validar),
    pg(13, 'Guardar', [1980, -100], '-- Solo etiquetas ia:* con mail.apply_ai_result (030); nunca acciones.\n-- con_ejecucion (040, #834): el resultado guarda el id de esta ejecución de n8n.\nSELECT mail.finish_interest(mail.con_ejecucion($1::jsonb)) AS r;'),
    pg(14, 'Soltar lease', [2200, 100], [
      '-- Suelta el lease solo si sigue siendo de esta ejecución.',
      "UPDATE mail.batch_runs SET lease_until = now(), last_finished = now()",
      " WHERE name = $1::jsonb->>'lease' AND last_started = ($1::jsonb->>'inicio')::timestamptz",
      'RETURNING name;',
    ].join('\n'), { executeOnce: true, alwaysOutputData: true }),
  ];
  // Reservar candidatos lee la versión y el lote de Config (su entrada es la salida de «¿Lease tomado?»).
  nodos.find((n) => n.name === 'Reservar candidatos').parameters.options.queryReplacement = "={{ JSON.stringify($('Config').first().json) }}";
  // Soltar lease recibe el lease y el inicio de la ejecución, venga de donde venga.
  nodos[nodos.length - 1].parameters.options.queryReplacement = "={{ JSON.stringify({ lease: $('Config').first().json.lease, inicio: $('Tomar lease').first().json.inicio }) }}";
  const c = (a, ...ramas) => [a, { main: ramas.map((r) => (r ? [].concat(r).map((node) => ({ node, type: 'main', index: 0 })) : [])) }];
  const connections = Object.fromEntries([
    c('Cada 3 minutos', 'Config'),
    c('Ejecutar ahora', 'Config'),
    c('Config', 'Tomar lease'),
    c('Tomar lease', '¿Lease tomado?'),
    c('¿Lease tomado?', 'Reservar candidatos', null),
    c('Reservar candidatos', 'Preparar peticiones'),
    c('Preparar peticiones', '¿Hay correos?'),
    c('¿Hay correos?', 'Clasificar con Gemini', 'Soltar lease'),
    c('Clasificar con Gemini', 'Validar'),
    c('Validar', 'Guardar'),
    c('Guardar', 'Soltar lease'),
  ]);
  const workflow = { id: 'mhInteresantes16', name: '16 Correos interesantes (IA)', active: false, settings: { executionOrder: 'v1' }, nodes: nodos, connections };
  return `${JSON.stringify(workflow, null, 2)}\n`;
}

const desactualizado = () => {
  const actual = fs.existsSync(ARCHIVO) ? fs.readFileSync(ARCHIVO, 'utf8').replace(/\r\n/g, '\n') : null;
  return actual !== generar();
};

module.exports = { generar, desactualizado, ARCHIVO };

if (require.main === module) {
  if (process.argv.includes('--comprobar')) {
    const mal = desactualizado();
    console.log(mal ? 'workflows/16-correos-interesantes.json no coincide: ejecuta node scripts/generar-workflow-16.js'
      : 'workflows/16-correos-interesantes.json coincide con lo que genera este script');
    process.exitCode = mal ? 1 : 0;
  } else {
    fs.writeFileSync(ARCHIVO, generar());
    console.log(`Escrito ${path.relative(RAIZ, ARCHIVO)}`);
  }
}
