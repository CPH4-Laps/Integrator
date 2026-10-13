'use strict';
// Mide qwen3.5:4b y el cambio de modelo en Ollama con prompts fake. Sin dependencias (Node 18+, fetch).
// Se ejecuta en un contenedor efímero en la red interna de Ollama (no publica puertos ni está en default, #81):
//   docker run --rm --network mailhub_ollama_net -v "${PWD}/scripts:/s:ro" --entrypoint node docker.n8n.io/n8nio/n8n:2.42.6 /s/medir-ollama.js
// Opciones: --url http://ollama:11434  --repeticiones 1  --solo todo|llm|cambio  --ctx 8192,4096
//           modo suave (por defecto): --pausa-ms 6000 --tanda 4 --descanso-ms 45000 --keep-alive 1m --tope-predict 2048;
//           --intensivo vuelve al ritmo anterior (3 repeticiones, sin pausas ni topes añadidos).
const args = process.argv.slice(2);
const opcion = (nombre, defecto) => {
  const i = args.indexOf(`--${nombre}`);
  return i >= 0 ? args[i + 1] : defecto;
};
// Modo suave por defecto (#257): una petición a Ollama a la vez, pausa entre peticiones, descanso tras cada tanda,
// keep_alive corto y num_predict acotado si la petición no lo fija. --intensivo vuelve al ritmo anterior.
const INTENSIVO = args.includes('--intensivo');
const SUAVE = {
  pausaMs: Number(opcion('pausa-ms', INTENSIVO ? '0' : '6000')),
  tanda: Number(opcion('tanda', INTENSIVO ? '0' : '4')),
  descansoMs: Number(opcion('descanso-ms', INTENSIVO ? '0' : '45000')),
  keepAlive: opcion('keep-alive', INTENSIVO ? null : '1m'),
  topePredict: INTENSIVO ? null : Number(opcion('tope-predict', '2048')),
  // Espera acumulada de las pausas, para descontarla de los tiempos medidos con reloj de pared.
  esperaTotalMs: 0,
};
let peticionesOllama = 0;
const ritmoSuave = async (ruta, cuerpo) => {
  if (peticionesOllama === 0 && !INTENSIVO) {
    console.log(`Modo suave: pausa ${SUAVE.pausaMs / 1000} s, tandas de ${SUAVE.tanda} con descanso de ${SUAVE.descansoMs / 1000} s, keep_alive ${SUAVE.keepAlive}, num_predict ${SUAVE.topePredict} si la petición no lo fija (--intensivo lo desactiva).`);
  }
  if (peticionesOllama > 0) {
    const descanso = SUAVE.tanda > 0 && peticionesOllama % SUAVE.tanda === 0;
    const ms = descanso ? SUAVE.descansoMs : SUAVE.pausaMs;
    if (descanso && ms > 0) console.log(`-- descanso de ${ms / 1000} s tras una tanda de ${SUAVE.tanda} peticiones`);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    SUAVE.esperaTotalMs += ms;
  }
  peticionesOllama += 1;
  const suave = { ...cuerpo };
  if (SUAVE.keepAlive) suave.keep_alive = SUAVE.keepAlive;
  if (SUAVE.topePredict && ruta !== '/api/embed') {
    suave.options = { ...(cuerpo.options || {}) };
    if (suave.options.num_predict == null) suave.options.num_predict = SUAVE.topePredict;
  }
  return suave;
};
const URL_OLLAMA = opcion('url', 'http://ollama:11434');
const REPETICIONES = Number(opcion('repeticiones', INTENSIVO ? '3' : '1'));
const SOLO = opcion('solo', 'todo'); // todo | llm | cambio
const CONTEXTOS = opcion('ctx', '8192,4096').split(',').map(Number);

const PROMPT = [
  'Resume en 3 frases esta factura fake y lista los montos.',
  'Proveedor Fake SAS (facturacion@proveedor.example.test) emite la factura FAC-001 a fake.gmail@example.test.',
  'Subtotal 1.037.452,01 COP; IVA 19 % 197.115,88 COP; total 1.234.567,89 COP; vence el 15/10/2026.',
].join('\n');

const ns = (n) => (n / 1e9).toFixed(2);
const post = async (ruta, cuerpoPedido) => {
  const cuerpo = await ritmoSuave(ruta, cuerpoPedido);
  const r = await fetch(`${URL_OLLAMA}${ruta}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cuerpo) });
  if (!r.ok) throw new Error(`${ruta} -> HTTP ${r.status}: ${await r.text()}`);
  return r.json();
};
const ps = async () => {
  const r = await fetch(`${URL_OLLAMA}/api/ps`);
  const { models = [] } = await r.json();
  return models.map((m) => ({
    modelo: m.name,
    gb_total: +(m.size / 2 ** 30).toFixed(2),
    gb_vram: +(m.size_vram / 2 ** 30).toFixed(2),
    gpu: m.size ? `${Math.round((m.size_vram / m.size) * 100)} %` : '-',
    contexto: m.context_length ?? null,
  }));
};

async function medirLlm(numCtx) {
  const filas = [];
  for (let i = 1; i <= REPETICIONES; i += 1) {
    const r = await post('/api/chat', {
      model: 'qwen3.5:4b',
      messages: [{ role: 'user', content: PROMPT }],
      think: false,
      stream: false,
      keep_alive: '5m',
      options: { temperature: 0.1, num_ctx: numCtx, num_predict: 256, seed: 42 },
    });
    filas.push({
      num_ctx: numCtx,
      intento: i,
      carga_s: ns(r.load_duration),
      prompt_tokens: r.prompt_eval_count,
      prompt_tok_s: (r.prompt_eval_count / (r.prompt_eval_duration / 1e9)).toFixed(1),
      salida_tokens: r.eval_count,
      eval_tok_s: (r.eval_count / (r.eval_duration / 1e9)).toFixed(2),
      total_s: ns(r.total_duration),
    });
  }
  console.table(filas);
  console.table(await ps());
}

async function cambioDeModelo() {
  const pasos = [
    ['qwen3.5:4b', () => post('/api/chat', { model: 'qwen3.5:4b', messages: [{ role: 'user', content: 'Di OK.' }], think: false, stream: false, options: { num_ctx: 8192, num_predict: 8 } })],
    ['glm-ocr', () => post('/api/generate', { model: 'glm-ocr', prompt: 'Text Recognition: factura fake FAC-001', stream: false, options: { num_predict: 8 } })],
    ['qwen3-embedding:0.6b', () => post('/api/embed', { model: 'qwen3-embedding:0.6b', input: 'factura fake FAC-001 de Proveedor Fake SAS' })],
    ['qwen3.5:4b', () => post('/api/chat', { model: 'qwen3.5:4b', messages: [{ role: 'user', content: 'Di OK.' }], think: false, stream: false, options: { num_ctx: 8192, num_predict: 8 } })],
  ];
  const filas = [];
  for (const [modelo, llamar] of pasos) {
    const t0 = Date.now();
    const espera0 = SUAVE.esperaTotalMs;
    const r = await llamar();
    const cargados = await ps();
    filas.push({
      modelo,
      segundos: ((Date.now() - t0 - (SUAVE.esperaTotalMs - espera0)) / 1000).toFixed(2),
      carga_s: r.load_duration ? ns(r.load_duration) : '-',
      modelos_cargados: cargados.length,
      cargados: cargados.map((m) => `${m.modelo} ${m.gb_vram} GB ${m.gpu}`).join(' | '),
    });
  }
  console.table(filas);
  const maximo = Math.max(...filas.map((f) => f.modelos_cargados));
  console.log(maximo <= 1 ? 'OK: nunca hubo dos modelos cargados a la vez.' : `FALLO: llego a haber ${maximo} modelos cargados.`);
}

(async () => {
  if (SOLO === 'todo' || SOLO === 'llm') {
    for (const ctx of CONTEXTOS) {
      console.log(`== qwen3.5:4b, think=false, num_ctx ${ctx}`);
      await medirLlm(ctx);
    }
  }
  if (SOLO === 'todo' || SOLO === 'cambio') {
    console.log('== Cambio de modelo con OLLAMA_MAX_LOADED_MODELS=1');
    await cambioDeModelo();
  }
})().catch((e) => { console.error(`ERROR: ${e.message} ${e.cause ? `(${e.cause.code || e.cause.message})` : ''}`); process.exit(1); });
