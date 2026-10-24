'use strict';
// Pipeline clásico de la guía (#972): del conjunto de correos de un tema a ~20-30 piezas por concepto, sin LLM.
//   1. Deduplicación de correos casi idénticos (SimHash + Jaccard).
//   2. Segmentación en párrafos y limpieza por reglas (saludos, pies, bajas, seguimiento, reenvíos, venta).
//   3. Deduplicación de párrafos; los que se repiten en muchos correos son plantilla (firma, biografía, anuncio fijo).
//   4. Puntuación por tema (léxico de tema-asig-v3: BM25 + términos) y valor didáctico por reglas.
//   5. Agrupación por concepto (k-means esférico sobre TF-IDF) y resumen extractivo (TextRank + MMR).
// Función pura: recibe los correos y devuelve piezas, grupos y métricas agregadas (nunca contenido en las métricas).

const T = require('./texto');
const M = require('./modelos');
const L = require('./lexico');

const DEF = {
  maxPiezas: 26, maxConceptos: 8, minPorConcepto: 2, maxPorConcepto: 5, maxCandidatos: 400, umbralCandidato: 0.22,
  umbralAlto: 0.45, umbralBajo: 0.15, hammingCorreo: 3, jaccardCorreo: 0.7, hammingParrafo: 3, jaccardParrafo: 0.5,
  plantillaMin: 4, plantillaProp: 0.35, maxPieza: 480,
};

const fecha = (c) => String(c.fecha || '');

function procesar(correos, { promo = [], temas = L.cargarTaxonomia(), objetivo, ...opc } = {}) {
  const O = { ...DEF, ...opc };
  const t0 = Date.now();
  const m = { correos: correos.length, tiempos_ms: {} };
  const marca = (k, t) => { m.tiempos_ms[k] = Date.now() - t; };

  // 1. párrafos y reglas en todos los correos.
  let t = Date.now();
  const seg = correos.map((c) => {
    const ps = T.segmentar(c.cuerpo).map((p, pos) => ({ pos, r: T.clasificarParrafo(p, { promo }) }));
    return { c, ps, contenido: ps.filter((x) => !x.r.motivo) };
  });
  marca('segmentar_limpiar', t);

  // 2. correos casi idénticos, comparando solo su contenido (sin saludos, pies ni venta, que comparten boletines
  // distintos); se queda el más reciente. Los correos sin contenido no se comparan.
  t = Date.now();
  const conContenido = seg.filter((s) => s.contenido.length);
  const dc = T.deduplicar(conContenido.map((s) => ({ toks: T.tokens(s.contenido.map((x) => x.r.texto).join('\n')) })), { maxHamming: O.hammingCorreo, minJaccard: O.jaccardCorreo });
  const repDe = new Map();
  const unicos = dc.grupos.map((g) => {
    const rep = g.map((i) => conContenido[i]).sort((a, b) => (fecha(a.c) < fecha(b.c) ? 1 : -1))[0];
    for (const i of g) repDe.set(conContenido[i].c.id, rep.c.id);
    return rep;
  });
  m.correos_sin_contenido = correos.length - conContenido.length;
  m.correos_unicos = unicos.length;
  m.correos_duplicados = conContenido.length - unicos.length;
  const motivos = {};
  let parrafos = [];
  let totalParrafos = 0;
  for (const s of unicos) {
    totalParrafos += s.ps.length;
    for (const { pos, r } of s.ps) {
      if (r.motivo) { motivos[r.motivo] = (motivos[r.motivo] || 0) + 1; continue; }
      parrafos.push({ correo: s.c.id, pos, texto: r.texto, venta: r.venta, ensenanza: r.ensenanza, toks: T.tokens(r.texto) });
    }
  }
  m.parrafos = totalParrafos;
  m.parrafos_contenido = parrafos.length;
  const contenidoTodos = parrafos;
  marca('dedupe_correos', t);

  // 3. párrafos casi idénticos; repetidos en muchos correos = plantilla.
  t = Date.now();
  const dp = T.deduplicar(parrafos, { maxHamming: O.hammingParrafo, minJaccard: O.jaccardParrafo });
  const umbralPlantilla = Math.max(O.plantillaMin, Math.ceil(O.plantillaProp * unicos.length));
  const sinDup = [];
  for (const g of dp.grupos) {
    const distintos = new Set(g.map((i) => parrafos[i].correo)).size;
    if (distintos >= umbralPlantilla) { motivos.plantilla_repetida = (motivos.plantilla_repetida || 0) + g.length; continue; }
    const rep = parrafos[g[0]];
    rep.copias = g.length;
    rep.correos = [...new Set(g.map((i) => parrafos[i].correo))];
    if (g.length > 1) motivos.parrafo_duplicado = (motivos.parrafo_duplicado || 0) + g.length - 1;
    sinDup.push(rep);
  }
  parrafos = sinDup;
  m.parrafos_tras_dedupe = parrafos.length;
  m.comparaciones_simhash = dc.comparaciones + dp.comparaciones;
  marca('dedupe_parrafos', t);

  // 4. tema y valor didáctico.
  t = Date.now();
  const pt = L.puntuarTemas(parrafos.map((p) => p.texto), temas);
  const terminosObjetivo = new Set();
  const conf = { alta_contenido: 0, alta_descarte: 0, dudosos: 0 };
  const quedan = [];
  parrafos.forEach((p, i) => {
    const { puntos, aciertos } = pt[i];
    const obj = objetivo ? puntos[objetivo] || 0 : Math.max(0, ...Object.values(puntos));
    const otro = Math.max(0, ...Object.entries(puntos).filter(([k]) => k !== objetivo).map(([, v]) => v));
    if (objetivo && otro >= 1 && otro >= 2 * obj + 0.5) { motivos.otro_tema = (motivos.otro_tema || 0) + 1; return; }
    const largo = Math.min(p.texto.length, 600) / 600;
    p.tema = obj;
    p.aciertos = objetivo ? aciertos[objetivo] || 0 : 0;
    p.puntuacion = 0.45 * Math.min(p.ensenanza, 4) / 4 + 0.35 * Math.min(obj, 2) / 2 + 0.2 * largo - 0.25 * Math.min(p.venta, 3) / 3;
    if (p.puntuacion >= O.umbralAlto) conf.alta_contenido++;
    else if (p.puntuacion <= O.umbralBajo) conf.alta_descarte++;
    else conf.dudosos++;
    quedan.push(p);
  });
  if (objetivo) {
    const tema = temas.find((x) => x.id === objetivo);
    for (const p of quedan) {
      const bajo = p.texto.toLowerCase(); const sin = T.sinTildes(bajo);
      tema?.terminos.forEach((re, k) => { if (re.test(bajo) || re.test(sin)) terminosObjetivo.add(k); });
    }
  }
  m.motivos_descarte = motivos;
  m.parrafos_tras_filtros = quedan.length;
  m.confianza = conf;
  m.pct_sin_llm = quedan.length ? Math.round(1000 * (conf.alta_contenido + conf.alta_descarte) / quedan.length) / 10 : 0;
  marca('puntuar', t);

  // 5. candidatos, grupos y piezas.
  t = Date.now();
  const cand = quedan.filter((p) => p.puntuacion >= O.umbralCandidato).sort((a, b) => b.puntuacion - a.puntuacion).slice(0, O.maxCandidatos);
  m.candidatos = cand.length;
  const res = { metricas: m, grupos: [], piezas: [] };
  if (!cand.length) { m.tiempo_total_ms = Date.now() - t0; res.etapa = () => ({}); return res; }
  const tf = new M.Tfidf({ minDf: cand.length > 60 ? 2 : 1, maxDfProp: 0.5 }).ajustar(cand.map((p) => p.toks));
  const X = cand.map((p) => tf.vector(p.toks));
  const k = Math.max(2, Math.min(10, Math.round(Math.sqrt(cand.length / 2.5))));
  const km = M.kmeans(X, Math.min(k, cand.length), { dim: tf.terminos.length });
  const porGrupo = new Map();
  km.asign.forEach((g, i) => { if (!porGrupo.has(g)) porGrupo.set(g, []); porGrupo.get(g).push(i); });
  let grupos = [...porGrupo.values()].map((idx) => ({
    idx, tam: idx.length, media: idx.reduce((a, i) => a + cand[i].puntuacion, 0) / idx.length,
    correos: new Set(idx.flatMap((i) => cand[i].correos)).size, terminos: M.terminosCentrales(X, idx, tf),
  }));
  m.conceptos_detectados = grupos.filter((g) => g.tam >= 3).length;
  grupos = grupos.filter((g) => g.tam >= 3).sort((a, b) => b.tam * b.media - a.tam * a.media).slice(0, O.maxConceptos);
  // Cupo de piezas proporcional al peso del grupo (mínimo y máximo por grupo).
  const peso = grupos.reduce((a, g) => a + g.tam * g.media, 0) || 1;
  for (const g of grupos) g.cupo = Math.max(O.minPorConcepto, Math.min(O.maxPorConcepto, Math.round(O.maxPiezas * g.tam * g.media / peso)));
  while (grupos.reduce((a, g) => a + g.cupo, 0) > O.maxPiezas && grupos.some((g) => g.cupo > O.minPorConcepto)) {
    grupos.filter((g) => g.cupo > O.minPorConcepto).sort((a, b) => a.tam * a.media - b.tam * b.media)[0].cupo--;
  }

  let n = 0;
  for (const g of grupos) {
    // Frases de los párrafos del grupo; TextRank con el vocabulario de los candidatos.
    const fr = [];
    for (const i of g.idx) T.frases(cand[i].texto).forEach((f, j, todas) => { if (f.length >= 40) fr.push({ p: cand[i], f, j, todas }); });
    const lim = fr.slice(0, 240);
    const vecs = lim.map((x) => tf.vector(T.tokens(x.f)));
    const tr = M.textrank(vecs);
    const orden = lim.map((x, i) => ({ ...x, v: vecs[i], s: tr[i] * (0.5 + x.p.puntuacion) })).sort((a, b) => b.s - a.s);
    const elegidas = [];
    for (const x of orden) {
      if (elegidas.length >= g.cupo) break;
      if (elegidas.some((e) => M.cosDisperso(e.v, x.v) > 0.5 || e.p === x.p)) continue;
      // Pieza = frase central y la siguiente del mismo párrafo (contexto), sin pasar de maxPieza.
      let texto = x.f;
      const sig = x.todas[x.j + 1];
      if (sig && texto.length + sig.length + 1 <= O.maxPieza) texto = `${texto} ${sig}`;
      elegidas.push({ ...x, texto: texto.slice(0, O.maxPieza) });
    }
    g.piezas = elegidas.map((e) => ({ n: ++n, texto: e.texto, correo: e.p.correo, correos: e.p.correos, copias: e.p.copias, puntuacion: e.p.puntuacion,
      venta: T.senalesVenta(T.norm(e.texto), promo), ensenanza: (T.norm(e.texto).match(new RegExp(T.ENSENANZA.source, 'g')) || []).length, aciertos: e.p.aciertos }));
    res.piezas.push(...g.piezas);
  }
  res.grupos = grupos.map((g) => ({ tam: g.tam, correos: g.correos, media: g.media, terminos: g.terminos, piezas: g.piezas }));

  // Cobertura: conceptos con pieza, términos del tema presentes en las piezas y correos representados.
  const tema = objetivo ? temas.find((x) => x.id === objetivo) : null;
  const enPiezas = new Set();
  for (const p of res.piezas) {
    const bajo = p.texto.toLowerCase(); const sin = T.sinTildes(bajo);
    tema?.terminos.forEach((re, kk) => { if (re.test(bajo) || re.test(sin)) enPiezas.add(kk); });
  }
  m.piezas = res.piezas.length;
  m.piezas_con_senal_venta = res.piezas.filter((p) => p.venta.fuertes + p.venta.debiles + p.venta.cta > 0).length;
  m.piezas_con_senal_didactica = res.piezas.filter((p) => p.ensenanza > 0).length;
  m.piezas_con_termino_tema = res.piezas.filter((p) => p.aciertos > 0).length;
  m.conceptos_en_guia = res.grupos.filter((g) => g.piezas.length).length;
  m.cobertura_conceptos_pct = m.conceptos_detectados ? Math.round(1000 * m.conceptos_en_guia / m.conceptos_detectados) / 10 : 0;
  const parrafosCubiertos = res.grupos.reduce((a, g) => a + (g.piezas.length ? g.tam : 0), 0);
  m.cobertura_parrafos_candidatos_pct = Math.round(1000 * parrafosCubiertos / cand.length) / 10;
  m.terminos_tema_en_parrafos = terminosObjetivo.size;
  m.terminos_tema_en_piezas = enPiezas.size;
  m.correos_con_contenido = new Set(quedan.flatMap((p) => p.correos)).size;
  m.correos_en_piezas = new Set(res.piezas.flatMap((p) => p.correos)).size;
  marca('agrupar_resumir', t);
  m.tiempo_total_ms = Date.now() - t0;
  // Hasta qué paso llega cada correo (por su representante tras la deduplicación): solo para contar.
  const etapas = {
    contenido: new Set(contenidoTodos.map((p) => p.correo)), sin_duplicados: new Set(parrafos.flatMap((p) => p.correos)),
    tema: new Set(quedan.flatMap((p) => p.correos)), candidato: new Set(cand.flatMap((p) => p.correos)), pieza: new Set(res.piezas.flatMap((p) => p.correos)),
  };
  res.etapa = (ids) => {
    const r = { total: 0, vacio: 0 };
    for (const k of Object.keys(etapas)) r[k] = 0;
    for (const id of ids) {
      r.total++;
      const c = correos.find((x) => x.id === id);
      if (c && T.limpiar(c.cuerpo).length < 20) r.vacio++;
      const rep = repDe.get(id) ?? id;
      for (const [k, s] of Object.entries(etapas)) if (s.has(rep)) r[k]++;
    }
    return r;
  };
  return res;
}

module.exports = { procesar, DEF };
