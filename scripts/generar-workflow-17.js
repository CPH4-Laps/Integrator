#!/usr/bin/env node
// Genera workflows/17-taxonomia-ia.json (#796, #871) con prompts/tax-v2 (sistema.txt, esquema.json y validacion.js) copiados
// en sus nodos Code. Si cambia el prompt, el esquema o la validación, se sube la versión (también en
// mail.taxonomy_version(), migración nueva) y se vuelve a generar (y el 00 con scripts/generar-workflow-00.js);
// scripts/validate-workflows.js falla si el workflow no coincide.
// Uso (desde la raíz del repo):
//   node scripts/generar-workflow-17.js               # escribe el workflow
//   node scripts/generar-workflow-17.js --comprobar   # sale con 1 si el workflow del repo no coincide
'use strict';

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..');
const ARCHIVO = path.join(RAIZ, 'workflows', '17-taxonomia-ia.json');
const VERSION = 'tax-v2';

function generar() {
  const leer = (...p) => fs.readFileSync(path.join(RAIZ, ...p), 'utf8').replace(/\r\n/g, '\n');
  const validacion = leer('prompts', VERSION, 'validacion.js').replace(/^'use strict';\n/, '').replace(/\n+$/, '');
  const sistema = leer('prompts', VERSION, 'sistema.txt');
  const esquema = JSON.parse(leer('prompts', VERSION, 'esquema.json'));
  const id = (n) => `17a00000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const PG = { postgres: { id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)' } };
  const si = (n, nombre, pos, expr) => ({
    id: id(n), name: nombre, type: 'n8n-nodes-base.if', typeVersion: 2.2, position: pos,
    parameters: { conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      conditions: [{ id: `e0000017-0000-4000-8000-${String(n).padStart(12, '0')}`, leftValue: `={{ ${expr} }}`, rightValue: '',
        operator: { type: 'boolean', operation: 'true', singleValue: true } }], combinator: 'and' }, options: {} },
  });
  const pg = (n, nombre, pos, query, extra = {}) => ({
    id: id(n), name: nombre, type: 'n8n-nodes-base.postgres', typeVersion: 2.6, position: pos, ...extra,
    parameters: { operation: 'executeQuery', query, options: { queryReplacement: '={{ JSON.stringify($json) }}' } }, credentials: PG,
  });
  const code = (n, nombre, pos, jsCode) => ({ id: id(n), name: nombre, type: 'n8n-nodes-base.code', typeVersion: 2, position: pos, parameters: { jsCode } });

  const config = [
    '// Ajustes de 17 (#796). lote: correos por ejecución; el HTTP los manda escalonados y Ollama (NUM_PARALLEL=1) los atiende',
    '// de uno en uno, así que timeout_ms cubre la espera de toda la cola. Usa su propio lease y no empieza si 13 o 16 tienen',
    '// el suyo (OCR, visión, embeddings y la IA de interesantes usan la misma GPU).',
    'return [{ json: {',
    `  lease: 'taxonomia', lease_min: 20, lote: 8, prompt_version: '${VERSION}',`,
    "  modelo: 'qwen3.5:4b', ollama: 'http://ollama:11434', keep_alive: '2m', num_ctx: 4096, timeout_ms: 420000,",
    '  _n8n_execution_id: $execution.id,',
    '} }];',
  ].join('\n');

  const preparar = [
    `// prompts/${VERSION}/validacion.js, copiado tal cual (lo genera scripts/generar-workflow-17.js).`,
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
    '    email_id: e.email_id, entrada,',
    '    enviado: Date.now(),',
    '    peticion: {',
    "      model: cfg.modelo, think: false, stream: false, keep_alive: cfg.keep_alive, format: ESQUEMA,",
    '      options: { temperature: 0.1, num_ctx: cfg.num_ctx, num_predict: 384 },',
    "      messages: [{ role: 'system', content: SISTEMA }, { role: 'user', content: entrada.texto }],",
    '    },',
    '  } };',
    '});',
  ].join('\n');

  const validar = [
    `// prompts/${VERSION}/validacion.js, copiado tal cual (lo genera scripts/generar-workflow-17.js).`,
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
    '// Error técnico (#833): código HTTP, mensaje de Ollama o de la conexión sin direcciones, modelo y milisegundos (los de',
    '// Ollama o, si no los da, la espera desde el envío del lote: n8n no da la duración de cada petición). Nunca el correo.',
    "const tecnico = (r) => String((typeof r.body === 'string' ? r.body : r.body?.error) ?? r.error?.message ?? (typeof r.error === 'string' ? r.error : ''))",
    "  .replace(/[^\\s@<>\"']+@[^\\s@<>\"']+/g, '<direccion>').replace(/\\s+/g, ' ').trim().slice(0, 200);",
    'const respuestas = $input.all().map(({ json: r }, i) => {',
    '  const item = pedidos[i].json;',
    '  const base = { email_id: item.email_id, prompt_version: PROMPT_VERSION, model: cfg.modelo, entrada: item.entrada.texto };',
    '  const estado = Number(r.statusCode);',
    '  const ms = Number.isFinite(r.body?.total_duration) ? Math.round(r.body.total_duration / 1e6) : Date.now() - (item.enviado ?? Date.now());',
    "  const fallo = (texto) => ({ json: { ...base, ok: false, error: `ollama: ${texto} (modelo ${cfg.modelo}, ${ms} ms)`, duration_ms: ms } });",
    "  if (estado !== 200) return fallo(`HTTP ${estado || 'sin respuesta'}${tecnico(r) ? `: ${tecnico(r)}` : ''}`);",
    '  let salida;',
    '  try {',
    "    salida = JSON.parse(String(r.body?.message?.content ?? ''));",
    '  } catch (e) {',
    "    return fallo(`JSON no valido (${r.body?.done_reason ?? '?'}, ${r.body?.eval_count ?? '?'} tokens)`);",
    '  }',
    '  const v = validar(salida, item.entrada);',
    '  v.result.tokens = { entrada: r.body?.prompt_eval_count ?? null, salida: r.body?.eval_count ?? null };',
    '  return { json: { ...base, ok: true, ...v, duration_ms: ms } };',
    '});',
    'return respuestas.map(({ json }) => ({ json: { ...sanear(json), _n8n_execution_id: $execution.id } }));',
  ].join('\n');

  const nodos = [
    { id: id(1), name: 'Instrucciones', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, -460],
      parameters: { width: 900, height: 300, content: [
        '## 17 Taxonomía de correo (IA local, #796)',
        `Cada 2 min clasifica con Ollama (\`qwen3.5:4b\`, sin herramientas, \`format\` = esquema de \`prompts/${VERSION}\`) como mucho 8 correos candidatos de \`mail.claim_taxonomy\` (migración 035): los que no tienen contexto determinista de 02 a 07 o 09 (ni son publicidad, redes, boletines o candidatos a papelera) y los de una persona. De los más recientes a los más antiguos.`,
        'El modelo recibe, fuera del correo, las señales que calcula mailhub (dominio del remitente, lista de correo, categoría de Gmail, remitente automático) y solo propone etiquetas del contexto (Trabajo, Educación, Personal, Finanzas, Compras, Trámites...) y si una persona pide algo, con citas; «Validar» descarta lo que no tenga cita en el asunto, el cuerpo o el remitente (sin distinguir mayúsculas, tildes ni comillas) y «Cursos» si el correo vende. tax-v2 solo repite lo que tax-v1 dejó sin nada. `mail.finish_taxonomy` guarda el resultado en `mail.taxonomy_results` y decide `01 ACCIÓN/Pendiente de respuesta` (remitente no masivo, menos de 30 días); 04 lo refleja en Gmail. Nada sale de la máquina.',
        'Lease propio `taxonomia`; no empieza si 13 o 16 tienen el suyo (`mail.try_lease_exclusivo`, 038).',
      ].join('\n') } },
    { id: id(2), name: 'Cada 2 minutos', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [0, 0],
      parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 2 }] } } },
    { id: id(3), name: 'Ejecutar ahora', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 200], parameters: {} },
    code(4, 'Config', [220, 100], config),
    pg(5, 'Tomar lease', [440, 100], [
      '-- Lease propio; no empieza mientras 13 o 16 tengan el suyo vigente, comprobado y tomado a la vez (038, #818): un solo',
      '-- consumidor de Ollama cada vez. inicio identifica a esta ejecución.',
      '-- con_ejecucion (040, #834): batch_runs guarda el id de esta ejecución de n8n.',
      "SELECT mail.try_lease_exclusivo(p->>'lease', (p->>'lease_min')::int, ARRAY['orquestador_lotes', 'interesantes']) AS tomado,",
      '       now()::text AS inicio',
      '  FROM mail.con_ejecucion($1::jsonb) AS p;',
    ].join('\n')),
    si(6, '¿Lease tomado?', [660, 100], '$json.tomado === true'),
    pg(7, 'Reservar candidatos', [880, 0], [
      '-- Como mucho «lote» candidatos (035); los demás quedan sin_candidato y nunca van a Ollama.',
      '-- con_ejecucion (#853): también las filas sin_candidato y en_curso guardan el id de esta ejecución de n8n.',
      "SELECT mail.claim_taxonomy(jsonb_build_object('prompt_version', p->>'prompt_version', 'lote', p->'lote')) AS lote",
      '  FROM mail.con_ejecucion($1::jsonb) AS p;',
    ].join('\n')),
    code(8, 'Preparar peticiones', [1100, 0], preparar),
    si(9, '¿Hay correos?', [1320, 0], '$json.vacio !== true'),
    { id: id(11), name: 'Clasificar con Ollama', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [1540, -100], onError: 'continueRegularOutput',
      parameters: { method: 'POST', url: "={{ $('Config').first().json.ollama }}/api/chat", sendBody: true, specifyBody: 'json',
        jsonBody: '={{ JSON.stringify($json.peticion) }}',
        options: { batching: { batch: { batchSize: 1, batchInterval: 500 } }, timeout: "={{ $('Config').first().json.timeout_ms }}", response: { response: { fullResponse: true, neverError: true, responseFormat: 'json' } } } } },
    code(12, 'Validar', [1760, -100], validar),
    pg(13, 'Guardar', [1980, -100], '-- Solo mail.taxonomy_results (035); nunca acciones: las etiquetas las encola 04.\n-- con_ejecucion (040, #834): el resultado guarda el id de esta ejecución de n8n.\nSELECT mail.finish_taxonomy(mail.con_ejecucion($1::jsonb)) AS r;'),
    pg(14, 'Soltar lease', [2200, 100], [
      '-- Suelta el lease solo si sigue siendo de esta ejecución.',
      "UPDATE mail.batch_runs SET lease_until = now(), last_finished = now()",
      " WHERE name = $1::jsonb->>'lease' AND last_started = ($1::jsonb->>'inicio')::timestamptz",
      'RETURNING name;',
    ].join('\n'), { executeOnce: true, alwaysOutputData: true }),
  ];
  nodos.find((n) => n.name === 'Reservar candidatos').parameters.options.queryReplacement = "={{ JSON.stringify($('Config').first().json) }}";
  nodos[nodos.length - 1].parameters.options.queryReplacement = "={{ JSON.stringify({ lease: $('Config').first().json.lease, inicio: $('Tomar lease').first().json.inicio }) }}";
  const c = (a, ...ramas) => [a, { main: ramas.map((r) => (r ? [].concat(r).map((node) => ({ node, type: 'main', index: 0 })) : [])) }];
  const connections = Object.fromEntries([
    c('Cada 2 minutos', 'Config'),
    c('Ejecutar ahora', 'Config'),
    c('Config', 'Tomar lease'),
    c('Tomar lease', '¿Lease tomado?'),
    c('¿Lease tomado?', 'Reservar candidatos', null),
    c('Reservar candidatos', 'Preparar peticiones'),
    c('Preparar peticiones', '¿Hay correos?'),
    c('¿Hay correos?', 'Clasificar con Ollama', 'Soltar lease'),
    c('Clasificar con Ollama', 'Validar'),
    c('Validar', 'Guardar'),
    c('Guardar', 'Soltar lease'),
  ]);
  const workflow = { id: 'mhTaxonomiaIa017', name: '17 Taxonomía de correo (IA)', active: false, settings: { executionOrder: 'v1' }, nodes: nodos, connections };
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
    console.log(mal ? 'workflows/17-taxonomia-ia.json no coincide: ejecuta node scripts/generar-workflow-17.js'
      : 'workflows/17-taxonomia-ia.json coincide con lo que genera este script');
    process.exitCode = mal ? 1 : 0;
  } else {
    fs.writeFileSync(ARCHIVO, generar());
    console.log(`Escrito ${path.relative(RAIZ, ARCHIVO)}`);
  }
}
