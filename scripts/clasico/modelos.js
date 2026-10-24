'use strict';
// Modelos clásicos del pipeline de la guía (#972), sin dependencias: TF-IDF disperso, BM25, regresión logística
// multinomial, kNN por coseno, k-means esférico y TextRank. Todo determinista (semilla fija): la misma entrada da la
// misma salida. Vectores dispersos = { i: Int32Array (índices ordenados), v: Float64Array }.

const crypto = require('crypto');

// PRNG determinista (mulberry32).
function prng(semilla = 972) {
  let a = semilla >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function barajar(arr, r) { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
// Partición estable por id: el mismo correo cae siempre en el mismo lado (validación separada y reproducible).
const cubeta = (id, sal = 'val-972') => parseInt(crypto.createHash('sha256').update(`${sal}:${id}`).digest('hex').slice(0, 8), 16) % 100;

// ------------------------------------------------------------------ TF-IDF
class Tfidf {
  constructor({ minDf = 2, maxDfProp = 0.6, maxVocab = 40000 } = {}) { Object.assign(this, { minDf, maxDfProp, maxVocab }); }
  ajustar(docs) {
    const df = new Map();
    for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
    const n = docs.length;
    const terminos = [...df.entries()].filter(([, k]) => k >= this.minDf && k <= Math.max(this.minDf, this.maxDfProp * n))
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, this.maxVocab);
    this.vocab = new Map(terminos.map(([t], i) => [t, i]));
    this.terminos = terminos.map(([t]) => t);
    this.idf = Float64Array.from(terminos, ([, k]) => Math.log((1 + n) / (1 + k)) + 1);
    this.n = n;
    return this;
  }
  vector(doc) {
    const tf = new Map();
    for (const t of doc) { const i = this.vocab.get(t); if (i !== undefined) tf.set(i, (tf.get(i) || 0) + 1); }
    const idx = [...tf.keys()].sort((a, b) => a - b);
    const v = Float64Array.from(idx, (i) => (1 + Math.log(tf.get(i))) * this.idf[i]);
    let s = 0; for (const x of v) s += x * x;
    const nrm = Math.sqrt(s) || 1;
    for (let k = 0; k < v.length; k++) v[k] /= nrm;
    return { i: Int32Array.from(idx), v };
  }
}
function cosDisperso(a, b) {
  let s = 0; let x = 0; let y = 0;
  while (x < a.i.length && y < b.i.length) {
    if (a.i[x] === b.i[y]) { s += a.v[x] * b.v[y]; x++; y++; } else if (a.i[x] < b.i[y]) x++; else y++;
  }
  return s;
}
const cosDenso = (a, b) => { let s = 0; for (let k = 0; k < a.length; k++) s += a[k] * b[k]; return s; };
function normalizarDenso(v) { let s = 0; for (const x of v) s += x * x; const n = Math.sqrt(s) || 1; return Float64Array.from(v, (x) => x / n); }

// ------------------------------------------------------------------ BM25
class Bm25 {
  constructor(docs, { k1 = 1.2, b = 0.75 } = {}) {
    this.k1 = k1; this.b = b; this.n = docs.length;
    this.tf = docs.map((d) => { const m = new Map(); for (const t of d) m.set(t, (m.get(t) || 0) + 1); return m; });
    this.largo = docs.map((d) => d.length);
    this.medio = this.largo.reduce((a, x) => a + x, 0) / (this.n || 1) || 1;
    this.df = new Map();
    for (const m of this.tf) for (const t of m.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
  }
  idf(t) { const k = this.df.get(t) || 0; return Math.log(1 + (this.n - k + 0.5) / (k + 0.5)); }
  // consulta: Map término -> peso. Devuelve la puntuación de cada documento.
  puntuar(consulta) {
    const res = new Float64Array(this.n);
    for (const [t, w] of consulta) {
      if (!this.df.has(t)) continue;
      const idf = this.idf(t);
      for (let d = 0; d < this.n; d++) {
        const f = this.tf[d].get(t);
        if (!f) continue;
        res[d] += w * idf * (f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + this.b * this.largo[d] / this.medio));
      }
    }
    return res;
  }
}

// ------------------------------------------------------------------ regresión logística multinomial
// Softmax con L2, descenso por gradiente estocástico en minilotes, tasa decreciente y barajado determinista.
class RegLog {
  constructor({ epocas = 25, tasa = 0.8, l2 = 1e-4, lote = 16, semilla = 972 } = {}) { Object.assign(this, { epocas, tasa, l2, lote, semilla }); }
  ajustar(X, y, dim) {
    this.clases = [...new Set(y)].sort();
    const K = this.clases.length; const ci = new Map(this.clases.map((c, k) => [c, k]));
    this.W = Array.from({ length: K }, () => new Float64Array(dim));
    this.b = new Float64Array(K);
    const r = prng(this.semilla);
    let orden = X.map((_, i) => i);
    const p = new Float64Array(K);
    for (let e = 0; e < this.epocas; e++) {
      orden = barajar(orden, r);
      const eta = this.tasa / (1 + e * 0.3);
      for (let s = 0; s < orden.length; s += this.lote) {
        const grupo = orden.slice(s, s + this.lote);
        const gradB = new Float64Array(K);
        const grad = Array.from({ length: K }, () => new Map());
        for (const n of grupo) {
          this.probaEn(X[n], p);
          const yk = ci.get(y[n]);
          for (let k = 0; k < K; k++) {
            const g = p[k] - (k === yk ? 1 : 0);
            if (Math.abs(g) < 1e-6) continue;
            gradB[k] += g;
            const m = grad[k];
            for (let j = 0; j < X[n].i.length; j++) m.set(X[n].i[j], (m.get(X[n].i[j]) || 0) + g * X[n].v[j]);
          }
        }
        const f = eta / grupo.length;
        for (let k = 0; k < K; k++) {
          this.b[k] -= f * gradB[k];
          const w = this.W[k];
          for (const [j, g] of grad[k]) w[j] -= f * (g + this.l2 * w[j] * grupo.length);
        }
      }
    }
    return this;
  }
  probaEn(x, p) {
    const K = this.clases.length;
    let max = -Infinity;
    for (let k = 0; k < K; k++) {
      let z = this.b[k]; const w = this.W[k];
      for (let j = 0; j < x.i.length; j++) z += w[x.i[j]] * x.v[j];
      p[k] = z; if (z > max) max = z;
    }
    let s = 0; for (let k = 0; k < K; k++) { p[k] = Math.exp(p[k] - max); s += p[k]; }
    for (let k = 0; k < K; k++) p[k] /= s;
    return p;
  }
  proba(x) { const p = new Float64Array(this.clases.length); this.probaEn(x, p); return Object.fromEntries(this.clases.map((c, k) => [c, p[k]])); }
}

// ------------------------------------------------------------------ kNN (vectores densos normalizados)
function knn(entrenamiento, consulta, { k = 7, clases } = {}) {
  const sims = entrenamiento.map((e) => ({ y: e.y, s: cosDenso(e.vec, consulta) })).sort((a, b) => b.s - a.s).slice(0, k);
  const votos = Object.fromEntries((clases || []).map((c) => [c, 1e-3]));
  for (const { y, s } of sims) votos[y] = (votos[y] || 1e-3) + Math.max(0, s) ** 4;
  const tot = Object.values(votos).reduce((a, x) => a + x, 0);
  return Object.fromEntries(Object.entries(votos).map(([c, v]) => [c, v / tot]));
}

const mejor = (p) => { let c = null; let m = -1; let seg = -1; for (const [k, v] of Object.entries(p)) { if (v > m) { seg = m; m = v; c = k; } else if (v > seg) seg = v; } return { clase: c, p: m, margen: m - Math.max(0, seg) }; };
function mezclar(ps, pesos) {
  const res = {}; let tot = 0;
  ps.forEach((p, i) => { if (!p) return; tot += pesos[i]; for (const [c, v] of Object.entries(p)) res[c] = (res[c] || 0) + pesos[i] * v; });
  for (const c of Object.keys(res)) res[c] /= tot || 1;
  return res;
}

// ------------------------------------------------------------------ k-means esférico (coseno) sobre vectores dispersos
function kmeans(X, k, { iter = 30, semilla = 972, dim } = {}) {
  const n = X.length;
  if (n <= k) return { asign: X.map((_, i) => i), k: n };
  const r = prng(semilla);
  const denso = (x) => { const d = new Float64Array(dim); for (let j = 0; j < x.i.length; j++) d[x.i[j]] = x.v[j]; return d; };
  const prod = (c, x) => { let s = 0; for (let j = 0; j < x.i.length; j++) s += c[x.i[j]] * x.v[j]; return s; };
  // k-means++ determinista.
  const cent = [denso(X[Math.floor(r() * n)])];
  const dist = new Float64Array(n).fill(Infinity);
  while (cent.length < k) {
    const c = cent[cent.length - 1];
    let tot = 0;
    for (let i = 0; i < n; i++) { dist[i] = Math.min(dist[i], Math.max(0, 1 - prod(c, X[i]))); tot += dist[i] ** 2; }
    let u = r() * tot; let elegido = n - 1;
    for (let i = 0; i < n; i++) { u -= dist[i] ** 2; if (u <= 0) { elegido = i; break; } }
    cent.push(denso(X[elegido]));
  }
  const asign = new Int32Array(n).fill(-1);
  for (let it = 0; it < iter; it++) {
    let cambios = 0;
    for (let i = 0; i < n; i++) {
      let bj = 0; let bs = -Infinity;
      for (let j = 0; j < k; j++) { const s = prod(cent[j], X[i]); if (s > bs) { bs = s; bj = j; } }
      if (asign[i] !== bj) { asign[i] = bj; cambios++; }
    }
    for (let j = 0; j < k; j++) cent[j].fill(0);
    for (let i = 0; i < n; i++) { const c = cent[asign[i]]; for (let t = 0; t < X[i].i.length; t++) c[X[i].i[t]] += X[i].v[t]; }
    for (let j = 0; j < k; j++) { let s = 0; for (const x of cent[j]) s += x * x; const nr = Math.sqrt(s) || 1; for (let t = 0; t < dim; t++) cent[j][t] /= nr; }
    if (!cambios) break;
  }
  return { asign: [...asign], k, centroides: cent };
}

// ------------------------------------------------------------------ TextRank
// Grafo de frases con peso = coseno TF-IDF (solo aristas >= umbral); PageRank por iteración de potencia.
function textrank(vecs, { amortiguacion = 0.85, iter = 50, umbral = 0.05 } = {}) {
  const n = vecs.length;
  if (!n) return [];
  const W = Array.from({ length: n }, () => new Float64Array(n));
  const salida = new Float64Array(n);
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    const s = cosDisperso(vecs[a], vecs[b]);
    if (s >= umbral) { W[a][b] = s; W[b][a] = s; salida[a] += s; salida[b] += s; }
  }
  let pr = new Float64Array(n).fill(1 / n);
  for (let it = 0; it < iter; it++) {
    const nuevo = new Float64Array(n).fill((1 - amortiguacion) / n);
    for (let a = 0; a < n; a++) {
      if (!salida[a]) { for (let b = 0; b < n; b++) nuevo[b] += amortiguacion * pr[a] / n; continue; }
      for (let b = 0; b < n; b++) if (W[a][b]) nuevo[b] += amortiguacion * pr[a] * W[a][b] / salida[a];
    }
    let delta = 0; for (let a = 0; a < n; a++) delta += Math.abs(nuevo[a] - pr[a]);
    pr = nuevo;
    if (delta < 1e-8) break;
  }
  return [...pr];
}

// Términos con más peso en el centroide de un grupo: nombre legible del concepto (solo para el informe local).
function terminosCentrales(X, indices, tfidf, top = 6) {
  const suma = new Map();
  for (const i of indices) for (let t = 0; t < X[i].i.length; t++) suma.set(X[i].i[t], (suma.get(X[i].i[t]) || 0) + X[i].v[t]);
  return [...suma.entries()].sort((a, b) => b[1] - a[1]).slice(0, top).map(([j]) => tfidf.terminos[j]);
}

module.exports = { prng, barajar, cubeta, Tfidf, cosDisperso, cosDenso, normalizarDenso, Bm25, RegLog, knn, mejor, mezclar, kmeans, textrank, terminosCentrales };
