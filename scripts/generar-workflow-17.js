#!/usr/bin/env node
// Genera workflows/17-taxonomia-ia.json (#796, #871, #958, #965) con prompts/tax-v4 copiado en sus nodos Code. Fuente única de
// la taxonomía (#958): prompts/<versión>/taxonomia.json. De él y de plantilla.txt salen sistema.txt y esquema.json (enum de
// etiquetas), y el mapa id → etiqueta que se antepone a validacion.js; sus nombres tienen que ser los de
// mail.gmail_managed_labels (migración 035), todas las 01–10 y ninguna más. Si cambia la taxonomía, el prompt, el esquema
// o la validación, se sube la versión (también en mail.taxonomy_version(), migración nueva) y se vuelve a generar (y el
// 00 con scripts/generar-workflow-00.js); scripts/validate-workflows.js falla si algo no coincide.
// Uso (desde la raíz del repo):
//   node scripts/generar-workflow-17.js               # escribe sistema.txt, esquema.json y el workflow
//   node scripts/generar-workflow-17.js --comprobar   # sale con 1 si alguno de los del repo no coincide
'use strict';

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..');
const ARCHIVO = path.join(RAIZ, 'workflows', '17-taxonomia-ia.json');
const VERSION = 'tax-v4';
const DIR = path.join(RAIZ, 'prompts', VERSION);
const leer = (...p) => fs.readFileSync(path.join(RAIZ, ...p), 'utf8').replace(/\r\n/g, '\n');

// Nombres y auto de la taxonomía en la migración 035 (INSERT INTO mail.gmail_managed_labels ... 'taxonomia', auto, ...).
function etiquetasDe035() {
  const sql = leer('sql', 'migrations', '035-taxonomia-gmail.sql');
  return new Map([...sql.matchAll(/\('((?:0[1-9]|10) [^']+)', 'taxonomia', (true|false),/g)].map((m) => [m[1], m[2] === 'true']));
}

// Comprueba taxonomia.json (forma, ids, y que sus nombres son exactamente los de 035) y devuelve sus partes.
function cargarTaxonomia() {
  const t = JSON.parse(leer('prompts', VERSION, 'taxonomia.json'));
  const mal = (m) => { throw new Error(`prompts/${VERSION}/taxonomia.json: ${m}`); };
  if (t.version !== VERSION) mal(`version ${t.version} (se esperaba ${VERSION})`);
  const etiquetas = {};
  const nombres = [];
  for (const c of t.categorias) {
    if (!/^(0[1-9]|10) [A-ZÁÉÍÓÚÑ ]+$/.test(c.nombre) || !c.definicion) mal(`categoría mal formada: ${c.nombre}`);
    nombres.push(c.nombre);
    for (const s of c.subcategorias) {
      if (!s.nombre.startsWith(`${c.nombre}/`)) mal(`${s.nombre} no es de ${c.nombre}`);
      if (!['ia', 'mailhub', 'usuario'].includes(s.decide)) mal(`${s.nombre}: decide ${s.decide}`);
      if ((s.decide === 'ia') !== (s.id !== undefined)) mal(`${s.nombre}: id solo y siempre en las de decide 'ia'`);
      if (s.decide === 'ia') {
        if (!/^[a-z][a-z_]{2,39}$/.test(s.id) || etiquetas[s.id]) mal(`id no válido o repetido: ${s.id}`);
        // CA1 de #958 (#965): definición, «no» con el id correcto y señales en todas las que propone la IA.
        for (const campo of ['definicion', 'no', 'senales']) if (!String(s[campo] ?? '').trim()) mal(`${s.nombre}: falta «${campo}»`);
        etiquetas[s.id] = s.nombre;
      }
      nombres.push(s.nombre);
    }
  }
  if (new Set(nombres).size !== nombres.length) mal('nombres repetidos');
  const sql = etiquetasDe035();
  const faltan = [...sql.keys()].filter((n) => !nombres.includes(n));
  const sobran = nombres.filter((n) => !sql.has(n));
  if (faltan.length || sobran.length) mal(`no coincide con la migración 035 (faltan: ${faltan.join(', ') || '-'}; sobran: ${sobran.join(', ') || '-'})`);
  const sinAuto = Object.values(etiquetas).filter((n) => !sql.get(n) || /^01 /.test(n));
  if (sinAuto.length) mal(`la IA no puede poner etiquetas sin auto en 035 ni de 01: ${sinAuto.join(', ')}`);
  const textos = [...t.desempates, ...t.categorias.flatMap((c) => c.subcategorias.map((s) => s.no ?? ''))].join(' ');
  for (const id of textos.match(/\b[a-z]+_[a-z_]+\b/g) ?? []) {
    if (!etiquetas[id]) mal(`un desempate o un «no» nombra un id que no existe: ${id}`);
  }
  return { t, etiquetas };
}

// La taxonomía tal como la lee el modelo: por categoría, una línea por etiqueta que puede proponer (id, definición, NO y
// señales) y, juntas, las que pone mailhub o el usuario.
function textoTaxonomia(t) {
  const lineas = [];
  for (const c of t.categorias) {
    lineas.push('', `${c.nombre}: ${c.definicion}`);
    const otras = { mailhub: [], usuario: [] };
    for (const s of c.subcategorias) {
      const corto = `«${s.nombre.slice(c.nombre.length + 1)}»`;
      if (s.decide !== 'ia') {
        if (s.definicion) lineas.push(`- (${s.decide}) ${corto}: ${s.definicion}.`);
        else otras[s.decide].push(corto);
        continue;
      }
      lineas.push(`- ${s.id} ${corto}: ${s.definicion}.${s.no ? ` NO: ${s.no}.` : ''}${s.senales ? ` Señales: ${s.senales}.` : ''}`);
    }
    for (const [quien, lista] of Object.entries(otras)) if (lista.length) lineas.push(`- (${quien}) ${lista.join(', ')}.`);
  }
  return lineas.join('\n');
}

// sistema.txt, esquema.json y el mapa de etiquetas de prompts/<versión>, generados desde taxonomia.json y plantilla.txt.
function promptTax() {
  const { t, etiquetas } = cargarTaxonomia();
  const plantilla = leer('prompts', VERSION, 'plantilla.txt');
  const desempates = t.desempates.map((d, i) => `${i + 1}. ${d}`).join('\n');
  const sistema = plantilla.replace('{{TAXONOMIA}}', textoTaxonomia(t)).replace('{{DESEMPATES}}', desempates);
  if (/\{\{[A-Z]+\}\}/.test(sistema)) throw new Error(`prompts/${VERSION}/plantilla.txt: queda un marcador sin rellenar`);
  const CAMPOS = ['pide_respuesta', 'evidence_quote', 'instrucciones_dirigidas_a_la_ia'];
  for (const m of plantilla.matchAll(/\b[a-z]+_[a-z_]+\b/g)) {
    if (!CAMPOS.includes(m[0]) && !etiquetas[m[0]]) throw new Error(`prompts/${VERSION}/plantilla.txt: nombra una etiqueta que no existe: ${m[0]}`);
  }
  const esquema = {
    type: 'object',
    properties: {
      contexto: {
        type: 'array',
        maxItems: 2,
        items: {
          type: 'object',
          properties: { etiqueta: { type: 'string', enum: Object.keys(etiquetas) }, evidence_quote: { type: 'string', maxLength: 120 } },
          required: ['etiqueta', 'evidence_quote'],
        },
      },
      pide_respuesta: { type: 'boolean' },
      pide_respuesta_evidence_quote: { type: 'string', maxLength: 120 },
      instrucciones_dirigidas_a_la_ia: { type: 'boolean' },
    },
    required: ['contexto', 'pide_respuesta', 'pide_respuesta_evidence_quote', 'instrucciones_dirigidas_a_la_ia'],
  };
  return { sistema, esquema, etiquetas, esquemaTexto: `${JSON.stringify(esquema, null, 2)}\n` };
}

// validacion.js con su mapa de etiquetas delante, tal como va en los nodos Code de 17 (y como lo cargan las pruebas).
function codigoValidacion(etiquetas = promptTax().etiquetas) {
  const validacion = leer('prompts', VERSION, 'validacion.js').replace(/^'use strict';\n/, '').replace(/\n+$/, '');
  return `// Etiquetas que puede proponer el modelo (id → etiqueta), de prompts/${VERSION}/taxonomia.json.\nconst ETIQUETAS = ${JSON.stringify(etiquetas)};\n${validacion}`;
}

function generar() {
  const { sistema, esquema, etiquetas } = promptTax();
  const validacion = codigoValidacion(etiquetas);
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
    '// num_ctx 8192 (#958): el prompt de sistema lleva la taxonomía entera (tax-v3: 3838 tokens; tax-v4: ver CHANGELOG). qwen3.5:4b',
    '// ocupa ~3 GB de VRAM con 8192. 16 usa el mismo: Ollama recarga el modelo (15-20 s) cada vez que cambia num_ctx.',
    "  modelo: 'qwen3.5:4b', ollama: 'http://ollama:11434', keep_alive: '2m', num_ctx: 8192, timeout_ms: 420000,",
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
        '## 17 Taxonomía de correo (IA local, #796, #958, #965)',
        `Cada 2 min clasifica con Ollama (\`qwen3.5:4b\`, sin herramientas, \`format\` = esquema de \`prompts/${VERSION}\`) como mucho 8 correos candidatos de \`mail.claim_taxonomy\` (migraciones 035, 047, 057 y 059): los que no tienen contexto determinista de 02 a 07 o 09 (ni son publicidad, redes, boletines o candidatos a papelera) y los de una persona. De los más recientes a los más antiguos.`,
        `El modelo recibe la taxonomía 01–10 completa (\`prompts/${VERSION}/taxonomia.json\`: definición, qué entra y qué no, señales y desempates) y, fuera del correo, las señales que calcula mailhub (dominio del remitente, lista de correo, categoría de Gmail, remitente automático); propone como mucho 2 etiquetas de las que puede poner la IA y si una persona pide algo, con citas. «Validar» descarta lo que no tenga cita en el asunto, el cuerpo o el remitente (sin distinguir mayúsculas, tildes ni comillas), pasa a Marketing y promociones la educación que vende, quita Marketing junto a un contexto concreto (pago, factura, pedido, reserva, suscripción, trabajo: #965) y deja Notificaciones automáticas solo sin otro contexto. En Outlook la lista de correo va como «desconocida» (no guarda cabeceras). Lo ya clasificado con tax-v2 no se repite salvo con el ajuste \`taxonomia_reclasificar\` (057); lo de tax-v3 se repite siempre (059). \`mail.finish_taxonomy\` guarda el resultado en \`mail.taxonomy_results\` y decide \`01 ACCIÓN/Pendiente de respuesta\` (remitente no masivo, menos de 30 días); 04 lo refleja en Gmail y en las categorías de Outlook. Nada sale de la máquina.`,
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

// Los archivos generados con su contenido esperado: el workflow y, de prompts/<versión>, sistema.txt y esquema.json.
function archivos() {
  const p = promptTax();
  return [[path.join(DIR, 'sistema.txt'), p.sistema], [path.join(DIR, 'esquema.json'), p.esquemaTexto], [ARCHIVO, generar()]];
}
const desactualizados = () => archivos()
  .filter(([a, texto]) => (fs.existsSync(a) ? fs.readFileSync(a, 'utf8').replace(/\r\n/g, '\n') : null) !== texto)
  .map(([a]) => path.relative(RAIZ, a).replace(/\\/g, '/'));
const desactualizado = () => desactualizados().length > 0;

module.exports = { generar, desactualizado, desactualizados, promptTax, codigoValidacion, ARCHIVO, VERSION };

if (require.main === module) {
  if (process.argv.includes('--comprobar')) {
    const mal = desactualizados();
    console.log(mal.length ? `${mal.join(', ')} no coincide: ejecuta node scripts/generar-workflow-17.js`
      : `workflows/17-taxonomia-ia.json y prompts/${VERSION}/sistema.txt y esquema.json coinciden con lo que genera este script`);
    process.exitCode = mal.length ? 1 : 0;
  } else {
    for (const [archivo, texto] of archivos()) {
      fs.writeFileSync(archivo, texto);
      console.log(`Escrito ${path.relative(RAIZ, archivo)}`);
    }
  }
}
