#!/usr/bin/env node
'use strict';
// Evaluación de la taxonomía del tramo 17 (#958): clasifica la MISMA muestra del correo ya guardado con dos versiones del
// prompt (por defecto tax-v2 y tax-v3), cada una con su num_ctx, su entrada y su validación, y compara. Solo lee la base
// (SET ROLE mail_app) y nunca guarda resultados: no cambia etiquetas, ni mail.taxonomy_results, ni encola acciones.
// Privacidad: la consola y el archivo de salida solo llevan números (conteos, porcentajes, tokens, tiempos) y nombres de
// etiquetas de la taxonomía; nunca asuntos, cuerpos, remitentes, direcciones, dominios, citas ni carpetas.
// Recursos: una petición a la vez por el relé de scripts/guia-estudio.js, con el candado C:\Code\Davi\ollama-en-uso.txt
// y el lease «taxonomia» de 17 (mail.try_lease_exclusivo, 038) en cada lote: mientras tanto 16 y 17 esperan, y entre
// lotes se suelta para que sigan. No empieza con menos de --memoria-min GB de memoria comprometida libre en Windows.
//   node scripts/evaluar-taxonomia.js [--muestra 120] [--versiones tax-v2,tax-v3] [--lote 5] [--pausa 20]
//        [--salida evidencias/958/metricas.json] [--memoria-min 1] [--medir] [--contenedor NOMBRE]
//   --medir: solo mide los tokens del prompt de sistema de cada versión y la recarga del modelo al cambiar num_ctx.

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const G = require('./guia-estudio');
const T17 = require('./generar-workflow-17');

const RAIZ = path.resolve(__dirname, '..');
const opcion = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : d; };
const entero = (v, min, max, def) => (/^[0-9]+$/.test(String(v)) ? Math.min(Math.max(Number(v), min), max) : def);
const O = {
  muestra: entero(opcion('muestra', '120'), 1, 2000, 120),
  versiones: String(opcion('versiones', 'tax-v2,tax-v3')).split(','),
  lote: entero(opcion('lote', '5'), 1, 20, 5),
  pausa: entero(opcion('pausa', '20'), 0, 600, 20),
  salida: opcion('salida', ''),
  memoriaMin: Number(opcion('memoria-min', '1')),
  medir: process.argv.includes('--medir'),
  // --guardada: de qué versiones guardadas sale la muestra; --hasta: solo resultados guardados antes de ese instante (ISO),
  // para repetir una muestra anterior aunque luego se hayan guardado más.
  guardada: String(opcion('guardada', 'tax-v1,tax-v2')).split(','),
  hasta: /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(opcion('hasta', '')) ? opcion('hasta') : null,
};
if (!O.guardada.every((v) => /^tax-v[0-9]+$/.test(v))) throw new Error('--guardada: tax-vN separadas por comas');
if (!O.versiones.every((v) => /^tax-v[0-9]+$/.test(v) && fs.existsSync(path.join(RAIZ, 'prompts', v)))) throw new Error('--versiones: tax-vN separadas por comas');
const log = (m) => process.stdout.write(`${m}\n`);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// Cada versión como la ejecuta 17: su prompt, su esquema, su entrada, su validación y su num_ctx.
function cargarVersion(v) {
  const dir = path.join(RAIZ, 'prompts', v);
  const leer = (a) => fs.readFileSync(path.join(dir, a), 'utf8').replace(/\r\n/g, '\n');
  let sistema;
  let esquema;
  let codigo;
  if (v === T17.VERSION) {
    const p = T17.promptTax();
    ({ sistema, esquema } = p);
    codigo = T17.codigoValidacion(p.etiquetas);
  } else {
    sistema = leer('sistema.txt');
    esquema = JSON.parse(leer('esquema.json'));
    codigo = leer('validacion.js');
    // Desde tax-v3, validacion.js no lleva el mapa de etiquetas: sale de su taxonomia.json, como en el generador.
    if (fs.existsSync(path.join(dir, 'taxonomia.json'))) {
      const t = JSON.parse(leer('taxonomia.json'));
      const mapa = Object.fromEntries(t.categorias.flatMap((c) => c.subcategorias).filter((s) => s.decide === 'ia').map((s) => [s.id, s.nombre]));
      codigo = `const ETIQUETAS = ${JSON.stringify(mapa)};\n${codigo.replace(/^'use strict';\n/, '')}`;
    }
  }
  const ctx = vm.createContext({});
  vm.runInContext(`${codigo}\n;globalThis.__m = { construirEntrada, validar, PROMPT_VERSION };`, ctx);
  if (ctx.__m.PROMPT_VERSION !== v) throw new Error(`${v}: validacion.js es de ${ctx.__m.PROMPT_VERSION}`);
  // num_ctx 8192 para todas (el de 16 y 17 desde #958): con uno distinto por versión, Ollama recargaría el modelo en cada
  // cambio. tax-v2 nunca llegó a llenar 4096, así que no cambia su resultado.
  return { version: v, sistema, esquema, numCtx: 8192, ...ctx.__m };
}

function memoriaLibreGb() {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory'], { encoding: 'utf8', windowsHide: true });
  const kb = Number(String(r.stdout || '').trim());
  return Number.isFinite(kb) && kb > 0 ? kb / 1048576 : os.freemem() / 1073741824;
}

async function pedir(ver, usuario, numPredict = 384) {
  const r = await G.pedirOllama('/api/chat', {
    model: 'qwen3.5:4b', think: false, stream: false, keep_alive: '2m', format: ver.esquema,
    options: { temperature: 0.1, num_ctx: ver.numCtx, num_predict: numPredict },
    messages: [{ role: 'system', content: ver.sistema }, { role: 'user', content: usuario }],
  });
  const d = r.data || {};
  return {
    ok: r.ok, status: r.status, contenido: String(d.message?.content ?? ''), done: d.done_reason ?? null,
    prompt: d.prompt_eval_count ?? null, salida: d.eval_count ?? null,
    ms: Number.isFinite(d.total_duration) ? d.total_duration / 1e6 : r.ms, cargaMs: Number.isFinite(d.load_duration) ? d.load_duration / 1e6 : 0,
  };
}

// Con la máquina cargada, docker exec de psql puede no responder: hasta 3 intentos con 15 s de pausa.
function conReintentos(fn) {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (e) {
      if (i >= 3) throw e;
      log(`psql falló (${String(e.message).slice(0, 60)}); reintento ${i} de 2 en 15 s`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
    }
  }
}
// Lease «taxonomia» de 17: con él, ni 17 ni 16 mandan nada a Ollama. inicio identifica esta toma para soltarla.
function tomarLease() {
  return conReintentos(() => G.json("SELECT to_json(t) FROM (SELECT mail.try_lease_exclusivo('taxonomia', 15, ARRAY['orquestador_lotes', 'interesantes']) AS tomado, now()::text AS inicio) t;"));
}
function soltarLease(inicio) {
  conReintentos(() => G.psql("UPDATE mail.batch_runs SET lease_until = now(), last_finished = now() WHERE name = 'taxonomia' AND last_started = ((SELECT j FROM _p)->>'inicio')::timestamptz;", { inicio }));
}
async function conLease(fn) {
  for (let i = 0; ; i++) {
    const l = tomarLease();
    if (l?.tomado) {
      try { return await fn(); } finally { soltarLease(l.inicio); }
    }
    if (i >= 60) throw new Error('el lease taxonomia (o el de 13 o 16) sigue ocupado tras 30 min');
    await dormir(30000);
  }
}

// Muestra fija (orden por md5 del id): correo ya clasificado por la IA de 17 (por defecto tax-v1 o tax-v2), no borrado
// en Gmail. venta: alguna señal fuerte o débil de mail.promo_patterns, promoción según la base o categoría Promociones.
function muestra(n) {
  return G.json(`SELECT coalesce(json_agg(x), '[]') FROM (
  SELECT e.id AS email_id, e.provider, e.subject, e.from_name, e.from_addr, left(coalesce(e.body_text, e.snippet, ''), 6000) AS body_text,
         mail.email_promo_senales(e) && ARRAY(SELECT p.senal FROM mail.promo_patterns p WHERE p.activo AND p.fuerza IN ('fuerte', 'debil'))
           OR mail.email_is_promo(e) OR coalesce('CATEGORY_PROMOTIONS' = ANY (e.labels), false) AS venta,
         jsonb_build_object(
             'proveedor', e.provider,
             'dominio', mail.email_domain(e.from_addr),
             'lista', coalesce(e.raw->'headers'->>'list-unsubscribe', '') <> '' OR coalesce(e.raw->'headers'->>'list-id', '') <> '',
             'categoria_gmail', (SELECT l FROM unnest(e.labels) l WHERE l LIKE 'CATEGORY\\_%' ORDER BY l LIMIT 1),
             'automatico', lower(split_part(coalesce(e.from_addr, ''), '@', 1)) ~ '(no-?reply|do-?not-?reply|notific|notify|alert|mailer|bounce)') AS senales,
         mail.taxonomy_det(e) AS det, mail.email_is_promo(e) AS promo, r.prompt_version AS guardada, r.labels AS guardadas
    FROM mail.taxonomy_results r JOIN mail.emails e ON e.id = r.email_id
   WHERE r.status = 'clasificado' AND r.prompt_version IN (SELECT jsonb_array_elements_text((SELECT j FROM _p)->'guardada'))
     AND ((SELECT j FROM _p)->>'hasta' IS NULL OR r.updated_at < ((SELECT j FROM _p)->>'hasta')::timestamptz)
     AND NOT EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id)
   ORDER BY md5(e.id::text || '-958') LIMIT ((SELECT j FROM _p)->>'n')::int) x;`, { n, guardada: O.guardada, hasta: O.hasta });
}

const EDU = ['03 EDUCACIÓN/Cursos', '03 EDUCACIÓN/Cursos gratis', '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars', '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente'];
const MARKETING = '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones';
const SIN = '10 ARCHIVO Y CONTROL/Sin clasificar';
const NOTIF = '10 ARCHIVO Y CONTROL/Notificaciones automáticas';
// Contextos concretos que mandan sobre Marketing (#965), por id y por etiqueta.
const CONCRETOS_ID = ['finanzas_pagos', 'compras_facturas', 'compras_pedidos', 'compras_reservas', 'cuentas_suscripciones',
  'trabajo_empleo_actual', 'trabajo_recursos_humanos', 'trabajo_carrera'];
const CONCRETAS = ['05 FINANZAS/Pagos', '06 COMPRAS Y SERVICIOS/Facturas', '06 COMPRAS Y SERVICIOS/Pedidos y envíos', '06 COMPRAS Y SERVICIOS/Reservas',
  '07 CUENTAS Y SEGURIDAD/Suscripciones digitales', '02 TRABAJO/Empleo actual', '02 TRABAJO/Recursos humanos', '02 TRABAJO/Carrera profesional'];
// Las etiquetas finales como mail.taxonomy_labels (047): deterministas + IA (sin 01) + promoción disfrazada + Sin clasificar.
function finales(det, ia, promo) {
  let r = [...new Set([...det, ...ia.filter((l) => !/^01 /.test(l))])];
  if (promo && r.some((x) => EDU.includes(x)) && !r.some((x) => ['05 FINANZAS/Pagos', '06 COMPRAS Y SERVICIOS/Facturas', '06 COMPRAS Y SERVICIOS/Pedidos y envíos'].includes(x))) {
    r = [...r.filter((x) => !EDU.includes(x)), MARKETING];
  }
  if (!r.some((x) => !/^01 /.test(x))) r.push(SIN);
  return [...new Set(r)].sort();
}

const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
const media = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const p95 = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(0.95 * xs.length))] : null);
const contar = (lista) => lista.reduce((m, k) => { m[k] = (m[k] || 0) + 1; return m; }, {});
const ordenar = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));

function resumir(ver, filas) {
  const ok = filas.filter((f) => f.valido);
  const ms = filas.filter((f) => f.ms != null).map((f) => f.ms);
  const sinCtx = (f) => !f.final.some((x) => /^0[2-9] /.test(x));
  return {
    version: ver.version, num_ctx: ver.numCtx, correos: filas.length,
    error_http: filas.filter((f) => !f.http).length,
    json_no_valido: filas.filter((f) => f.http && !f.valido).length,
    done_reason_length: filas.filter((f) => f.done === 'length').length,
    ia_sin_contexto_pct: pct(ok.filter((f) => !f.ia.length).length, ok.length),
    final_sin_clasificar_pct: pct(ok.filter((f) => f.final.includes(SIN)).length, ok.length),
    final_sin_contexto_02_09_pct: pct(ok.filter(sinCtx).length, ok.length),
    final_notificaciones_pct: pct(ok.filter((f) => f.final.includes(NOTIF)).length, ok.length),
    final_marketing_pct: pct(ok.filter((f) => f.final.includes(MARKETING)).length, ok.length),
    // #965: Marketing puesto por la IA, cuántos sin ninguna señal de venta y cuántos junto a un contexto concreto.
    marketing_ia: ok.filter((f) => f.ia.includes(MARKETING)).length,
    marketing_ia_pct: pct(ok.filter((f) => f.ia.includes(MARKETING)).length, ok.length),
    marketing_ia_sin_venta_pct: pct(ok.filter((f) => f.ia.includes(MARKETING) && !f.venta).length, ok.filter((f) => f.ia.includes(MARKETING)).length),
    marketing_con_concreto: ok.filter((f) => f.ia.includes(MARKETING) && f.ia.some((x) => CONCRETAS.includes(x))).length,
    marketing_con_concreto_antes_de_validar: ok.filter((f) => f.iaBruto.includes('info_marketing') && f.iaBruto.some((x) => CONCRETOS_ID.includes(x))).length,
    marketing_outlook: ok.filter((f) => f.ia.includes(MARKETING) && f.outlook).length,
    etiquetas_ia: ordenar(contar(ok.flatMap((f) => f.ia))),
    categoria_final: ordenar(contar(ok.flatMap((f) => [...new Set(f.final.map((x) => x.slice(0, 2)))]))),
    descartes: ordenar(contar(ok.flatMap((f) => f.errores.map((e) => e.replace(/:.*$/, ''))))),
    // Correos que mailhub ve como promoción disfrazada y que el modelo puso en Educación (antes de la validación).
    promo_con_educacion_ia: ok.filter((f) => f.promo && f.iaBruto.some((x) => /^edu_/.test(x))).length,
    promo_total: ok.filter((f) => f.promo).length,
    pide_respuesta: ok.filter((f) => f.pide).length,
    inyeccion: ok.filter((f) => f.inyeccion).length,
    recortados: ok.filter((f) => f.recortado).length,
    tokens_entrada_media: media(filas.filter((f) => f.prompt != null).map((f) => f.prompt)),
    tokens_entrada_p95: p95(filas.filter((f) => f.prompt != null).map((f) => f.prompt)),
    tokens_entrada_max: filas.reduce((m, f) => Math.max(m, f.prompt ?? 0), 0),
    tokens_salida_media: media(filas.filter((f) => f.salida != null).map((f) => f.salida)),
    tokens_salida_max: filas.reduce((m, f) => Math.max(m, f.salida ?? 0), 0),
    s_por_correo_media: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length / 100) / 10 : null,
    s_por_correo_p95: ms.length ? Math.round(p95(ms) / 100) / 10 : null,
    recargas_modelo: filas.filter((f) => f.cargaMs > 1000).length,
    // Plausibilidad sin mirar el correo: por etiqueta de la IA, cuántos tienen cada señal independiente del modelo
    // (lista de correo, categoría de Gmail, remitente automático, patrones de promoción de la base, Outlook).
    senales_por_etiqueta: Object.fromEntries([...new Set(ok.flatMap((f) => f.ia))].sort().map((et) => {
      const con = ok.filter((f) => f.ia.includes(et));
      const n = (fn) => con.filter(fn).length;
      return [et, { correos: con.length, lista: n((f) => f.senales.lista), gmail_promociones: n((f) => f.senales.cat === 'CATEGORY_PROMOTIONS'),
        gmail_notificaciones: n((f) => f.senales.cat === 'CATEGORY_UPDATES'), gmail_principal: n((f) => f.senales.cat === 'CATEGORY_PERSONAL'),
        automatico: n((f) => f.senales.auto), promo_base: n((f) => f.promo), outlook: n((f) => f.outlook) }];
    })),
  };
}

async function medir(versiones) {
  const out = {};
  await conLease(async () => {
    for (const v of versiones) {
      const r = await pedir(v, 'Responde {}', 1);
      out[v.version] = { tokens_sistema_aprox: r.prompt, caracteres_sistema: v.sistema.length, num_ctx: v.numCtx, carga_ms: Math.round(r.cargaMs), ok: r.ok };
    }
    // Recarga al volver al num_ctx de la primera.
    const r = await pedir(versiones[0], 'Responde {}', 1);
    out.recarga_al_volver_ms = Math.round(r.cargaMs);
  });
  return out;
}

async function main() {
  const libre = memoriaLibreGb();
  log(`memoria comprometida libre: ${libre.toFixed(2)} GB`);
  if (libre < O.memoriaMin) throw new Error(`menos de ${O.memoriaMin} GB libres: no empiezo (cierra programas o espera)`);
  const versiones = O.versiones.map(cargarVersion);
  G.configurar({ contenedor: opcion('contenedor', ''), etiquetaCandado: 'evaluar-taxonomia #958' });
  await G.tomarCandado();
  try {
    const ps = await G.pedirOllama('/api/ps', null, 30000);
    if (!ps.ok) throw new Error(`no llego a Ollama: ${ps.error}`);
    if (O.medir) {
      const m = await medir(versiones);
      log(JSON.stringify(m, null, 2));
      return;
    }
    const correos = muestra(O.muestra);
    log(`muestra: ${correos.length} correos (${Object.entries(contar(correos.map((c) => c.provider))).map(([k, v]) => `${k} ${v}`).join(', ')}; guardados con ${Object.entries(contar(correos.map((c) => c.guardada))).map(([k, v]) => `${k} ${v}`).join(', ')})`);
    const filas = Object.fromEntries(versiones.map((v) => [v.version, []]));
    const t0 = Date.now();
    for (let i = 0; i < correos.length; i += O.lote) {
      const lote = correos.slice(i, i + O.lote);
      if (memoriaLibreGb() < O.memoriaMin * 0.8) throw new Error('la memoria libre ha bajado del mínimo: paro (lo hecho se resume)');
      await conLease(async () => {
        for (const v of versiones) {
          for (const e of lote) {
            const entrada = v.construirEntrada({ ...e, intentos: 1 });
            const r = await pedir(v, entrada.texto);
            G.refrescarCandado();
            let salida = null;
            try { salida = JSON.parse(r.contenido); } catch { salida = null; }
            const fila = { http: r.ok && r.status === 200, valido: false, done: r.done, prompt: r.prompt, salida: r.salida, ms: r.ms, cargaMs: r.cargaMs,
              ia: [], iaBruto: [], errores: [], final: [], promo: e.promo === true, venta: e.venta === true, pide: false, inyeccion: false, recortado: Boolean(entrada.recorte?.recortado),
              senales: { lista: e.senales?.lista === true, cat: e.senales?.categoria_gmail ?? null, auto: e.senales?.automatico === true }, outlook: e.provider === 'outlook' };
            if (fila.http && salida) {
              const val = v.validar(salida, entrada);
              fila.valido = true;
              fila.ia = val.labels;
              fila.iaBruto = (Array.isArray(salida.contexto) ? salida.contexto : []).map((c) => String(c?.etiqueta ?? ''));
              fila.errores = val.result.errores;
              fila.pide = val.pide_respuesta;
              fila.inyeccion = val.injection;
              fila.final = finales(e.det || [], val.labels, e.promo === true);
            }
            filas[v.version].push(fila);
          }
        }
      });
      const hechos = Math.min(i + O.lote, correos.length);
      log(`${hechos}/${correos.length} correos (${Math.round((Date.now() - t0) / 1000)} s)`);
      if (hechos < correos.length && O.pausa) await dormir(O.pausa * 1000);
    }
    const res = { generado: new Date().toISOString(), muestra: correos.length, versiones: versiones.map((v) => resumir(v, filas[v.version])) };
    // Acuerdo entre versiones (mismo conjunto de etiquetas de la IA y mismas categorías finales), solo con ambas válidas.
    if (versiones.length === 2) {
      const [a, b] = versiones.map((v) => filas[v.version]);
      const pares = a.map((x, k) => [x, b[k]]).filter(([x, y]) => x.valido && y.valido);
      const igual = (p, q) => JSON.stringify([...p].sort()) === JSON.stringify([...q].sort());
      const cat = (f) => [...new Set(f.final.map((x) => x.slice(0, 2)))];
      res.acuerdo = { pares: pares.length, mismas_etiquetas_ia_pct: pct(pares.filter(([x, y]) => igual(x.ia, y.ia)).length, pares.length),
        mismas_categorias_finales_pct: pct(pares.filter(([x, y]) => igual(cat(x), cat(y))).length, pares.length),
        de_sin_contexto_a_contexto: pares.filter(([x, y]) => !x.final.some((z) => /^0[2-9] /.test(z)) && y.final.some((z) => /^0[2-9] /.test(z))).length,
        de_contexto_a_sin_contexto: pares.filter(([x, y]) => x.final.some((z) => /^0[2-9] /.test(z)) && !y.final.some((z) => /^0[2-9] /.test(z))).length };
    }
    res.correcciones_usuario = G.json('SELECT to_json(count(*)) FROM mail.tema_correcciones;');
    res.duracion_s = Math.round((Date.now() - t0) / 1000);
    const texto = JSON.stringify(res, null, 2);
    if (/@|https?:\/\//.test(texto)) throw new Error('la salida contiene algo que parece una dirección o un enlace: no la escribo');
    if (O.salida) {
      fs.mkdirSync(path.dirname(path.resolve(O.salida)), { recursive: true });
      fs.writeFileSync(path.resolve(O.salida), `${texto}\n`);
      log(`escrito ${O.salida}`);
    }
    log(texto);
  } finally {
    G.cerrarRele();
    G.soltarCandado();
  }
}

main().catch((e) => { G.cerrarRele(); G.soltarCandado(); process.stderr.write(`error: ${e.message}\n`); process.exit(1); });
