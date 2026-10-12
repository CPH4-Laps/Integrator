'use strict';
// Mide la longitud de salida del chat del workflow 06 (nodo "Ollama (chat)") en conversaciones con herramientas, para
// fijar su tope numPredict (#222): p99 de los tokens de salida por paso × 1,5.
// Usa el mensaje de sistema del "Agente de correo", las opciones de "Ollama (chat)" (sin numPredict, salvo
// --con-tope) y las herramientas buscar_correos, leer_correo y listar_cuentas emuladas con las mismas columnas y
// filtros que mail.search_emails, mail.get_email y mail.list_accounts (buscar_correos con la forma y el recorte del snippet
// de la consulta del nodo) sobre los 102 correos fake de las 4 bandejas
// de tests/fixtures/resumen-06/bandejas.json (3 cuentas, solo example.test). La memoria guarda, como el nodo
// "Memoria", la pregunta y la respuesta final de cada turno, sin las llamadas a herramientas.
// No importa ni ejecuta el workflow en n8n, no toca Postgres y no levanta contenedores.
// Uso (desde la raíz del repo, con el stack levantado y el perfil ai):
//   node scripts/medir-chat-06.js [--repeticiones 2] [--conversaciones C1,C3] [--con-tope] [--mostrar]
//        [--num-ctx 16384] [--compose-dir <ruta>]
// Un paso con prompt + salida = num_ctx se cortó por la ventana de contexto, no por el tope; --num-ctx (diagnóstico,
// distinto del nodo) permite ver la longitud que tendría esa respuesta con más contexto.
// Modo suave por defecto (#257): pausa de 6 s entre peticiones, descanso de 45 s cada 4, keep_alive 1m y num_predict 2048
// si la petición no lo fija (--pausa-ms, --tanda, --descanso-ms, --keep-alive, --tope-predict); --intensivo lo desactiva.
// Cada paso imprime una línea `FILA {json}`; al final, la tabla por conversación y la línea `TOKENS {json}`.
// En el anfitrión se reenvía a sí mismo a `docker compose exec -T n8n node -`, porque Ollama no publica puertos.
const MODO_CONTENEDOR = typeof globalThis.CTX06 !== 'undefined';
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

if (!MODO_CONTENEDOR) {
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const raiz = path.join(__dirname, '..');
  const ctx = {
    wf: JSON.parse(fs.readFileSync(path.join(raiz, 'workflows', '06-asistente-local-ollama.json'), 'utf8')),
    conjunto: JSON.parse(fs.readFileSync(path.join(raiz, 'tests', 'fixtures', 'resumen-06', 'bandejas.json'), 'utf8')),
  };
  const sinHost = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--compose-dir') i += 1;
    else sinHost.push(args[i]);
  }
  const r = spawnSync('docker', ['compose', 'exec', '-T', 'n8n', 'node', '-', ...sinHost], {
    cwd: opcion('compose-dir', process.cwd()),
    input: `globalThis.CTX06 = ${JSON.stringify(ctx)};\n${fs.readFileSync(__filename, 'utf8')}`,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  process.exit(r.status === null ? 1 : r.status);
}

const { wf, conjunto } = globalThis.CTX06;
const URL_OLLAMA = opcion('url', 'http://ollama:11434');
const REPETICIONES = Number(opcion('repeticiones', '2'));
const CON_TOPE = args.includes('--con-tope');
const MOSTRAR = args.includes('--mostrar');
// Sin tope, una generación desbocada se corta aquí y cuenta como "length".
const TOPE_SEGURIDAD = 6000;

const nodo = (nombre) => {
  const n = wf.nodes.find((x) => x.name === nombre);
  if (!n) throw new Error(`No existe el nodo "${nombre}" en el workflow 06`);
  return n;
};

const CONVERSACIONES = [
  ['C1', ['¿Qué correos tengo en la cuenta fake.gmail@example.test?', '¿Cuáles de esos son facturas?']],
  ['C2', ['Lista todos mis correos de todas las cuentas con cuenta, remitente, asunto y fecha.']],
  ['C3', ['Dame los 50 correos más recientes con cuenta, remitente y asunto.']],
  ['C4', ['¿Qué facturas o pagos tengo pendientes?', 'Léeme completo el de Proveedor Fake SAS.']],
  ['C5', ['¿Tengo algo urgente sin leer?']],
  ['C6', ['¿Qué cuentas tengo conectadas y cuántos correos hay en cada una?']],
];
const elegidas = opcion('conversaciones');
const conversaciones = elegidas ? CONVERSACIONES.filter(([id]) => elegidas.split(',').includes(id)) : CONVERSACIONES;

// Las 4 bandejas, una tras otra en el tiempo (B4 la más reciente). Uno de cada tres correos está leído.
const ahora = Date.now();
const repertorio = new Map(conjunto.repertorio.map((p) => [p.id, p]));
const CORREOS = conjunto.bandejas
  .flatMap((b, i) => b.correos.map((c) => ({ ...c, desfase: (conjunto.bandejas.length - 1 - i) * 1440 })))
  .map((c, i) => {
    const p = repertorio.get(c.ref);
    const provider = c.cuenta.startsWith('fake.gmail') ? 'gmail' : c.cuenta.startsWith('fake.outlook') ? 'outlook' : 'm365';
    return {
      id: 1000 + i, provider, account: c.cuenta, from_addr: p.from_addr, from_name: p.from_name, subject: p.subject,
      snippet: p.snippet, received_at: new Date(ahora - (c.minutos + c.desfase) * 60000).toISOString(),
      is_read: i % 3 === 0, has_attachments: false, labels: [], tags: [],
    };
  })
  .sort((a, b) => b.received_at.localeCompare(a.received_at));

const contiene = (texto, q) => String(texto || '').toLowerCase().includes(String(q).toLowerCase());
// Longitud del snippet que devuelve la consulta del nodo (left(r.snippet, N), #282); mail.search_emails ya lo corta a 300.
const FRAGMENTO = Number((nodo('buscar_correos').parameters.query.match(/left\(r\.snippet, (\d+)\)/) || [])[1] || 300);
// Tope de filas de la consulta del nodo (least(..., N), #282); sin él, el de mail.search_emails (50).
const MAX_FILAS = Number((nodo('buscar_correos').parameters.query.match(/least\(greatest\(coalesce\(\(p->>'limit'\)::int, 20\), 1\), (\d+)\)/) || [])[1] || 50);
const HERRAMIENTAS = {
  // Consulta del nodo (#224): mail.search_emails (filtros opcionales, del más reciente al más antiguo, limit entre 1 y 50,
  // $fromAI pone 15 por defecto) envuelto en una fila { resultado: { total_coincidencias, devueltos, correos } }.
  buscar_correos: (a) => {
    const coinciden = CORREOS
      .filter((e) => !a.q || contiene(e.subject, a.q) || contiene(e.from_addr, a.q) || contiene(e.snippet, a.q))
      .filter((e) => !a.account || e.account === String(a.account).toLowerCase())
      .filter((e) => !a.from || contiene(e.from_addr, a.from) || contiene(e.from_name, a.from))
      .filter((e) => !(a.unread_only === true || a.unread_only === 'true') || !e.is_read)
      .filter((e) => !a.since || e.received_at >= new Date(a.since).toISOString());
    const correos = coinciden
      .slice(0, Math.min(Math.max(Number(a.limit ?? 15) || 20, 1), MAX_FILAS))
      .map((e) => ({ ...e, snippet: e.snippet.slice(0, Math.min(FRAGMENTO, 300)) }));
    return [{ resultado: { total_coincidencias: coinciden.length, devueltos: correos.length, correos } }];
  },
  leer_correo: (a) => CORREOS.filter((e) => e.id === Number(a.id)).map((e) => ({
    id: e.id, provider: e.provider, account: e.account, thread_id: `t${e.id}`, from_addr: e.from_addr, from_name: e.from_name,
    to_addrs: [e.account], cc_addrs: [], subject: e.subject, body_text: e.snippet, received_at: e.received_at,
    is_read: e.is_read, has_attachments: e.has_attachments, labels: e.labels, tags: e.tags,
  })),
  listar_cuentas: () => [...new Set(CORREOS.map((e) => e.account))].sort().map((address) => {
    const propios = CORREOS.filter((e) => e.account === address);
    return { provider: propios[0].provider, address, kind: 'fake', enabled: true, emails: propios.length, last_received: propios[0].received_at };
  }),
};

// Parámetros de cada herramienta, leídos de los $fromAI(...) del nodo, como hace n8n.
const TIPOS = { string: 'string', boolean: 'boolean', number: 'number' };
const TOOLS = Object.keys(HERRAMIENTAS).map((nombre) => {
  const p = nodo(nombre).parameters;
  const properties = {};
  for (const m of (p.options?.queryReplacement || '').matchAll(/\$fromAI\('(\w+)', '([^']*)', '(\w+)'/g)) {
    properties[m[1]] = { type: TIPOS[m[3]] || 'string', description: m[2] };
  }
  return { type: 'function', function: { name: nombre, description: p.toolDescription, parameters: { type: 'object', properties } } };
});

const post = async (cuerpoPedido) => {
  const cuerpo = await ritmoSuave('/api/chat', cuerpoPedido);
  const r = await fetch(`${URL_OLLAMA}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cuerpo) });
  if (!r.ok) throw new Error(`/api/chat -> HTTP ${r.status}: ${await r.text()}`);
  return r.json();
};

const { model, options } = nodo('Ollama (chat)').parameters;
const cuerpoBase = {
  model, stream: false, keep_alive: options.keepAlive, think: options.think, tools: TOOLS,
  options: { temperature: options.temperature, num_ctx: Number(opcion('num-ctx', options.numCtx)), num_predict: CON_TOPE ? options.numPredict : TOPE_SEGURIDAD },
};
const sistema = nodo('Agente de correo').parameters.options.systemMessage
  .replace(/^=/, '')
  .replace('{{ $now.toISO() }}', new Date(ahora).toISOString());
const maxIteraciones = nodo('Agente de correo').parameters.options.maxIterations;

const percentil = (valores, p) => {
  const v = [...valores].sort((a, b) => a - b);
  return v.length ? v[Math.max(0, Math.ceil((p / 100) * v.length) - 1)] : null;
};

(async () => {
  console.log(`Ollama (chat): model=${model} options=${JSON.stringify(options)}; num_predict usado: ${cuerpoBase.options.num_predict}${CON_TOPE ? ' (tope del nodo)' : ' (seguridad, sin tope del nodo)'}`);
  console.log(`Correos fake: ${CORREOS.length} en ${HERRAMIENTAS.listar_cuentas().length} cuentas, ${CORREOS.filter((e) => !e.is_read).length} sin leer.`);
  const filas = [];
  for (let rep = 1; rep <= REPETICIONES; rep += 1) {
    for (const [id, turnos] of conversaciones) {
      const memoria = [];
      for (let t = 0; t < turnos.length; t += 1) {
        const messages = [{ role: 'system', content: sistema }, ...memoria, { role: 'user', content: turnos[t] }];
        const usadas = [];
        let devueltos = [];
        let final = '';
        for (let paso = 1; paso <= maxIteraciones; paso += 1) {
          const inicio = Date.now();
          const espera0 = SUAVE.esperaTotalMs;
          const r = await post({ ...cuerpoBase, messages });
          const esperaMs = SUAVE.esperaTotalMs - espera0;
          const calls = r.message.tool_calls || [];
          const fila = {
            rep, conv: id, turno: t + 1, paso, tipo: calls.length ? 'herramienta' : 'respuesta',
            prompt_tokens: r.prompt_eval_count, salida_tokens: r.eval_count,
            fin: r.done_reason === 'length' && r.prompt_eval_count + r.eval_count >= cuerpoBase.options.num_ctx ? 'contexto' : r.done_reason,
            s: +((Date.now() - inicio - esperaMs) / 1000).toFixed(1), tok_s: r.eval_duration ? +(r.eval_count / (r.eval_duration / 1e9)).toFixed(1) : null,
            herramientas: calls.map((c) => `${c.function.name}(${JSON.stringify(c.function.arguments)})`).join(' '),
            // Correos de la última búsqueda cuyo asunto aparece en la respuesta (cita, #282).
            asuntos_citados: !calls.length && devueltos.length
              ? `${devueltos.filter((e) => (r.message.content || '').includes(e.subject)).length}/${devueltos.length}` : undefined,
          };
          filas.push(fila);
          console.log(`FILA ${JSON.stringify(fila)}`);
          messages.push(r.message);
          if (!calls.length) { final = r.message.content || ''; break; }
          for (const c of calls) {
            usadas.push(c.function.name);
            const h = HERRAMIENTAS[c.function.name];
            const salida = h ? h(c.function.arguments || {}) : { error: `herramienta desconocida: ${c.function.name}` };
            if (c.function.name === 'buscar_correos') devueltos = salida[0].resultado.correos;
            messages.push({ role: 'tool', tool_name: c.function.name, content: JSON.stringify(salida) });
          }
        }
        memoria.push({ role: 'user', content: turnos[t] }, { role: 'assistant', content: final });
        if (MOSTRAR) console.log(`-- rep ${rep} ${id} turno ${t + 1} (${usadas.join(', ') || 'sin herramientas'}): ${turnos[t]}\n${final}\n--`);
      }
    }
  }

  const tabla = conversaciones.map(([id]) => {
    const f = filas.filter((x) => x.conv === id);
    return {
      conv: id, pasos: f.length, max_salida: Math.max(...f.map((x) => x.salida_tokens)),
      max_respuesta: Math.max(0, ...f.filter((x) => x.tipo === 'respuesta').map((x) => x.salida_tokens)),
      max_prompt: Math.max(...f.map((x) => x.prompt_tokens)), cortados_tope: f.filter((x) => x.fin === 'length').length,
      cortados_contexto: f.filter((x) => x.fin === 'contexto').length,
      asuntos_citados: f.filter((x) => x.asuntos_citados).map((x) => x.asuntos_citados).join(' ') || '-',
      s_total: +f.reduce((s, x) => s + x.s, 0).toFixed(1),
    };
  });
  console.table(tabla);
  const salidas = filas.map((x) => x.salida_tokens);
  const p99 = percentil(salidas, 99);
  const tokens = {
    pasos: salidas.length, p50: percentil(salidas, 50), p95: percentil(salidas, 95), p99, max: Math.max(...salidas),
    cortados_tope: filas.filter((x) => x.fin === 'length').length, cortados_contexto: filas.filter((x) => x.fin === 'contexto').length,
    num_ctx: cuerpoBase.options.num_ctx, max_prompt: Math.max(...filas.map((x) => x.prompt_tokens)),
    tope_propuesto: Math.ceil((p99 * 1.5) / 100) * 100,
  };
  console.log(`TOKENS ${JSON.stringify(tokens)}`);
})().catch((e) => { console.error(`ERROR: ${e.message} ${e.cause ? `(${e.cause.code || e.cause.message})` : ''}`); process.exit(1); });
