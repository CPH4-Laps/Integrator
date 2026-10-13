'use strict';
// Ollama falso para probar la fase de OCR de 10 (#75) sin GPU. Responde /api/tags, /api/ps, /api/generate (descargar con
// keep_alive 0) y /api/chat. En /api/chat «lee» la imagen por su ancho x alto (JPEG o PNG) con la tabla de /__config.
// No descarga un modelo al cargar otro, a diferencia de Ollama con OLLAMA_MAX_LOADED_MODELS=1: así se ve si 10 descarga
// los demás antes de usar glm-ocr. Con OLLAMA_UPSTREAM hace de proxy hacia un Ollama real y solo mide.
// Control: POST /__config {modelos, cargados, textos: {"AxB": texto}, errores: {"AxB": código}}, GET /__registro.
// Uso: node ollama-falso.js  (escucha en 0.0.0.0:11434)
const http = require('http');

const UPSTREAM = process.env.OLLAMA_UPSTREAM || '';
let config = { modelos: ['glm-ocr:latest', 'qwen3.5:4b', 'qwen3-embedding:0.6b'], cargados: [], textos: {}, errores: {} };
let cargados = new Set();
let registro = [];

function medidas(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) {
    for (let p = 2; p + 9 < b.length;) {
      if (b[p] !== 0xff) break;
      const marca = b[p + 1];
      if (marca >= 0xc0 && marca <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marca)) return { formato: 'jpeg', ancho: b.readUInt16BE(p + 7), alto: b.readUInt16BE(p + 5) };
      p += 2 + b.readUInt16BE(p + 2);
    }
    return { formato: 'jpeg' };
  }
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { formato: 'png', ancho: b.readUInt32BE(16), alto: b.readUInt32BE(20) };
  return { formato: 'otro' };
}

const leer = (req) => new Promise((ok) => { const partes = []; req.on('data', (d) => partes.push(d)).on('end', () => ok(Buffer.concat(partes))); });
const json = (res, codigo, cuerpo) => { res.writeHead(codigo, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(cuerpo)); };

function resumen(cuerpo) {
  const m = cuerpo.messages?.[0] ?? {};
  const imagenes = m.images ?? cuerpo.images ?? [];
  const img = imagenes[0] ? Buffer.from(imagenes[0], 'base64') : null;
  return { model: cuerpo.model, keep_alive: cuerpo.keep_alive, options: cuerpo.options, think: cuerpo.think, stream: cuerpo.stream,
    prompt: m.content ?? cuerpo.prompt, imagenes: imagenes.length, bytes: img?.length, ...(img ? medidas(img) : {}) };
}

async function proxy(req, res, cuerpoBruto) {
  const t = Date.now();
  let cuerpo = {};
  try { cuerpo = JSON.parse(cuerpoBruto.toString('utf8') || '{}'); } catch { /* GET */ }
  const destino = new URL(req.url, UPSTREAM);
  const r = await new Promise((ok) => {
    const p = http.request(destino, { method: req.method, headers: { 'Content-Type': 'application/json' } }, (resp) => {
      leer(resp).then((datos) => ok({ status: resp.statusCode, datos }));
    });
    p.on('error', (e) => ok({ status: 0, error: e.message }));
    if (cuerpoBruto.length) p.write(cuerpoBruto);
    p.end();
  });
  let respuesta = {};
  try { respuesta = JSON.parse(r.datos?.toString('utf8') || '{}'); } catch { /* no es JSON */ }
  if (req.url.startsWith('/api/chat') || req.url.startsWith('/api/generate')) {
    registro.push({ t, ms: Date.now() - t, ruta: req.url, status: r.status, error: r.error, ...resumen(cuerpo),
      done_reason: respuesta.done_reason, load_ms: respuesta.load_duration / 1e6, prompt_eval_count: respuesta.prompt_eval_count,
      eval_count: respuesta.eval_count, eval_ms: respuesta.eval_duration / 1e6, total_ms: respuesta.total_duration / 1e6,
      texto: respuesta.message?.content });
  }
  if (!r.status) { res.socket.destroy(); return; }
  res.writeHead(r.status, { 'Content-Type': 'application/json' });
  res.end(r.datos);
}

const servidor = http.createServer(async (req, res) => {
  const cuerpoBruto = await leer(req);
  const ruta = req.url.split('?')[0];
  if (ruta === '/__registro') return json(res, 200, { registro, cargados: [...cargados] });
  if (ruta === '/__config' && req.method === 'POST') {
    config = { ...config, ...JSON.parse(cuerpoBruto.toString('utf8')) };
    cargados = new Set(config.cargados);
    registro = [];
    return json(res, 200, config);
  }
  if (UPSTREAM) return proxy(req, res, cuerpoBruto);
  let cuerpo = {};
  try { cuerpo = JSON.parse(cuerpoBruto.toString('utf8') || '{}'); } catch { return json(res, 400, { error: 'JSON inválido' }); }

  if (ruta === '/api/tags') return json(res, 200, { models: config.modelos.map((name) => ({ name, model: name })) });
  if (ruta === '/api/ps') return json(res, 200, { models: [...cargados].map((name) => ({ name, model: name })) });
  if (ruta === '/api/generate') {
    registro.push({ t: Date.now(), ruta, model: cuerpo.model, keep_alive: cuerpo.keep_alive, cargados_antes: [...cargados] });
    if (cuerpo.keep_alive === 0 || cuerpo.keep_alive === '0') cargados.delete(cuerpo.model);
    return json(res, 200, { model: cuerpo.model, response: '', done: true, done_reason: 'unload' });
  }
  if (ruta === '/api/chat') {
    const r = resumen(cuerpo);
    const clave = `${r.ancho}x${r.alto}`;
    registro.push({ t: Date.now(), ruta, ...r, clave, cargados_antes: [...cargados] });
    if (!config.modelos.includes(cuerpo.model) && !config.modelos.includes(`${cuerpo.model}:latest`)) return json(res, 404, { error: `model '${cuerpo.model}' not found` });
    if (config.errores[clave]) return json(res, config.errores[clave], { error: 'fallo simulado' });
    const nombre = cuerpo.model.includes(':') ? cuerpo.model : `${cuerpo.model}:latest`;
    cargados.add(nombre);
    const texto = config.textos[clave] ?? `TEXTO FALSO SIN ENTRADA PARA ${clave}`;
    if (cuerpo.keep_alive === 0 || cuerpo.keep_alive === '0') cargados.delete(nombre);
    return json(res, 200, { model: cuerpo.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: texto },
      done: true, done_reason: 'stop', total_duration: 1e6, load_duration: 0, prompt_eval_count: 10, eval_count: 10, eval_duration: 1e6 });
  }
  return json(res, 404, { error: 'ruta no simulada' });
});
servidor.listen(11434, '0.0.0.0', () => console.log(`ollama falso en :11434${UPSTREAM ? ` (proxy a ${UPSTREAM})` : ''}`));
