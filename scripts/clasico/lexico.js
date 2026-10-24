'use strict';
// Léxico por tema generado desde la taxonomía del informe por temas (prompts/tema-asig-v3/taxonomia.json, #925):
//   * consulta BM25 con los tokens de 'descripcion' (lo positivo del tema);
//   * expresiones de 'terminos' (aciertos distintos) y 'terminos_negativos' (anulan el tema), las mismas que usa
//     scripts/temas-asignacion.js, aplicadas al texto en minúsculas con y sin tildes.
// Nada de esto se aprende de correos reales: el léxico sale solo del archivo versionado de la taxonomía.

const fs = require('fs');
const path = require('path');
const T = require('./texto');
const M = require('./modelos');

const RAIZ = path.resolve(__dirname, '..', '..');

function cargarTaxonomia(version = 'tema-asig-v3') {
  const tax = JSON.parse(fs.readFileSync(path.join(RAIZ, 'prompts', version, 'taxonomia.json'), 'utf8').replace(/^\uFEFF/, ''));
  return tax.temas.map((t) => {
    const consulta = new Map();
    for (const tok of T.tokens(t.descripcion || '')) consulta.set(tok, (consulta.get(tok) || 0) + 1);
    return {
      id: t.id, nombre: t.nombre, consulta,
      terminos: (t.terminos || []).map((x) => new RegExp(x, 'i')),
      negativos: (t.terminos_negativos || []).length ? new RegExp(t.terminos_negativos.join('|'), 'i') : null,
    };
  });
}

// textos: [string] -> por texto { puntos: {tema: número}, aciertos: {tema: n} }. La puntuación combina BM25 de la
// descripción (escalado al máximo del lote) y aciertos distintos de términos; un término negativo deja el tema en 0.
function puntuarTemas(textos, temas) {
  const docs = textos.map((t) => T.tokens(t));
  const bm = new M.Bm25(docs);
  const porTema = temas.map((t) => bm.puntuar(t.consulta));
  const max = porTema.map((v) => Math.max(1e-9, ...v));
  return textos.map((texto, d) => {
    const bajo = String(texto).toLowerCase();
    const sin = T.sinTildes(bajo);
    const puntos = {}; const aciertos = {};
    temas.forEach((t, k) => {
      if (t.negativos && (t.negativos.test(bajo) || t.negativos.test(sin))) { puntos[t.id] = 0; aciertos[t.id] = 0; return; }
      let n = 0;
      for (const re of t.terminos) if (re.test(bajo) || re.test(sin)) n++;
      aciertos[t.id] = n;
      puntos[t.id] = porTema[k][d] / max[k] + Math.min(n, 4) * 0.5;
    });
    return { puntos, aciertos };
  });
}

module.exports = { cargarTaxonomia, puntuarTemas };
