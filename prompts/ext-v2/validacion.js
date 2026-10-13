'use strict';
// Validación determinista de la extracción ext-v2 (#78): pasos 2 a 7 y 11 de la sección 6.2 del plan, sobre una salida
// que ya cumple el esquema. Los pasos 8 a 10 (resumen, privacidad y reglas de seguridad) van en #79.
// Sin dependencias ni require: se pega tal cual en el nodo «Validación determinista» de 11 (lo hace
// scripts/generar-workflow-11.js). Las citas se comparan con el texto de cada origen tal como lo recibe el modelo
// (limpiar() de entrada.js, sin recortar), nunca con lo que diga la salida del modelo.

const INVISIBLES_VALIDACION = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

// Paso 2: NFKC, sin caracteres invisibles, minúsculas, comillas y guiones unificados y espacios colapsados.
function normalizar(texto) {
  return String(texto == null ? '' : texto)
    .normalize('NFKC')
    .replace(INVISIBLES_VALIDACION, '')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201A\u201B\u00B4`]/g, "'")
    .replace(/[\u201C\u201D\u201E\u00AB\u00BB]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

// Paso 4: cifras de una cita normalizada (#682). Cada cifra se lee con dos sistemas: es-CO (miles «.», decimal «,»:
// 1.234.567,89) y en (miles «,», decimal «.»: 1,234,567.89); el apóstrofo y el espacio valen como separador de miles
// en los dos (1'234.567, 1 234 567,89). Reglas: tras un primer grupo de 1 a 3 cifras, los de miles tienen exactamente 3;
// el decimal es el último separador, aparece una sola vez y lo siguen 1 o 2 cifras. Por eso un solo separador seguido de
// 3 cifras es de miles en los dos sistemas («$ 98.450» = 98450, nunca 98,45; «1,500» = 1500), y con 1 o 2 es decimal
// («98.45», «1.234,5»). Una cifra bien escrita tiene una sola lectura; la que no encaja en ningún sistema (1.2345,
// 10.000.00) no da ningún valor y el monto que dependa de ella se descarta.
const SISTEMAS = [{ miles: /^[.' ]$/, decimal: ',' }, { miles: /^[,' ]$/, decimal: '.' }];

function lecturas(ficha) {
  const valores = new Set();
  for (const { miles, decimal } of SISTEMAS) {
    const d = ficha.lastIndexOf(decimal);
    const entero = d >= 0 ? ficha.slice(0, d) : ficha;
    const fraccion = d >= 0 ? ficha.slice(d + 1) : '';
    if (d >= 0 && !/^\d{1,2}$/.test(fraccion)) continue;
    if (![...entero.replace(/\d/g, '')].every((c) => miles.test(c))) continue;
    const grupos = entero.split(/\D/);
    if (grupos.length > 1 && !(/^[1-9]\d{0,2}$/.test(grupos[0]) && grupos.slice(1).every((g) => /^\d{3}$/.test(g)))) continue;
    valores.add(Number(`${grupos.join('')}${fraccion ? `.${fraccion}` : ''}`));
  }
  return [...valores];
}

function cifras(cita) {
  const fichas = [...(cita.match(/\d+(?:[.,']\d+)*/g) || []), ...(cita.match(/(?<!\d)\d{1,3}(?: \d{3})+(?:[.,]\d{1,2})?(?!\d)/g) || [])];
  return [...new Set(fichas.flatMap(lecturas))].filter(Number.isFinite);
}

// Paso 5: monedas que sustenta una cita normalizada. Un «$» solo no sustenta ninguna.
const MONEDAS_CITA = [
  ['USD', /us ?\$|\busd\b|d[oó]lar/],
  ['EUR', /€|\beur\b|\beuros?\b/],
  ['MXN', /\bmxn\b|mx ?\$|pesos? mexicanos?/],
  ['COP', /\bcop\b|col ?\$|\bpesos?\b(?! mexicanos?)/],
];
const monedasDe = (cita) => MONEDAS_CITA.filter(([, patron]) => patron.test(cita)).map(([codigo]) => codigo);

// Paso 6: día y mes (y año, si lo hay) de las fechas escritas en una cita normalizada.
const MESES = {
  enero: 1, ene: 1, january: 1, jan: 1, febrero: 2, feb: 2, february: 2, marzo: 3, mar: 3, march: 3, abril: 4, abr: 4,
  april: 4, apr: 4, mayo: 5, may: 5, junio: 6, jun: 6, june: 6, julio: 7, jul: 7, july: 7, agosto: 8, ago: 8, august: 8,
  aug: 8, septiembre: 9, setiembre: 9, september: 9, sept: 9, sep: 9, set: 9, octubre: 10, oct: 10, october: 10,
  noviembre: 11, nov: 11, november: 11, diciembre: 12, dic: 12, december: 12, dec: 12,
};
const NOMBRES_MES = Object.keys(MESES).sort((a, b) => b.length - a.length).join('|');
const MES = `(${NOMBRES_MES})(?![a-zñáéíóú])\\.?`;
const ANIO = (n) => (n == null ? null : n.length === 2 ? 2000 + Number(n) : Number(n));

function fechasDeCita(cita) {
  const lista = [];
  const valida = (d, m) => d >= 1 && d <= 31 && m >= 1 && m <= 12;
  let resto = cita.replace(/(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g, (_, y, m, d) => {
    if (valida(Number(d), Number(m))) lista.push({ d: Number(d), m: Number(m), y: Number(y), ambigua: false });
    return ' ';
  });
  // ISO básico de iCalendar (DTSTART:20261014T143000Z).
  resto = resto.replace(/(?<!\d)((?:19|20)\d{2})(\d{2})(\d{2})(?=t\d|(?!\d))(?:t\d{4,6}z?)?/g, (_, y, m, d) => {
    if (valida(Number(d), Number(m))) lista.push({ d: Number(d), m: Number(m), y: Number(y), ambigua: false });
    return ' ';
  });
  resto = resto.replace(/(?<!\d)(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{4}|\d{2}))?(?!\d)/g, (_, a, b, y) => {
    const [x, z, anio] = [Number(a), Number(b), ANIO(y)];
    // Ambigua (los dos ≤ 12 y distintos): se asume dd/mm y se guarda mm/dd como alternativa para marcarla.
    if (valida(x, z)) lista.push({ d: x, m: z, y: anio, ambigua: x <= 12 && x !== z, alternativa: x <= 12 && x !== z ? { d: z, m: x } : null });
    else if (valida(z, x)) lista.push({ d: z, m: x, y: anio, ambigua: false });
    return ' ';
  });
  const dm = new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th|o|°)?\\s*(?:de |of |-)?\\s*${MES}(?:\\s*(?:de|del|,|-)?\\s*(\\d{4}))?`, 'g');
  for (const r of resto.matchAll(dm)) if (valida(Number(r[1]), MESES[r[2]])) lista.push({ d: Number(r[1]), m: MESES[r[2]], y: ANIO(r[3]), ambigua: false });
  const md = new RegExp(`${MES}\\s*(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)(?:,?\\s*(\\d{4}))?`, 'g');
  for (const r of resto.matchAll(md)) if (valida(Number(r[2]), MESES[r[1]])) lista.push({ d: Number(r[2]), m: MESES[r[1]], y: ANIO(r[3]), ambigua: false });
  return lista;
}

const isoValida = (f) => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f) && new Date(`${f}T00:00:00Z`).toISOString().slice(0, 10) === f;
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// Comprueba una fecha ISO contra su cita: devuelve { fecha } (quizá corregida a dd/mm) y marca la ambigüedad, o { regla }.
function comprobarFecha(fecha, cita, rango) {
  if (!isoValida(fecha)) return { regla: 'fecha_invalida' };
  const [y, m, d] = fecha.split('-').map(Number);
  const anioOk = (c) => c.y == null || c.y === y;
  const candidatas = fechasDeCita(cita).filter(anioOk);
  let resultado = null;
  if (candidatas.some((c) => !c.ambigua && c.d === d && c.m === m)) resultado = { fecha };
  else if (candidatas.some((c) => c.ambigua && c.d === d && c.m === m)) resultado = { fecha, ambigua: true };
  else {
    const alt = candidatas.find((c) => c.ambigua && c.alternativa.d === d && c.alternativa.m === m);
    if (alt) resultado = { fecha: iso(y, alt.m, alt.d), ambigua: true, corregida: true };
  }
  if (!resultado) return { regla: 'fecha_sin_dia_y_mes' };
  if (resultado.fecha < rango.desde || resultado.fecha > rango.hasta) return { regla: 'fecha_fuera_de_rango' };
  return resultado;
}

function rangoDe(recibido) {
  const r = new Date(recibido);
  const base = Number.isNaN(r.getTime()) ? new Date() : r;
  const mover = (anios) => { const x = new Date(base.getTime()); x.setUTCFullYear(x.getUTCFullYear() + anios); return x.toISOString().slice(0, 10); };
  return { desde: mover(-1), hasta: mover(2) };
}

/**
 * salida: JSON del modelo que ya cumple prompts/ext-v2/esquema.json.
 * contexto: { recibido (ISO), asunto, cuerpo, adjuntos: [{ id, texto }] } con el texto de cada origen de este correo.
 * Devuelve { data, estado ('valid'|'partial'|'rejected'), confianza, errores, descartados, elementos }.
 * Descartan un elemento: adjunto_ajeno, cita_no_literal, monto_sin_cifra, fecha_invalida, fecha_sin_dia_y_mes y
 * fecha_fuera_de_rango. Solo marcan (partial): moneda_corregida, moneda_inferida, fecha_ambigua, fecha_limite_descartada,
 * duplicado y montos_incoherentes. Los errores no copian texto de la salida: solo regla, elemento y valores de enum o fecha.
 */
function validarExtraccion(salida, contexto) {
  const ctx = contexto || {};
  const origen = { asunto: normalizar(ctx.asunto), cuerpo: normalizar(ctx.cuerpo) };
  const adjuntos = new Map((ctx.adjuntos || []).map((a) => [Number(a.id), normalizar(a.texto)]));
  const todo = [origen.asunto, origen.cuerpo, ...adjuntos.values()].join('\n');
  const rango = rangoDe(ctx.recibido);
  const errores = [];
  let descartados = 0;
  let elementos = 0;
  const descartar = (regla, elemento) => { errores.push({ regla, elemento }); descartados += 1; return false; };
  const marcar = (regla, elemento, extra = {}) => errores.push({ regla, elemento, ...extra });

  // Paso 3: la cita, normalizada, es subcadena del texto de su origen, y el adjunto es de este correo y tiene texto.
  const citaLiteral = (x, elemento, minimo = 1) => {
    let fuente = x.origen_tipo === undefined ? todo : origen[x.origen_tipo];
    if (x.origen_tipo === 'adjunto') {
      if (!adjuntos.has(x.origen_adjunto_id)) return descartar('adjunto_ajeno', elemento);
      fuente = adjuntos.get(x.origen_adjunto_id);
    }
    const cita = normalizar(x.evidence_quote);
    if (cita.length < minimo || !/[\p{L}\p{N}]/u.test(cita) || fuente == null || !fuente.includes(cita)) return descartar('cita_no_literal', elemento);
    return true;
  };
  const lista = (v) => (Array.isArray(v) ? v : []);
  const unicos = (items, clave, nombre) => {
    const vistos = new Set();
    return items.filter(({ x, i }) => {
      const k = clave(x);
      if (vistos.has(k)) { marcar('duplicado', `${nombre}[${i}]`); return false; }
      vistos.add(k);
      return true;
    });
  };

  const montos = unicos(lista(salida.montos).map((x, i) => ({ x: { ...x }, i })).filter(({ x, i }) => {
    elementos += 1;
    const el = `montos[${i}]`;
    if (!citaLiteral(x, el)) return false;
    const cita = normalizar(x.evidence_quote);
    if (typeof x.valor !== 'number' || !cifras(cita).some((c) => Math.abs(c - Math.abs(x.valor)) < 0.005)) return descartar('monto_sin_cifra', el);
    const sustento = monedasDe(cita);
    if (sustento.length === 1 && sustento[0] !== x.moneda) {
      marcar('moneda_corregida', el, { de: x.moneda, a: sustento[0] });
      x.moneda = sustento[0];
    } else if (sustento.length === 0 && /\$/.test(cita)) {
      // Un «$» solo: se conserva la moneda del modelo si es de las que usan «$» (COP por defecto de la cuenta, USD, MXN).
      const a = ['COP', 'USD', 'MXN'].includes(x.moneda) ? x.moneda : 'COP';
      marcar('moneda_inferida', el, a === x.moneda ? { moneda: a } : { de: x.moneda, a });
      x.moneda = a;
    } else if (sustento.length === 0 && x.moneda !== 'desconocida') {
      marcar('moneda_inferida', el, { moneda: x.moneda });
    } else if (sustento.length > 1 && !sustento.includes(x.moneda)) {
      marcar('moneda_inferida', el, { moneda: x.moneda });
    }
    return true;
  }), (x) => `${x.valor}|${x.moneda}|${x.tipo}`, 'montos').map(({ x }) => x);

  const fechas = unicos(lista(salida.fechas).map((x, i) => ({ x: { ...x }, i })).filter(({ x, i }) => {
    elementos += 1;
    const el = `fechas[${i}]`;
    if (!citaLiteral(x, el)) return false;
    const r = comprobarFecha(x.fecha, normalizar(x.evidence_quote), rango);
    if (r.regla) return descartar(r.regla, el);
    if (r.ambigua) marcar('fecha_ambigua', el, r.corregida ? { de: x.fecha, a: r.fecha } : { fecha: x.fecha });
    x.fecha = r.fecha;
    return true;
  }), (x) => `${x.fecha}|${x.tipo}`, 'fechas').map(({ x }) => x);

  const compromisos = unicos(lista(salida.compromisos).map((x, i) => ({ x: { ...x }, i })).filter(({ x, i }) => {
    elementos += 1;
    const el = `compromisos[${i}]`;
    if (!citaLiteral(x, el, 3)) return false;
    // La fecha límite que no se sostiene se quita, pero el compromiso se conserva.
    if (x.fecha_limite != null) {
      const r = comprobarFecha(x.fecha_limite, normalizar(x.evidence_quote), rango);
      if (r.regla) {
        marcar('fecha_limite_descartada', el, { motivo: r.regla });
        x.fecha_limite = null;
      } else {
        if (r.ambigua) marcar('fecha_ambigua', el, r.corregida ? { de: x.fecha_limite, a: r.fecha } : { fecha: x.fecha_limite });
        x.fecha_limite = r.fecha;
      }
    }
    return true;
  }), (x) => normalizar(x.descripcion), 'compromisos').map(({ x }) => x);

  const entidades = salida.entidades && typeof salida.entidades === 'object' ? salida.entidades : { organizaciones: [], personas: [], referencias: [] };
  const referencias = unicos(lista(entidades.referencias).map((x, i) => ({ x: { ...x }, i })).filter(({ x, i }) => {
    elementos += 1;
    // Las referencias no dicen de qué origen salen: su cita se busca en todo el correo.
    return citaLiteral({ evidence_quote: x.evidence_quote }, `entidades.referencias[${i}]`);
  }), (x) => `${x.tipo}|${normalizar(x.valor)}`, 'entidades.referencias').map(({ x }) => x);

  // Paso 7: subtotal + impuesto ≈ total (±1 %) en la misma moneda, cuando están los tres.
  for (const moneda of new Set(montos.map((x) => x.moneda))) {
    const de = (tipo) => montos.filter((x) => x.moneda === moneda && x.tipo === tipo).map((x) => Math.abs(x.valor));
    const [subtotales, impuestos, totales] = [de('subtotal'), de('impuesto'), de('total')];
    if (!subtotales.length || !impuestos.length || !totales.length) continue;
    const sumaImpuestos = impuestos.reduce((a, v) => a + v, 0);
    const cuadra = totales.some((t) => subtotales.some((s) => [sumaImpuestos, ...impuestos].some((i) => Math.abs(s + i - t) <= 0.01 * t)));
    if (!cuadra) marcar('montos_incoherentes', 'montos', { moneda });
  }

  // Paso 11: rejected si se descarta más de la mitad; confianza × (1 − proporción descartada).
  const proporcion = elementos ? descartados / elementos : 0;
  if (proporcion > 0.5) errores.push({ regla: 'mas_de_la_mitad_descartada', descartados, elementos });
  const estado = proporcion > 0.5 ? 'rejected' : errores.length ? 'partial' : 'valid';
  const confianza = Math.round(Math.min(Math.max(Number(salida.confianza) || 0, 0), 1) * (1 - proporcion) * 100) / 100;
  const data = { ...salida, montos, fechas, compromisos, entidades: { ...entidades, referencias } };
  return { data, estado, confianza, errores, descartados, elementos };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { normalizar, cifras, monedasDe, fechasDeCita, comprobarFecha, rangoDe, validarExtraccion };
}
