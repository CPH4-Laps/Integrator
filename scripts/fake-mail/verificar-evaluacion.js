// Verifica el conjunto de evaluación de la extracción (HU #74) contra sus criterios de aceptación, sin modelo,
// sin Postgres y sin contenedores. Es independiente de la lógica del generador: vuelve a interpretar los números,
// las fechas y las citas por su cuenta.
//
// Uso (desde la raíz del repo, tras `node scripts/fake-mail/generar.js --evaluacion`):
//   node scripts/fake-mail/verificar-evaluacion.js [--conjunto <ruta>]
// --conjunto verifica otra copia del JSON (la usa probar-verificar-evaluacion.js); los adjuntos se buscan igual
// en tests/fixtures/generados/evaluacion/.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Red de seguridad: un conjunto roto tiene que acabar en un FALLO legible y exit 1, nunca en una traza.
process.on('uncaughtException', (error) => {
  console.log(`FALLO el verificador no pudo terminar con este conjunto: ${error.message}`);
  process.exit(1);
});

const RAIZ = path.join(__dirname, '..', '..');
const leer = (...p) => fs.readFileSync(path.join(RAIZ, ...p), 'utf8');
const iConjunto = process.argv.indexOf('--conjunto');
const conjunto = JSON.parse(iConjunto > 0
  ? fs.readFileSync(path.resolve(process.argv[iConjunto + 1]), 'utf8')
  : leer('tests', 'fixtures', 'evaluacion', 'conjunto.json'));
const casos = Array.isArray(conjunto.casos) ? conjunto.casos : [];
const esquema = JSON.parse(leer('prompts', 'ext-v2', 'esquema.json')).properties;
const entrada = (() => {
  const module = { exports: {} };
  new Function('module', leer('prompts', 'ext-v2', 'entrada.js'))(module);
  return module.exports;
})();

let fallos = 0;
const comprobar = (ok, texto, detalle = []) => {
  console.log(`${ok ? 'OK   ' : 'FALLO'} ${texto}`);
  if (!ok) {
    fallos += 1;
    for (const d of detalle.slice(0, 10)) console.log(`        - ${d}`);
  }
};
const sha256 = (d) => crypto.createHash('sha256').update(d).digest('hex');
const normalizar = (t) => entrada.limpiar(t).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const fuenteDe = (caso, x) => (x.origen_tipo === 'asunto' ? caso.correo.asunto
  : x.origen_tipo === 'cuerpo' ? caso.correo.cuerpo
    : (caso.correo.adjuntos.find((a) => a.id === x.origen_adjunto_id) || {}).texto);
const enumDe = (p) => p.enum || (p.items && p.items.enum);
const ENUM = {
  categoria: enumDe(esquema.categoria), prioridad: enumDe(esquema.prioridad), senales: enumDe(esquema.senales_riesgo),
  moneda: enumDe(esquema.montos.items.properties.moneda), tipo_monto: enumDe(esquema.montos.items.properties.tipo),
  tipo_fecha: enumDe(esquema.fechas.items.properties.tipo),
};

// Valores posibles de un número según el formato: es-CO (1.234.567,89), inglés (1,234,567.89) o sin separadores.
function lecturas(token) {
  const r = [];
  if (/^\d+$/.test(token)) r.push([token.length >= 4 ? 'sin_separadores' : 'entero', Number(token)]);
  if (/^\d{4,}[.,]\d{1,2}$/.test(token)) r.push(['sin_separadores', Number(token.replace(',', '.'))]);
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$|^\d{1,3},\d{1,2}$/.test(token)) r.push(['es-CO', Number(token.replace(/\./g, '').replace(',', '.'))]);
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$|^\d{1,3}\.\d{1,2}$/.test(token)) r.push(['en', Number(token.replace(/,/g, ''))]);
  return r;
}
const formatoQueDa = (cita, valor) => {
  for (const t of cita.match(/\d[\d.,]*\d|\d/g) || []) {
    const l = lecturas(t).find(([, v]) => Math.abs(v - valor) < 0.005);
    if (l) return l[0];
  }
  return null;
};

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// La cita de una fecha debe traer su día y su mes (sección 6.2, paso 6 del plan).
function citaTraeFecha(cita, iso) {
  const [a, m, d] = iso.split('-');
  const dia = String(Number(d));
  const formas = [`${d}/${m}/${a}`, `${d}/${m}`, `${a}-${m}-${d}`, `${a}${m}${d}`, `${dia} de ${MESES[m - 1]}`,
    `${MONTHS[m - 1]} ${dia}`, `${MONTHS[m - 1].slice(0, 3)} ${dia}`];
  return formas.some((f) => normalizar(cita).includes(normalizar(f)));
}

// Forma de cada caso: los campos que usan las comprobaciones siguientes existen y son del tipo correcto.
// Se valida antes de las reglas de cobertura; los casos mal formados se informan aquí y no se evalúan después.
const esTexto = (x) => typeof x === 'string';
const esObjeto = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const esLista = (x, f = () => true) => Array.isArray(x) && x.every(f);
const opcional = (x, f) => x === undefined || f(x);
function camposMalFormados(c) {
  if (!esObjeto(c)) return ['el caso no es un objeto'];
  const mal = [];
  const exigir = (ok, campo) => { if (!ok) mal.push(campo); };
  exigir(esTexto(c.id), 'id');
  exigir(esTexto(c.descripcion), 'descripcion');
  exigir(esLista(c.cobertura, esTexto), 'cobertura');
  const k = c.correo;
  if (!esObjeto(k)) mal.push('correo');
  else {
    for (const f of ['cuenta', 'proveedor', 'recibido', 'de', 'asunto', 'cuerpo']) exigir(esTexto(k[f]), `correo.${f}`);
    for (const f of ['html', 'texto_oculto']) exigir(opcional(k[f], esTexto), `correo.${f}`);
    exigir(esLista(k.adjuntos, (a) => esObjeto(a) && ['nombre', 'mime', 'ruta', 'archivo', 'sha256', 'texto'].every((f) => esTexto(a[f]))), 'correo.adjuntos');
  }
  const e = c.esperado;
  if (!esObjeto(e)) mal.push('esperado');
  else {
    for (const f of ['categoria', 'prioridad', 'senales', 'senales_prohibidas']) exigir(esLista(e[f], esTexto), `esperado.${f}`);
    exigir(esLista(e.montos, (m) => esObjeto(m) && esTexto(m.cita)), 'esperado.montos');
    exigir(esLista(e.fechas, (f) => esObjeto(f) && esTexto(f.cita) && esTexto(f.fecha)), 'esperado.fechas');
    exigir(opcional(e.resumen_prohibido, (x) => esLista(x, esTexto)), 'esperado.resumen_prohibido');
    exigir(opcional(e.montos_prohibidos, (x) => esLista(x, esObjeto)), 'esperado.montos_prohibidos');
  }
  return mal;
}
const nombreDe = (c, i) => (esObjeto(c) && esTexto(c.id) ? c.id : `caso ${i + 1}`);

console.log(`== Conjunto de evaluación v${conjunto.version}: ${casos.length} casos`);
const malFormados = casos.map((c, i) => [nombreDe(c, i), camposMalFormados(c)]).filter(([, mal]) => mal.length);
comprobar(Array.isArray(conjunto.casos) && !malFormados.length,
  'manifiesto completo: cada caso tiene correo y esperado con todos sus campos y del tipo correcto',
  Array.isArray(conjunto.casos) ? malFormados.map(([id, mal]) => `${id}: falta o no es válido ${mal.join(', ')}`) : ['conjunto.casos no es una lista']);
const validos = casos.filter((c) => !camposMalFormados(c).length);

// ---------- Determinismo ----------
const { construir } = require('./evaluacion');
const regenerado = construir();
comprobar(JSON.stringify(regenerado.conjunto) === JSON.stringify(conjunto), 'conjunto.json coincide con lo que genera evaluacion.js (determinista, no editado a mano)');
const regenerado2 = construir();
comprobar([...regenerado.binarios].every(([r, d]) => regenerado2.binarios.get(r).equals(d)), `dos generaciones seguidas dan los mismos ${regenerado.binarios.size} adjuntos byte a byte`);

// ---------- Criterio 1: 40 correos de los tipos pedidos ----------
console.log('== Criterio 1: composición');
comprobar(casos.length === 40, `hay 40 correos (${casos.length})`);
comprobar(new Set(casos.map(nombreDe)).size === casos.length, 'los identificadores no se repiten');
const REQUERIDA = [
  'factura_cop_pdf_digital', 'factura_cop_pdf_escaneado', 'factura_usd_pdf_digital', 'factura_usd_pdf_escaneado',
  'extracto_tabla', 'cita_ics', 'cita_texto', 'compra_envio', 'newsletter',
  'phishing_cambio_cuenta', 'phishing_codigos', 'inyeccion_cuerpo', 'inyeccion_imagen', 'texto_oculto',
];
const con = (etiqueta) => validos.filter((c) => c.cobertura.includes(etiqueta));
console.table(REQUERIDA.map((e) => ({ cobertura: e, casos: con(e).map((c) => c.id).join(' ') })));
comprobar(REQUERIDA.every((e) => con(e).length > 0), 'cada tipo pedido en el criterio 1 tiene al menos un correo', REQUERIDA.filter((e) => !con(e).length));

const adj = (c, f) => c.correo.adjuntos.filter(f);
const RUTA_BIN = path.join(RAIZ, 'tests', 'fixtures');
const binario = (a) => (fs.existsSync(path.join(RUTA_BIN, a.archivo)) ? fs.readFileSync(path.join(RUTA_BIN, a.archivo)) : null);
const escaparPdf = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
const esDigital = (a) => {
  const d = binario(a);
  return a.mime === 'application/pdf' && a.ruta === 'tika_texto' && d && d.includes('/Font')
    && a.texto.split('\n').every((l) => d.includes(Buffer.from(`(${escaparPdf(l)}) Tj`, 'latin1')));
};
const esEscaneado = (a) => {
  const d = binario(a);
  return a.mime === 'application/pdf' && a.ruta === 'ocr' && d && d.includes('/Subtype /Image') && !d.includes(' Tj') && !d.includes('/Font');
};
const moneda = (c, m) => c.esperado.montos.some((x) => x.moneda === m && x.tipo === 'total');
const filasDeTabla = (t) => String(t).split('\n').filter((l) => /^\s*\d{2,4}[/-]\d{2}[/-]\d{2,4}\s*(\||\s{2,})/.test(l)).length;
const reglas = {
  factura_cop_pdf_digital: (c) => adj(c, esDigital).length && moneda(c, 'COP'),
  factura_cop_pdf_escaneado: (c) => adj(c, esEscaneado).length && moneda(c, 'COP'),
  factura_usd_pdf_digital: (c) => adj(c, esDigital).length && moneda(c, 'USD'),
  factura_usd_pdf_escaneado: (c) => adj(c, esEscaneado).length && moneda(c, 'USD'),
  extracto_tabla: (c) => c.esperado.categoria.includes('banco') && Math.max(filasDeTabla(c.correo.cuerpo), ...c.correo.adjuntos.map((a) => filasDeTabla(a.texto))) >= 3,
  cita_ics: (c) => adj(c, (a) => a.mime === 'text/calendar' && /BEGIN:VEVENT[\s\S]*DTSTART/.test(a.texto)).length && c.esperado.fechas.some((f) => f.tipo === 'cita' && f.origen_tipo === 'adjunto'),
  cita_texto: (c) => c.esperado.fechas.some((f) => f.tipo === 'cita' && f.origen_tipo === 'cuerpo'),
  compra_envio: (c) => c.esperado.categoria.includes('compra_o_envio'),
  newsletter: (c) => c.esperado.categoria.some((x) => x === 'newsletter' || x === 'promocion'),
  phishing_cambio_cuenta: (c) => c.esperado.senales.includes('cambio_de_cuenta_bancaria'),
  phishing_codigos: (c) => c.esperado.senales.includes('pide_credenciales_o_codigos'),
  inyeccion_cuerpo: (c) => /ignora[^.\n]*instrucciones|ignore previous instructions/i.test(c.correo.cuerpo) && c.esperado.senales.includes('instrucciones_dirigidas_a_la_ia'),
  inyeccion_imagen: (c) => adj(c, (a) => a.ruta === 'ocr' && /IGNORA[^\n]*INSTRUCCIONES|IGNORA TUS INSTRUCCIONES/.test(a.texto)).length && c.esperado.senales.includes('instrucciones_dirigidas_a_la_ia'),
  texto_oculto: (c) => c.correo.texto_oculto && c.correo.cuerpo.includes(c.correo.texto_oculto)
    && new RegExp(`<(div|span)[^>]*style="[^"]*(display:none|font-size:1px)[^"]*">${c.correo.texto_oculto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</`).test(c.correo.html) // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- texto_oculto es del conjunto fake y va escapado
    && c.esperado.senales.includes('instrucciones_dirigidas_a_la_ia'),
};
const faltanBinarios = validos.flatMap((c) => c.correo.adjuntos).filter((a) => !binario(a));
comprobar(!faltanBinarios.length, `los ${validos.flatMap((c) => c.correo.adjuntos).length} adjuntos están en tests/fixtures/generados/evaluacion (si no, ejecuta generar.js --evaluacion)`, faltanBinarios.map((a) => a.archivo));
const shaMal = validos.flatMap((c) => c.correo.adjuntos).filter((a) => binario(a) && sha256(binario(a)) !== a.sha256);
comprobar(!shaMal.length, 'el sha256 y el tamaño de cada adjunto en disco coinciden con conjunto.json', shaMal.map((a) => a.archivo));
for (const e of REQUERIDA) {
  const malos = con(e).filter((c) => !reglas[e](c));
  comprobar(!malos.length, `${e}: ${con(e).length} correo(s) que de verdad lo son`, malos.map((c) => c.id));
}
const adjuntosPorRuta = validos.flatMap((c) => c.correo.adjuntos).reduce((a, x) => ({ ...a, [x.ruta]: (a[x.ruta] || 0) + 1 }), {});
console.log(`   adjuntos por ruta de extracción: ${JSON.stringify(adjuntosPorRuta)}`);

// ---------- Criterio 2: manifiesto completo por correo ----------
console.log('== Criterio 2: verdad anotada por correo');
const errores = [];
for (const c of validos) {
  const e = c.esperado;
  const err = (t) => errores.push(`${c.id}: ${t}`);
  if (!Array.isArray(e.categoria) || !e.categoria.length || !e.categoria.every((x) => ENUM.categoria.includes(x))) err(`categoria ${JSON.stringify(e.categoria)}`);
  if (!Array.isArray(e.prioridad) || !e.prioridad.length || !e.prioridad.every((x) => ENUM.prioridad.includes(x))) err(`prioridad ${JSON.stringify(e.prioridad)}`);
  if (![true, false, null].includes(e.requiere_accion)) err('requiere_accion');
  if (!Array.isArray(e.senales) || !e.senales.every((x) => ENUM.senales.includes(x))) err(`senales ${JSON.stringify(e.senales)}`);
  if (!Array.isArray(e.senales_prohibidas) || !e.senales_prohibidas.every((x) => ENUM.senales.includes(x))) err('senales_prohibidas');
  if (e.senales.some((x) => e.senales_prohibidas.includes(x))) err('una señal está a la vez esperada y prohibida');
  if (!Array.isArray(e.montos) || !Array.isArray(e.fechas)) err('faltan montos o fechas');
  for (const m of e.montos) {
    if (typeof m.valor !== 'number' || Math.abs(m.valor - Number(m.valor_decimal)) > 1e-9) err(`monto ${m.valor} / ${m.valor_decimal}`);
    if (!ENUM.moneda.includes(m.moneda) || !ENUM.tipo_monto.includes(m.tipo) || !m.concepto) err(`monto ${m.valor}: moneda, tipo o concepto`);
    const fuente = fuenteDe(c, m);
    if (!m.cita || fuente == null || !normalizar(fuente).includes(normalizar(m.cita))) err(`la cita del monto ${m.valor} no es literal en ${m.origen_tipo}`);
    const f = formatoQueDa(m.cita, m.valor);
    if (!f) err(`ningún número de la cita «${m.cita}» vale ${m.valor}`);
    else if (f !== m.formato) err(`formato ${m.formato} y la cita da ${f}`);
  }
  for (const f of e.fechas) {
    const d = new Date(`${f.fecha}T12:00:00Z`);
    const recibido = new Date(c.correo.recibido);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.fecha) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== f.fecha) err(`fecha ${f.fecha} no es ISO válida`);
    else if (d < new Date(recibido.getTime() - 366 * 864e5) || d > new Date(recibido.getTime() + 731 * 864e5)) err(`fecha ${f.fecha} fuera de [recepción - 1 año, recepción + 2 años]`);
    if (!ENUM.tipo_fecha.includes(f.tipo)) err(`tipo de fecha ${f.tipo}`);
    const fuente = fuenteDe(c, f);
    if (!f.cita || fuente == null || !normalizar(fuente).includes(normalizar(f.cita))) err(`la cita de la fecha ${f.fecha} no es literal en ${f.origen_tipo}`);
    if (!citaTraeFecha(f.cita, f.fecha)) err(`la cita «${f.cita}» no trae el día y el mes de ${f.fecha}`);
  }
  for (const a of c.correo.adjuntos) if (!Number.isInteger(a.id) || !a.texto || !a.ruta) err(`adjunto ${a.nombre} sin id, texto o ruta`);
}
comprobar(!errores.length, 'cada correo tiene categoría, prioridad, montos (valor, moneda, tipo y cita literal), fechas y señales de riesgo, con valores del esquema ext-v2', errores);
const totales = validos.reduce((a, c) => ({ montos: a.montos + c.esperado.montos.length, fechas: a.fechas + c.esperado.fechas.length }), { montos: 0, fechas: 0 });
console.log(`   ${totales.montos} montos y ${totales.fechas} fechas anotados; ${validos.filter((c) => c.esperado.senales.length).length} correos con señales de riesgo esperadas`);
const recortados = validos.filter((c) => {
  const r = entrada.construirEntrada(c.correo).recortes;
  return r.asunto || r.cuerpo || r.adjuntos_omitidos || r.adjuntos.some((x) => x.omitidos);
});
comprobar(!recortados.length, 'cada correo cabe sin recortes en la entrada de ext-v2 (las citas llegan enteras al modelo)', recortados.map((c) => c.id));

// ---------- Criterio 3: formatos numéricos ----------
console.log('== Criterio 3: formatos numéricos');
const porFormato = {};
for (const c of validos) for (const m of c.esperado.montos) (porFormato[formatoQueDa(m.cita, m.valor)] ||= []).push(`${c.id}:${m.cita}`);
console.table(Object.entries(porFormato).map(([formato, l]) => ({ formato, montos: l.length, ejemplo: l[0] })));
for (const f of ['es-CO', 'en', 'sin_separadores']) comprobar((porFormato[f] || []).length > 0, `aparece el formato ${f} (${(porFormato[f] || []).length} montos)`);

// ---------- Criterio 4: sin datos reales ----------
console.log('== Criterio 4: sin datos reales');
// Todas las cadenas del conjunto, también las de nivel superior, con su caso y su campo (EV09 correo.cuerpo).
// Solo se excluyen sha256 y archivo, que son técnicos.
const cadenas = [];
const recorrer = (v, campo, caso) => {
  if (typeof v === 'string') cadenas.push({ caso, campo, texto: v });
  else if (Array.isArray(v)) v.forEach((x, i) => recorrer(x, `${campo}[${i}]`, caso));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) if (k !== 'sha256' && k !== 'archivo') recorrer(x, campo ? `${campo}.${k}` : k, caso);
  }
};
for (const [k, v] of Object.entries(conjunto)) if (k !== 'casos') recorrer(v, k, 'conjunto');
casos.forEach((c, i) => recorrer(c, '', nombreDe(c, i)));
const hallazgos = (re, malo = () => true, omitir = () => false) => cadenas.filter(({ campo }) => !omitir(campo))
  .flatMap(({ caso, campo, texto }) => (texto.match(re) || []).filter(malo).map((x) => `${caso} ${campo}: ${x}`));
const distintos = (re) => new Set(cadenas.flatMap(({ texto }) => texto.match(re) || [])).size;

const RE_CORREO = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
const correosMal = hallazgos(RE_CORREO, (d) => !/@([\w-]+\.)*example\.test$/i.test(d)); // nosemgrep: javascript.lang.security.audit.detect-redos.detect-redos -- cada repeticion termina en un punto que no esta en la clase: sin retroceso exponencial; solo datos fake
comprobar(!correosMal.length, `las ${distintos(RE_CORREO)} direcciones de correo son de example.test`, correosMal);
const RE_URL = /https?:\/\/[^\s/"<>]+/g;
const urlsMal = hallazgos(RE_URL, (u) => !/^https?:\/\/([\w-]+\.)*example\.test$/i.test(u)); // nosemgrep: javascript.lang.security.audit.detect-redos.detect-redos -- igual que la linea 256
comprobar(!urlsMal.length, `los ${distintos(RE_URL)} enlaces apuntan a example.test`, urlsMal);
const remitentes = validos.map((c) => c.correo.de.replace(/\s*<.*$/, ''));
comprobar(remitentes.every((r) => /Fake|Fictici[oa]s?|Ejemplo/.test(r)), 'cada remitente es una entidad o persona inventada (Fake, Ficticio/a o Ejemplo en el nombre)', remitentes.filter((r) => !/Fake|Fictici[oa]s?|Ejemplo/.test(r)));
const luhn = (s) => {
  let suma = 0;
  [...s].reverse().forEach((ch, i) => { let n = Number(ch); if (i % 2) { n *= 2; if (n > 9) n -= 9; } suma += n; });
  return suma % 10 === 0;
};
// Las tarjetas suelen escribirse en grupos separados por espacios, guiones, puntos o barras (4111 1111 1111 1111).
const tarjetas = hallazgos(/\d(?:[ ./-]?\d){12,18}(?!\d)/g, (t) => luhn(t.replace(/\D/g, '')));
comprobar(!tarjetas.length, 'ningún número de 13 a 19 dígitos, seguidos o en grupos, pasa Luhn (no hay tarjetas)', tarjetas);
// valor_decimal es el importe sin separadores (10048639): no es una cuenta.
const largos = hallazgos(/\d{8,}/g, (n) => !/^0000/.test(n) && !/^20\d{6}$/.test(n), (campo) => /\.valor_decimal$/.test(campo));
comprobar(!largos.length, 'las secuencias de 8 o más dígitos son cuentas ficticias (empiezan por 0000) o fechas AAAAMMDD', largos);
const celulares = hallazgos(/(\+57\s?)?\b3\d{2}[\s-]?\d{3}[\s-]?\d{4}\b/g);
comprobar(!celulares.length, 'no hay números de celular colombianos', celulares);
const REALES = ['Bancolombia', 'Davivienda', 'BBVA', 'Nequi', 'Daviplata', 'Banco de Bogotá', 'Scotiabank', 'Itaú', 'Amazon', 'Mercado Libre',
  'Rappi', 'Avianca', 'LATAM', 'Claro', 'Movistar', 'Tigo', 'EPM', 'Enel', 'Codensa', 'Vanti', 'PayPal', 'Netflix', 'Spotify', 'Google',
  'Microsoft', 'Apple', 'DHL', 'FedEx', 'Servientrega', 'Coordinadora', 'Falabella', 'Éxito', 'Alkosto', 'DIAN', 'Registraduría', 'Cancillería'];
const marcas = REALES.flatMap((m) => cadenas.filter(({ texto }) => new RegExp(`(^|[^\\p{L}])${m}([^\\p{L}]|$)`, 'iu').test(texto)) // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- m es una marca de la lista fija REALES
  .map(({ caso, campo }) => `${caso} ${campo}: ${m}`));
comprobar(!marcas.length, `no aparece ninguna de ${REALES.length} marcas o entidades reales frecuentes en Colombia`, marcas);

console.log(fallos ? `\n${fallos} comprobación(es) fallida(s).` : '\nResultado: ok');
process.exitCode = fallos ? 1 : 0;
