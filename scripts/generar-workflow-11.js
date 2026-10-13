#!/usr/bin/env node
// Genera workflows/pendientes/11-extraccion-llm.json (#77, #78) con prompts/ext-v2 (entrada.js, validacion.js, sistema.txt y esquema.json) y el
// validador de esquema de scripts/probar-extraccion.js copiados en sus nodos Code. Si cambia el prompt, el esquema o
// el validador, se vuelve a generar; tests/ia/probar-11.js falla si el workflow no coincide con lo que genera esto.
// Uso (desde la raíz del repo):
//   node scripts/generar-workflow-11.js               # escribe el workflow
//   node scripts/generar-workflow-11.js --comprobar   # sale con 1 si el workflow del repo no coincide
'use strict';

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..');
const ARCHIVO = path.join(RAIZ, 'workflows', 'pendientes', '11-extraccion-llm.json');
const VERSION = 'ext-v2';

function generar() {
  const leer = (...p) => fs.readFileSync(path.join(RAIZ, ...p), 'utf8').replace(/\r\n/g, '\n');
  const entradaSrc = leer('prompts', VERSION, 'entrada.js').replace(/\n+$/, '');
  const validacionSrc = leer('prompts', VERSION, 'validacion.js').replace(/\n+$/, '');
  const sistema = leer('prompts', VERSION, 'sistema.txt');
  const esquema = JSON.parse(leer('prompts', VERSION, 'esquema.json'));
  const probar = leer('scripts', 'probar-extraccion.js');
  const ini = probar.indexOf('function validar(');
  const validarSrc = probar.slice(ini, probar.indexOf('\n}\n', ini) + 2);
  if (ini < 0 || !validarSrc.endsWith('}')) throw new Error('no encuentro validar() en scripts/probar-extraccion.js');

  const id = (n) => `11100000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const PG = { postgres: { id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)' } };

  const config = [
    '// Ajustes de 11. Hasta #79 no lo llama 13; cuando lo haga, puede pasar {lote}.',
    'const entrada = $input.first()?.json ?? {};',
    'return [{ json: {',
    '  lote: Math.min(Math.max(Math.trunc(Number(entrada.lote)) || 40, 1), 200),',
    `  dias: 30, modelo: 'qwen3.5:4b', prompt_version: '${VERSION}', ollama: 'http://ollama:11434',`,
    '} }];',
  ].join('\n');

  const construir = [
    `// prompts/${VERSION}/entrada.js, copiado tal cual (lo genera scripts/generar-workflow-11.js).`,
    entradaSrc,
    '',
    `// prompts/${VERSION}/sistema.txt y esquema.json, copiados tal cual.`,
    `const SISTEMA = ${JSON.stringify(sistema)};`,
    `const ESQUEMA = ${JSON.stringify(esquema)};`,
    '',
    "const cfg = $('Config').first().json;",
    '// Sin herramientas: el modelo solo devuelve JSON con el esquema; lo que diga el correo no puede ejecutar nada.',
    'const peticion = (texto, temperature) => ({',
    "  model: cfg.modelo, think: false, stream: false, keep_alive: '2m', format: ESQUEMA,",
    '  options: { temperature, num_ctx: 8192, num_predict: 1024 },',
    "  messages: [{ role: 'system', content: SISTEMA }, { role: 'user', content: texto }],",
    '});',
    'return $input.all().map(({ json: e }) => {',
    '  const correo = {',
    '    cuenta: e.account,',
    '    recibido: new Date(e.received_at).toISOString(),',
    '    de: e.from_name ? `${e.from_name} <${e.from_addr}>` : e.from_addr,',
    "    asunto: e.subject || '',",
    "    cuerpo: e.cuerpo || '',",
    '    // #156: fragmentos ocultos del HTML que 02 guardó en raw.texto_oculto; no llegan al modelo.',
    '    ocultos: Array.isArray(e.ocultos) ? e.ocultos : [],',
    '    adjuntos: e.adjuntos || [],',
    '  };',
    '  const entrada = construirEntrada(correo);',
    '  const visible = quitarOcultos(correo.cuerpo, correo.ocultos);',
    '  // Texto de cada origen tal como lo ve el modelo, para que «Validación determinista» compruebe las citas (#78).',
    '  // Solo los adjuntos que entraron en el mensaje: una cita de otro adjunto es de un origen que el modelo no vio.',
    '  const vistos = new Set(entrada.recortes.adjuntos.map((a) => a.id));',
    '  const origenes = {',
    '    recibido: correo.recibido, asunto: limpiar(correo.asunto), cuerpo: limpiar(visible.cuerpo),',
    '    adjuntos: correo.adjuntos.filter((a) => vistos.has(Number(a.id))).map((a) => ({ id: Number(a.id), texto: limpiar(a.texto) })),',
    '  };',
    '  return { json: {',
    '    email_id: e.email_id, prompt_version: entrada.prompt_version, texto: entrada.texto, recortes: entrada.recortes,',
    '    sin_texto: e.sin_texto || [], origenes, senales_entrada: senalesEntrada(correo),',
    '    ocultos: { fragmentos: correo.ocultos.length, quitados: visible.quitados },',
    '    peticion: peticion(entrada.texto, 0.1), reintento: peticion(entrada.texto, 0),',
    '  } };',
    '});',
  ].join('\n');

  const validarNodo = (reintento) => [
    `// Valida la respuesta de Ollama contra prompts/${VERSION}/esquema.json con el validador de scripts/probar-extraccion.js.`,
    reintento
      ? '// Segunda pasada (temperatura 0): lo que sigue sin cumplir el esquema se guarda como rejected.'
      : '// Primera pasada: lo que no cumple el esquema va a «Reintentar con temperatura 0».',
    '// Sin respuesta de Ollama (caído o tiempo agotado) no se guarda nada: el correo vuelve a salir en la próxima ejecución.',
    `const ESQUEMA = ${JSON.stringify(esquema)};`,
    validarSrc,
    '',
    "const cfg = $('Config').first().json;",
    "const sinNul = (v) => JSON.parse(JSON.stringify(v).replace(/\\\\u0000/g, ''));",
    '// Los errores no copian nada de la salida del modelo: solo intento, ruta del esquema y regla.',
    'const errores = (lista, intento) => lista.map((e) => ({ intento, ruta: e.ruta, regla: e.regla }));',
    'function leer(r) {',
    '  const body = r.body;',
    "  if (r.error || r.statusCode !== 200 || !body || typeof body !== 'object' || !body.message) {",
    "    return { fallo: String((r.error && r.error.message) || r.statusCode || 'sin respuesta').slice(0, 200) };",
    '  }',
    "  const contenido = String(body.message.content || '');",
    '  const ms = Math.round(Number(body.total_duration || 0) / 1e6);',
    '  let salida;',
    '  try { salida = JSON.parse(contenido); } catch {',
    "    const regla = body.done_reason === 'length' ? 'json_truncado' : 'json';",
    "    return { ms, longitud: contenido.length, json_valido: false, errores: [{ ruta: '$', regla }] };",
    '  }',
    "  const truncado = body.done_reason === 'length' ? [{ ruta: '$', regla: 'json_truncado' }] : [];",
    '  return { ms, longitud: contenido.length, json_valido: true, salida, errores: [...truncado, ...validar(ESQUEMA, salida)] };',
    '}',
    '// Lo que cumple el esquema sale como partial y el estado final lo decide «Validación determinista» (#78).',
    '// Un rejected por esquema no guarda nada de la salida.',
    'function fila(b, r, previo) {',
    '  const comun = { email_id: b.email_id, model: cfg.modelo, prompt_version: b.prompt_version, input_sha256: b.input_sha256,',
    '    duration_ms: (previo ? previo.ms : 0) + r.ms };',
    '  if (r.errores.length) {',
    '    const intentos = previo ? [previo, r] : [r];',
    "    return { ...comun, categoria: 'otro', prioridad: 'baja', requiere_accion: false, resumen: '', data: {}, confidence: 0,",
    "      validation_status: 'rejected', tags: [],",
    '      validation_errors: intentos.flatMap((x, i) => errores(x.errores, i + 1)).slice(0, 20),',
    '      raw_output: { intentos: intentos.length, longitudes: intentos.map((x) => x.longitud), json_valido: intentos.map((x) => x.json_valido) } };',
    '  }',
    '  const s = sinNul(r.salida);',
    "  const avisos = b.sin_texto.length ? [{ regla: 'adjuntos_sin_texto', adjuntos: b.sin_texto }] : [];",
    '  return { ...comun, categoria: s.categoria, prioridad: s.prioridad, requiere_accion: s.requiere_accion, resumen: s.resumen,',
    "    data: s, raw_output: s, confidence: Math.round(s.confianza * 100) / 100, validation_status: 'partial',",
    "    validation_errors: avisos, tags: [`ia:${s.categoria}`, ...(s.requiere_accion ? ['ia:requiere-accion'] : [])] };",
    '}',
    '// Un correo por vuelta de «Uno a uno»: la última ejecución del nodo de referencia es la de este correo.',
    'const salidas = $input.all().map((item) => {',
    `  const b = $('${reintento ? 'Validar' : 'Uno a uno'}').first().json;`,
    '  const r = leer(item.json);',
    "  if (r.fallo) return { json: { estado: 'sin_respuesta', email_id: b.email_id, detalle: r.fallo } };",
    reintento
      ? "  return { json: { estado: 'guardar', fila: fila(b, r, b.previo) } };"
      : [
        '  if (r.errores.length) {',
        "    return { json: { ...b, estado: 'reintentar', previo: { ms: r.ms, longitud: r.longitud, json_valido: r.json_valido, errores: r.errores } } };",
        '  }',
        "  return { json: { estado: 'guardar', fila: fila(b, r) } };",
      ].join('\n'),
    '});',
    'return salidas;',
  ].join('\n');

  const validacionDeterminista = [
    `// prompts/${VERSION}/validacion.js, copiado tal cual (lo genera scripts/generar-workflow-11.js).`,
    validacionSrc,
    '',
    '// Pasos 2 a 7 y 11 de la sección 6.2 sobre una salida que ya cumple el esquema. Las citas se comparan con el texto',
    '// de cada origen tal como lo vio el modelo («Construir entrada»), nunca con lo que diga la salida.',
    '// Las señales de la entrada (#156) se suman a las del modelo: no cambian el estado.',
    'return $input.all().map(({ json }) => {',
    '  const f = json.fila;',
    "  if (f.validation_status === 'rejected') return { json };",
    "  const b = $('Uno a uno').first().json;",
    '  const r = validarExtraccion(f.data, b.origenes);',
    '  const senales_riesgo = [...new Set([...(r.data.senales_riesgo || []), ...(b.senales_entrada || [])])];',
    "  const validation_status = r.estado === 'valid' && f.validation_errors.length ? 'partial' : r.estado;",
    '  return { json: { ...json, fila: { ...f, data: { ...r.data, senales_riesgo }, confidence: r.confianza, validation_status,',
    '    validation_errors: [...r.errores, ...f.validation_errors].slice(0, 40),',
    "    tags: validation_status === 'rejected' ? [] : f.tags } } };",
    '});',
  ].join('\n');

  const seleccionar = `-- D9: últimos 30 días sin la etiqueta local boletin (regla 03) ni CATEGORY_PROMOTIONS (Gmail), más los que traen
-- adjuntos, los más recientes primero. Solo correos con todos sus adjuntos registrados (attachments_incomplete, 005) y
-- en estado terminal para 11: pending_ocr cuenta como terminal (cuando el OCR añada texto, la entrada cambia y el
-- correo se vuelve a extraer). Fuera los que ya tienen una extracción de esta versión posterior al último cambio de
-- sus adjuntos.
WITH p AS (SELECT ($1::jsonb->>'lote')::int AS lote, ($1::jsonb->>'dias')::int AS dias, $1::jsonb->>'prompt_version' AS version)
SELECT e.id AS email_id, e.account, e.received_at, e.from_name, e.from_addr, e.subject,
       coalesce(nullif(e.body_text, ''), e.snippet, '') AS cuerpo,
       coalesce(e.raw->'texto_oculto'->'fragmentos', '[]'::jsonb) AS ocultos,
       coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'nombre', a.filename, 'mime', coalesce(a.detected_mime, a.declared_mime),
                                                     'texto', a.extracted_text) ORDER BY a.part_index)
                   FROM mail.attachments a
                  WHERE a.email_id = e.id AND a.status = 'extracted' AND a.extracted_text IS NOT NULL), '[]'::jsonb) AS adjuntos,
       coalesce((SELECT jsonb_agg(a.id ORDER BY a.part_index)
                   FROM mail.attachments a
                  WHERE a.email_id = e.id AND a.status = 'clean' AND a.status_reason = 'pending_ocr'), '[]'::jsonb) AS sin_texto
  FROM mail.emails e, p
 WHERE e.received_at >= now() - make_interval(days => p.dias)
   AND (e.has_attachments OR NOT (e.tags && ARRAY['boletin'] OR e.labels && ARRAY['CATEGORY_PROMOTIONS']))
   AND NOT mail.attachments_incomplete(e.id)
   AND NOT EXISTS (SELECT 1 FROM mail.attachments a
                    WHERE a.email_id = e.id
                      AND (a.status IN ('pending', 'scanning', 'extracting')
                           OR (a.status = 'clean' AND a.status_reason IS DISTINCT FROM 'pending_ocr')))
   AND NOT EXISTS (SELECT 1 FROM mail.extractions x
                    WHERE x.email_id = e.id AND x.prompt_version = p.version
                      AND x.created_at >= coalesce((SELECT max(a.updated_at) FROM mail.attachments a WHERE a.email_id = e.id), '-infinity'))
-- Primero los que no tienen ninguna extracción de esta versión: un correo que vuelve a salir solo porque un adjunto cambió
-- de updated_at sin cambiar de texto no gasta modelo (lo frena el hash), pero tampoco quita sitio en el lote a los nuevos.
 ORDER BY EXISTS (SELECT 1 FROM mail.extractions x WHERE x.email_id = e.id AND x.prompt_version = p.version), e.received_at DESC
 LIMIT (SELECT lote FROM p);`;

  const yaExtraidos = `-- Idempotencia: si la entrada exacta (input_sha256) ya tiene extracción de esta versión, valid, partial o rejected,
-- no se vuelve a llamar al modelo.
SELECT x.email_id
  FROM mail.extractions x
  JOIN jsonb_to_recordset($1::jsonb->'claves') AS k(email_id bigint, input_sha256 text)
    ON x.email_id = k.email_id AND x.input_sha256 = k.input_sha256
 WHERE x.prompt_version = $1::jsonb->>'prompt_version';`;

  const pendientes = [
    '// Deja pasar solo los correos cuya entrada no tiene extracción de esta versión.',
    'const hechos = new Set($input.all().map((i) => i.json.email_id).filter((v) => v != null).map(String));',
    "return $('Hash de la entrada').all().filter((i) => !hechos.has(String(i.json.email_id))).map((i) => ({ json: i.json }));",
  ].join('\n');

  const guardar = `-- Solo INSERT: mail_app no puede modificar ni borrar extracciones. La misma entrada no se guarda dos veces.
WITH f AS (SELECT $1::jsonb AS p)
INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, raw_output, model, prompt_version,
                              input_sha256, confidence, validation_status, validation_errors, duration_ms)
SELECT (p->>'email_id')::bigint, p->>'categoria', p->>'prioridad', (p->>'requiere_accion')::boolean, p->>'resumen', p->'data',
       p->'raw_output', p->>'model', p->>'prompt_version', p->>'input_sha256', (p->>'confidence')::numeric(3, 2),
       p->>'validation_status', p->'validation_errors', (p->>'duration_ms')::int
  FROM f
ON CONFLICT (email_id, prompt_version, input_sha256) DO NOTHING
RETURNING id, email_id, validation_status, (SELECT p->'tags' FROM f) AS tags;`;

  const aplicar = `-- Solo etiquetas ia:* (apply_ai_result no ejecuta acciones). Las extracciones rejected no llevan etiquetas.
SELECT mail.apply_ai_result(p) AS resultado
  FROM (SELECT $1::jsonb AS p) s
 WHERE jsonb_array_length(p->'tags') > 0;`;

  const nota = `## 11 Extracción estructurada (IA local)
**Hasta #79 no se conecta a 13 ni se importa en el stack real** (el resumen se guardaría sin enmascarar). Se prueba con \`tests/ia/probar-11.js\`.

Toma hasta \`lote\` (40) correos de los últimos 30 días sin \`boletin\` ni \`CATEGORY_PROMOTIONS\`, más los que traen adjuntos, con todos sus adjuntos registrados y en estado terminal (\`pending_ocr\` cuenta como terminal).

- **Entrada:** \`prompts/${VERSION}\` (correo y adjuntos \`extracted\` entre delimitadores, sin caracteres invisibles, con límites). Si esa entrada exacta (\`input_sha256\`) ya tiene extracción, no se llama al modelo.
- **Modelo:** \`POST /api/chat\` de Ollama, \`qwen3.5:4b\`, \`think:false\`, \`format\` = esquema, \`temperature 0.1\`, \`num_ctx 8192\`, \`num_predict 1024\` y **sin herramientas**. Si la salida no cumple el esquema, un reintento con \`temperature 0\`; si vuelve a fallar, \`rejected\` sin nada de la salida.
- **Un correo cada vez** (bucle «Uno a uno»): el nodo HTTP no espera una respuesta para enviar la siguiente petición, y Ollama atiende una cada vez; con todas a la vez las encolaría y las últimas agotarían los 300 s de espera.
- **Validación determinista (#78):** cada monto, fecha, compromiso y referencia necesita una \`evidence_quote\` literal de su origen (asunto, cuerpo o un adjunto de este correo); los montos coinciden al céntimo con la cita, la moneda y las fechas deben estar sustentadas y en rango, y subtotal + impuesto ≈ total. Lo que no se sostiene se descarta; con más de la mitad descartada, \`rejected\` y sin etiquetas. \`confidence\` = confianza × (1 − proporción descartada).
- **Resultado:** solo INSERT en \`mail.extractions\` y solo \`ia:<categoria>\` e \`ia:requiere-accion\` con \`mail.apply_ai_result\`; nunca acciones ni alertas.

El texto de correos y adjuntos es dato no confiable. Se genera con \`node scripts/generar-workflow-11.js\`: no editar los nodos Code a mano.`;

  const cond = (n, valor) => ({
    conditions: { options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      conditions: [{ id: `e0000011-0000-4000-8000-${String(n).padStart(12, '0')}`, leftValue: '={{ $json.estado }}', rightValue: valor,
        operator: { type: 'string', operation: 'equals' } }], combinator: 'and' },
    renameOutput: true, outputKey: valor,
  });
  const http = (nombre, n, posicion, campo) => ({
    parameters: { method: 'POST', url: "={{ $('Config').first().json.ollama }}/api/chat", sendBody: true, specifyBody: 'json',
      jsonBody: `={{ JSON.stringify($json.${campo}) }}`,
      options: { timeout: 300000, response: { response: { fullResponse: true, neverError: true } } } },
    id: id(n), name: nombre, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: posicion, onError: 'continueRegularOutput',
  });
  const pg = (nombre, n, posicion, query, replacement, extra = {}) => ({
    parameters: { operation: 'executeQuery', query, options: { queryReplacement: replacement, ...(extra.batching ? { queryBatching: 'independently' } : {}) } },
    id: id(n), name: nombre, type: 'n8n-nodes-base.postgres', typeVersion: 2.6, position: posicion, credentials: PG,
    ...(extra.once ? { executeOnce: true } : {}),
    ...(extra.once || extra.siempre ? { alwaysOutputData: true } : {}),
  });
  const code = (nombre, n, posicion, jsCode) => ({ parameters: { jsCode }, id: id(n), name: nombre, type: 'n8n-nodes-base.code', typeVersion: 2, position: posicion });

  const nodes = [
    { parameters: { width: 1100, height: 540, content: nota }, id: id(1), name: 'Instrucciones', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [200, -540] },
    { parameters: {}, id: id(2), name: 'Ejecutar ahora', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0] },
    { parameters: { inputSource: 'passthrough' }, id: id(3), name: 'Llamado desde el orquestador', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, position: [0, 200] },
    code('Config', 4, [220, 100], config),
    pg('Seleccionar correos', 5, [440, 100], seleccionar, "={{ JSON.stringify({ lote: $json.lote, dias: $json.dias, prompt_version: $json.prompt_version }) }}"),
    code('Construir entrada', 6, [660, 100], construir),
    { parameters: { action: 'hash', type: 'SHA256', value: '={{ $json.texto }}', dataPropertyName: 'input_sha256', encoding: 'hex' },
      id: id(7), name: 'Hash de la entrada', type: 'n8n-nodes-base.crypto', typeVersion: 1, position: [880, 100] },
    pg('Ya extraídos', 8, [1100, 100], yaExtraidos,
      "={{ JSON.stringify({ prompt_version: $('Config').first().json.prompt_version, claves: $('Hash de la entrada').all().map((i) => ({ email_id: i.json.email_id, input_sha256: i.json.input_sha256 })) }) }}",
      { once: true }),
    code('Pendientes', 9, [1320, 100], pendientes),
    { parameters: { batchSize: 1, options: {} }, id: id(17), name: 'Uno a uno', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, position: [1540, 100] },
    http('Extraer con Ollama', 10, [1760, 200], 'peticion'),
    code('Validar', 11, [1980, 200], validarNodo(false)),
    // Toda vuelta termina en «Uno a uno»: guardada, sin respuesta (salida de reserva) o ya guardada (sin filas).
    { parameters: { rules: { values: [cond(1, 'guardar'), cond(2, 'reintentar')] }, options: { fallbackOutput: 'extra', renameFallbackOutput: 'sin_respuesta' } },
      id: id(12), name: 'Según la validación', type: 'n8n-nodes-base.switch', typeVersion: 3.2, position: [2200, 200] },
    http('Reintentar con temperatura 0', 13, [2420, 400], 'reintento'),
    code('Validar reintento', 14, [2640, 400], validarNodo(true)),
    code('Validación determinista', 18, [2420, 100], validacionDeterminista),
    pg('Guardar extracción', 15, [2640, 100], guardar, '={{ JSON.stringify($json.fila) }}', { siempre: true }),
    pg('Aplicar resultado', 16, [2860, 100], aplicar, '={{ JSON.stringify({ email_id: $json.email_id, tags: $json.tags }) }}', { siempre: true }),
  ];
  const a = (n) => [{ node: n, type: 'main', index: 0 }];
  const connections = {
    'Ejecutar ahora': { main: [a('Config')] },
    'Llamado desde el orquestador': { main: [a('Config')] },
    Config: { main: [a('Seleccionar correos')] },
    'Seleccionar correos': { main: [a('Construir entrada')] },
    'Construir entrada': { main: [a('Hash de la entrada')] },
    'Hash de la entrada': { main: [a('Ya extraídos')] },
    'Ya extraídos': { main: [a('Pendientes')] },
    Pendientes: { main: [a('Uno a uno')] },
    'Uno a uno': { main: [[], a('Extraer con Ollama')] },
    'Extraer con Ollama': { main: [a('Validar')] },
    Validar: { main: [a('Según la validación')] },
    'Según la validación': { main: [a('Validación determinista'), a('Reintentar con temperatura 0'), a('Uno a uno')] },
    'Validación determinista': { main: [a('Guardar extracción')] },
    'Reintentar con temperatura 0': { main: [a('Validar reintento')] },
    'Validar reintento': { main: [a('Según la validación')] },
    'Guardar extracción': { main: [a('Aplicar resultado')] },
    'Aplicar resultado': { main: [a('Uno a uno')] },
  };
  const wf = { id: 'mhExtraccLlm0011', name: '11 Extracción estructurada (IA local)', active: false, settings: { executionOrder: 'v1' }, nodes, connections };
  return `${JSON.stringify(wf, null, 2)}\n`;
}

module.exports = { generar, ARCHIVO };

if (require.main === module) {
  const texto = generar();
  if (process.argv.includes('--comprobar')) {
    const actual = fs.existsSync(ARCHIVO) ? fs.readFileSync(ARCHIVO, 'utf8').replace(/\r\n/g, '\n') : '';
    if (actual !== texto) {
      console.error('workflows/pendientes/11-extraccion-llm.json no coincide con lo que genera scripts/generar-workflow-11.js: vuelve a generarlo.');
      process.exit(1);
    }
    console.log('ok: workflows/pendientes/11-extraccion-llm.json coincide con prompts/ext-v2 y el validador de scripts/probar-extraccion.js');
  } else {
    fs.writeFileSync(ARCHIVO, texto, 'utf8');
    console.log(`ok: ${JSON.parse(texto).nodes.length} nodos en workflows/pendientes/11-extraccion-llm.json`);
  }
}
