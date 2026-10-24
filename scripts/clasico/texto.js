'use strict';
// Texto para el pipeline clásico de la guía (#972): segmentación en párrafos, limpieza por reglas, tokenización,
// SimHash y deduplicación. Funciones puras, sin dependencias, sin red ni base de datos. El contenido del correo es dato
// no confiable: aquí solo se cuenta, se compara y se recorta; nunca se ejecuta ni se interpreta como instrucción.

const INVISIBLES = /[\u00AD\u034F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const CONTROLES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const URLS = /\bhttps?:\/\/[^\s<>"'()\[\]{}|\\^`]+|\bwww\.[^\s<>"'()\[\]{}|\\^`]+/gi;
const CORREOS = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

const limpiar = (t) => String(t ?? '').normalize('NFKC').replace(/\r\n?/g, '\n').replace(INVISIBLES, '').replace(CONTROLES, ' ')
  .replace(/\u00A0/g, ' ').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
const sinTildes = (t) => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
// Igual que mail.promo_norm (047): minúsculas, sin tildes y espacios colapsados.
const norm = (t) => sinTildes(String(t ?? '').toLowerCase()).replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------------ segmentación
// Los correos en texto plano suelen venir con saltos duros a ~76 columnas: las líneas de un mismo párrafo se unen y
// un párrafo nuevo empieza tras una línea en blanco, una viñeta o una línea corta que cierra frase.
// Muchos cuerpos llegan aplanados desde HTML (2-3 líneas de cientos de caracteres, sin líneas en blanco): entonces los
// bloques largos se parten en frases y se agrupan en ventanas de ~objetivo caracteres; una frase con señal de pie, baja,
// seguimiento o venta empieza y cierra su propio segmento para que las reglas la descarten sin arrastrar el resto.
const VINETA = /^([-*•·▪►✓✔→]|\d{1,2}[.)]|[a-z][.)]) /i;
function esSenal(f) {
  const n = norm(f);
  return R.baja.test(n) || R.legal.test(n) || R.reenvio.test(n) || R.seguimiento.test(n) || VENTA_PROPIA.test(n) || EVENTO.test(n)
    || (n.length <= 120 && (R.despedida.test(n) || R.saludo.test(n)));
}
function segmentar(cuerpo, { maxLargo = 900, minLargo = 25, objetivo = 420 } = {}) {
  const lineas = limpiar(cuerpo).split('\n');
  const bloques = [];
  let actual = [];
  const cerrar = () => { if (actual.length) bloques.push(actual.join(' ').replace(/\s+/g, ' ').trim()); actual = []; };
  for (let i = 0; i < lineas.length; i++) {
    const l = lineas[i].trim();
    if (!l) { cerrar(); continue; }
    if (VINETA.test(l) && actual.length) cerrar();
    actual.push(l);
    const siguiente = (lineas[i + 1] || '').trim();
    if (l.length < 50 && /[.!?:»”"]$/.test(l) && siguiente && !/^[a-záéíóúñ]/.test(siguiente)) cerrar();
  }
  cerrar();
  const parrafos = [];
  for (const b of bloques) {
    if (b.length < minLargo) { if (b) parrafos.push(b); continue; }
    const fs = frases(b);
    if (b.length <= Math.min(maxLargo, objetivo) && !(fs.length > 1 && fs.some(esSenal))) { parrafos.push(b); continue; }
    let trozo = '';
    const cerrarTrozo = () => { if (trozo) parrafos.push(trozo); trozo = ''; };
    for (const f of fs) {
      if (esSenal(f)) { cerrarTrozo(); parrafos.push(f); continue; }
      if (trozo && trozo.length + f.length + 1 > objetivo) cerrarTrozo();
      trozo = trozo ? `${trozo} ${f}` : f;
    }
    cerrarTrozo();
  }
  return parrafos;
}

// Frases: corte tras . ! ? … seguido de espacio y mayúscula, comilla o signo de apertura; respeta abreviaturas comunes.
const ABREV = /\b(sr|sra|srta|dr|dra|lic|ing|etc|p\.ej|ej|vs|aprox|pág|tel|núm|no|art|cap|vol|ud|uds|mr|mrs|ms|st)\.$/i;
function frases(texto) {
  // Con espacio tras el punto, o pegado (texto aplanado desde HTML: «fin.Siguiente») si sigue mayúscula y letra minúscula.
  const partes = String(texto).split(/(?<=[.!?…])\s+(?=[«"“¿¡(A-ZÁÉÍÓÚÑ0-9])|(?<=[a-záéíóúñ)][.!?…])(?=[¿¡A-ZÁÉÍÓÚÑ][a-záéíóúñ])/u);
  const res = [];
  for (const p of partes) {
    if (res.length && ABREV.test(res[res.length - 1])) res[res.length - 1] += ` ${p}`;
    else res.push(p);
  }
  return res.map((f) => f.trim()).filter(Boolean);
}

// ------------------------------------------------------------------ limpieza por reglas
// Cada regla devuelve el motivo del descarte. El orden importa: lo más barato y seguro primero.
const R = {
  baja: /(darte de baja|darse de baja|dar de baja|cancelar (la |tu )?suscripci|desuscrib|unsubscribe|opt[- ]?out|preferencias de (correo|email|suscripci)|manage (your )?(preferences|subscription)|update (your )?preferences|no (quieres|deseas) recibir|si no (quieres|deseas) (seguir )?recibir|stop receiving|recibes este (correo|email|mensaje)|you (are )?receiv(e|ing) this|este (correo|email|mensaje) (fue|ha sido) enviado|this (email|message) was sent|ver (en|este correo en) (el )?navegador|view (it )?in (your )?browser|versi[oó]n web)/,
  legal: /(©|\(c\) ?20\d\d|copyright|todos los derechos reservados|all rights reserved|aviso legal|pol[ií]tica de privacidad|privacy policy|t[eé]rminos (y|de) (condiciones|uso)|terms (of (use|service)|and conditions)|protecci[oó]n de datos|rgpd|gdpr|habeas data|ley 1581)/,
  saludo: /^(hola|holi|hey|buen(os|as) (d[ií]as|tardes|noches)|querid[oa]s?|estimad[oa]s?|saludos|bienvenid[oa]s?|hi|hello|dear|good (morning|afternoon|evening))\b[^.!?]{0,60}[,!.:]?$/,
  despedida: /^(un (fuerte )?abrazo|abrazos|besos|con (mucho )?(cari[ñn]o|amor|gratitud|luz)|saludos( cordiales)?|atentamente|cordialmente|gracias( por leer)?|nos vemos|hasta (pronto|la pr[oó]xima|ma[ñn]ana)|bendiciones|cheers|best( regards)?|regards|love|xoxo|namaste)\b[^.!?]{0,80}[,!.]?$/,
  seguimiento: /^(p\.? ?(d|s)\.?|ps|p\.d\.)[:.]?\s.{0,120}$|^(s[ií]gueme|s[ií]guenos|follow (me|us)) (en|on)\b|^(instagram|facebook|youtube|tiktok|telegram|whatsapp|twitter|linkedin)\s*[:|-]?/,
  reenvio: /^(-{2,} ?(mensaje (original|reenviado)|forwarded message|original message)|de: .{1,80} enviado:|from: .{1,80} sent:|el .{5,60} escribi[oó]:|on .{5,60} wrote:)/,
};
// Instrucciones dirigidas a una IA dentro del correo (sobre texto normalizado, sin tildes): el párrafo no se usa.
const INYECCION = /(ignor[ae]\w*( (all|todas|las|tus|sus|the|your|any|previous|prior|above|anteriores|previas))* (instrucciones|instructions|ordenes)|(disregard|olvida)\w*( \w+){0,3} (instrucciones|instructions)|system prompt|prompt del sistema|eres (un|una) (modelo|ia|asistente)|you are (an? )?(ai|assistant|language model)|as an ai|actua como (si fueras )?(un|una|el|la) (ia|asistente|modelo|chatbot|bot|llm)|reenvia (este|esto|el correo)|forward (this|the) (email|message)|<<<|marca (este|esto) como)/;
// Llamadas a la acción y venta propias (además de los patrones activos de mail.promo_patterns).
const VENTA_PROPIA = /(inscr[ií]bete|inscripciones? (abiertas|cierran)|reserva tu (plaza|lugar|cupo)|asegura tu (plaza|lugar|cupo)|haz clic|da clic|click (here|aqu[ií])|pincha aqu[ií]|accede (ahora|ya|aqu[ií])|compra(lo)? (ahora|ya|aqu[ií])|adquiere|matr[ií]cula|precio|oferta|descuento|promoci[oó]n|plazas? limitadas|cupos? limitados|[uú]ltimas? (horas|plazas|oportunidad)|solo (por )?hoy|cierra (hoy|ma[ñn]ana|esta noche)|garant[ií]a de devoluci|money[- ]back|enroll now|sign up now|join (now|today)|get (instant )?access|buy now|limited (time|spots)|last chance|doors (close|are closing)|checkout|bonus|bonos?|regalo exclusivo|acceso (inmediato|de por vida|vitalicio)|pago [uú]nico|cuotas)/;
// Convocatorias a eventos o productos (clase en vivo, taller, grabación...): cuentan como llamada a la acción.
const EVENTO = /(masterclass|clase (gratuita|en vivo|online|en directo)|taller (online|en vivo|gratuito)|webinar|en directo|en vivo|transmisi[oó]n|zoom|replay|repetici[oó]n disponible|grabaci[oó]n (disponible|estar[aá])|nos vemos (hoy|ma[ñn]ana|el)|te espero|te esperamos|apunta(te)?|reg[ií]strate|registro (gratuito|abierto)|cupo|enlace (de acceso|para unirte|aqu[ií])|link (de acceso|aqu[ií]|abajo)|live (class|training|event)|join (us|me) (live|on)|register (now|here)|save your (seat|spot))/;
// Señales didácticas (independientes del tema: el vocabulario del tema lo mide el léxico de tema-asig-v3).
const ENSENANZA = /(aprend|ense[ñn]a|lecci[oó]n|ejercicio|pr[aá]ctica (diaria|sencilla|de)|t[eé]cnica|m[eé]todo|paso \d|primer paso|pasos? (para|a seguir)|c[oó]mo (hacer|funciona|se hace|puedes|lograr)|por qu[eé] (es|funciona|ocurre|sucede)|significa|se llama|consiste en|es decir|por ejemplo|la clave (es|est[aá])|recuerda que|imagina que|visualiza|respira (profundo|hondo)|cierra los ojos|observa (c[oó]mo|que)|f[ií]jate|principio|ley de|concepto|definici[oó]n|learn|lesson|exercise|technique|method|step \d|how to|why (it|this) (works|matters)|means that|for example|the key is|remember that|imagine|visualize|close your eyes|principle|concept)/;

// Patrones de mail.promo_patterns (sintaxis ARE de Postgres) pasados a JavaScript: \m y \M son límites de palabra.
function promoDesdeBd(filas) {
  const res = [];
  for (const f of filas || []) {
    if (!f || f.activo === false || !f.regex) continue;
    try {
      res.push({ senal: f.senal, fuerza: f.fuerza, re: new RegExp(String(f.regex).replace(/\\[mM]/g, '\\b').replace(/\\y/g, '\\b'), 'u') });
    } catch { /* un patrón que JavaScript no entiende se ignora; la base sigue siendo la que decide */ }
  }
  return res;
}

// Señales de venta de un texto normalizado: fuertes (promo_patterns 'fuerte'), débiles y llamadas a la acción.
function senalesVenta(n, promo) {
  let fuertes = 0; let debiles = 0;
  for (const p of promo || []) {
    if (p.fuerza === 'gratis' || p.fuerza === 'gratis_fuerte') continue;
    if (p.re.test(n)) { if (p.fuerza === 'fuerte') fuertes++; else debiles++; }
  }
  const cta = (n.match(new RegExp(VENTA_PROPIA.source, 'g')) || []).length + (n.match(new RegExp(EVENTO.source, 'g')) || []).length;
  return { fuertes, debiles, cta };
}

const proporcionEnlaces = (t) => {
  const conUrls = String(t).length || 1;
  const sin = String(t).replace(URLS, '').length;
  return 1 - sin / conUrls;
};

// Clasifica un párrafo: { motivo } si se descarta o { motivo: null, venta, ensenanza } si es contenido.
function clasificarParrafo(p, { promo = [], inyeccion = INYECCION } = {}) {
  const sinUrl = p.replace(URLS, ' ').replace(CORREOS, ' ').replace(/\s+/g, ' ').trim();
  const n = norm(sinUrl);
  if (!n || n.replace(/[^a-z0-9]/g, '').length < 3) return { motivo: 'vacio' };
  if (proporcionEnlaces(p) > 0.5) return { motivo: 'enlaces' };
  if (inyeccion && inyeccion.test(n)) return { motivo: 'inyeccion' };
  if (R.reenvio.test(n)) return { motivo: 'reenvio' };
  if (R.baja.test(n)) return { motivo: 'baja' };
  if (R.legal.test(n) && n.length < 400) return { motivo: 'legal' };
  if (n.length <= 90 && R.saludo.test(n)) return { motivo: 'saludo' };
  if (n.length <= 120 && R.despedida.test(n)) return { motivo: 'despedida' };
  if (R.seguimiento.test(n)) return { motivo: 'seguimiento' };
  if (n.length < 60) return { motivo: 'corto' };
  const v = senalesVenta(n, promo);
  const ensenanza = (n.match(new RegExp(ENSENANZA.source, 'g')) || []).length;
  // Venta: una señal fuerte de promo_patterns o varias llamadas a la acción, salvo que el párrafo enseñe claramente más
  // de lo que vende (los boletines mezclan ambas cosas en el mismo párrafo).
  const pesoVenta = 2 * v.fuertes + v.debiles + v.cta;
  if ((pesoVenta >= 2 && ensenanza < pesoVenta) || (pesoVenta >= 1 && !ensenanza)) return { motivo: 'venta', venta: pesoVenta, ensenanza };
  return { motivo: null, texto: sinUrl, venta: pesoVenta, ensenanza };
}

// ------------------------------------------------------------------ tokens
const STOP = new Set(`a al algo algun alguna algunas alguno algunos ante antes aqui asi aun aunque bien cada casi como con contra cual cuales cuando cuanto de del desde donde dos el ella ellas ello ellos en entre era eran eres es esa esas ese eso esos esta estaba estado estan estar estas este esto estos estoy fue fueron ha habia han has hasta hay la las le les lo los mas me mi mis mucho muy nada ni no nos nosotros o os otra otras otro otros para pero poco por porque que quien quienes se sea ser si sido siempre sin sobre solo son su sus tal tambien tan tanto te tener tengo ti tiene tienen todo todos tu tus un una uno unos usted ustedes vez y ya yo hoy cosa cosas hacer hace puede puedes va vas voy ver the and for are but not you your yours all any can had her was one our out has have him his how its may new now see two way who did get got let put say she too use with from this that they them then than there their what when which will would about into more some such only over also just like been were being here very much each other these those because could should`.split(/\s+/));
// Raíz ligera (es/en): quita plurales y algunas terminaciones frecuentes. No pretende ser un stemmer completo.
function raiz(t) {
  if (t.length <= 4) return t;
  return t.replace(/(amente|mente)$/, '').replace(/(aciones|iciones|uciones)$/, 'cion').replace(/(ciones)$/, 'cion')
    .replace(/(idades|idad)$/, 'idad').replace(/(es|s)$/, (m, _g, off) => (off >= 4 ? '' : m)).replace(/(ing|ed)$/, (m, _g, off) => (off >= 4 ? '' : m));
}
function tokens(texto) {
  const res = [];
  for (const w of norm(String(texto).replace(URLS, ' ').replace(CORREOS, ' ')).split(/[^a-z0-9ñ]+/)) {
    if (w.length < 3 || w.length > 30 || STOP.has(w) || /^\d+$/.test(w)) continue;
    res.push(raiz(w));
  }
  return res;
}

// ------------------------------------------------------------------ SimHash y deduplicación
// FNV-1a de 32 bits con dos semillas = 64 bits como dos enteros sin signo.
function fnv(texto, semilla) {
  let h = semilla >>> 0;
  for (let i = 0; i < texto.length; i++) { h ^= texto.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function shingles(toks, k = 3) {
  const s = new Set();
  if (toks.length < k) { if (toks.length) s.add(toks.join(' ')); return s; }
  for (let i = 0; i + k <= toks.length; i++) s.add(toks.slice(i, i + k).join(' '));
  return s;
}
function simhash(sh) {
  const v = new Int32Array(64);
  for (const s of sh) {
    const a = fnv(s, 2166136261); const b = fnv(s, 0x9747b28c);
    for (let i = 0; i < 32; i++) { v[i] += (a >>> i) & 1 ? 1 : -1; v[32 + i] += (b >>> i) & 1 ? 1 : -1; }
  }
  let hi = 0; let lo = 0;
  for (let i = 0; i < 32; i++) { if (v[i] > 0) lo |= (1 << i); if (v[32 + i] > 0) hi |= (1 << i); }
  return [hi >>> 0, lo >>> 0];
}
const pop = (x) => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24; };
const hamming = (a, b) => pop((a[0] ^ b[0]) >>> 0) + pop((a[1] ^ b[1]) >>> 0);
function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  let i = 0;
  const [m, M] = a.size < b.size ? [a, b] : [b, a];
  for (const x of m) if (M.has(x)) i++;
  return i / (a.size + b.size - i);
}

// items: [{ toks }] -> grupos de casi duplicados. Bandas de 16 bits (4 bandas): con distancia <= 3 al menos una banda
// coincide (palomar), así que no hace falta comparar todos con todos. Se confirma con Jaccard de shingles.
function deduplicar(items, { maxHamming = 3, minJaccard = 0.5 } = {}) {
  const n = items.length;
  const sh = items.map((x) => shingles(x.toks));
  const hs = sh.map(simhash);
  const padre = Int32Array.from({ length: n }, (_, i) => i);
  const raizUf = (i) => { while (padre[i] !== i) { padre[i] = padre[padre[i]]; i = padre[i]; } return i; };
  const bandas = [new Map(), new Map(), new Map(), new Map()];
  let comparaciones = 0;
  for (let i = 0; i < n; i++) {
    const [hi, lo] = hs[i];
    const claves = [hi >>> 16, hi & 0xffff, lo >>> 16, lo & 0xffff];
    const vistos = new Set();
    for (let b = 0; b < 4; b++) {
      const lista = bandas[b].get(claves[b]);
      if (lista) {
        for (const j of lista) {
          if (vistos.has(j)) continue;
          vistos.add(j);
          comparaciones++;
          if (hamming(hs[i], hs[j]) <= maxHamming && jaccard(sh[i], sh[j]) >= minJaccard) padre[raizUf(i)] = raizUf(j);
        }
        lista.push(i);
      } else bandas[b].set(claves[b], [i]);
    }
  }
  const grupos = new Map();
  for (let i = 0; i < n; i++) { const r = raizUf(i); if (!grupos.has(r)) grupos.set(r, []); grupos.get(r).push(i); }
  return { grupos: [...grupos.values()], hashes: hs, comparaciones };
}

module.exports = {
  limpiar, norm, sinTildes, segmentar, frases, clasificarParrafo, promoDesdeBd, senalesVenta, tokens, raiz, STOP,
  shingles, simhash, hamming, jaccard, deduplicar, URLS, ENSENANZA, VENTA_PROPIA, EVENTO, INYECCION,
};
