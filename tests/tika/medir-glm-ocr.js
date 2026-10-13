#!/usr/bin/env node
// Medición de la fase de OCR de 10 con el glm-ocr del stack (#602): cada página fake se prepara como la recibe glm-ocr
// (GraphicsMagick, JPEG calidad 90, lado mayor 1600) y se envía con el cuerpo que arma el nodo «Preparar OCR» del
// workflow 10 de este checkout; la respuesta pasa por el nodo «Juntar texto» real. Así se mide lo que guardaría 10,
// sin n8n ni Postgres. Las variantes cambian las opciones de Ollama para comparar.
//
// Modo suave: una petición a la vez, --pausa ms entre peticiones, keep_alive 30 s y 0 en la última. Respeta el candado
// ../ollama-en-uso.txt (espera si hay uno ajeno de menos de 30 min) y no empieza si hay un modelo cargado. Corre en un
// contenedor suelto de la imagen de n8n (node y gm) unido a la red interna de Ollama; nada sale de la máquina.
//
// Uso: node tests/tika/medir-glm-ocr.js --manifiesto <manifiesto.json> --binarios <dir> [--ids a,b,c]
//        [--variantes flujo,repeat_penalty=1.1,...] [--pausa 3000] [--workflow <10.json>] [--salida <resultados.json>]
//   El manifiesto es el de #555 (tests/fixtures/eval-ocr/manifiesto.json, elementos {id, archivo, mime, verdad.texto}).
//   Variantes: «flujo» es el cuerpo de «Preparar OCR» tal cual; «clave=valor[;clave=valor]» lo cambia en options
//   (valor JSON: repeat_penalty=1.1, num_predict=512, stop=["x"]); «sin:clave» quita esa opción.
'use strict';

const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const RAIZ = path.resolve(__dirname, '..', '..');
const argumento = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const DENTRO = process.argv.includes('--dentro');
const IMAGEN_N8N = `docker.n8n.io/n8nio/n8n:${process.env.N8N_VERSION || '2.42.6'}`;
const OLLAMA_REAL = 'mailhub-ollama-1';
const CANDADO = path.resolve(RAIZ, '..', 'ollama-en-uso.txt');
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Nodos del workflow 10 con Node ------------------------------------------------------------------------------
function nodos10(archivo) {
  const w = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  const codigo = (n) => w.nodes.find((x) => x.name === n).parameters.jsCode;
  const cfg = new Function('$input', '$', codigo('Config'))({ first: () => ({ json: { modo: 'ocr' } }) }, () => ({ isExecuted: false }))[0].json;
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const preparar = new AsyncFunction('$', '$input', codigo('Preparar OCR'));
  const juntar = new Function('$', '$input', codigo('Juntar texto'));
  const $ = (paginas, reservados = []) => (n) => {
    if (n === 'Config') return { first: () => ({ json: cfg }) };
    if (n === 'Según las páginas') return { all: () => paginas };
    if (n === 'Reservar escaneos') return { all: () => reservados };
    if (n === '¿Página legible?') return { all: () => [] };
    throw new Error(`nodo no simulado: ${n}`);
  };
  return {
    cfg,
    // lastError: el de la fila reservada (el intento anterior), que decide el tope de la página.
    async cuerpo(meta, jpeg, lastError = null) {
      const ctx = { helpers: { getBinaryDataBuffer: async () => jpeg } };
      const items = [{ json: {}, binary: { data: { mimeType: 'image/jpeg' } }, pairedItem: { item: 0 } }];
      const [r] = await preparar.call(ctx, $([{ json: meta }], [{ json: { id: meta.id, last_error: lastError } }]), { all: () => items });
      return { ...r.json.cuerpo, tope: r.json.tope };
    },
    cerrar(meta, respuesta) {
      return juntar($([]), { all: () => [{ json: { ...meta, respuesta: { statusCode: 200, body: respuesta } } }] })[0].json.cierre;
    },
  };
}

// --- Páginas: imágenes de página de un PDF fake (FlateDecode gris) o la propia imagen -----------------------------
function paginasDe(datos, mime) {
  if (mime !== 'application/pdf') return [{ formato: mime, datos }];
  const s = datos.toString('latin1');
  const paginas = [];
  const re = /\/Width (\d+)[\s\S]*?\/Height (\d+)[\s\S]*?stream\r?\n/g;
  let m;
  while ((m = re.exec(s))) {
    const ini = m.index + m[0].length;
    const fin = s.indexOf('endstream', ini);
    const px = zlib.inflateSync(datos.subarray(ini, fin));
    const [w, h] = [Number(m[1]), Number(m[2])];
    if (px.length < w * h) continue;
    paginas.push({ formato: 'pgm', datos: Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`, 'latin1'), px.subarray(0, w * h)]) });
  }
  return paginas;
}
function aJpeg(pagina, lado) {
  const r = spawnSync('gm', ['convert', pagina.formato === 'pgm' ? 'pgm:-' : '-', '-resize', `${lado}x${lado}>`, '-quality', '90', 'jpeg:-'],
    { input: pagina.datos, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`gm: ${r.stderr}`);
  return r.stdout;
}

// --- Métricas ----------------------------------------------------------------------------------------------------
const normalizar = (t) => String(t ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
function levenshtein(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const cer = (obtenido, verdad) => { const v = normalizar(verdad); return v.length ? levenshtein(normalizar(obtenido), v) / v.length : null; };

function variante(nombre, cuerpo) {
  const c = JSON.parse(JSON.stringify(cuerpo));
  if (nombre === 'flujo') return c;
  for (const parte of nombre.split(';')) {
    if (parte.startsWith('sin:')) { delete c.options[parte.slice(4)]; continue; }
    const i = parte.indexOf('=');
    c.options[parte.slice(0, i)] = JSON.parse(parte.slice(i + 1));
  }
  return c;
}

async function dentro() {
  const man = JSON.parse(fs.readFileSync('/man/manifiesto.json', 'utf8'));
  const ids = (argumento('--ids') || '').split(',').filter(Boolean);
  const elementos = man.elementos.filter((e) => !ids.length || ids.includes(e.id));
  const variantes = (argumento('--variantes') || 'flujo').split(',');
  const pausa = Number(argumento('--pausa') || 3000);
  const n10 = nodos10('/wf/10.json');
  const url = `http://${OLLAMA_REAL}:11434/api/chat`;
  const peticiones = [];
  for (const e of elementos) {
    const paginas = paginasDe(fs.readFileSync(path.join('/datos', e.archivo)), e.mime);
    e.jpegs = paginas.map((p) => aJpeg(p, n10.cfg.lado_max_ocr));
    e.jpegs.forEach((j, k) => peticiones.push({ e, k }));
  }
  const total = variantes.length * peticiones.length;
  const resultados = [];
  let n = 0;
  for (const v of variantes) {
    for (const { e, k } of peticiones) {
      n++;
      const meta = { id: n, pagina: k + 1, attempts: 1, tipo: e.mime === 'application/pdf' ? 'pdf' : 'jpeg', pages: e.jpegs.length, paginas_ocr: e.jpegs.length };
      const pedir = async (lastError) => {
        const { tope, ...cuerpo } = variante(v, await n10.cuerpo(meta, e.jpegs[k], lastError));
        cuerpo.keep_alive = n === total ? 0 : '30s';
        const t = Date.now();
        let r;
        try {
          const resp = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo), signal: AbortSignal.timeout(n10.cfg.timeout_ocr_ms) });
          r = await resp.json();
        } catch (err) { r = { error: err.message }; }
        const ms = Date.now() - t;
        return { r, ms, cuerpo, cierre: r.message ? n10.cerrar({ ...meta, tope: cuerpo.options.num_predict }, r) : null };
      };
      let { r, ms, cuerpo, cierre } = await pedir(null);
      // 10 la devuelve a la cola para leerla con el tope completo: la siguiente ronda, aquí mismo.
      let releida = null;
      if (cierre?.status === 'clean' && n10.cfg.marca_tope_ocr && String(cierre.error).includes(n10.cfg.marca_tope_ocr)) {
        releida = { ms, eval_count: r.eval_count, error: cierre.error };
        await dormir(pausa);
        ({ r, ms, cuerpo, cierre } = await pedir(cierre.error));
        ms += releida.ms;
      }
      const fila = {
        variante: v, id: e.id, pagina: k + 1, ms, releida, done_reason: r.done_reason, eval_count: r.eval_count, prompt_eval_count: r.prompt_eval_count,
        // Con la petición entera (imagen incluida): eval_duration de este Ollama no sirve para medir la generación.
        tokens_s: r.eval_count && ms ? +(r.eval_count / (ms / 1000)).toFixed(1) : null, load_ms: r.load_duration ? Math.round(r.load_duration / 1e6) : null,
        opciones: cuerpo.options, crudo: r.message?.content ?? null, error: r.error ?? null,
        cierre, cer_crudo: cer(r.message?.content, e.verdad?.texto), cer_guardado: cierre ? cer(cierre.extracted_text, e.verdad?.texto) : null,
      };
      resultados.push(fila);
      console.log(`[${n}/${total}] ${v} ${e.id} p${k + 1}: ${ms} ms${releida ? ` (releída tras ${releida.eval_count} tokens)` : ''}, num_predict ${cuerpo.options.num_predict}, ${r.eval_count ?? '-'} tokens, ${r.done_reason ?? r.error}, `
        + `CER ${fila.cer_crudo?.toFixed(2) ?? '-'} -> ${fila.cer_guardado?.toFixed(2) ?? '-'}, ${cierre?.status ?? '-'}/${cierre?.reason ?? '-'}`);
      if (n < total) await dormir(pausa);
    }
  }
  fs.writeFileSync('/out/resultados.json', JSON.stringify(resultados, null, 1));
}

// --- Fuera: candado, contenedor y resumen ---------------------------------------------------------------------------
function docker(args) { return spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); }
const cargados = () => docker(['exec', OLLAMA_REAL, 'ollama', 'ps']).stdout.trim().split('\n').slice(1).filter(Boolean);
let candadoPropio = false;
async function tomarCandado() {
  for (let espera = 0; ; espera++) {
    let ajeno = null;
    try { const s = fs.statSync(CANDADO); if (Date.now() - s.mtimeMs < 30 * 60000) ajeno = fs.readFileSync(CANDADO, 'utf8').trim(); } catch { /* libre */ }
    if (!ajeno && cargados().length === 0) break;
    if (espera === 0) console.log(`Ollama ocupado (${ajeno ? ajeno.split('\n').join(' | ') : cargados().join(' | ')}); espero`);
    if (espera >= 60) throw new Error('Ollama sigue ocupado tras 60 min');
    await dormir(60000);
  }
  fs.writeFileSync(CANDADO, `agente: desarrollador-ia\npid: ${process.pid}\nhora: ${new Date().toISOString()}\nmotivo: medicion #602 (glm-ocr, modo suave, imagenes fake)\n`);
  candadoPropio = true;
}
function soltarCandado() {
  if (!candadoPropio) return;
  try { if (fs.readFileSync(CANDADO, 'utf8').includes(`pid: ${process.pid}`)) fs.unlinkSync(CANDADO); } catch { /* ya no está */ }
  candadoPropio = false;
}

function resumen(resultados) {
  const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : null; };
  const media = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const lineas = [];
  for (const v of [...new Set(resultados.map((r) => r.variante))]) {
    const rs = resultados.filter((r) => r.variante === v);
    const ms = rs.map((r) => r.ms);
    const cortes = rs.filter((r) => r.done_reason === 'length').length;
    const estados = {};
    for (const r of rs) { const k = `${r.cierre?.status ?? 'error'}/${r.cierre?.reason ?? '-'}`; estados[k] = (estados[k] || 0) + 1; }
    const cerC = rs.map((r) => r.cer_crudo).filter((x) => x != null);
    const cerG = rs.map((r) => r.cer_guardado).filter((x) => x != null);
    lineas.push(`${v}: ${rs.length} páginas, ${cortes} cortadas por num_predict, ${rs.filter((r) => r.releida).length} releídas con el tope completo, `
      + `${(ms.reduce((a, b) => a + b, 0) / 1000).toFixed(1)} s en total, `
      + `p50 ${(pct(ms, 50) / 1000).toFixed(1)} s, p95 ${(pct(ms, 95) / 1000).toFixed(1)} s, tokens de salida media ${Math.round(media(rs.map((r) => r.eval_count || 0)))}, `
      + `CER media cruda ${media(cerC)?.toFixed(2)} y guardada ${media(cerG)?.toFixed(2)}, estados ${JSON.stringify(estados)}`);
  }
  return lineas;
}

async function fuera() {
  const manifiesto = path.resolve(argumento('--manifiesto') || '');
  const binarios = path.resolve(argumento('--binarios') || '');
  if (!fs.existsSync(manifiesto) || !fs.existsSync(binarios)) { console.error('Faltan --manifiesto y --binarios'); process.exit(2); }
  const salida = argumento('--salida');
  const wf = path.resolve(argumento('--workflow') || path.join(RAIZ, 'workflows', '10-extraer-contenido.json'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-medir-602-'));
  const redes = docker(['inspect', OLLAMA_REAL, '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}']).stdout.trim().split(/\s+/);
  const red = redes.find((x) => /ollama_net$/.test(x));
  if (!red) throw new Error(`no encuentro la red interna de ${OLLAMA_REAL}`);
  const pasar = ['--ids', '--variantes', '--pausa'].flatMap((a) => (argumento(a) ? [a, argumento(a)] : []));
  await tomarCandado();
  const t0 = Date.now();
  let codigo = 1;
  try {
    codigo = await new Promise((ok) => {
      const hijo = spawn('docker', ['run', '--rm', '--network', red, '--memory', '512m', '--label', 'mailhub.pruebas=medir-602',
        '-v', `${path.dirname(manifiesto)}:/man:ro`, '-v', `${binarios}:/datos:ro`, '-v', `${RAIZ}:/repo:ro`, '-v', `${wf}:/wf/10.json:ro`, '-v', `${out}:/out`,
        '--entrypoint', 'node', IMAGEN_N8N, '/repo/tests/tika/medir-glm-ocr.js', '--dentro', ...pasar], { stdio: 'inherit' });
      hijo.on('exit', (c) => ok(c ?? 1));
    });
  } finally {
    for (let i = 0; i < 10 && cargados().length; i++) await dormir(2000);
    if (cargados().length) docker(['exec', OLLAMA_REAL, 'ollama', 'stop', 'glm-ocr']);
    soltarCandado();
  }
  const archivo = path.join(out, 'resultados.json');
  if (!fs.existsSync(archivo)) process.exit(codigo || 1);
  const resultados = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  const lineas = resumen(resultados);
  console.log(`\n${lineas.join('\n')}\nDuración: ${((Date.now() - t0) / 60000).toFixed(1)} min`);
  if (salida) fs.writeFileSync(salida, JSON.stringify({ fecha: new Date().toISOString(), resumen: lineas, resultados }, null, 1));
  fs.rmSync(out, { recursive: true, force: true });
  process.exit(codigo);
}

(DENTRO ? dentro() : fuera()).catch((e) => { console.error(e.stack || e.message); soltarCandado(); process.exit(1); });
