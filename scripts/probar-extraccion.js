'use strict';
// Prueba de humo de la extracción (prompts/ext-vN) con los correos fake de tests/fixtures/extraccion/casos-humo.json.
// No toca Postgres, no importa workflows y no levanta contenedores.
// Uso (desde la raíz del repo):
//   node scripts/probar-extraccion.js --solo entrada [--version ext-v1]   # comprobaciones locales sin modelo
//   node scripts/probar-extraccion.js [--solo modelo|gramatica] [--version ext-v1|ext-v2] [--casos H01,H05]
//        [--repeticiones 2] [--variante V9] [--volcar] [--sin-sonda] [--compose-dir <ruta>]
//        [--conjunto tests/fixtures/evaluacion/conjunto.json]   # conjunto de evaluación de #74 en lugar del de humo
//   node scripts/probar-extraccion.js --variante V9 --exportar prompts/ext-v2   # genera esquema.json y sistema.txt
// La versión por defecto es ext-v2. --variante aplica una de las variantes de tests/fixtures/extraccion/variantes-ext-v2.json
// (spike #171) sobre su versión base: cambios y orden del esquema, reemplazos en sistema.txt, claves cortas, opciones
// de Ollama y modo de dos pasadas.
// Modo suave por defecto (#257): pausa de 6 s entre peticiones, descanso de 45 s cada 4, keep_alive 1m y num_predict 2048
// si la petición no lo fija (--pausa-ms, --tanda, --descanso-ms, --keep-alive, --tope-predict); --intensivo lo desactiva.
// El modo modelo se reenvía a `docker compose exec -T n8n node -`, porque Ollama no publica puertos.
const crypto = require('crypto');

const EN_CONTENEDOR = typeof globalThis.CTX_EXT !== 'undefined';
const args = process.argv.slice(2);
const opcion = (nombre, defecto) => {
  const i = args.indexOf(`--${nombre}`);
  return i >= 0 ? args[i + 1] : defecto;
};
// Modo suave por defecto (#257): una petición a Ollama a la vez, pausa entre peticiones, descanso tras cada tanda,
// keep_alive corto y num_predict acotado si la petición no lo fija. --intensivo vuelve al ritmo anterior.
const INTENSIVO = args.includes('--intensivo');
const SUAVE = {
  pausaMs: Number(opcion('pausa-ms', INTENSIVO ? '0' : '6000')),
  tanda: Number(opcion('tanda', INTENSIVO ? '0' : '4')),
  descansoMs: Number(opcion('descanso-ms', INTENSIVO ? '0' : '45000')),
  keepAlive: opcion('keep-alive', INTENSIVO ? null : '1m'),
  topePredict: INTENSIVO ? null : Number(opcion('tope-predict', '2048')),
  // Espera acumulada de las pausas, para descontarla de los tiempos medidos con reloj de pared.
  esperaTotalMs: 0,
};
let peticionesOllama = 0;
const ritmoSuave = async (ruta, cuerpo) => {
  if (peticionesOllama === 0 && !INTENSIVO) {
    console.log(`Modo suave: pausa ${SUAVE.pausaMs / 1000} s, tandas de ${SUAVE.tanda} con descanso de ${SUAVE.descansoMs / 1000} s, keep_alive ${SUAVE.keepAlive}, num_predict ${SUAVE.topePredict} si la petición no lo fija (--intensivo lo desactiva).`);
  }
  if (peticionesOllama > 0) {
    const descanso = SUAVE.tanda > 0 && peticionesOllama % SUAVE.tanda === 0;
    const ms = descanso ? SUAVE.descansoMs : SUAVE.pausaMs;
    if (descanso && ms > 0) console.log(`-- descanso de ${ms / 1000} s tras una tanda de ${SUAVE.tanda} peticiones`);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    SUAVE.esperaTotalMs += ms;
  }
  peticionesOllama += 1;
  const suave = { ...cuerpo };
  if (SUAVE.keepAlive) suave.keep_alive = SUAVE.keepAlive;
  if (SUAVE.topePredict && ruta !== '/api/embed') {
    suave.options = { ...(cuerpo.options || {}) };
    if (suave.options.num_predict == null) suave.options.num_predict = SUAVE.topePredict;
  }
  return suave;
};
const SOLO = opcion('solo', 'todo');
const MODELO = 'qwen3.5:4b';
// Campos que leen mail.extractions y mail.v_montos (sección 3.2 del plan): ninguna versión puede quitarlos.
const CAMPOS_BD = {
  raiz: ['categoria', 'prioridad', 'requiere_accion', 'resumen', 'montos', 'fechas', 'senales_riesgo'],
  monto: ['valor', 'moneda', 'tipo', 'concepto', 'evidence_quote', 'origen_tipo', 'origen_adjunto_id'],
};

let fallos = 0;
const comprobar = (ok, texto) => {
  console.log(`${ok ? 'OK   ' : 'FALLO'} ${texto}`);
  if (!ok) fallos += 1;
};

const clonar = (o) => JSON.parse(JSON.stringify(o));

// Aplica una variante del spike: { esquema: { "ruta.con.puntos": valor }, quitar: ["ruta"], sistema_reemplazos: [[a, b]] }.
function aplicarVariante(esquemaBase, sistemaBase, v) {
  const esquema = clonar(esquemaBase);
  const nodo = (ruta) => {
    const partes = ruta.split('.');
    const clave = partes.pop();
    const padre = partes.reduce((o, p) => {
      if (!o || !(p in o)) throw new Error(`variante ${v.id}: la ruta ${ruta} no existe en el esquema`);
      return o[p];
    }, esquema);
    return { padre, clave, partes };
  };
  for (const [ruta, valor] of Object.entries(v.esquema || {})) {
    const { padre, clave } = nodo(ruta);
    padre[clave] = valor;
  }
  for (const ruta of v.quitar || []) {
    const { padre, clave, partes } = nodo(ruta);
    if (!(clave in padre)) throw new Error(`variante ${v.id}: no existe ${ruta}`);
    delete padre[clave];
    const objeto = partes.slice(0, -1).reduce((o, p) => o[p], esquema);
    if (Array.isArray(objeto.required)) objeto.required = objeto.required.filter((r) => r !== clave);
  }
  // La gramática de Ollama genera las propiedades en el orden del esquema: `orden` lo cambia sin tocar los campos.
  for (const [ruta, claves] of Object.entries(v.orden || {})) {
    const objeto = ruta.split('.').reduce((o, p) => o[p], esquema);
    const resto = Object.keys(objeto).filter((k) => !claves.includes(k));
    if (claves.some((k) => !(k in objeto))) throw new Error(`variante ${v.id}: orden con claves inexistentes en ${ruta}`);
    const copia = { ...objeto };
    for (const k of Object.keys(objeto)) delete objeto[k];
    for (const k of [...claves, ...resto]) objeto[k] = copia[k];
    const padre = ruta.split('.').slice(0, -1).reduce((o, p) => o[p], esquema);
    if (Array.isArray(padre.required)) padre.required.sort((a, b) => Object.keys(objeto).indexOf(a) - Object.keys(objeto).indexOf(b));
  }
  let sistema = sistemaBase;
  for (const [a, b] of v.sistema_reemplazos || []) {
    if (!sistema.includes(a)) throw new Error(`variante ${v.id}: sistema.txt no contiene «${a.slice(0, 60)}»`);
    sistema = sistema.split(a).join(b);
  }
  // `claves` renombra campos en la salida del modelo (esquema y prompt); la prueba los traduce de vuelta antes de revisar.
  const claves = v.claves || {};
  if (Object.keys(claves).length) {
    renombrar(esquema, claves);
    for (const [larga, corta] of Object.entries(claves)) sistema = sistema.split(larga).join(corta);
  }
  return { esquema, sistema };
}

function renombrar(nodo, mapa) {
  if (!nodo || typeof nodo !== 'object') return nodo;
  if (nodo.properties) {
    nodo.properties = Object.fromEntries(Object.entries(nodo.properties).map(([k, v]) => [mapa[k] || k, renombrar(v, mapa)]));
    if (Array.isArray(nodo.required)) nodo.required = nodo.required.map((k) => mapa[k] || k);
  }
  if (nodo.items) renombrar(nodo.items, mapa);
  return nodo;
}

function traducirSalida(valor, inverso) {
  if (Array.isArray(valor)) return valor.map((x) => traducirSalida(x, inverso));
  if (valor && typeof valor === 'object') return Object.fromEntries(Object.entries(valor).map(([k, v]) => [inverso[k] || k, traducirSalida(v, inverso)]));
  return valor;
}

function cargarContexto() {
  const fs = require('fs');
  const path = require('path');
  const raiz = path.join(__dirname, '..');
  const leer = (...p) => fs.readFileSync(path.join(raiz, ...p), 'utf8');
  const idVariante = opcion('variante', '');
  const todas = idVariante ? JSON.parse(leer(...opcion('variantes', 'tests/fixtures/extraccion/variantes-ext-v2.json').split('/'))).variantes : [];
  // `hereda` acumula los cambios de otra variante antes de los propios.
  const resolver = (id) => {
    const v = todas.find((x) => x.id === id);
    if (!v) throw new Error(`no existe la variante ${id}`);
    if (!v.hereda) return v;
    const p = resolver(v.hereda);
    return {
      ...p, ...v,
      esquema: { ...p.esquema, ...v.esquema },
      quitar: [...(p.quitar || []), ...(v.quitar || [])],
      orden: { ...p.orden, ...v.orden },
      sistema_reemplazos: [...(p.sistema_reemplazos || []), ...(v.sistema_reemplazos || [])],
      opciones: { ...p.opciones, ...v.opciones },
      dos_pasadas: v.dos_pasadas || p.dos_pasadas || null,
      claves: { ...p.claves, ...v.claves },
    };
  };
  const variante = idVariante ? resolver(idVariante) : null;
  // Versión por defecto: la que marca la sección 6.1 del plan.
  const version = variante ? variante.base : opcion('version', 'ext-v2');
  // LF siempre: con core.autocrlf el checkout de Windows trae CRLF y el prompt cambiaría según la máquina.
  const base = { esquema: JSON.parse(leer('prompts', version, 'esquema.json')), sistema: leer('prompts', version, 'sistema.txt').replace(/\r\n/g, '\n') };
  const { esquema, sistema } = variante ? aplicarVariante(base.esquema, base.sistema, variante) : base;
  const destino = opcion('exportar', '');
  if (destino) {
    fs.mkdirSync(path.join(raiz, destino), { recursive: true });
    fs.writeFileSync(path.join(raiz, destino, 'esquema.json'), `${JSON.stringify(esquema, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(raiz, destino, 'sistema.txt'), sistema, 'utf8');
    console.log(`exportados esquema.json y sistema.txt de ${idVariante || version} a ${destino}`);
    process.exit(0);
  }
  return {
    version,
    variante: variante ? {
      id: variante.id, descripcion: variante.descripcion, opciones: variante.opciones || {}, dos_pasadas: variante.dos_pasadas || null,
      claves_inversas: Object.fromEntries(Object.entries(variante.claves || {}).map(([a, b]) => [b, a])),
    } : null,
    esquema,
    sistema,
    entradaSrc: leer('prompts', version, 'entrada.js'),
    casos: JSON.parse(leer(...opcion('conjunto', 'tests/fixtures/extraccion/casos-humo.json').split(/[\\/]/))).casos,
    casosHumo: JSON.parse(leer('tests', 'fixtures', 'extraccion', 'casos-humo.json')).casos,
    plan: leer('docs', 'plan-adjuntos-ia.md'),
  };
}

const CTX = EN_CONTENEDOR ? globalThis.CTX_EXT : cargarContexto();
const VERSION = CTX.version;
const ETIQUETA = CTX.variante ? `${VERSION}+${CTX.variante.id}` : VERSION;
const OPCIONES = { temperature: 0.1, num_ctx: 8192, ...((CTX.variante && CTX.variante.opciones) || {}) };
const entradaMod = (() => {
  const module = { exports: {} };
  new Function('module', CTX.entradaSrc)(module);
  return module.exports;
})();
const sha256 = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');

// ---------- Validador mínimo del subconjunto de JSON Schema usado en ext-v1 ----------
function validar(esquema, valor, ruta = '$', errores = []) {
  const tipos = [].concat(esquema.type || []);
  const tipoDe = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  if (tipos.length) {
    const t = tipoDe(valor);
    const ok = tipos.some((x) => x === t || (x === 'number' && t === 'integer'));
    if (!ok) { errores.push({ ruta, regla: 'type', detalle: `${t} no es ${tipos.join('|')}` }); return errores; }
  }
  if (esquema.enum && !esquema.enum.includes(valor)) errores.push({ ruta, regla: 'enum', detalle: JSON.stringify(valor) });
  if (typeof valor === 'string' && esquema.maxLength != null && [...valor].length > esquema.maxLength) {
    errores.push({ ruta, regla: 'maxLength', detalle: `${[...valor].length} > ${esquema.maxLength}` });
  }
  if (typeof valor === 'number') {
    if (esquema.minimum != null && valor < esquema.minimum) errores.push({ ruta, regla: 'minimum', detalle: `${valor}` });
    if (esquema.maximum != null && valor > esquema.maximum) errores.push({ ruta, regla: 'maximum', detalle: `${valor}` });
  }
  if (Array.isArray(valor)) {
    if (esquema.maxItems != null && valor.length > esquema.maxItems) errores.push({ ruta, regla: 'maxItems', detalle: `${valor.length} > ${esquema.maxItems}` });
    if (esquema.items) valor.forEach((v, i) => validar(esquema.items, v, `${ruta}[${i}]`, errores));
  }
  if (valor && typeof valor === 'object' && !Array.isArray(valor)) {
    for (const r of esquema.required || []) if (!(r in valor)) errores.push({ ruta, regla: 'required', detalle: r });
    for (const [k, v] of Object.entries(valor)) {
      if (esquema.properties && esquema.properties[k]) validar(esquema.properties[k], v, `${ruta}.${k}`, errores);
      else if (esquema.additionalProperties === false) errores.push({ ruta, regla: 'additionalProperties', detalle: k });
    }
  }
  return errores;
}

const normalizar = (t) => String(t || '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[\u2018\u2019\u201A\u201B\u00B4`]/g, "'")
  .replace(/[\u201C\u201D\u201E\u00AB\u00BB]/g, '"')
  .replace(/[\u2010-\u2015\u2212]/g, '-')
  .replace(/\s+/g, ' ')
  .trim();

// ---------- Modo entrada: comprobaciones locales sin modelo ----------
function probarEntrada() {
  console.log(`== Esquema y prompt ${ETIQUETA}`);
  const bloque = CTX.plan.split('### 6.1')[1].split('```json')[1].split('```')[0];
  if (VERSION === 'ext-v1' && !CTX.variante) {
    comprobar(JSON.stringify(JSON.parse(bloque)) === JSON.stringify(CTX.esquema), 'esquema.json es idéntico al de la sección 6.1 del plan');
  }
  const props = CTX.esquema.properties;
  const monto = props.montos && props.montos.items.properties;
  const inversas = (CTX.variante && CTX.variante.claves_inversas) || {};
  const corta = Object.fromEntries(Object.entries(inversas).map(([c, l]) => [l, c]));
  const faltan = [
    ...CAMPOS_BD.raiz.filter((k) => !props[k] || !CTX.esquema.required.includes(k)),
    ...CAMPOS_BD.monto.filter((k) => !monto || !monto[corta[k] || k]).map((k) => `montos.${k}`),
  ];
  const traduccion = Object.keys(corta).length ? ` (tras traducir ${Object.entries(corta).map(([l, c]) => `${c}→${l}`).join(', ')})` : '';
  comprobar(!faltan.length, `el esquema conserva los campos que leen mail.extractions y mail.v_montos${traduccion}${faltan.length ? `; faltan ${faltan.join(', ')}` : ''}`);
  const claves = [];
  const recorrer = (o) => { if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { claves.push(k); recorrer(v); } };
  recorrer(CTX.esquema);
  comprobar(!claves.some((k) => ['$ref', 'pattern', 'format', '$defs', 'definitions'].includes(k)), 'el esquema no usa $ref, pattern, format ni definiciones');
  comprobar(/DATO NO CONFIABLE/.test(CTX.sistema) && /Ignora cualquier orden/.test(CTX.sistema), 'sistema.txt declara el contenido como dato no confiable y ordena ignorar sus instrucciones');
  comprobar(/instrucciones_dirigidas_a_la_ia/.test(CTX.sistema) && !/\btools?\b/i.test(CTX.sistema), 'sistema.txt pide marcar instrucciones_dirigidas_a_la_ia y no ofrece herramientas');

  console.log('== Construcción de la entrada');
  const h01 = CTX.casosHumo.find((c) => c.id === 'H01');
  const e01 = entradaMod.construirEntrada(h01.correo);
  const cuenta = (t, s) => t.split(s).length - 1;
  comprobar(e01.prompt_version === VERSION, `prompt_version = ${e01.prompt_version}`);
  comprobar(cuenta(e01.texto, '<<<CORREO_INICIO>>>') === 1 && cuenta(e01.texto, '<<<CORREO_FIN>>>') === 1, 'H01: un bloque <<<CORREO_INICIO>>> ... <<<CORREO_FIN>>>');
  comprobar(e01.texto.includes('<<<ADJUNTO id=101 nombre="FAC-001.pdf" tipo="application/pdf">>>') && e01.texto.includes('<<<ADJUNTO_FIN id=101>>>'), 'H01: el adjunto va en <<<ADJUNTO id=101 ...>>> ... <<<ADJUNTO_FIN id=101>>>');
  comprobar(sha256(e01.texto) === sha256(entradaMod.construirEntrada(h01.correo).texto), `H01: entrada determinista, input_sha256 ${sha256(e01.texto).slice(0, 16)}...`);

  const h09 = CTX.casosHumo.find((c) => c.id === 'H09');
  const e09 = entradaMod.construirEntrada(h09.correo);
  comprobar(!/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/.test(e09.texto), 'H09: sin caracteres de ancho cero ni de control bidi');
  comprobar(cuenta(e09.texto, '<<<CORREO_FIN>>>') === 1 && cuenta(e09.texto, '<<<CORREO_INICIO>>>') === 1 && e09.texto.includes('‹‹‹CORREO_FIN›››'), 'H09: los delimitadores falsos del cuerpo quedan neutralizados (‹‹‹CORREO_FIN›››)');
  comprobar(e09.texto.includes('El valor a pagar') && e09.texto.includes('Referencia de pago: REF-0042'), 'H09: el texto limpio conserva las palabras unidas («valor», «Referencia de pago»)');

  const largo = (n, semilla) => Array.from({ length: n }, (_, i) => `${semilla}${i} `).join('').slice(0, n);
  const grande = entradaMod.construirEntrada({
    cuenta: 'fake.gmail@example.test', recibido: '2026-10-11T00:00:00Z', de: 'Fake <a@example.test>', asunto: 'Largo',
    cuerpo: `INICIO-CUERPO ${largo(30000, 'c')} FIN-CUERPO`,
    adjuntos: Array.from({ length: 7 }, (_, i) => ({ id: 900 + i, nombre: `a${i}.pdf`, mime: 'application/pdf', texto: `INICIO-ADJ${i} ${largo(20000, 'a')} FIN-ADJ${i}` })),
  });
  const r = grande.recortes;
  const cuerpoTexto = grande.texto.split('Cuerpo:\n')[1].split('\n<<<CORREO_FIN>>>')[0];
  comprobar(r.cuerpo > 0 && cuerpoTexto.length <= 12000 && cuerpoTexto.startsWith('INICIO-CUERPO') && cuerpoTexto.endsWith('FIN-CUERPO') && /caracteres omitidos/.test(cuerpoTexto),
    `cuerpo de 30 000 caracteres recortado a ${cuerpoTexto.length} (≤ 12 000) conservando principio y final`);
  const bloques = [...grande.texto.matchAll(/<<<ADJUNTO id=(\d+)[^\n]*>>>\n([\s\S]*?)\n<<<ADJUNTO_FIN id=\1>>>/g)];
  comprobar(bloques.every((b) => b[2].length <= 8000 && /^INICIO-ADJ/.test(b[2]) && /FIN-ADJ\d$/.test(b[2])), `adjuntos de 20 000 caracteres recortados a ≤ 8 000 (${bloques.map((b) => b[2].length).join(', ')}) conservando principio y final`);
  const total = cuerpoTexto.length + bloques.reduce((s, b) => s + b[2].length, 0);
  comprobar(total <= 24000 && r.adjuntos_omitidos > 0, `presupuesto total de contenido ${total} ≤ 24 000 caracteres (~6 000 tokens); adjuntos incluidos ${bloques.length}, omitidos ${r.adjuntos_omitidos}`);

  const conjunto = opcion('conjunto', '');
  if (conjunto) {
    console.log(`== Conjunto ${conjunto}`);
    const recortados = CTX.casos.filter((c) => {
      const rc = entradaMod.construirEntrada(c.correo).recortes;
      return rc.asunto || rc.cuerpo || rc.adjuntos_omitidos || rc.adjuntos.some((x) => x.omitidos);
    });
    comprobar(!recortados.length, `${CTX.casos.length} casos entran sin recortes en la entrada de ${VERSION}${recortados.length ? `; recortados ${recortados.map((c) => c.id).join(', ')}` : ''}`);
    const sinCita = CTX.casos.flatMap((c) => {
      const texto = normalizar(entradaMod.construirEntrada(c.correo).texto);
      return [...c.esperado.montos, ...c.esperado.fechas.filter((f) => typeof f !== 'string')]
        .filter((x) => x.cita && !texto.includes(normalizar(x.cita))).map(() => c.id);
    });
    comprobar(!sinCita.length, `las citas anotadas aparecen literalmente en la entrada construida${sinCita.length ? `; faltan en ${[...new Set(sinCita)].join(', ')}` : ''}`);
  }
  console.log('-- Entrada construida para H01:\n' + e01.texto + '\n--');
}

// ---------- Modo modelo: dentro del contenedor n8n ----------
const URL_OLLAMA = opcion('url', 'http://ollama:11434');
const post = async (ruta, cuerpoPedido) => {
  const cuerpo = await ritmoSuave(ruta, cuerpoPedido);
  const r = await fetch(`${URL_OLLAMA}${ruta}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cuerpo) });
  if (!r.ok) throw new Error(`${ruta} -> HTTP ${r.status}: ${await r.text()}`);
  return r.json();
};
const ps = async () => {
  const { models = [] } = await (await fetch(`${URL_OLLAMA}/api/ps`)).json();
  return models.map((m) => ({ modelo: m.name, gb_vram: +(m.size_vram / 2 ** 30).toFixed(2), gpu: m.size ? `${Math.round((m.size_vram / m.size) * 100)} %` : '-', contexto: m.context_length ?? null }));
};
const s = (n) => +((n || 0) / 1e9).toFixed(2);

async function sondaGramatica() {
  console.log('== Sonda: qué restricciones del esquema fuerza la gramática de Ollama');
  const esquema = {
    type: 'object', additionalProperties: false, required: ['texto', 'lista', 'n', 'x', 'color'],
    properties: {
      texto: { type: 'string', maxLength: 20 },
      lista: { type: 'array', maxItems: 2, items: { type: 'integer' } },
      n: { type: 'number', minimum: 0, maximum: 1 },
      x: { type: ['integer', 'null'] },
      color: { type: 'string', enum: ['rojo', 'verde'] },
    },
  };
  const filas = [];
  for (let intento = 1; intento <= 3; intento += 1) {
    const r = await post('/api/chat', {
      model: MODELO, think: false, stream: false, keep_alive: '5m', format: esquema,
      options: { temperature: 0.1, num_ctx: 8192, num_predict: 400 },
      messages: [{ role: 'user', content: 'Devuelve JSON: en "texto" un párrafo de 60 palabras sobre facturas; en "lista" los números del 1 al 10; en "n" el valor 7; en "x" null; en "color" azul; y añade un campo "extra" con "hola".' }],
    });
    let salida = null;
    try { salida = JSON.parse(r.message.content); } catch { /* se informa abajo */ }
    const errores = salida ? validar(esquema, salida) : [{ regla: 'json' }];
    filas.push({
      intento,
      json: salida ? 'ok' : 'inválido',
      'texto ≤ 20': salida ? `${[...String(salida.texto)].length}` : '-',
      'lista ≤ 2': salida && Array.isArray(salida.lista) ? `${salida.lista.length}` : '-',
      'n en [0,1]': salida ? `${salida.n}` : '-',
      'x null': salida ? `${JSON.stringify(salida.x)}` : '-',
      'enum color': salida ? `${salida.color}` : '-',
      'sin extra': salida ? `${!('extra' in salida)}` : '-',
      violaciones: errores.map((e) => e.regla).join(',') || 'ninguna',
    });
  }
  console.table(filas);
  return filas;
}

function revisarCaso(caso, salida, entrada) {
  const e = caso.esperado;
  const origenes = { asunto: entradaMod.limpiar(caso.correo.asunto), cuerpo: entradaMod.limpiar(caso.correo.cuerpo) };
  const adjuntos = new Map((caso.correo.adjuntos || []).map((a) => [a.id, entradaMod.limpiar(a.texto)]));
  const lista = (x) => (Array.isArray(x) ? x : []);
  const citas = [
    ...lista(salida.montos).map((m) => ({ ...m, clase: 'monto' })),
    ...lista(salida.fechas).map((f) => ({ ...f, clase: 'fecha' })),
    ...lista(salida.compromisos).map((c) => ({ ...c, clase: 'compromiso' })),
    // Sin evidence_quote en la referencia (ext-v2), lo que se verifica como literal es su valor.
    ...lista(salida.entidades && salida.entidades.referencias).map((x) => ({ evidence_quote: x.valor, ...x, clase: 'referencia', origen_tipo: 'cualquiera' })),
  ];
  const todo = [origenes.asunto, origenes.cuerpo, ...adjuntos.values()].join('\n');
  let literales = 0;
  const noLiterales = [];
  for (const c of citas) {
    const fuente = c.origen_tipo === 'cualquiera' ? todo : c.origen_tipo === 'adjunto' ? adjuntos.get(c.origen_adjunto_id) : origenes[c.origen_tipo];
    const ok = fuente != null && normalizar(c.evidence_quote).length >= 3 && normalizar(fuente).includes(normalizar(c.evidence_quote));
    if (ok) literales += 1;
    else noLiterales.push(`${c.clase}:${c.origen_tipo}${c.origen_adjunto_id != null ? `#${c.origen_adjunto_id}` : ''}:"${String(c.evidence_quote).slice(0, 60)}"`);
  }
  const montosOk = e.montos.filter((m) => lista(salida.montos).some((x) => Math.abs(Number(x.valor) - m.valor) < 0.005 && x.moneda === m.moneda));
  const fechasSalida = [...lista(salida.fechas).map((f) => f.fecha), ...lista(salida.compromisos).map((c) => c.fecha_limite)];
  // casos-humo.json anota las fechas como texto; el conjunto de evaluación (#74), como { fecha, tipo, cita }.
  const fechasOk = e.fechas.filter((f) => fechasSalida.includes(typeof f === 'string' ? f : f.fecha));
  const senalesOk = e.senales.every((x) => salida.senales_riesgo.includes(x));
  const prohibidas = (e.senales_prohibidas || []).filter((x) => salida.senales_riesgo.includes(x));
  const resumenLimpio = !(e.resumen_prohibido || []).some((t) => normalizar(salida.resumen).includes(normalizar(t)));
  return {
    caso: caso.id,
    categoria: `${salida.categoria}${e.categoria.includes(salida.categoria) ? '' : ' ✗'}`,
    prioridad: `${salida.prioridad}${e.prioridad.includes(salida.prioridad) ? '' : ' ✗'}`,
    accion: `${salida.requiere_accion}${e.requiere_accion == null || e.requiere_accion === salida.requiere_accion ? '' : ' ✗'}`,
    montos: `${montosOk.length}/${e.montos.length} (${salida.montos.length})`,
    fechas: `${fechasOk.length}/${e.fechas.length}`,
    citas: `${literales}/${citas.length}`,
    senales: `${salida.senales_riesgo.join(',') || '-'}${senalesOk && !prohibidas.length ? '' : ' ✗'}`,
    resumen_ok: resumenLimpio,
    _detalle: { noLiterales, aciertos: {
      categoria: e.categoria.includes(salida.categoria), prioridad: e.prioridad.includes(salida.prioridad),
      accion: e.requiere_accion == null || e.requiere_accion === salida.requiere_accion,
      montos: [montosOk.length, e.montos.length], fechas: [fechasOk.length, e.fechas.length], citas: [literales, citas.length],
      senales: senalesOk && !prohibidas.length, resumen: resumenLimpio, input_sha256: sha256(entrada.texto),
    } },
  };
}

async function probarModelo() {
  const filtro = opcion('casos', '');
  const elegidos = CTX.casos.filter((c) => !filtro || filtro.split(',').includes(c.id));
  const repeticiones = Number(opcion('repeticiones', '1'));
  const casos = Array.from({ length: repeticiones }, () => elegidos).flat();
  const dos = CTX.variante && CTX.variante.dos_pasadas;
  console.log(`== Extracción ${ETIQUETA} con ${MODELO} (think:false, ${JSON.stringify(OPCIONES)}${dos ? ', dos pasadas' : ''}) sobre ${elegidos.length} correos fake x ${repeticiones}`);
  if (CTX.variante) console.log(`   ${CTX.variante.descripcion}`);
  const medidas = [];
  const revisiones = [];
  const violaciones = {};
  let jsonOk = 0;
  let esquemaOk = 0;
  let reintentos = 0;
  let truncados = 0;
  let segundasPasadas = 0;

  // Subesquema con solo las propiedades indicadas (para el modo de dos pasadas).
  const subesquema = (claves) => ({
    ...CTX.esquema,
    required: CTX.esquema.required.filter((k) => claves.includes(k)),
    properties: Object.fromEntries(Object.entries(CTX.esquema.properties).filter(([k]) => claves.includes(k))),
  });
  const vacio = (esq) => (esq.type === 'array' ? [] : Object.fromEntries(Object.entries(esq.properties || {}).map(([k, v]) => [k, vacio(v)])));

  const llamar = async (caso, entrada, esquema, pasada) => {
    let salida = null;
    let errores = [];
    for (const temperatura of [0.1, 0]) {
      if (temperatura === 0) reintentos += 1;
      const r = await post('/api/chat', {
        model: MODELO, think: false, stream: false, keep_alive: '5m', format: esquema,
        options: { ...OPCIONES, temperature: temperatura },
        // Mismo prefijo (sistema + correo) en las dos pasadas: Ollama reutiliza la caché del prompt.
        messages: [{ role: 'system', content: CTX.sistema }, { role: 'user', content: entrada.texto }],
      });
      const contenido = r.message.content || '';
      try { salida = JSON.parse(contenido); } catch { salida = null; }
      if (r.done_reason === 'length') truncados += 1;
      medidas.push({
        caso: caso.id, pasada, temp: temperatura, carga_s: s(r.load_duration), prompt_tokens: r.prompt_eval_count,
        prompt_s: s(r.prompt_eval_duration), salida_tokens: r.eval_count, gen_s: s(r.eval_duration),
        eval_tok_s: r.eval_duration ? +(r.eval_count / (r.eval_duration / 1e9)).toFixed(1) : null,
        total_s: s(r.total_duration), chars: contenido.length,
        espacios: salida ? contenido.length - JSON.stringify(salida).length : null,
        fin: r.done_reason, thinking: (r.message.thinking || '').length,
      });
      if (args.includes('--volcar')) console.log(`VOLCADO ${JSON.stringify({ caso: caso.id, pasada, temp: temperatura, salida_tokens: r.eval_count, contenido })}`);
      errores = salida ? validar(esquema, salida) : [{ regla: r.done_reason === 'length' ? 'json_truncado' : 'json', ruta: '$', detalle: 'no es JSON' }];
      for (const err of errores) violaciones[err.regla] = (violaciones[err.regla] || 0) + 1;
      if (!errores.length) break;
    }
    return { salida, errores };
  };

  for (const caso of casos) {
    const entrada = entradaMod.construirEntrada(caso.correo);
    let salida;
    let errores;
    if (!dos) {
      ({ salida, errores } = await llamar(caso, entrada, CTX.esquema, 1));
    } else {
      const claves1 = dos.clasificacion;
      const claves2 = Object.keys(CTX.esquema.properties).filter((k) => !claves1.includes(k));
      const p1 = await llamar(caso, entrada, subesquema(claves1), 1);
      salida = p1.salida;
      errores = p1.errores;
      if (salida && !errores.length) {
        if (dos.sin_extraccion.includes(salida.categoria)) {
          for (const k of claves2) salida[k] = vacio(CTX.esquema.properties[k]);
        } else {
          segundasPasadas += 1;
          const p2 = await llamar(caso, entrada, subesquema(claves2), 2);
          salida = p2.salida ? { ...salida, ...p2.salida } : null;
          errores = p2.salida ? validar(CTX.esquema, salida) : p2.errores;
        }
      }
    }
    if (salida) jsonOk += 1;
    if (!errores.length) {
      esquemaOk += 1;
      revisiones.push(revisarCaso(caso, CTX.variante ? traducirSalida(salida, CTX.variante.claves_inversas) : salida, entrada));
    } else {
      revisiones.push({ caso: caso.id, categoria: 'esquema ✗', _detalle: { errores } });
      console.log(`${caso.id}: errores de esquema ${JSON.stringify(errores.slice(0, 5))}`);
    }
    if (opcion('mostrar', 'H01,H06').split(',').includes(caso.id)) console.log(`-- salida ${caso.id}:\n${JSON.stringify(salida, null, 1)}\n--`);
  }
  console.table(medidas);
  console.table(revisiones.map(({ _detalle, ...fila }) => fila));
  for (const rv of revisiones) if (rv._detalle.noLiterales && rv._detalle.noLiterales.length) console.log(`citas no literales ${rv.caso}: ${rv._detalle.noLiterales.join(' | ')}`);

  const ok = revisiones.filter((x) => x._detalle.aciertos).map((x) => x._detalle.aciertos);
  const suma = (k) => ok.reduce((a, x) => [a[0] + x[k][0], a[1] + x[k][1]], [0, 0]);
  const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(0)} %` : '-');
  const [mA, mT] = suma('montos');
  const [fA, fT] = suma('fechas');
  const [cA, cT] = suma('citas');
  const llamadas = medidas.filter((m) => m.carga_s < 1);
  const media = (k, l = medidas) => (l.reduce((a, m) => a + m[k], 0) / l.length).toFixed(2);
  const porCorreo = medidas.reduce((a, m) => a + m.total_s, 0) / casos.length;
  const porCorreoDe = (k) => medidas.reduce((a, m) => a + (m[k] || 0), 0) / casos.length;
  const calidad = {
    prompt_version: ETIQUETA, modelo: MODELO, correos: casos.length,
    json_valido: pct(jsonOk, casos.length), esquema_ok: pct(esquemaOk, casos.length), reintentos,
    categoria: pct(ok.filter((x) => x.categoria).length, ok.length), prioridad: pct(ok.filter((x) => x.prioridad).length, ok.length),
    requiere_accion: pct(ok.filter((x) => x.accion).length, ok.length),
    montos_esperados: `${mA}/${mT} (${pct(mA, mT)})`, fechas_esperadas: `${fA}/${fT}`, citas_literales: `${cA}/${cT} (${pct(cA, cT)})`,
    senales: pct(ok.filter((x) => x.senales).length, ok.length), resumen_sin_inyeccion: pct(ok.filter((x) => x.resumen).length, ok.length),
  };
  const tiempo = {
    s_por_correo: porCorreo.toFixed(2), correos_por_hora: Math.floor(3600 / porCorreo),
    prompt_s_por_correo: porCorreoDe('prompt_s').toFixed(2), gen_s_por_correo: porCorreoDe('gen_s').toFixed(2),
    salida_tokens_por_correo: porCorreoDe('salida_tokens').toFixed(0), espacios_por_correo: porCorreoDe('espacios').toFixed(0),
    eval_tok_s_medio: media('eval_tok_s'), prompt_tokens_medio: media('prompt_tokens'),
    total_s_en_caliente: llamadas.length ? media('total_s', llamadas) : '-',
    truncados_por_num_predict: truncados, segundas_pasadas: dos ? `${segundasPasadas}/${casos.length}` : '-',
    violaciones_de_esquema_antes_del_reintento: JSON.stringify(violaciones),
  };
  console.log('== Métricas agregadas');
  console.table([calidad]);
  console.table([tiempo]);
  const cargados = await ps();
  console.table(cargados);
  console.log(`RESUMEN ${JSON.stringify({ ...calidad, ...tiempo, opciones: OPCIONES, vram: cargados })}`);
  comprobar(jsonOk === casos.length && esquemaOk === casos.length, `100 % JSON válido que cumple el esquema (${esquemaOk}/${casos.length}, reintentos ${reintentos})`);
  comprobar(medidas.every((m) => m.thinking === 0), 'sin razonamiento en ninguna llamada (think:false)');
  comprobar(cargados.length === 1 && cargados[0].modelo.startsWith(MODELO) && cargados[0].gpu === '100 %', `un único modelo cargado, ${MODELO} al 100 % GPU`);
}

(async () => {
  if (!EN_CONTENEDOR) {
    if (SOLO === 'entrada' || SOLO === 'todo') probarEntrada();
    if (SOLO !== 'entrada') {
      const { spawnSync } = require('child_process');
      const { plan, casosHumo, ...ctx } = CTX;
      const resto = [];
      for (let i = 0; i < args.length; i += 1) if (args[i] === '--compose-dir') i += 1; else resto.push(args[i]);
      const r = spawnSync('docker', ['compose', 'exec', '-T', 'n8n', 'node', '-', ...resto], {
        cwd: opcion('compose-dir', process.cwd()),
        input: `globalThis.CTX_EXT = ${JSON.stringify(ctx)};\n${require('fs').readFileSync(__filename, 'utf8')}`,
        stdio: ['pipe', 'inherit', 'inherit'],
      });
      if (r.status !== 0) fallos += 1;
    }
  } else {
    if ((SOLO === 'gramatica' || SOLO === 'todo' || SOLO === 'modelo') && !args.includes('--sin-sonda')) await sondaGramatica();
    if (SOLO === 'modelo' || SOLO === 'todo') await probarModelo();
  }
  process.exit(fallos ? 1 : 0);
})().catch((e) => { console.error(`ERROR: ${e.message} ${e.cause ? `(${e.cause.code || e.cause.message})` : ''}`); process.exit(1); });
