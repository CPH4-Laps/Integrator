#!/usr/bin/env node
'use strict';
// Evaluación en sombra de un clasificador clásico (#972) frente a las etiquetas que ya puso el LLM local, para saber
// cuánto trabajo se le podría quitar. No escribe en la base (sesión READ ONLY) ni cambia nada de producción.
// Tareas:
//   * tema:      tema principal del informe por temas (mail.tema_asignaciones, posición 1, tema-asig-v3) sin las
//                filas de reglas remitente -> tema; si hay correcciones del usuario (mail.tema_correcciones), se mide
//                también el acuerdo con ellas (y se apartan del entrenamiento).
//   * educativo: es_educativo de la extracción de la guía (mail.study_extractions, est-v4/v3/v2).
//   * tax17:     primera categoría de la taxonomía del tramo 17 (mail.taxonomy_results, tax-v4, clasificado).
// Modelo: regresión logística multinomial sobre TF-IDF (asunto + cuerpo + dominio del remitente como token) y kNN
// por coseno sobre la media de los embeddings ya guardados en mail.chunks (sin llamadas nuevas a Ollama); la mezcla
// es la media de las dos probabilidades cuando hay embedding. Partición estable por hash del id: 20 % validación
// (nunca se entrena con ella) y, del resto, 25 % de calibración para elegir el umbral de confianza alta (el más bajo
// con acuerdo >= --objetivo en calibración). Solo imprime agregados.
//
//   node scripts/clasificador-clasico.js [--tareas tema,educativo,tax17] [--objetivo 0.95] [--salida evidencias/972/metricas-clasificador.json]

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const T = require('./clasico/texto');
const M = require('./clasico/modelos');

function opcion(nombre, defecto) { const i = process.argv.indexOf(`--${nombre}`); return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : defecto; }
const O = {
  tareas: opcion('tareas', 'tema,educativo,tax17').split(',').filter((t) => /^(tema|educativo|tax17)$/.test(t)),
  objetivo: Math.min(0.999, Math.max(0.5, Number(opcion('objetivo', '0.95')) || 0.95)),
  salida: opcion('salida', ''),
  contenedor: opcion('contenedor', ''),
  cuentaEscenario: /^[0-9]{1,9}$/.test(opcion('cuenta', '5634')) ? Number(opcion('cuenta', '5634')) : null,
  temaEscenario: /^[a-z0-9-]{2,40}$/.test(opcion('tema', 'magia')) ? opcion('tema', 'magia') : 'magia',
};
const log = (m) => process.stdout.write(`${m}\n`);

const PREAMBULO = "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\nSET statement_timeout = '600s';\nSET ROLE mail_app;\n";
let PG = null;
function contenedorPostgres() {
  if (O.contenedor) { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(O.contenedor)) throw new Error('--contenedor no válido'); return O.contenedor; }
  const r = spawnSync('docker', ['ps', '--filter', 'label=com.docker.compose.project=mailhub', '--filter', 'label=com.docker.compose.service=postgres',
    '--filter', 'label=com.docker.compose.oneoff=False', '--format', '{{.Names}}'], { encoding: 'utf8', windowsHide: true });
  const n = (r.stdout || '').trim().split(/\s+/)[0];
  if (!n) throw new Error('no encuentro el contenedor postgres del proyecto mailhub');
  return n;
}
function lectura(sql) {
  const r = spawnSync('docker', ['exec', '-i', '-e', 'PGCLIENTENCODING=UTF8', PG, 'sh', '-c', 'exec psql -X -q -v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -'],
    { input: PREAMBULO + sql, maxBuffer: 1024 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) {
    const primera = (r.stderr || Buffer.alloc(0)).toString('utf8').split('\n').find((l) => /ERROR|FATAL/.test(l)) || '';
    throw new Error(`psql salió con ${r.status}: ${primera.replace(/(LINE|DETAIL).*$/, '').slice(0, 160)}`);
  }
  return JSON.parse(r.stdout.toString('utf8').trim() || 'null');
}

const CAMPOS = `'id', e.id, 'texto', left(coalesce(e.subject, '') || E'\\n' || coalesce(e.body_text, e.snippet, ''), 4000),
  'dom', lower(split_part(coalesce(e.from_addr, ''), '@', 2)),
  'emb', (SELECT avg(k.embedding::vector)::text FROM mail.chunks k WHERE k.email_id = e.id AND k.source = 'body')`;
const SQL = {
  tema: `SELECT coalesce(json_agg(json_build_object(${CAMPOS}, 'y', t.tema_id, 'metodo', t.metodo)), '[]')
           FROM mail.tema_asignaciones t JOIN mail.emails e ON e.id = t.email_id WHERE t.posicion = 1 AND t.metodo <> 'regla_remitente';`,
  educativo: `SELECT coalesce(json_agg(json_build_object(${CAMPOS}, 'y', CASE WHEN s.es_educativo AND NOT s.injection THEN 'si' ELSE 'no' END)), '[]')
           FROM mail.study_extractions s JOIN mail.emails e ON e.id = s.email_id WHERE s.status = 'extraido' AND s.prompt_version IN ('est-v4', 'est-v3', 'est-v2');`,
  tax17: `SELECT coalesce(json_agg(json_build_object(${CAMPOS}, 'y', left(t.labels[1], 2))), '[]')
           FROM mail.taxonomy_results t JOIN mail.emails e ON e.id = t.email_id WHERE t.prompt_version = 'tax-v4' AND t.status = 'clasificado' AND t.labels[1] IS NOT NULL;`,
};

const vec = (txt) => (txt ? M.normalizarDenso(txt.replace(/^\[|\]$/g, '').split(',').map(Number)) : null);
const pct = (a, b) => (b ? Math.round(1000 * a / b) / 10 : null);

function macroF1(pares) {
  const clases = [...new Set(pares.flatMap(([y, p]) => [y, p]))];
  const f = clases.map((c) => {
    const tp = pares.filter(([y, p]) => y === c && p === c).length;
    const fp = pares.filter(([y, p]) => y !== c && p === c).length;
    const fn = pares.filter(([y, p]) => y === c && p !== c).length;
    return tp ? (2 * tp) / (2 * tp + fp + fn) : 0;
  });
  return f.length ? Math.round(1000 * f.reduce((a, x) => a + x, 0) / f.length) / 1000 : null;
}

function entrenar(filas) {
  const docs = filas.map((f) => [...T.tokens(f.texto), ...(f.dom ? [`__dom_${f.dom}`] : [])]);
  const tf = new M.Tfidf({ minDf: 2, maxDfProp: 0.5, maxVocab: 30000 }).ajustar(docs);
  const X = docs.map((d) => tf.vector(d));
  const lr = new M.RegLog({ epocas: 40, tasa: 2 }).ajustar(X, filas.map((f) => f.y), tf.terminos.length);
  const indice = filas.filter((f) => f.v).map((f) => ({ y: f.y, vec: f.v }));
  return {
    tf, lr, indice, pesoKnn: 0.5,
    predecir(f) {
      const d = [...T.tokens(f.texto), ...(f.dom ? [`__dom_${f.dom}`] : [])];
      const pLr = lr.proba(tf.vector(d));
      const pKnn = f.v && indice.length >= 10 ? M.knn(indice, f.v, { k: 7, clases: lr.clases }) : null;
      const pEns = pKnn ? M.mezclar([pLr, pKnn], [1 - this.pesoKnn, this.pesoKnn]) : pLr;
      return { lr: M.mejor(pLr), knn: pKnn ? M.mejor(pKnn) : null, ens: M.mejor(pEns), pLr, pKnn };
    },
  };
}
// Peso del kNN en la mezcla: el de mayor acuerdo en calibración (nunca se mira la validación).
function elegirPeso(modelo, cal) {
  let mejor = { peso: 0.5, acc: -1 };
  for (const peso of [0, 0.25, 0.5, 0.75, 1]) {
    modelo.pesoKnn = peso;
    const acc = cal.filter((f) => modelo.predecir(f).ens.clase === f.y).length / (cal.length || 1);
    if (acc > mejor.acc) mejor = { peso, acc };
  }
  modelo.pesoKnn = mejor.peso;
  return mejor.peso;
}

function elegirUmbral(preds) {
  const rejilla = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.93, 0.95, 0.97, 0.99];
  for (const u of rejilla) {
    const altos = preds.filter((p) => p.ens.p >= u);
    if (altos.length >= 5 && altos.filter((p) => p.ens.clase === p.y).length / altos.length >= O.objetivo) return u;
  }
  return null;
}

function evaluar(nombre, filas, correcciones) {
  const t0 = Date.now();
  for (const f of filas) f.v = vec(f.emb);
  const corrIds = new Set(correcciones.map((c) => c.email_id));
  const test = filas.filter((f) => M.cubeta(f.id) < 20);
  const resto = filas.filter((f) => M.cubeta(f.id) >= 20 && !corrIds.has(f.id));
  const cal = resto.filter((f) => M.cubeta(f.id, 'cal-972') < 25);
  const fit = resto.filter((f) => M.cubeta(f.id, 'cal-972') >= 25);
  const modelo = entrenar(fit);
  const pesoKnn = elegirPeso(modelo, cal);
  const pCal = cal.map((f) => ({ y: f.y, ...modelo.predecir(f) }));
  const umbral = elegirUmbral(pCal);
  const pTest = test.map((f) => ({ y: f.y, metodo: f.metodo, id: f.id, conEmb: !!f.v, ...modelo.predecir(f) }));
  const freq = {}; for (const f of fit) freq[f.y] = (freq[f.y] || 0) + 1;
  const mayoritaria = Object.entries(freq).sort((a, b) => b[1] - a[1])[0]?.[0];
  const acc = (arr, k) => pct(arr.filter((p) => p[k] && p[k].clase === p.y).length, arr.length);
  const altos = umbral == null ? [] : pTest.filter((p) => p.ens.p >= umbral);
  const resto2 = umbral == null ? pTest : pTest.filter((p) => p.ens.p < umbral);
  const fijo = (u) => { const a = pTest.filter((p) => p.ens.p >= u); return { umbral: u, cobertura_pct: pct(a.length, pTest.length), acuerdo_pct: acc(a, 'ens') }; };
  const r = {
    tarea: nombre, n_total: filas.length, n_entrenamiento: fit.length, n_calibracion: cal.length, n_validacion: test.length,
    clases: Object.keys(freq).length, con_embedding_validacion: pTest.filter((p) => p.conEmb).length,
    linea_base_mayoritaria_pct: pct(pTest.filter((p) => p.y === mayoritaria).length, pTest.length),
    acuerdo_lr_pct: acc(pTest, 'lr'), acuerdo_knn_pct: acc(pTest.filter((p) => p.knn), 'knn'), acuerdo_mezcla_pct: acc(pTest, 'ens'),
    macro_f1_mezcla: macroF1(pTest.map((p) => [p.y, p.ens.clase])), peso_knn_calibrado: pesoKnn,
    umbral_confianza_alta: umbral, objetivo_acuerdo: O.objetivo,
    sin_llm_confianza_alta_pct: pct(altos.length, pTest.length), acuerdo_confianza_alta_pct: acc(altos, 'ens'), acuerdo_resto_pct: acc(resto2, 'ens'),
    umbrales_fijos: [fijo(0.8), fijo(0.9)],
    segundos: Math.round((Date.now() - t0) / 1000),
  };
  if (nombre === 'tema') {
    const llm = pTest.filter((p) => p.metodo === 'modelo');
    r.validacion_decidida_por_llm = { n: llm.length, acuerdo_pct: acc(llm, 'ens'), sin_llm_confianza_alta_pct: umbral == null ? null : pct(llm.filter((p) => p.ens.p >= umbral).length, llm.length) };
    if (correcciones.length) {
      const porId = new Map(filas.map((f) => [f.id, f]));
      const pc = correcciones.map((c) => porId.get(c.email_id)).filter(Boolean).map((f) => ({ y: correcciones.find((c) => c.email_id === f.id).tema_correcto, ...modelo.predecir(f) }));
      r.correcciones_usuario = { n: pc.length, acuerdo_pct: acc(pc, 'ens') };
    } else r.correcciones_usuario = { n: 0, acuerdo_pct: null, nota: 'mail.tema_correcciones está vacía: no se puede medir' };
  }
  return { r, modelo, umbral };
}

async function main() {
  PG = contenedorPostgres();
  const res = { version: 'clasificador-clasico-v1', fecha: new Date().toISOString().slice(0, 16), tareas: [] };
  const correcciones = lectura("SELECT coalesce(json_agg(json_build_object('email_id', email_id, 'tema_correcto', tema_correcto)), '[]') FROM mail.tema_correcciones;");
  for (const nombre of O.tareas) {
    const t = Date.now();
    const filas = lectura(SQL[nombre]);
    log(`${nombre}: ${filas.length} ejemplos (lectura ${Math.round((Date.now() - t) / 1000)} s)`);
    const { r, modelo, umbral } = evaluar(nombre, filas, nombre === 'tema' ? correcciones : []);
    // Escenario de la guía: correos del tema en la cuenta que están en validación (nunca entrenados).
    if (nombre === 'educativo' && O.cuentaEscenario) {
      const ids = new Set(lectura(`SELECT coalesce(json_agg(e.id), '[]') FROM mail.emails e JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account AND a.id = ${O.cuentaEscenario}
        WHERE e.id IN (SELECT email_id FROM mail.tema_asignaciones WHERE tema_id = '${O.temaEscenario}' AND posicion = 1 UNION SELECT email_id FROM mail.sender_topic_correos() WHERE tema_id = '${O.temaEscenario}');`));
      const val = filas.filter((f) => ids.has(f.id) && M.cubeta(f.id) < 20).map((f) => ({ y: f.y, ...modelo.predecir(f) }));
      const altos = umbral == null ? [] : val.filter((p) => p.ens.p >= umbral);
      r.escenario_guia = { cuenta: O.cuentaEscenario, tema: O.temaEscenario, n_validacion: val.length, sin_llm_confianza_alta_pct: pct(altos.length, val.length),
        acuerdo_confianza_alta_pct: pct(altos.filter((p) => p.ens.clase === p.y).length, altos.length), acuerdo_total_pct: pct(val.filter((p) => p.ens.clase === p.y).length, val.length) };
    }
    log(JSON.stringify(r));
    res.tareas.push(r);
  }
  if (O.salida) { fs.mkdirSync(path.dirname(path.resolve(O.salida)), { recursive: true }); fs.writeFileSync(path.resolve(O.salida), `${JSON.stringify(res, null, 2)}\n`, 'utf8'); log(`métricas: ${O.salida}`); }
}

if (require.main === module) main().catch((e) => { process.stderr.write(`error: ${e.message}\n`); process.exit(1); });
module.exports = { entrenar, elegirPeso, elegirUmbral, macroF1, PREAMBULO };
