#!/usr/bin/env node
// /api/embed para las pruebas de IA (tests/ia/probar-12.js, tests/sql/probar-busqueda-hibrida-018.js). Corre en
// mailhub-pruebas-net con un nombre propio por prueba (probar-12 importa 12 con esa URL en lugar de
// http://ollama:11434). No es un Ollama: no carga modelos ni usa la GPU.
//   falso       vectores deterministas de 1024 dimensiones a partir del sha256 de cada texto (sin modelo)
//   caido       503 a todo, como un Ollama parado
//   dimensiones vectores de 512 dimensiones, como un modelo equivocado
//   real        reenvía la petición tal cual al Ollama único del stack (DESTINO)
// En todos los modos atiende una petición a la vez: una simultánea recibe 429, para detectar llamadas en paralelo.
// Control: POST /_modo {"modo": "...", "retraso_ms": n, "limpiar": true}; GET /_registro devuelve las llamadas (sin
// los textos, solo tamaños y hashes). retraso_ms simula un modelo lento (por ejemplo, cargándose).
'use strict';

const crypto = require('crypto');
const http = require('http');

const DESTINO = process.env.DESTINO || 'http://mailhub-ollama-1:11434';
const MODOS = ['falso', 'caido', 'dimensiones', 'real'];
let modo = MODOS.includes(process.env.MODO) ? process.env.MODO : 'falso';
let ocupado = false;
let retrasoMs = 0;
const registro = [];

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
function vectorFalso(texto, dimensiones) {
  const v = [];
  let bloque = crypto.createHash('sha256').update(texto, 'utf8').digest();
  for (let i = 0; i < dimensiones; i++) {
    if (i > 0 && i % 32 === 0) bloque = crypto.createHash('sha256').update(bloque).digest();
    v.push((bloque[i % 32] - 127.5) / 127.5);
  }
  const norma = Math.hypot(...v);
  return v.map((x) => x / norma);
}
const responder = (res, estado, cuerpo) => {
  res.writeHead(estado, { 'content-type': 'application/json' });
  res.end(JSON.stringify(cuerpo));
};

// Una petición a la vez en todos los modos: una segunda simultánea recibe 429 (y queda en el registro).
async function embed(cuerpo) {
  const input = Array.isArray(cuerpo.input) ? cuerpo.input : [cuerpo.input];
  if (!input.every((x) => typeof x === 'string')) return [400, { error: 'input debe ser texto o lista de textos' }];
  if (ocupado) return [429, { error: 'el puente solo deja una petición a la vez' }];
  ocupado = true;
  try {
    if (retrasoMs) await new Promise((r) => setTimeout(r, retrasoMs));
    if (modo === 'caido') return [503, { error: 'ollama no disponible (simulado)' }];
    if (modo === 'falso' || modo === 'dimensiones') {
      const d = modo === 'falso' ? 1024 : 512;
      return [200, { model: cuerpo.model, embeddings: input.map((t) => vectorFalso(t, d)) }];
    }
    const r = await fetch(`${DESTINO}/api/embed`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(180000),
    });
    return [r.status, await r.json().catch(() => ({ error: `respuesta no JSON (${r.status})` }))];
  } finally {
    ocupado = false;
  }
}

http.createServer((req, res) => {
  let datos = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { datos += c; });
  req.on('end', async () => {
    try {
      if (req.method === 'GET' && req.url === '/_registro') return responder(res, 200, { modo, registro });
      if (req.method === 'POST' && req.url === '/_modo') {
        const pedido = JSON.parse(datos || '{}');
        if (!MODOS.includes(pedido.modo)) return responder(res, 400, { error: `modo no válido: ${pedido.modo}` });
        modo = pedido.modo;
        retrasoMs = Math.max(0, Number(pedido.retraso_ms) || 0);
        if (pedido.limpiar) registro.length = 0;
        return responder(res, 200, { modo, retraso_ms: retrasoMs });
      }
      if (req.method === 'POST' && req.url === '/api/embed') {
        const t0 = Date.now();
        const cuerpo = JSON.parse(datos);
        const input = Array.isArray(cuerpo.input) ? cuerpo.input : [cuerpo.input];
        const [estado, salida] = await embed(cuerpo);
        registro.push({
          t0, ms: Date.now() - t0, modo, estado, model: cuerpo.model, truncate: cuerpo.truncate, keep_alive: cuerpo.keep_alive,
          num_ctx: cuerpo.options?.num_ctx, textos: input.length, caracteres: input.reduce((s, x) => s + String(x).length, 0),
          shas: input.map((x) => sha(String(x))), dimensiones: salida.embeddings?.[0]?.length ?? null,
          prompt_eval_count: salida.prompt_eval_count ?? null, total_duration_ms: salida.total_duration ? Math.round(salida.total_duration / 1e6) : null,
          error: salida.error ?? null,
        });
        return responder(res, estado, salida);
      }
      responder(res, 404, { error: 'no encontrado' });
    } catch (e) {
      responder(res, 400, { error: String(e.message || e) });
    }
  });
}).listen(11434, '0.0.0.0', () => console.log(`puente /api/embed en :11434 (modo ${modo})`));
