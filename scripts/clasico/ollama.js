'use strict';
// Acceso cooperativo a la IA local para la redacción final de la guía clásica (#972). Ollama no publica puertos: las
// peticiones van por un contenedor relé efímero en la red mailhub_ollama_net (el mismo patrón que guia-estudio.js),
// de una en una. Antes de cada petición:
//   * cede mientras el lease taxonomia (17), interesantes (16) u orquestador_lotes (13) esté vigente;
//   * cede mientras Ollama tenga cargado otro modelo u otro num_ctx (no provoca recargas: mismo modelo y num_ctx 8192
//     que 16/17);
//   * espera al candado C:\Code\Davi\ollama-en-uso.txt salvo que lo tenga un proceso que también cede por los leases
//     (análisis del remitente y guías de #960, evaluación de #958): con esos se intercala, una petición cada vez.
// Solo escribe estados y conteos: nunca el contenido.

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const readline = require('readline');

const RELE = `
const rl = require('readline').createInterface({ input: process.stdin });
const base = process.env.OLLAMA_URL;
let cola = Promise.resolve();
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (l) => { cola = cola.then(async () => {
  let q; try { q = JSON.parse(l); } catch { return; }
  const t = Date.now();
  try {
    const r = await fetch(base + q.ruta, { method: q.cuerpo ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
      body: q.cuerpo ? JSON.stringify(q.cuerpo) : undefined, signal: AbortSignal.timeout(q.timeout || 420000) });
    const txt = await r.text(); let data = null; try { data = JSON.parse(txt); } catch {}
    out({ id: q.id, ok: r.ok, status: r.status, data, error: r.ok ? null : txt.slice(0, 200), ms: Date.now() - t });
  } catch (e) { out({ id: q.id, ok: false, status: 0, error: String((e && e.message) || e).slice(0, 200), ms: Date.now() - t }); }
}); });
rl.on('close', () => { cola.then(() => process.exit(0)); });
`;

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const hhmm = () => new Date().toTimeString().slice(0, 8);

class Cliente {
  constructor({ red = 'mailhub_ollama_net', url = 'http://ollama:11434', imagen, modelo = 'qwen3.5:4b', numCtx = 8192, candado = 'C:\\Code\\Davi\\ollama-en-uso.txt',
    leases = () => ({}), log = (m) => process.stdout.write(`${m}\n`), pausaMs = 8000, esperaMaxMs = 6 * 3600000 } = {}) {
    Object.assign(this, { red, url, imagen, modelo, numCtx, candado, leases, log, pausaMs, esperaMaxMs });
    this.st = { peticiones: 0, esperas: 0, esperaMs: 0, motivos: {}, tokens: 0, evalNs: 0, cargas: 0, ms: 0 };
    this.p = null; this.pend = new Map(); this.id = 0; this.ultimaFin = 0; this.candadoPropio = false;
  }

  arrancar() {
    this.nombre = `mailhub-guia-clasica-rele-${crypto.randomBytes(4).toString('hex')}`;
    this.p = spawn('docker', ['run', '--rm', '-i', '--name', this.nombre, '--network', this.red, '--memory', '256m', '--cpus', '1',
      '-e', `OLLAMA_URL=${this.url}`, '-e', `RELE_B64=${Buffer.from(RELE).toString('base64')}`, '--entrypoint', 'node', this.imagen,
      '-e', "eval(Buffer.from(process.env.RELE_B64,'base64').toString())"], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.vivo = true;
    readline.createInterface({ input: this.p.stdout }).on('line', (l) => {
      let m; try { m = JSON.parse(l); } catch { return; }
      const f = this.pend.get(m.id); if (f) { this.pend.delete(m.id); f(m); }
    });
    this.p.on('exit', (code) => { this.vivo = false; for (const f of this.pend.values()) f({ ok: false, status: 0, error: `relé terminado (${code})` }); this.pend.clear(); });
  }

  pedir(ruta, cuerpo, timeout = 420000) {
    if (!this.p || !this.vivo) this.arrancar();
    const id = ++this.id;
    return new Promise((res) => {
      const vig = setTimeout(() => { if (this.pend.has(id)) { this.pend.delete(id); this.cerrar(); res({ ok: false, status: 0, error: 'relé sin respuesta' }); } }, timeout + 30000);
      this.pend.set(id, (m) => { clearTimeout(vig); res(m); });
      this.p.stdin.write(`${JSON.stringify({ id, ruta, cuerpo, timeout })}\n`);
    });
  }

  cerrar() {
    if (this.p) {
      try { this.p.stdin.end(); } catch { /* ya cerrado */ }
      spawnSync('docker', ['rm', '-f', this.nombre], { windowsHide: true, timeout: 120000 });
      try { this.p.kill(); } catch { /* ya terminado */ }
    }
    this.p = null; this.vivo = false;
    this.soltarCandado();
  }

  // ---------------------------------------------------------------- candado
  // { texto, caducado } o null si no hay candado. Caducado = sin tocar desde hace 45 min (convención de los scripts).
  leerCandado() {
    try { const s = fs.statSync(this.candado); return { texto: fs.readFileSync(this.candado, 'utf8'), caducado: Date.now() - s.mtimeMs >= 45 * 60000 }; } catch { return null; }
  }
  // Procesos que ya ceden por los leases de n8n y usan el mismo modelo y num_ctx: se intercalan con ellos.
  static cooperativo(txt) { return /analizar-remitente|regla-960|evaluar-taxonomia|guia-clasica/.test(txt || ''); }
  esMio(txt) { return (txt || '').includes(`pid=${process.pid} `); }
  // El candado de un proceso cooperativo no se sobrescribe nunca, aunque esté caducado: algunos (análisis del
  // remitente) no lo refrescan y siguen vivos, y al ver otro titular se paran a esperar. Solo se toma si no hay
  // candado o si el de otro proceso no cooperativo está caducado.
  tomarCandado() {
    const c = this.leerCandado();
    if (c && !this.esMio(c.texto)) {
      if (Cliente.cooperativo(c.texto)) return 'cooperativo';
      if (!c.caducado) return 'ocupado';
    }
    if (c && this.esMio(c.texto)) { const ahora = new Date(); try { fs.utimesSync(this.candado, ahora, ahora); } catch { /* sin candado */ } return 'propio'; }
    fs.writeFileSync(this.candado, `agente=desarrollador-ia guia-clasica #972 pid=${process.pid} desde=${new Date().toISOString()}\n`);
    this.candadoPropio = true;
    return 'propio';
  }
  soltarCandado() {
    if (!this.candadoPropio) return;
    try { if (this.esMio(fs.readFileSync(this.candado, 'utf8'))) fs.unlinkSync(this.candado); } catch { /* ya no está */ }
    this.candadoPropio = false;
  }

  // ---------------------------------------------------------------- turno
  async motivo() {
    const c = this.tomarCandado();
    if (c === 'ocupado') return 'candado_de_otra_prueba';
    let l;
    try { l = this.leases(); } catch { return 'leases_ilegibles'; }
    if (l.taxonomia) return 'lease_17';
    if (l.interesantes) return 'lease_16';
    if (l.orquestador_lotes) return 'lease_13';
    const ps = await this.pedir('/api/ps', null, 30000);
    if (!ps.ok) return 'ollama_ps_ilegible';
    const otro = (ps.data?.models || []).find((m) => (m.name || m.model) !== this.modelo || (m.context_length != null && m.context_length !== this.numCtx));
    return otro ? 'otro_modelo_cargado' : null;
  }
  async esperarTurno() {
    const falta = this.ultimaFin + this.pausaMs - Date.now();
    if (this.ultimaFin && falta > 0) await dormir(falta);
    const t0 = Date.now(); let ultimo = null; let ultimoLog = 0;
    for (;;) {
      const m = await this.motivo();
      if (!m) break;
      if (Date.now() - t0 > this.esperaMaxMs) throw new Error(`sin turno en Ollama tras ${Math.round(this.esperaMaxMs / 60000)} min (${m})`);
      this.st.motivos[m] = (this.st.motivos[m] || 0) + 1;
      if (m !== ultimo || Date.now() - ultimoLog > 120000) { this.log(`[turno ${hhmm()}] espero (${m})`); ultimo = m; ultimoLog = Date.now(); }
      await dormir(15000);
    }
    const ms = Date.now() - t0;
    if (ms > 7000) { this.st.esperas++; this.st.esperaMs += ms; this.log(`[turno ${hhmm()}] sigo tras ${Math.round(ms / 1000)} s`); }
  }

  // Chat con salida por esquema: think false, sin herramientas, mismo num_ctx que producción.
  async chat(sistema, usuario, esquema, { temperature = 0.1, numPredict = 1400 } = {}) {
    await this.esperarTurno();
    const t = Date.now();
    const r = await this.pedir('/api/chat', {
      model: this.modelo, think: false, stream: false, keep_alive: '2m', format: esquema,
      messages: [{ role: 'system', content: sistema }, { role: 'user', content: usuario }],
      options: { temperature, num_ctx: this.numCtx, num_predict: numPredict },
    });
    this.ultimaFin = Date.now();
    this.st.peticiones++; this.st.ms += Date.now() - t;
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}: ${String(r.error || '').slice(0, 120)}` };
    this.st.tokens += r.data?.eval_count || 0; this.st.evalNs += r.data?.eval_duration || 0;
    if ((r.data?.load_duration || 0) > 2e9) this.st.cargas++;
    let json = null;
    try { json = JSON.parse(String(r.data?.message?.content ?? '')); } catch { json = null; }
    return { ok: true, json, done: r.data?.done_reason, tokens: r.data?.eval_count || 0, prompt: r.data?.prompt_eval_count || 0 };
  }
}

module.exports = { Cliente };
