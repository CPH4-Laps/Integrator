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
// Uso (desde la raíz del repo):
//   node scripts/generar-workflow-00.js               # escribe los dos workflows
//   node scripts/generar-workflow-00.js --comprobar   # sale con 1 si alguno de los del repo no coincide
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..');
const ARCHIVO = path.join(RAIZ, 'workflows', '00-mailhub-gmail-completo.json');
const ARCHIVO_CUENTA = path.join(RAIZ, 'workflows', '00-mailhub-gmail-cuenta.json');
const ID_CUENTA = 'mhGmailCuenta002';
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

function generar({ extra = false } = {}) {
  const NOMBRE = extra ? '00 Mailhub Gmail cuenta 2' : '00 Mailhub Gmail completo';
  const nodos = [];
  const conexiones = {};
  const aislados = new Set();
  const agregar = (n) => {
    if (nodos.some((x) => x.name === n.name)) throw new Error(`nodo repetido: ${n.name}`);
    nodos.push({ ...n, id: uuid(n.name) });
    return n.name;
  };
  const conectar = (desde, hacia, { salida = 0, tipo = 'main' } = {}) => {
    const ramas = ((conexiones[desde] ??= {})[tipo] ??= []);
    while (ramas.length <= salida) ramas.push([]);
    ramas[salida].push({ node: hacia, type: tipo, index: 0 });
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
          if (destino && !alias[c.node]) conectar(nombres.get(origen), destino, { salida: i, tipo });
        }));
      }
    }
    if (ajustar) ajustar((nombre) => nodos.find((n) => n.name === `${prefijo} · ${nombre}`));
    y = banda + Math.max(...ys) - y0 + 420;
    return (nombre) => `${prefijo} · ${nombre}`;
  }

  // 01: solo la fila de Gmail, con la cuenta de ejemplo.
  const w01 = leer('01-ingesta-correo.json');
  const trigger = nodoDe(w01, w01.nodes.find((n) => n.type === 'n8n-nodes-base.gmailTrigger').name);
  const cuenta = nodoDe(w01, w01.connections[trigger.name].main[0][0].node);
  const asignacion = (nombre) => cuenta.parameters.assignments.assignments.find((a) => a.name === nombre);
  if (asignacion('_provider').value !== 'gmail' || asignacion('_account_kind').value !== 'personal'
    || asignacion('_attachments_downloaded').value !== true || trigger.parameters.options.downloadAttachments !== true) {
    throw new Error('01: la fila de Gmail ya no es la esperada (gmail, personal, adjuntos descargados)');
  }
  asignacion('_account').value = CUENTA;
  const GMAIL = agregar({ ...trigger, name: 'Gmail', position: [-760, 0] });
  const CUENTA_NODO = agregar({ ...cuenta, name: 'Cuenta: Gmail', position: [-540, 0] });
  conectar(GMAIL, CUENTA_NODO);
  // Ninguna prueba ejecuta el 00 con datos fake: aquí se rechaza cualquier dominio reservado, no solo CUENTA.
  const GUARDA = code('Comprobar cuenta', [-320, 0], [
    '// Para antes de guardar nada si «Cuenta: Gmail» sigue con la dirección de ejemplo del 00, con una plantilla del 01',
    '// (gmail/outlook/empresa) o con un dominio reservado (RFC 2606 y 6761): mail.upsert_email crearía una cuenta que no',
    '// es la tuya con tu correo dentro (#755, #765).',
    'const RESERVADO = /(^|\\.)(test|example|invalid|localhost)$|(^|\\.)example\\.(com|net|org)$/;',
    "const PLANTILLA = ['tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com'];",
    'for (const { json } of $input.all()) {',
    "  const cuenta = String(json._account ?? '').trim().toLowerCase();",
    '  const dominio = /^[^@\\s]+@([^@\\s]+)$/.exec(cuenta)?.[1];',
    '  if (!dominio) {',
    "    throw new Error('«Cuenta: Gmail» no tiene una dirección válida en _account: escribe la tuya, en minúsculas. No se ha guardado nada.');",
    '  }',
    '  if (PLANTILLA.includes(cuenta) || RESERVADO.test(dominio)) {',
    '    throw new Error(`«Cuenta: Gmail» sigue con una dirección de ejemplo (@${dominio}) en _account: escribe tu dirección de Gmail, en minúsculas, en _account y en la salida de «04 · Por cuenta» (condición y nombre). No se ha guardado nada.`);',
    '  }',
    '}',
    'return $input.all();',
  ].join('\n'));
  conectar(CUENTA_NODO, GUARDA);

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
  copiar('03-reglas.json', '03', { entradas: { 'Llamado tras guardar': 'Llamado tras guardar' } });

  const DESPUES = code('Después de la ingesta', [-540, y - 200], extra
    ? '// Un solo ítem para lo que sigue a la ingesta: la cola de acciones de esta cuenta (04). Adjuntos y embeddings los\n// procesa el tramo 13 del 00 principal.\nreturn [{ json: {} }];'
    : '// Un solo ítem para lo que sigue a la ingesta: la cola de acciones (04) y el lote de adjuntos y embeddings (13).\nreturn [{ json: {} }];');

  // 04: la salida de Gmail; Construir petición (bloqueo de reenvíos m365) y la reserva (D35, modo estricto) son las de 04.
  // Encolar etiquetas recorre todas las cuentas en cada llamada: solo el 00 principal la lleva (#859).
  const n04 = copiar('04-ejecutor-acciones.json', '04', {
    quitar: ['Ejecutar ahora', 'HTTP: tu@outlook.com', 'HTTP: tu@empresa.com', ...(extra ? ['Encolar etiquetas'] : [])],
    entradas: { 'Cada minuto': 'Entrada' },
    renombrar: { 'HTTP: tu.cuenta@gmail.com': 'HTTP: Gmail', 'HTTP: tu.cuenta@gmail.com (leer)': 'HTTP: Gmail (leer)' },
    aislar: true,
    ajustar: (nodo) => {
      const reglas = nodo('Por cuenta').parameters.rules;
      const [invalida, gmail] = reglas.values;
      if (invalida.outputKey !== 'invalida' || gmail.outputKey !== 'tu.cuenta@gmail.com') throw new Error('04: «Por cuenta» ya no es el esperado');
      gmail.conditions.conditions[0].rightValue = CUENTA;
      gmail.outputKey = CUENTA;
      reglas.values = [invalida, gmail];
      const sin = nodo('Sin nodo HTTP').parameters.assignments.assignments[0];
      if (!sin.value.includes('"04 Ejecutor de acciones"')) throw new Error('04: «Sin nodo HTTP» ya no es el esperado');
      sin.value = sin.value.replace('"04 Ejecutor de acciones"', `"${NOMBRE}"`);
      // Cada workflow de Gmail reserva solo las acciones de su cuenta (#797, mail.claim_actions de 035).
      const reservar = nodo('Reservar acciones').parameters;
      if (!reservar.query.includes('mail.claim_actions(20)')) throw new Error('04: «Reservar acciones» ya no es el esperado');
      reservar.query = `-- Solo las acciones de la cuenta de «Cuenta: Gmail» (#797).\n${reservar.query.replace('mail.claim_actions(20)', 'mail.claim_actions(20, $1)')}`;
      reservar.options = { ...(reservar.options || {}),
        queryReplacement: "={{ String($('Cuenta: Gmail').params.assignments.assignments.find((a) => a.name === '_account')?.value ?? '').trim().toLowerCase() }}" };
    },
  });
  conexiones[n04('Por cuenta')].main = [
    [{ node: n04('Resultado'), type: 'main', index: 0 }],
    [{ node: n04('¿Leer de Gmail?'), type: 'main', index: 0 }],
    [{ node: n04('Sin nodo HTTP'), type: 'main', index: 0 }],
  ];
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

  // Histórico de Gmail (#759): lotes de 20 por el mismo camino que el trigger (Cuenta: Gmail, Comprobar cuenta, 02, 08,
  // 03, 04 y 13). El cursor, la conciliación con lo ya guardado y el ritmo según el freno de #670 están en la base (026).
  const H = (nombre) => `Histórico · ${nombre}`;
  const yh = y;
  nota('Tramo histórico', [X0 - 40, yh - 160], '## Histórico de Gmail (#759)\nCada 2 min, un paso de `mail.history_step` (026): listar una página, pedir hasta 20 correos o esperar (reglas no activas, lote en curso, reintento o tope de 24 h del freno).', 520, 120);
  const CADA2 = agregar({ name: H('Cada 2 minutos'), type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [-760, yh],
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
  const postgres = (nombre, posicion, query) => agregar({ name: nombre, type: 'n8n-nodes-base.postgres', typeVersion: 2.6, position: posicion,
    credentials: { postgres: { id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)' } }, onError: 'continueErrorOutput',
    parameters: { operation: 'executeQuery', query, options: { queryReplacement: '={{ JSON.stringify($json) }}' } } });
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
  y = yh + 600;

  noop(FALLOS, [-760, y]);
  conectar(H('Anotar fallo'), FALLOS);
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
  conectar(AHORA, COMPROBAR);
  conectar(CADA2, COMPROBAR);
  const periodicos = extra ? [] : [n14('Cada hora'), n14('A las 03:00'), n06('Cada día 07:00'), n16('Cada 3 minutos'), n17('Cada 2 minutos')];
  for (const t of periodicos) conectar(t, COMPROBAR);

  if (extra) {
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
      '- **IA local:** cada 3 min, el tramo 16 marca cursos y becas gratis, herramientas gratis y webinars (#774, migración 030; int-v3: una promoción disfrazada de «gratis» no cuenta, #871); cada 2 min, el tramo 17 pone el contexto de lo que las reglas no cubren (Trabajo, Educación, Personal, Trámites...) y `01 ACCIÓN/Pendiente de respuesta` (#796, prompt tax-v2 con señales del remitente, #871). Ninguno empieza si 13 tiene su lease, y 16 y 17 nunca van a la vez a Ollama (`mail.try_lease_exclusivo`, 038, #818). Informe local: `scripts\\\\informe-interesantes.ps1`.',
      '- **Programado:** cada minuto, la cola de acciones (04); cada 15 min, el lote de 13; cada hora, el aviso de reenvíos retenidos (14); a las 03:00, la retención de binarios (14); a las 07:00, el resumen diario con Ollama (06).',
      '- Las reservas son las mismas funciones de la base (`claim_*`, `try_lease`): es seguro aunque siga publicado algún workflow separado, pero se duplicaría trabajo. **Antes de publicar el 00, despublica 02, 03, 04, 08, 09, 10, 12, 13 y 14, y no publiques 01** (docs/guia-prueba-real.md).',
      '- **Más cuentas Gmail (#797):** cada cuenta extra tiene su propio workflow (`scripts\\\\agregar-cuenta-gmail.ps1`); este 04 reserva solo las acciones de la cuenta de `Cuenta: Gmail`.',
      `- Un fallo en 04, 08, 09, 10, 12, 13, 14, 06, 16 o 17 no frena al resto: va a \`${FALLOS}\` y la ejecución acaba en error en \`${COMPROBAR}\`.`,
    ].join('\n'), 1100, 440);
  }

  const workflow = {
    id: extra ? ID_CUENTA : 'mhGmailCompleto0',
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
    [AHORA, extra ? [n04('Entrada'), H('Config'), COMPROBAR] : [n04('Entrada'), n13('Config'), H('Config'), COMPROBAR]],
    [CADA2, [H('Config'), COMPROBAR]],
    [H('Obtener mensaje'), [CUENTA_NODO, H('Resumir fallo')]],
    [MINUTO, [n04('Entrada'), COMPROBAR]],
    [n04('Entrada'), extra ? [n04('Reservar acciones')] : [n04('Reservar acciones'), n04('Encolar etiquetas')]],
    [n02('Preparar adjuntos'), [n08('Llamado desde 02'), n02('Seguir con reglas')]],
    ...(extra ? [] : [
      [CADA15, [n13('Config'), COMPROBAR]],
      [n13('Preparar lote'), [...FASES.map((f) => n13(`Fase ${f}`)), n13('Reunir lote')]],
    ]),
    ...periodicos.map((t) => [t, [...Object.values(conexiones[t].main[0]).map((c) => c.node).filter((h) => h !== COMPROBAR), COMPROBAR]]),
  ]);
  if (extra && nodos.some((n) => /^(09|10|12|13|14|06|16|17) · /.test(n.name) || n.name === n04('Encolar etiquetas'))) {
    throw new Error('la plantilla por cuenta lleva tramos comunes');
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

const ARCHIVOS = [[ARCHIVO, {}], [ARCHIVO_CUENTA, { extra: true }]];
const distinto = (archivo, opciones) => {
  const actual = fs.existsSync(archivo) ? fs.readFileSync(archivo, 'utf8').replace(/\r\n/g, '\n') : null;
  return actual !== generar(opciones);
};
// Los archivos del repo que no coinciden con lo que genera este script (vacío si los dos coinciden).
const desactualizados = () => ARCHIVOS.filter(([a, o]) => distinto(a, o)).map(([a]) => path.basename(a));
const desactualizado = () => desactualizados().length > 0;

module.exports = { generar, desactualizado, desactualizados, ARCHIVO, ARCHIVO_CUENTA, ID_CUENTA };

if (require.main === module) {
  if (process.argv.includes('--comprobar')) {
    const mal = desactualizados();
    console.log(mal.length ? `${mal.join(', ')} no coincide: ejecuta node scripts/generar-workflow-00.js`
      : 'workflows/00-mailhub-gmail-completo.json y 00-mailhub-gmail-cuenta.json coinciden con lo que genera este script');
    process.exitCode = mal.length ? 1 : 0;
  } else {
    for (const [archivo, opciones] of ARCHIVOS) {
      fs.writeFileSync(archivo, generar(opciones));
      console.log(`Escrito ${path.relative(RAIZ, archivo)}`);
    }
  }
}
