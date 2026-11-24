#!/usr/bin/env node
'use strict';
// Informe de estudio por temas (#792): un único HTML autocontenido con una pestaña por tema (y un .xlsx con una hoja por
// tema), a partir de lo que ya extrajo la guía de estudio (#787, mail.study_extractions con est-v4 y las de est-v3 y est-v2
// que conserva). No vuelve a analizar correos. Asignación de temas en scripts/temas-asignacion.js: por defecto
// tema-asig-v3 (#925), en dos pasos: candidatos por embeddings y términos (con términos negativos) y verificación con
// qwen3.5:4b, que tiene que citar literalmente el recurso; sin evidencia, «Otros». tema-asig-v2 (la de #898) sigue
// disponible con --version-asig para comparar. Las correcciones del usuario desde el panel (mail.tema_correcciones,
// migración 054) mandan sobre su recurso y sirven de ejemplos para los parecidos. Después mandan las reglas remitente ->
// tema del usuario (mail.sender_topic_rules, migración 058, #960), sin llamar al modelo.
// Lo que no encaja se agrupa por similitud; los grupos grandes salen como temas emergentes y el resto va a «Otros».
// Los vectores de los temas, las verificaciones y las síntesis por tema (est-tema-v1) se guardan en
// mail.study_topic_cache: volver a ejecutarlo sin cambios no llama a Ollama. La asignación final queda en
// mail.tema_asignaciones para la vista Clasificación del panel. La consola solo muestra conteos, rutas y tamaños.
//
// Con --cuenta (ids de mail.accounts, #860) solo entran los correos de esas cuentas y el nombre lleva los ids.
// Con --metricas no escribe el informe: calcula métricas agregadas (margen entre temas, «Otros», multi-tema, acuerdo
// con est-v4, por cuenta y precisión contra las correcciones sin usar la corrección del propio recurso) y las deja en
// metricas-temas-<versión>-<fecha>.json.
//
//   node scripts/informe-temas.js [--cuenta 9,1485] [--desde AAAA-MM-DD] [--tema "Nombre=termino1, termino2"]... [--solo-gratis]
//        [--sin-modelo] [--calibrar] [--metricas] [--version-asig tema-asig-v3] [--carpeta DIR] [--contenedor NOMBRE]
//        [--umbral-alto 0.62] [--umbral-bajo 0.52] [--margen 0.05] [--umbral-minimo 0.42]
// Lo normal es llamarlo con scripts/informe-temas.ps1.

const fs = require('fs');
const path = require('path');
const G = require('./guia-estudio.js');
const TA = require('./temas-asignacion.js');
const { escribirXlsx } = require('./xlsx-simple.js');

const RAIZ = path.resolve(__dirname, '..');
const V = require(path.join(RAIZ, 'prompts', 'est-v4', 'validacion.js'));
const UTILES = ['ia:curso-gratis', 'ia:herramienta-gratis', 'ia:webinar-grabado', 'ia:webinar-proximo',
  'curso-gratis', 'herramienta-gratis', 'webinar-grabado', 'webinar-proximo'];

const argv = process.argv.slice(2);
const opcion = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const bandera = (n) => argv.includes(`--${n}`);
const decimal = (v, def) => (/^(0(\.[0-9]+)?|1(\.0+)?)$/.test(String(v)) ? Number(v) : def);
const VERSION_ASIG = opcion('version-asig', 'tema-asig-v3');
if (!TA.VERSIONES.includes(VERSION_ASIG)) throw new Error(`--version-asig: ${TA.VERSIONES.join(' o ')}`);
const V3 = VERSION_ASIG === 'tema-asig-v3';
const O = {
  desde: /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(opcion('desde', '')) ? opcion('desde') : null,
  cuentas: G.cuentasDe(opcion('cuenta', '')),
  extras: argv.flatMap((a, i) => (a === '--tema' && i + 1 < argv.length ? [argv[i + 1]] : [])),
  soloGratis: bandera('solo-gratis'),
  sinModelo: bandera('sin-modelo'),
  calibrar: bandera('calibrar'),
  carpeta: path.resolve(opcion('carpeta', 'C:\\Code\\Davi\\informes-mailhub')),
  contenedor: opcion('contenedor', ''),
  metricas: bandera('metricas'),
  sinGuardar: bandera('sin-guardar'),
  sinPrototipos: bandera('sin-prototipos'),
  alto: decimal(opcion('umbral-alto', ''), V3 ? 0.6 : 0.62),
  bajo: decimal(opcion('umbral-bajo', ''), V3 ? 0.5 : 0.52),
  margen: decimal(opcion('margen', ''), 0.05),
  minimo: decimal(opcion('umbral-minimo', ''), 0.42),
  simVecino: decimal(opcion('sim-vecino', ''), 0.8),
  minPrototipo: /^[0-9]{1,3}$/.test(opcion('min-prototipo', '')) ? Number(opcion('min-prototipo')) : 5,
  emergente: decimal(opcion('umbral-emergente', ''), 0.65),
  maxModelo: /^[0-9]{1,4}$/.test(opcion('max-modelo', '')) ? Number(opcion('max-modelo')) : 300,
  minEmergente: /^[0-9]{1,3}$/.test(opcion('min-emergente', '')) ? Math.max(2, Number(opcion('min-emergente'))) : 4,
};
const log = (m) => process.stdout.write(`${m}\n`);
const norm = (t) => String(t ?? '').normalize('NFKC').toLowerCase();
const html = G.html;

// ---------------------------------------------------------------- taxonomía
function slug(t) {
  return norm(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'tema';
}
const asignador = TA.crear({ G, V, O, version: VERSION_ASIG, extras: O.extras, slug });

let candado = false;
async function conOllama() {
  if (O.sinModelo) return false;
  if (!candado) { await G.tomarCandado(); candado = true; }
  G.refrescarCandado();
  return true;
}

function temaFrecuente(miembros) {
  const c = new Map();
  for (const m of miembros) {
    for (const t of [m.result.tema, ...(m.result.subtemas || [])]) {
      const k = norm(t).trim();
      if (k.length >= 2) c.set(k, (c.get(k) || 0) + (t === m.result.tema ? 2 : 1));
    }
  }
  const [mejor] = [...c.entries()].sort((a, b) => b[1] - a[1]);
  return mejor ? mejor[0].charAt(0).toUpperCase() + mejor[0].slice(1) : 'Tema detectado';
}

// ---------------------------------------------------------------- datos
function cargar() {
  return G.json(`WITH p AS (SELECT ARRAY(SELECT jsonb_array_elements_text(j->'vs')) AS vs, (j->>'desde')::date AS desde, j->'utiles' AS utiles, CASE WHEN jsonb_typeof(j->'cuentas') = 'array' THEN ARRAY(SELECT x::int FROM jsonb_array_elements_text(j->'cuentas') x) END AS cuentas FROM _p),
lim AS (
  SELECT e.id, e.received_at, e.from_name, e.from_addr, e.subject, e.provider, e.message_id, e.account,
         e.tags && ARRAY(SELECT jsonb_array_elements_text(p.utiles)) AS util,
         EXISTS (SELECT 1 FROM mail.study_extractions s WHERE s.email_id = e.id AND s.status = 'extraido' AND s.es_educativo) AS educ,
         'STARRED' = ANY (e.labels) AS star, 'IMPORTANT' = ANY (e.labels) AS imp
    FROM mail.emails e, p
   WHERE 'candidato-papelera' = ANY (e.tags) AND (p.desde IS NULL OR e.received_at >= p.desde) AND (p.cuentas IS NULL OR EXISTS (SELECT 1 FROM mail.accounts a WHERE a.id = ANY (p.cuentas) AND a.provider = e.provider AND a.address = e.account)))
SELECT json_build_object(
  'recursos', (SELECT coalesce(json_agg(json_build_object('id', e.id, 'asunto', left(regexp_replace(coalesce(nullif(e.subject, ''), '(sin asunto)'), '\\s+', ' ', 'g'), 200),
       'de', left(coalesce(nullif(e.from_name, ''), e.from_addr, ''), 80), 'dominio', lower(split_part(coalesce(e.from_addr, ''), '@', 2)),
       'fecha', to_char(e.received_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD'), 'provider', e.provider, 'message_id', e.message_id, 'cuenta', e.account,
       'cuenta_id', (SELECT a.id FROM mail.accounts a WHERE a.provider = e.provider AND a.address = e.account),
       'tags', e.tags, 'result', s.result, 'costo', s.costo, 'nivel', s.nivel, 'tipo', s.tipo_recurso, 'url', s.main_url,
       'emb', s.topic_embedding::text, 'evento', ir.event_date, 'grabacion', ir.recording_url) ORDER BY e.received_at DESC), '[]')
       FROM mail.study_extractions s JOIN mail.emails e ON e.id = s.email_id LEFT JOIN mail.interest_results ir ON ir.email_id = e.id, p
      WHERE (p.desde IS NULL OR e.received_at >= p.desde) AND (p.cuentas IS NULL OR EXISTS (SELECT 1 FROM mail.accounts a WHERE a.id = ANY (p.cuentas) AND a.provider = e.provider AND a.address = e.account)) AND s.prompt_version = ANY (p.vs) AND s.status = 'extraido' AND s.es_educativo AND NOT s.injection),
  'limpieza', (SELECT json_build_object('candidatos', count(*), 'util', count(*) FILTER (WHERE util), 'educ', count(*) FILTER (WHERE educ),
       'star', count(*) FILTER (WHERE star), 'imp', count(*) FILTER (WHERE imp), 'solape', count(*) FILTER (WHERE util OR educ OR star OR imp),
       'lista', coalesce(json_agg(json_build_object('fecha', to_char(received_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD'),
            'de', left(coalesce(nullif(from_name, ''), from_addr, ''), 80),
            'asunto', left(regexp_replace(coalesce(nullif(subject, ''), '(sin asunto)'), '\\s+', ' ', 'g'), 200),
            'id', id, 'provider', provider, 'message_id', message_id, 'cuenta', account, 'util', util, 'educ', educ, 'star', star, 'imp', imp)
            ORDER BY received_at DESC) FILTER (WHERE util OR educ OR star OR imp), '[]')) FROM lim)
);`, { vs: G.VERSIONES, desde: O.desde, utiles: UTILES, cuentas: O.cuentas });
}

// Todos los recursos con vector (sin filtro de cuenta ni fecha): los prototipos de los temas no dependen del alcance,
// así un informe por cuenta y el combinado asignan igual y comparten la caché de verificaciones.
function cargarTodos() {
  return G.json(`SELECT coalesce(json_agg(json_build_object('id', s.email_id, 'emb', s.topic_embedding::text,
      'result', json_build_object('tema', s.result->'tema', 'subtemas', s.result->'subtemas', 'conceptos', s.result->'conceptos'))), '[]')
    FROM mail.study_extractions s
   WHERE s.prompt_version = ANY (ARRAY(SELECT jsonb_array_elements_text((SELECT j FROM _p)->'vs'))) AND s.status = 'extraido'
     AND s.es_educativo AND NOT s.injection AND s.topic_embedding IS NOT NULL;`, { vs: G.VERSIONES })
    .map((r) => ({ id: r.id, result: r.result, vec: G.vector(r.emb) }));
}

const hayTabla = (t) => G.json(`SELECT to_json(to_regclass((SELECT j->>'t' FROM _p)) IS NOT NULL);`, { t }) === true;

// Correcciones del usuario (panel, migración 054) con el vector y el tema del recurso corregido.
function cargarCorrecciones() {
  if (!hayTabla('mail.tema_correcciones')) return new Map();
  const filas = G.json(`SELECT coalesce(json_agg(json_build_object('email_id', c.email_id, 'tema_correcto', c.tema_correcto,
      'emb', s.topic_embedding::text, 'tema', s.result->>'tema', 'subtemas', s.result->'subtemas')), '[]')
    FROM mail.tema_correcciones c LEFT JOIN mail.study_extractions s ON s.email_id = c.email_id;`);
  return new Map(filas.map((f) => [f.email_id, { ...f, vec: G.vector(f.emb), emb: undefined, subtemas: Array.isArray(f.subtemas) ? f.subtemas : [] }]));
}

// Asignación final para la vista Clasificación del panel: se sustituyen las filas de los correos de este informe.
function guardarAsignaciones(todos, recursos, emergentes) {
  if (O.sinGuardar || !hayTabla('mail.tema_asignaciones')) return false;
  const deEmergente = new Set(emergentes.map((e) => e.id));
  const filas = [];
  for (const r of recursos) {
    const asig = r.asig.filter((a) => !deEmergente.has(a.id));
    if (!asig.length) filas.push({ e: r.id, t: 'otros', p: 1, m: r.asig.length ? 'emergente' : 'sin_tema', c: null, s: r.sims?.[0] ?? null });
    asig.forEach((a, i) => filas.push({ e: r.id, t: a.id, p: i + 1, m: a.metodo, c: a.conf ?? null, s: a.sim ?? null }));
  }
  G.psql(`BEGIN;
    INSERT INTO mail.tema_catalogo (tema_id, nombre, version)
      SELECT x->>'id', x->>'nombre', (SELECT j->>'v' FROM _p) FROM jsonb_array_elements((SELECT j->'temas' FROM _p)) x
      ON CONFLICT (tema_id) DO UPDATE SET nombre = EXCLUDED.nombre, version = EXCLUDED.version, actualizado = now();
    DELETE FROM mail.tema_asignaciones WHERE email_id IN (SELECT jsonb_array_elements_text((SELECT j->'todos' FROM _p))::bigint);
    INSERT INTO mail.tema_asignaciones (email_id, tema_id, posicion, metodo, confianza, similitud, version)
      SELECT DISTINCT ON ((f->>'e')::bigint, f->>'t') (f->>'e')::bigint, f->>'t', (f->>'p')::smallint, f->>'m', f->>'c', (f->>'s')::real, (SELECT j->>'v' FROM _p)
        FROM jsonb_array_elements((SELECT j->'filas' FROM _p)) f
       WHERE EXISTS (SELECT 1 FROM mail.emails e WHERE e.id = (f->>'e')::bigint)
       ORDER BY (f->>'e')::bigint, f->>'t', (f->>'p')::smallint;
    COMMIT;`,
  // Todos los temas de la taxonomía, también los que hoy no tienen recursos: el panel debe poder corregir hacia ellos.
  { v: VERSION_ASIG, temas: [...asignador.temas.map((t) => ({ id: t.id, nombre: t.nombre })), { id: 'otros', nombre: 'Otros' }],
    todos: todos.map((r) => r.id), filas });
  return true;
}

// ---------------------------------------------------------------- render HTML
const COSTO_TXT = { gratis: 'gratis', pago: 'pago', desconocido: 'desconocido' };
// En la pestaña de becas el costo dice si la beca es de verdad: «gratis» exige cita literal y ninguna señal de venta (#871).
const TEMA_BECAS = 'becas';
const COSTO_BECA = { gratis: 'beca real/gratuita', pago: 'oferta de pago', desconocido: 'sin confirmar' };
const costoTxt = (costo, idTema) => (idTema === TEMA_BECAS ? COSTO_BECA : COSTO_TXT)[costo];
const METODO_TXT = { terminos: 'términos del tema', 'terminos+similitud': 'términos y similitud', similitud: 'similitud',
  modelo: V3 ? 'verificado por el modelo local (cita literal)' : 'desempate del modelo local', usuario: 'corrección tuya en el panel',
  regla_remitente: 'regla tuya por remitente', provisional: 'similitud (pendiente de verificar)' };
const enlaceRec = (r) => r.url || null;

function filaRecurso(r, idTema, nombres) {
  const otros = r.asig.filter((a) => a.id !== idTema).map((a) => nombres[a.id]).filter(Boolean);
  const metodo = r.asig.find((a) => a.id === idTema)?.metodo;
  const u = enlaceRec(r);
  const correo = G.enlaceCorreo(r);
  const res = r.result;
  const det = [res.subtemas?.length ? `Subtemas: ${res.subtemas.join(', ')}` : '', res.conceptos?.length ? `Conceptos: ${res.conceptos.join(', ')}` : ''].filter(Boolean).join('. ');
  const ideas = (res.ideas_clave || []).map((i) => `<li>${html(i.idea)}</li>`).join('');
  return `<tr class="rec" data-fecha="${html(r.fecha)}" data-costo="${html(r.costo)}" data-tipo="${html(r.tipo)}" data-nivel="${html(r.nivel)}">`
    + `<td>${html(r.fecha)}</td><td>${html(r.de)}</td>`
    + `<td><strong>${u ? `<a href="${html(u)}" rel="noopener noreferrer" target="_blank">${html(r.asunto)}</a>` : html(r.asunto)}</strong>`
    + `${res.tema ? `<div class="nota">${html(res.tema)}${det ? ` · ${html(det)}` : ''}</div>` : ''}`
    + `${ideas ? `<details><summary>Ideas clave</summary><ul>${ideas}</ul></details>` : ''}</td>`
    + `<td>${html(G.TIPO_TXT[r.tipo] || r.tipo)}</td><td class="c-${html(r.costo)}">${costoTxt(r.costo, idTema)}</td><td>${html(G.NIVEL_TXT[r.nivel] || r.nivel)}</td>`
    + `<td>${G.minutosDe(r)} min</td>`
    + `<td>${u ? `<a href="${html(u)}" rel="noopener noreferrer" target="_blank">enlace</a>` : ''}${correo ? ` <a href="${html(correo)}" rel="noopener noreferrer" target="_blank">correo</a>` : ''}`
    + `${r.grabacion ? ` <a href="${html(r.grabacion)}" rel="noopener noreferrer" target="_blank">grabación</a>` : ''}${r.copias > 1 ? ` <span class="nota">(${r.copias} correos)</span>` : ''}</td>`
    + `<td class="nota">${html(otros.join(', '))}${metodo ? `<div title="cómo se asignó">${html(METODO_TXT[metodo] || metodo)}</div>` : ''}</td></tr>`;
}

function tablaRecursos(recs, idTema, nombres) {
  return `<p class="nota"><span class="visibles">${recs.length}</span> de ${recs.length} recursos visibles con los filtros.</p>`
    + '<div class="tabla"><table class="recursos"><thead><tr><th>Fecha</th><th>Remitente</th><th>Recurso</th><th>Tipo</th><th>Costo</th><th>Nivel</th><th>Tiempo</th><th>Enlaces</th><th>También en</th></tr></thead><tbody>'
    + recs.map((r) => filaRecurso(r, idTema, nombres)).join('') + '</tbody></table></div>';
}

const CSS = `*{box-sizing:border-box}body{font-family:system-ui,"Segoe UI",sans-serif;margin:0;color:#1f2328;background:#fff;line-height:1.45}
header{position:sticky;top:0;background:#f6f8fa;border-bottom:1px solid #d0d7de;padding:.6rem 1rem;z-index:2}
h1{font-size:1.25rem;margin:0 0 .3rem}h2{font-size:1.15rem;margin:.4rem 0}h3{font-size:1rem;margin:1rem 0 .3rem}
.controles{display:flex;flex-wrap:wrap;gap:.4rem;margin:.4rem 0}.controles input[type=search]{flex:1 1 260px;padding:.35rem .5rem}
.controles select{padding:.3rem}.tabs{display:flex;flex-wrap:wrap;gap:.25rem}
.tabs button{border:1px solid #d0d7de;background:#fff;border-radius:6px 6px 0 0;padding:.3rem .6rem;cursor:pointer;font-size:.9rem}
.tabs button[aria-selected=true]{background:#0969da;color:#fff;border-color:#0969da}.tabs .n{display:inline-block;min-width:1.4em;margin-left:.3em;padding:0 .3em;border-radius:9px;background:#eaeef2;color:#1f2328;font-size:.8em}
main{padding:.8rem 1rem}.panel[hidden]{display:none}.tabla{overflow-x:auto}
table{border-collapse:collapse;width:100%;margin:.4rem 0;font-size:.9rem}th,td{border:1px solid #d0d7de;padding:.3rem .45rem;text-align:left;vertical-align:top}
th{background:#f6f8fa}tr[hidden]{display:none}.nota{color:#57606a;font-size:.85em}.c-gratis{color:#166534;font-weight:600}.c-pago{color:#9a3412;font-weight:600}
.chips span{display:inline-block;margin:.1rem;padding:.05rem .45rem;border:1px solid #d0d7de;border-radius:10px;font-size:.85em}
details{margin:.2rem 0}summary{cursor:pointer}.desc{max-width:60rem}`;

const JS = `(function(){
var tabs=[].slice.call(document.querySelectorAll('.tabs button'));
var panels=[].slice.call(document.querySelectorAll('.panel'));
function mostrar(id){if(!document.getElementById(id))id='resumen';tabs.forEach(function(b){b.setAttribute('aria-selected',String(b.getAttribute('data-tab')===id));});
panels.forEach(function(p){p.hidden=p.id!==id;});try{history.replaceState(null,'','#'+id);}catch(e){}}
tabs.forEach(function(b){b.addEventListener('click',function(){mostrar(b.getAttribute('data-tab'));});});
var q=document.getElementById('f-texto'),fc=document.getElementById('f-costo'),ft=document.getElementById('f-tipo'),fn=document.getElementById('f-nivel'),fo=document.getElementById('f-orden');
function norm(s){return s.normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase();}
var filas=[].slice.call(document.querySelectorAll('tr.rec'));filas.forEach(function(r){r._t=norm(r.textContent);});
function aplicar(){var w=norm(q.value.trim()).split(/\\s+/).filter(Boolean);
panels.forEach(function(p){var n=0;[].forEach.call(p.querySelectorAll('tr.rec'),function(r){var ok=(!fc.value||r.getAttribute('data-costo')===fc.value)&&(!ft.value||r.getAttribute('data-tipo')===ft.value)&&(!fn.value||r.getAttribute('data-nivel')===fn.value)&&w.every(function(x){return r._t.indexOf(x)>=0;});r.hidden=!ok;if(ok)n++;});
[].forEach.call(p.querySelectorAll('.visibles'),function(v){var t=v.parentNode.nextElementSibling;v.textContent=t?t.querySelectorAll('tr.rec:not([hidden])').length:n;});var b=document.querySelector('.tabs button[data-tab="'+p.id+'"] .n');if(b&&p.hasAttribute('data-recursos'))b.textContent=n;});}
function ordenar(){var asc=fo.value==='asc';[].forEach.call(document.querySelectorAll('table.recursos tbody'),function(tb){var rs=[].slice.call(tb.rows);rs.sort(function(a,b){var x=a.getAttribute('data-fecha'),y=b.getAttribute('data-fecha');return asc?(x<y?-1:x>y?1:0):(x<y?1:x>y?-1:0);});rs.forEach(function(r){tb.appendChild(r);});});}
[q,fc,ft,fn].forEach(function(e){e.addEventListener('input',aplicar);e.addEventListener('change',aplicar);});
fo.addEventListener('change',ordenar);
mostrar((location.hash||'#resumen').slice(1));
})();`;

function render(d) {
  const { temas, otros, recursos, lim, st, fecha } = d;
  const nombres = Object.fromEntries(temas.map((t) => [t.id, t.nombre]));
  const tipos = [...new Set(recursos.map((r) => r.tipo))].sort();
  const pestanas = [{ id: 'resumen', nombre: 'Resumen' }, ...temas.map((t) => ({ id: `t-${t.id}`, nombre: t.nombre, n: t.recursos.length })),
    { id: 'otros', nombre: 'Otros', n: otros.length }, { id: 'limpieza', nombre: 'Limpieza' }];
  const H = [];
  const titulo = `Informe de estudio por temas${G.textoCuentas(O.cuentas)} (${fecha})`;
  H.push('<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`,
    `<meta name="referrer" content="no-referrer"><title>${html(titulo)}</title><style>${CSS}</style></head><body>`,
    `<header><h1>${html(titulo)}</h1><p class="nota">Generado en tu máquina por <code>scripts/informe-temas.ps1</code> (#792) a partir de la guía de estudio (prompts <code>${V.PROMPT_VERSION}</code>, <code>${VERSION_ASIG}</code> y <code>${G.VERSION_TEMA}</code>). Solo para ti: no lo compartas.${O.desde ? ` Correos desde ${html(O.desde)}.` : ''}${O.soloGratis ? ' Solo recursos gratis.' : ''}</p>`,
    '<div class="controles"><input id="f-texto" type="search" placeholder="Buscar (título, remitente, tema, conceptos, ideas…)" aria-label="Buscar">',
    '<select id="f-costo" aria-label="Costo"><option value="">Gratis, pago y desconocido</option><option value="gratis">Solo gratis</option><option value="pago">Solo pago</option><option value="desconocido">Solo sin precio indicado</option></select>',
    `<select id="f-tipo" aria-label="Tipo"><option value="">Todos los tipos</option>${tipos.map((t) => `<option value="${html(t)}">${html(G.TIPO_TXT[t] || t)}</option>`).join('')}</select>`,
    '<select id="f-nivel" aria-label="Nivel"><option value="">Todos los niveles</option><option value="basico">Básico</option><option value="intermedio">Intermedio</option><option value="avanzado">Avanzado</option></select>',
    '<select id="f-orden" aria-label="Orden"><option value="desc">Más recientes primero</option><option value="asc">Más antiguos primero</option></select></div>',
    `<nav class="tabs" role="tablist">${pestanas.map((p) => `<button type="button" role="tab" data-tab="${p.id}">${html(p.nombre)}${p.n !== undefined ? `<span class="n">${p.n}</span>` : ''}</button>`).join('')}</nav></header><main>`);

  // Resumen
  const cuenta = (lista, f) => lista.filter(f).length;
  const porTipo = tipos.map((t) => [G.TIPO_TXT[t] || t, cuenta(recursos, (r) => r.tipo === t)]).sort((a, b) => b[1] - a[1]);
  H.push('<section class="panel" id="resumen"><h2>Resumen</h2>',
    `<p>${recursos.length} recursos únicos (${st.duplicados} duplicados fusionados), ${temas.length} temas y ${otros.length} recursos en «Otros». Un recurso puede aparecer en varios temas.</p>`,
    '<div class="tabla"><table><thead><tr><th>Tema</th><th>Recursos</th><th>Gratis</th><th>Pago</th><th>Desconocido</th><th>Básico</th><th>Intermedio</th><th>Avanzado</th><th>Flashcards</th></tr></thead><tbody>',
    ...[...temas, { id: 'otros', nombre: 'Otros', recursos: otros, flashcards: [] }].map((t) => `<tr><td>${html(t.nombre)}</td><td>${t.recursos.length}</td>`
      + `<td>${cuenta(t.recursos, (r) => r.costo === 'gratis')}</td><td>${cuenta(t.recursos, (r) => r.costo === 'pago')}</td><td>${cuenta(t.recursos, (r) => r.costo === 'desconocido')}</td>`
      + `<td>${cuenta(t.recursos, (r) => r.nivel === 'basico')}</td><td>${cuenta(t.recursos, (r) => r.nivel === 'intermedio')}</td><td>${cuenta(t.recursos, (r) => r.nivel === 'avanzado')}</td><td>${t.flashcards.length}</td></tr>`),
    '</tbody></table></div><h3>Todos los recursos únicos</h3><div class="tabla"><table><thead><tr><th>Concepto</th><th>Cantidad</th></tr></thead><tbody>',
    ...[['Gratis', cuenta(recursos, (r) => r.costo === 'gratis')], ['Pago', cuenta(recursos, (r) => r.costo === 'pago')], ['Sin precio indicado', cuenta(recursos, (r) => r.costo === 'desconocido')],
      ['Nivel básico', cuenta(recursos, (r) => r.nivel === 'basico')], ['Nivel intermedio', cuenta(recursos, (r) => r.nivel === 'intermedio')], ['Nivel avanzado', cuenta(recursos, (r) => r.nivel === 'avanzado')],
      ...porTipo.map(([k, v]) => [`Tipo: ${k}`, v])].map(([k, v]) => `<tr><td>${html(k)}</td><td>${v}</td></tr>`),
    '</tbody></table></div>',
    `<p class="nota">${V3 ? `Asignación (${VERSION_ASIG}, en dos pasos): ${st.metodos['terminos+similitud'] || 0} por un único tema con términos y entre los 3 más parecidos, ${st.metodos.similitud || 0} por similitud clara (≥ ${O.alto} y margen ≥ ${O.margen} sobre el segundo), ${st.metodos.modelo || 0} verificadas por el modelo local con una cita literal del recurso, ${st.metodos.usuario || 0} por corrección tuya, ${st.metodos.regla_remitente || 0} por una regla tuya por remitente y ${st.metodos.provisional || 0} provisionales. Lo que no tiene evidencia va a «Otros». Si un recurso está mal clasificado, corrígelo en el panel (pestaña Clasificación): la corrección manda y sirve de ejemplo para los parecidos.` : `Asignación: ${st.metodos.terminos || 0} por términos del tema, ${st.metodos['terminos+similitud'] || 0} por términos y similitud, ${st.metodos.similitud || 0} solo por similitud y ${st.metodos.modelo || 0} por desempate del modelo local (umbral de similitud ${O.bajo} con términos y ${O.alto} sin ellos).`} Los temas marcados como detectados salen de agrupar por similitud lo que no encajaba. Las ideas, temas y flashcards los redacta un modelo local de 4B: verifícalos en el recurso original.</p>`,
    `<p class="nota">Regenerar: <code>.\\scripts\\informe-temas.ps1${O.cuentas ? ` -Cuenta ${O.cuentas.join(',')}` : ''}</code> (no vuelve a llamar al modelo para lo que ya está en caché); parámetros <code>-Desde AAAA-MM-DD</code>, <code>-Temas 'Nombre=término1, término2'</code>, <code>-SoloGratis</code> y <code>-SinModelo</code>. Para analizar correos nuevos, ejecuta antes <code>.\\scripts\\guia-estudio.ps1</code>.</p></section>`);

  // Temas
  for (const t of temas) {
    H.push(`<section class="panel" id="t-${t.id}" data-recursos hidden><h2>${html(t.nombre)}</h2>`,
      `<p class="desc">${html(t.emergente ? 'Tema detectado en tus correos al agrupar por similitud los recursos que no encajaban en la taxonomía.' : t.descripcion)}</p>`);
    if (t.que_aprender) H.push(`<p class="desc"><strong>Qué aprender.</strong> ${html(t.que_aprender)}</p>`);
    if (t.prerequisitos?.length) H.push(`<p class="desc"><strong>Prerequisitos.</strong> ${t.prerequisitos.map(html).join(', ')}.</p>`);
    if (!t.recursos.length) { H.push('<p>No hay recursos de este tema en el periodo analizado.</p></section>'); continue; }
    if (t.ideas.length) H.push('<h3>Ideas clave</h3><ul>', ...t.ideas.map((i) => `<li>${html(i)}</li>`), '</ul>');
    if (t.conceptos.length) H.push('<h3>Conceptos a estudiar</h3><p class="chips">', ...t.conceptos.map(([c, n]) => `<span>${html(c)}${n > 1 ? ` <small>×${n}</small>` : ''}</span>`), '</p>');
    if (t.id === TEMA_BECAS) {
      for (const [costo, titulo, nota] of [['gratis', 'Becas reales o gratuitas', 'El correo dice que no cuesta nada (cita literal verificada) y no tiene señales de venta.'],
        ['desconocido', 'Sin confirmar', 'El correo no dice el costo: compruébalo en la convocatoria antes de contar con ella.'],
        ['pago', 'Ofertas de pago', 'Becas parciales, descuentos o programas que piden pagar algo: no son becas gratuitas.']]) {
        const recs = t.recursos.filter((r) => r.costo === costo);
        H.push(`<h3>${titulo} (${recs.length})</h3><p class="nota">${nota}</p>`, recs.length ? tablaRecursos(recs, t.id, nombres) : '<p>Ninguno.</p>');
      }
    } else H.push('<h3>Recursos</h3>', tablaRecursos(t.recursos, t.id, nombres));
    if (t.flashcards.length) H.push('<h3>Flashcards</h3>', ...t.flashcards.map((f) => `<details><summary>${html(f.pregunta)}</summary><p>${html(f.respuesta)}</p></details>`));
    H.push('</section>');
  }
  H.push('<section class="panel" id="otros" data-recursos hidden><h2>Otros</h2><p class="desc">Recursos educativos que no encajan en ningún tema de la taxonomía ni en un tema detectado. Añade un tema con <code>-Temas</code> si ves un grupo que te interese.</p>',
    otros.length ? tablaRecursos(otros, null, nombres) : '<p>Ninguno.</p>', '</section>');

  // Limpieza
  const motivos = (x) => [x.util ? 'etiqueta útil' : '', x.educ ? 'extracción educativa' : '', x.star ? 'destacado' : '', x.imp ? 'importante' : ''].filter(Boolean).join(', ');
  H.push('<section class="panel" id="limpieza" hidden><h2>Limpieza</h2>',
    '<p class="desc">Correos con la etiqueta <code>candidato-papelera</code> que además tienen algo que sugiere conservarlos. Este informe no cambia etiquetas ni mueve correos: revisa la lista y rescata lo que quieras antes de limpiar.</p>',
    '<table><thead><tr><th>Concepto</th><th>Correos</th></tr></thead><tbody>',
    ...[['Con candidato-papelera', lim.candidatos], ['· con etiqueta útil (curso-gratis, herramienta-gratis, webinar-grabado, webinar-proximo)', lim.util],
      ['· con extracción educativa en la guía de estudio', lim.educ], ['· destacados (STARRED)', lim.star], ['· importantes (IMPORTANT)', lim.imp],
      ['Con al menos uno de los anteriores (a revisar)', lim.solape]].map(([k, v]) => `<tr><td>${html(k)}</td><td>${v}</td></tr>`),
    '</tbody></table>');
  if (lim.lista.length) {
    H.push('<h3>Correos a revisar antes de limpiar</h3><div class="tabla"><table><thead><tr><th>Fecha</th><th>Remitente</th><th>Asunto</th><th>Motivo</th></tr></thead><tbody>',
      ...lim.lista.map((x) => { const c = G.enlaceCorreo(x); return `<tr><td>${html(x.fecha)}</td><td>${html(x.de)}</td><td>${c ? `<a href="${html(c)}" rel="noopener noreferrer" target="_blank">${html(x.asunto)}</a>` : html(x.asunto)}</td><td>${html(motivos(x))}</td></tr>`; }),
      '</tbody></table></div>');
  }
  H.push('</section></main>', `<script>${JS}</script></body></html>`);
  return H.join('\n');
}

// ---------------------------------------------------------------- Excel
function urlExcel(u) { try { const x = new URL(u); return /^https?:$/.test(x.protocol) && x.href.length <= 2000 ? x.href : null; } catch { return null; } }
function hojas(d) {
  const { temas, otros, recursos, lim } = d;
  const nombres = Object.fromEntries(temas.map((t) => [t.id, t.nombre]));
  const cab = (...c) => c.map((v) => ({ v, estilo: 'cabecera' }));
  const anchos = [11, 26, 60, 16, 12, 12, 9, 40, 9, 30, 30, 50];
  const filaRec = (r, id) => {
    const u = urlExcel(r.url); const c = G.enlaceCorreo(r); const g = r.grabacion ? urlExcel(r.grabacion) : null;
    return [r.fecha, r.de, r.asunto, G.TIPO_TXT[r.tipo] || r.tipo, costoTxt(r.costo, id), G.NIVEL_TXT[r.nivel] || r.nivel, G.minutosDe(r),
      u ? { v: u, enlace: u } : '', c ? { v: 'correo', enlace: c } : '', g ? { v: g, enlace: g } : '',
      r.asig.filter((a) => a.id !== id).map((a) => nombres[a.id]).filter(Boolean).join(', '), [r.result.tema, ...(r.result.conceptos || [])].filter(Boolean).join(', ')];
  };
  const cabRec = cab('Fecha', 'Remitente', 'Recurso', 'Tipo', 'Costo', 'Nivel', 'Minutos', 'Enlace', 'Correo', 'Grabación', 'También en', 'Tema y conceptos');
  const cuenta = (l, f) => l.filter(f).length;
  const resumen = [[{ v: 'Informe de estudio por temas', estilo: 'titulo' }], [], cab('Tema', 'Recursos', 'Gratis', 'Pago', 'Desconocido', 'Básico', 'Intermedio', 'Avanzado', 'Flashcards'),
    ...[...temas, { nombre: 'Otros', recursos: otros, flashcards: [] }].map((t) => [t.nombre, t.recursos.length, cuenta(t.recursos, (r) => r.costo === 'gratis'),
      cuenta(t.recursos, (r) => r.costo === 'pago'), cuenta(t.recursos, (r) => r.costo === 'desconocido'), cuenta(t.recursos, (r) => r.nivel === 'basico'),
      cuenta(t.recursos, (r) => r.nivel === 'intermedio'), cuenta(t.recursos, (r) => r.nivel === 'avanzado'), t.flashcards.length]),
    [], ['Recursos únicos', recursos.length]];
  const lista = [{ nombre: 'Resumen', filas: resumen, anchos: [40, 10, 10, 10, 12, 10, 12, 10, 11], cabecera: null, filtro: null }];
  for (const t of [...temas, { id: null, nombre: 'Otros', recursos: otros, ideas: [], conceptos: [], flashcards: [], descripcion: 'Recursos que no encajan en ningún tema.' }]) {
    const filas = [[{ v: t.nombre, estilo: 'titulo' }],
      ['Descripción', { v: t.emergente ? 'Tema detectado al agrupar por similitud lo que no encajaba en la taxonomía.' : t.descripcion, estilo: 'ajuste' }],
      ['Qué aprender', { v: t.que_aprender || '', estilo: 'ajuste' }],
      ['Ideas clave', { v: (t.ideas || []).map((i) => `• ${i}`).join('\n'), estilo: 'ajuste' }],
      ['Conceptos', { v: (t.conceptos || []).map(([c]) => c).join(', '), estilo: 'ajuste' }], [], cabRec,
      ...t.recursos.map((r) => filaRec(r, t.id))];
    const fin = filas.length - 1;
    if (t.flashcards.length) filas.push([], cab('Pregunta', 'Respuesta'), ...t.flashcards.map((f) => [{ v: f.pregunta, estilo: 'ajuste' }, { v: f.respuesta, estilo: 'ajuste' }]));
    lista.push({ nombre: t.nombre, filas, anchos, cabecera: 6, filtro: { desde: 6, hasta: fin, columnas: 12 } });
  }
  const motivos = (x) => [x.util ? 'etiqueta útil' : '', x.educ ? 'extracción educativa' : '', x.star ? 'destacado' : '', x.imp ? 'importante' : ''].filter(Boolean).join(', ');
  const fl = [[{ v: 'Limpieza: candidato-papelera con algo que conservar', estilo: 'titulo' }], [],
    ['Con candidato-papelera', lim.candidatos], ['Con etiqueta útil', lim.util], ['Con extracción educativa', lim.educ], ['Destacados (STARRED)', lim.star],
    ['Importantes (IMPORTANT)', lim.imp], ['Con al menos uno (a revisar)', lim.solape], [], cab('Fecha', 'Remitente', 'Asunto', 'Motivo'),
    ...lim.lista.map((x) => { const c = G.enlaceCorreo(x); return [x.fecha, x.de, c ? { v: x.asunto, enlace: c } : x.asunto, motivos(x)]; })];
  lista.push({ nombre: 'Limpieza', filas: fl, anchos: [40, 26, 70, 40], cabecera: 9, filtro: { desde: 9, hasta: fl.length - 1, columnas: 4 } });
  return lista;
}

// ---------------------------------------------------------------- main
async function main() {
  G.configurar({ contenedor: O.contenedor || undefined, etiquetaCandado: 'informe-temas #792' });
  if (G.json("SELECT to_json(to_regclass('mail.study_extractions') IS NOT NULL);") !== true) throw new Error('falta la migración 033 (scripts/migrate.ps1)');
  G.comprobarCuentas(O.cuentas);
  const st = { embeddings: 0, dudosos: 0, asigCache: 0, asigModelo: 0, asigErrores: 0, metodos: {}, duplicados: 0, sintesis: { cache: 0, llamadas: 0 }, sinSintesis: 0 };
  const d = cargar();
  const temasTax = asignador.temas;
  const hoy = new Date().toISOString().slice(0, 10);
  let todos = d.recursos.map((r) => ({
    ...r, vec: G.vector(r.emb), emb: undefined, nivel: r.nivel || 'intermedio', costo: r.costo || 'desconocido', tipo: r.tipo || 'otro',
    url: G.urlSegura(r.url), grabacion: G.urlSegura(r.grabacion),
    pasado: (r.tags || []).includes('ia:webinar-vencido') || (r.tipo === 'webinar_en_vivo' && r.evento && r.evento < hoy && !r.grabacion),
  }));
  if (O.soloGratis) todos = todos.filter((r) => r.costo === 'gratis');
  const recursos = G.deduplicar(todos);
  st.duplicados = todos.length - recursos.length;
  const correcciones = cargarCorrecciones();
  const reglas = G.reglasTema();
  const paraPrototipos = V3 && (O.cuentas || O.desde || O.soloGratis) ? cargarTodos() : todos;
  try {
    if (O.calibrar) {
      const conVec = await asignador.prepararVectores(conOllama, st);
      const hist = {};
      const fuertes = {};
      const debiles = {};
      for (const r of recursos) {
        const p = asignador.puntuar(r, temasTax, G.coseno);
        const max = Math.max(...p.map((x) => x.sim ?? -1));
        const k = max < 0 ? 'sin_vector' : (Math.floor(max * 20) / 20).toFixed(2);
        hist[k] = (hist[k] || 0) + 1;
        for (const x of p) { if (x.fuerte) fuertes[x.t.id] = (fuertes[x.t.id] || 0) + 1; if (x.debil) debiles[x.t.id] = (debiles[x.t.id] || 0) + 1; }
      }
      log(`calibración (conteos): recursos=${recursos.length} temas_con_vector=${conVec}/${temasTax.length}`);
      log(`similitud máxima por recurso: ${JSON.stringify(hist)}`);
      log(`términos en tema/subtemas: ${JSON.stringify(fuertes)}`);
      log(`términos en ${V3 ? 'conceptos' : 'conceptos/ideas/asunto'}: ${JSON.stringify(debiles)}`);
      return;
    }
    const conVec = await asignador.asignar(recursos, paraPrototipos, correcciones, conOllama, st, { sinFuga: O.metricas, reglas });
    for (const r of recursos) for (const a of r.asig) st.metodos[a.metodo] = (st.metodos[a.metodo] || 0) + 1;

    // Temas emergentes: grupos por similitud de lo que no encajó.
    // Sin tope de grupos: solo se unen los que superan el umbral, para que un tema detectado sea coherente.
    const sinTema = recursos.filter((r) => !r.asig.length);
    Object.assign(G.O, { maxTemas: Number.MAX_SAFE_INTEGER, umbralTema: O.emergente });
    const grupos = G.agrupar(sinTema.filter((r) => r.vec)).filter((g) => g.length >= O.minEmergente && g.every((r) => r.vec));

    if (O.metricas) {
      const juez = TA.crear({ G, V, O, version: 'tema-asig-v2', slug });
      await juez.prepararVectores(conOllama, null);
      const m = TA.metricas({ recursos, temas: temasTax, juez: juez.temas, refTemas: juez.temas, coseno: G.coseno, correcciones, cuentaDe: (r) => r.cuenta_id });
      m.version = VERSION_ASIG;
      m.temas_con_vector = conVec;
      m.umbrales = { alto: O.alto, bajo: O.bajo, margen: O.margen, minimo: O.minimo, sim_vecino: O.simVecino };
      m.emergentes = { grupos: grupos.length, recursos: grupos.reduce((a, g) => a + g.length, 0) };
      m.otros_tras_emergentes = m.otros.n - m.emergentes.recursos;
      m.prototipos = st.prototipos;
      m.v3 = st.v3 || null;
      m.v2 = V3 ? null : { dudosos: st.dudosos, desempates_cache: st.asigCache, desempates_modelo: st.asigModelo };
      m.correcciones = correcciones.size;
      const ahora = new Date();
      const p2 = (x) => String(x).padStart(2, '0');
      const sello = `${ahora.getFullYear()}-${p2(ahora.getMonth() + 1)}-${p2(ahora.getDate())}-${p2(ahora.getHours())}${p2(ahora.getMinutes())}`;
      fs.mkdirSync(O.carpeta, { recursive: true });
      const f = path.join(O.carpeta, `metricas-temas${G.sufijoCuentas(O.cuentas)}-${VERSION_ASIG}-${sello}.json`);
      fs.writeFileSync(f, JSON.stringify(m, null, 2), 'utf8');
      log(`métricas (${VERSION_ASIG}): recursos=${m.recursos} margen_medio=${m.margen_top1_top2.media} margen_mediana=${m.margen_top1_top2.mediana} otros=${m.otros.n} (${m.otros.pct} %) tras_emergentes=${m.otros_tras_emergentes} multi_tema=${m.multi_tema_pct} %`);
      log(`acuerdo est-v4: ${m.acuerdo_est_v4.primario_pct} % primario, ${m.acuerdo_est_v4.contiene_pct} % contiene (con referencia ${m.acuerdo_est_v4.con_referencia}) | rango según juez: ${JSON.stringify(m.rango_segun_juez)}`);
      log(`modelo: ${JSON.stringify(m.modelo)} | v3: ${JSON.stringify(m.v3)}`);
      log(`archivo: ${f}`);
      return;
    }

    const emergentes = grupos.map((g, i) => ({ id: `emergente-${i + 1}`, nombre: temaFrecuente(g), emergente: true, descripcion: '', miembros: g }));
    for (const e of emergentes) for (const r of e.miembros) r.asig = [{ id: e.id, metodo: 'similitud' }];

    const orden = (a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : a.id - b.id);
    const temas = [];
    for (const t of [...temasTax, ...emergentes]) {
      const recs = recursos.filter((r) => r.asig.some((a) => a.id === t.id)).sort(orden);
      if (!recs.length && !t.semilla_usuario) continue;
      temas.push({ ...t, recursos: recs });
    }
    const otros = recursos.filter((r) => !r.asig.length).sort(orden);
    st.guardadas = guardarAsignaciones(todos, recursos, emergentes);

    // Síntesis por tema (est-tema-v1, en caché): qué aprender, prerequisitos y flashcards.
    for (const t of temas) {
      const porNivel = [...t.recursos].sort((a, b) => (G.NIVEL[a.nivel] - G.NIVEL[b.nivel]) || orden(a, b));
      t.ideas = [];
      for (const r of porNivel) for (const i of r.result.ideas_clave || []) if (t.ideas.length < 12 && !t.ideas.some((x) => V.normalizar(x) === V.normalizar(i.idea))) t.ideas.push(i.idea);
      const c = new Map();
      for (const r of t.recursos) for (const k of r.result.conceptos || []) { const n = V.normalizar(k); const e = c.get(n); if (e) e[1]++; else c.set(n, [k, 1]); }
      t.conceptos = [...c.values()].sort((a, b) => b[1] - a[1]).slice(0, 24);
      let s = null;
      if (t.recursos.length) {
        const soloCache = O.sinModelo;
        if (!soloCache) await conOllama();
        s = await G.sintetizar(t.recursos, st.sintesis, { soloCache });
        if (!s) st.sinSintesis++;
      }
      t.que_aprender = s?.que_aprender || '';
      t.prerequisitos = s?.prerequisitos || [];
      t.flashcards = s?.flashcards || [];
      if (t.emergente && s?.titulo) t.nombre = V.textoCorto(s.titulo, 40) || t.nombre;
    }

    const ahora = new Date();
    const p2 = (x) => String(x).padStart(2, '0');
    const sello = `${ahora.getFullYear()}-${p2(ahora.getMonth() + 1)}-${p2(ahora.getDate())}-${p2(ahora.getHours())}${p2(ahora.getMinutes())}`;
    const datos = { temas, otros, recursos, lim: d.limpieza, st, fecha: `${sello.slice(0, 10)} ${p2(ahora.getHours())}:${p2(ahora.getMinutes())}` };
    fs.mkdirSync(O.carpeta, { recursive: true });
    const suf = G.sufijoCuentas(O.cuentas);
    const fHtml = path.join(O.carpeta, `informe-temas${suf}-${sello}.html`);
    const fXlsx = path.join(O.carpeta, `informe-temas${suf}-${sello}.xlsx`);
    fs.writeFileSync(fHtml, render(datos), 'utf8');
    const nombresHojas = escribirXlsx(fXlsx, hojas(datos));
    const tam = (f) => `${fs.statSync(f).size} B`;
    log(`html: ${fHtml} (${tam(fHtml)}) pestanas=${temas.length + 3}`);
    log(`xlsx: ${fXlsx} (${tam(fXlsx)}) hojas=${nombresHojas.length}`);
    log(`recursos=${recursos.length} duplicados=${st.duplicados} temas=${temas.length} emergentes=${emergentes.length} otros=${otros.length}`);
    log(`por tema: ${temas.map((t) => `${t.id}=${t.recursos.length}`).join(' ')}`);
    log(V3 ? `asignación (${VERSION_ASIG}): ${JSON.stringify(st.metodos)} ${JSON.stringify(st.v3)} correcciones=${correcciones.size} reglas_remitente=${reglas.size} guardadas=${st.guardadas}`
      : `asignación: ${JSON.stringify(st.metodos)} dudosos=${st.dudosos} desempates_cache=${st.asigCache} desempates_modelo=${st.asigModelo} errores=${st.asigErrores}`);
    log(`síntesis: llamadas=${st.sintesis.llamadas} cache=${st.sintesis.cache} sin_sintesis=${st.sinSintesis} | vectores de temas nuevos=${st.embeddings}`);
    const l = d.limpieza;
    log(`limpieza: candidato_papelera=${l.candidatos} util=${l.util} educativa=${l.educ} starred=${l.star} important=${l.imp} a_revisar=${l.solape}`);
  } finally {
    G.cerrarRele();
    if (candado) G.soltarCandado();
  }
}

main().catch((e) => { G.cerrarRele(); if (candado) G.soltarCandado(); process.stderr.write(`error: ${e.message}\n`); process.exit(1); });
