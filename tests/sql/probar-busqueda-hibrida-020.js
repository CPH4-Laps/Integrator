#!/usr/bin/env node
// Prueba de la migración 020 (mail.search_hybrid, #86) en el entorno de pruebas compartido: una base t_probar_020_<hex>
// en el Postgres con pgvector de mailhub-pruebas, con init.sql y todas las migraciones de la rama. Sin modelo, unos 6000
// trozos fake con vectores deterministas por tema (modelo «falso-1024») bastan para RRF, filtros, iterative_scan,
// EXPLAIN, errores y permisos. Con --modelo, un corpus fake de 18 correos y 10 consultas con qwen3-embedding:0.6b del
// Ollama único del stack (mailhub-ollama-1) a través de tests/ia/puente-embed.js, con el candado
// c:\Code\Davi\ollama-en-uso.txt, una petición a la vez y sin cargar otro modelo encima de uno ajeno.
// Ninguna prueba levanta un Postgres ni un Ollama propios. Solo datos fake (example.test). Al terminar borra la base, sus
// roles y el puente. No toca el stack.
// Uso (Windows, Docker Desktop): node tests/sql/probar-busqueda-hibrida-020.js [--modelo] [--salida <archivo.txt>]
'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const EC = require('../lib/entorno-compartido');

const RAIZ = path.resolve(__dirname, '..', '..');
const PUENTE = `mailhub-pruebas-puente20-${crypto.randomBytes(4).toString('hex')}`;
const IMAGEN_N8N = `docker.n8n.io/n8nio/n8n:${process.env.N8N_VERSION || '2.42.6'}`;
const MODELO = 'qwen3-embedding:0.6b';
const FALSO = 'falso-1024';
const OLLAMA_STACK = 'mailhub-ollama-1';
const RED_OLLAMA = 'mailhub_ollama_net';   // la de Ollama en el stack desde #405 (ya no está en mailhub_default)
const CANDADO = path.resolve(RAIZ, '..', 'ollama-en-uso.txt');
const INSTRUCCION = 'Instruct: Given a question, retrieve email passages that answer the question\nQuery: ';
const CON_MODELO = process.argv.includes('--modelo');
const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');
const TEMAS = ['energía eléctrica consumo kWh factura de luz', 'obra concreto cimentación interventoría', 'viaje vuelo reserva hotel',
  'banco extracto transferencia saldo', 'salud cita médica examen', 'pedido papelería tóner', 'agua acueducto consumo m3',
  'internet fibra plan megas', 'colegio matrícula pensión', 'seguro póliza vehículo'];

let db = null;
let puenteCreado = false;
let fallos = 0;
const lineas = [];
function log(texto = '') {
  const limpio = String(texto).split(RAIZ).join('<repo>');
  lineas.push(limpio);
  console.log(limpio);
}
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const segundos = (t) => ((Date.now() - t) / 1000).toFixed(1);

function ejecutar(cmd, args, { entrada, tiempo = 0 } = {}) {
  return new Promise((resolver) => {
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: tiempo, windowsHide: true },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, opciones) => ejecutar('docker', args, opciones);

// Sin usuario, el superusuario del entorno; 'mail_app' y 'mail_reader' son los roles de la base de la prueba.
const sql = (texto, usuario) => db.sql(texto, usuario);
async function valor(texto, usuario) {
  const r = await sql(texto, usuario);
  if (!r.ok) throw new Error(`SQL (${usuario || 'superusuario'}): ${r.err}\n${texto.slice(0, 600)}`);
  return r.out;
}
const filas = (texto, usuario) => db.filas(texto, usuario);
const q = (s) => (s === null || s === undefined ? 'NULL' : `$q$${s}$q$`);

// p de search_hybrid en SQL. tema: vector de consulta del tema (0..9) en el modelo falso; vec: texto '[...]' ya calculado.
function P({ tema, vec, query, account, since, until, limit, model = FALSO, comoArray = false }) {
  const partes = [];
  if (tema !== undefined) partes.push(`'embedding', ${comoArray ? `to_jsonb(prueba.vec(${tema}, 0, 0)::real[])` : `prueba.vec(${tema}, 0, 0)::text`}`);
  if (vec) partes.push(`'embedding', ${q(vec)}`);
  if (query !== undefined) partes.push(`'query', ${q(query)}`);
  if (account) partes.push(`'account', ${q(account)}`);
  if (since) partes.push(`'since', (${since})::text`);
  if (until) partes.push(`'until', (${until})::text`);
  if (limit !== undefined) partes.push(`'limit', ${limit}`);
  if (model) partes.push(`'model', ${q(model)}`);
  return `jsonb_build_object(${partes.join(', ')})`;
}
const buscar = (p, usuario = 'mail_reader') => filas(`SELECT * FROM mail.search_hybrid(${P(p)})`, usuario);
const resumen = (r) => r.map((x) => `${x.subject}${x.attachment_id ? ' (adjunto)' : ''} [s${x.semantic_rank ?? '-'} t${x.text_rank ?? '-'} `
  + `r${x.reference_rank ?? '-'} ${Number(x.score).toFixed(5)}]`).join(' | ');
const rrf = (x) => [x.semantic_rank, x.text_rank, x.reference_rank].reduce((s, r) => s + (r ? 1 / (60 + r) : 0), 0);

// --- Puente /api/embed y candado de Ollama (solo con --modelo) ---
async function puente(ruta, cuerpo) {
  const codigo = 'fetch("http://127.0.0.1:11434" + process.argv[1], process.argv[2] ? { method: "POST", body: process.argv[2] } : {})'
    + '.then((r) => r.text()).then((t) => process.stdout.write(t)).catch((e) => { console.error(e.message); process.exit(1); });';
  const r = await docker(['exec', PUENTE, 'node', '-e', codigo, ruta, ...(cuerpo ? [JSON.stringify(cuerpo)] : [])], { tiempo: 240000 });
  if (r.status !== 0) throw new Error(`puente ${ruta}: ${r.err}`);
  return JSON.parse(r.out);
}
const embed = async (textos) => {
  const r = await puente('/api/embed', { model: MODELO, input: textos, truncate: true, keep_alive: '1m', options: { num_ctx: 2048 } });
  if (!Array.isArray(r.embeddings) || r.embeddings.length !== textos.length) throw new Error(`/api/embed: ${JSON.stringify(r).slice(0, 300)}`);
  return r.embeddings;
};
async function gpu() {
  const r = await ejecutar('nvidia-smi', ['--query-gpu=memory.used,memory.total,temperature.gpu,utilization.gpu', '--format=csv,noheader,nounits']);
  const [usada, total, temp, uso] = r.out.trim().split('\n')[0].split(',').map((x) => Number(x.trim()));
  return { usada, total, temp, uso };
}
const ollamaPs = async () => (await docker(['exec', OLLAMA_STACK, 'ollama', 'ps'])).out.trim();
const MARCA = `probar-busqueda-hibrida-020.js pid ${process.pid}`;
async function tomarCandado() {
  const t = Date.now();
  for (;;) {
    let ajeno = null;
    if (fs.existsSync(CANDADO)) {
      const edadMin = (Date.now() - fs.statSync(CANDADO).mtimeMs) / 60000;
      const texto = fs.readFileSync(CANDADO, 'utf8');
      if (edadMin < 30 && !texto.includes(MARCA)) ajeno = `${texto.split('\n')[0]} (${edadMin.toFixed(0)} min)`;
    }
    const cargados = (await ollamaPs()).split('\n').slice(1).map((l) => l.split(/\s+/)[0]).filter(Boolean);
    const otro = cargados.find((m) => m !== MODELO);
    const g = await gpu();
    if (!ajeno && !otro && g.temp < 80) {
      fs.writeFileSync(CANDADO, [`agente: desarrollador-ia (IA 2, #86) - ${MARCA}`,
        `modelo: ${MODELO} (modo suave, Ollama del stack via tests/ia/puente-embed.js; nunca glm-ocr ni qwen a la vez)`,
        `inicio: ${new Date().toISOString()}`, ''].join('\n'));
      return { esperaS: segundos(t), gpu: g };
    }
    if (Date.now() - t > 45 * 60000) throw new Error(`sin turno de Ollama tras 45 min: ${ajeno || otro || `GPU a ${g.temp} °C`}`);
    log(`      espera: ${ajeno ? `candado ajeno ${ajeno}` : otro ? `${otro} cargado en Ollama` : `GPU a ${g.temp} °C`}; reintento en 30 s`);
    await dormir(30000);
  }
}
const soltarCandado = () => {
  if (fs.existsSync(CANDADO) && fs.readFileSync(CANDADO, 'utf8').includes(MARCA)) fs.unlinkSync(CANDADO);
};

// --- Corpus fake para --modelo: 18 correos y 10 consultas con el correo esperado ---
const CORPUS = {
  energia: ['Factura de energía de octubre', 'Adjuntamos la factura de energía eléctrica de octubre de 2026 por 184.500 COP; vence el 25 de octubre. Empresa de Energía Ficticia S.A.S.'],
  agua: ['Recibo del acueducto', 'Su consumo de agua de septiembre fue de 18 m3; el total es 96.300 COP y debe pagarse antes del 5 de noviembre.'],
  internet: ['Plan de fibra de 500 megas', 'Su plan de internet de fibra óptica sube a 500 megas desde noviembre sin costo adicional.'],
  hotel: ['Reserva confirmada en Cartagena', 'Su reserva en el Hotel Ficticio del Mar del 12 al 15 de diciembre está confirmada. Adjuntamos la factura FAC-2026-0042 por 1.250.000 COP.'],
  vuelo: ['Itinerario de vuelo Bogotá - Madrid', 'El vuelo FX123 sale el 3 de diciembre a las 22:40 desde El Dorado; incluye equipaje de 23 kg.'],
  cita: ['Recordatorio de cita de odontología', 'Su cita de odontología es el martes 20 de octubre a las 9:00 en la sede norte de la Clínica Ficticia.'],
  examen: ['Resultados de laboratorio disponibles', 'Los resultados de su hemograma y de la prueba de glucosa ya están en el portal del paciente.'],
  banco: ['Extracto de cuenta de ahorros', 'El extracto de septiembre de su cuenta de ahorros terminada en 4321 muestra un saldo de 3.200.000 COP.'],
  transferencia: ['Transferencia recibida', 'Recibió una transferencia de 450.000 COP de Juan Ejemplo por concepto de arriendo de octubre.'],
  obra: ['Acta del comité de obra', 'Se aprobó el vaciado de la losa del piso 3; la interventoría pide ensayos de cilindros de concreto a 28 días.'],
  pedido: ['Pedido de tóner confirmado', 'Su pedido 4472 de dos cartuchos de tóner llega el martes a la oficina.'],
  colegio: ['Matrícula 2027', 'La matrícula para el año escolar 2027 abre el 1 de noviembre; la pensión mensual será de 680.000 COP.'],
  seguro: ['Renovación de la póliza del vehículo', 'Su póliza todo riesgo del vehículo de placa ABC123 vence el 30 de noviembre.'],
  papeleria: ['Factura FAC-2026-0043 de papelería', 'Adjuntamos la factura FAC-2026-0043 por la compra de resmas de papel y carpetas.'],
  gimnasio: ['Cambio de horario del gimnasio', 'A partir del lunes el gimnasio abrirá de 5:00 a 22:00 de lunes a sábado.'],
  renta: ['Recordatorio de declaración de renta', 'El plazo para presentar la declaración de renta según los dos últimos dígitos de su NIT vence el 18 de octubre.'],
  mascota: ['Vacuna anual de Luna', 'Recuerde la vacuna anual de su perra Luna en la Veterinaria Ficticia el 2 de noviembre.'],
  arriendo: ['Incremento del canon de arriendo', 'El canon de arriendo del apartamento aumentará un 9 % a partir de enero de 2027.'],
};
const CONSULTAS = [
  ['¿Cuánto debo pagar de luz este mes?', 'energia'],
  ['¿Cuándo tengo cita con el dentista?', 'cita'],
  ['información de mi vuelo a España', 'vuelo'],
  ['FAC-2026-0042', 'hotel'],
  ['saldo de la cuenta de ahorros', 'banco'],
  ['¿quién me pagó el arriendo?', 'transferencia'],
  ['resultados del examen de sangre', 'examen'],
  ['cuándo vence el seguro del carro', 'seguro'],
  ['cuánto cuesta la pensión del colegio el próximo año', 'colegio'],
  ['pruebas de resistencia del concreto en la obra', 'obra'],
];

const pasos = {
  async preparar() {
    log(`# Prueba de la migracion 020 mail.search_hybrid (#86), entorno compartido${CON_MODELO ? ' (con --modelo)' : ''}`);
    const t = Date.now();
    db = await EC.crearBase('probar-020', { log: (x) => log(`      ${x}`) });
    const pg = (await EC.estadoContenedores([EC.contenedor('postgres')]))[0];
    const vector = await valor("SELECT extversion FROM pg_extension WHERE extname = 'vector'");
    ok(/pgvector/.test(pg.imagen) && vector >= '0.8', `${db.base} en ${EC.contenedor('postgres')} (${pg.imagen}, pgvector ${vector}) en ${segundos(t)} s; sin Postgres propio`);
    const v = (await filas('SELECT version FROM mail.schema_migrations ORDER BY version')).map((x) => x.version);
    ok(v.includes('003-trozos-pgvector') && v.includes('020-busqueda-hibrida') && v.indexOf('003-trozos-pgvector') < v.indexOf('020-busqueda-hibrida'),
      'migraciones de la rama aplicadas en orden, con la 003 antes de la 020', v.join(', '));
  },

  async funcion() {
    log('\n## La funcion: SECURITY DEFINER con search_path fijo, iterative_scan, permisos');
    const f = (await filas(`SELECT p.prosecdef AS definer, p.provolatile AS volatil, p.proconfig AS config,
        has_function_privilege('mail_reader', p.oid, 'EXECUTE') AS lector, has_function_privilege('mail_app', p.oid, 'EXECUTE') AS app,
        has_function_privilege('public', p.oid, 'EXECUTE') AS publico, pg_get_function_result(p.oid) AS resultado
      FROM pg_proc p WHERE p.oid = 'mail.search_hybrid(jsonb)'::regprocedure`))[0];
    ok(f && f.definer && f.volatil === 's' && f.lector && f.app && !f.publico,
      'mail.search_hybrid(jsonb): STABLE, SECURITY DEFINER, EXECUTE para mail_reader y mail_app, no para PUBLIC', JSON.stringify(f));
    ok(f && ['search_path=mail, pg_temp', 'hnsw.iterative_scan=relaxed_order', 'hnsw.ef_search=100'].every((x) => f.config.includes(x)),
      'criterio 2 (D19): la funcion fija hnsw.iterative_scan = relaxed_order (y ef_search 100) y un search_path sin public ni pg_temp delante',
      JSON.stringify(f?.config));
    ok(f && !/embedding|halfvec|vector/.test(f.resultado) && /fragment text/.test(f.resultado) && /score double precision/.test(f.resultado),
      'criterio 1: devuelve email_id, attachment_id, account, subject, received_at, fragment y score (y nunca el embedding)', f?.resultado);
    const lector = await sql('SELECT count(*) FROM mail.chunks;', 'mail_reader');
    ok(!lector.ok && /permission denied|permiso denegado/i.test(lector.err), 'mail_reader sigue sin leer mail.chunks (solo con la funcion)', lector.err);
  },

  async datos() {
    log('\n## Datos fake: 1500 correos de relleno x 4 trozos, cuenta secundaria de 3000 trozos, referencia FAC-2026-0042 y otro modelo');
    const t = Date.now();
    await valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'principal@example.test', 'personal'),
  ('outlook', 'secundaria@example.test', 'personal'), ('gmail', 'evaluacion@example.test', 'personal');
CREATE SCHEMA prueba; GRANT USAGE ON SCHEMA prueba TO PUBLIC;
-- Vector del tema t (0..9) con ruido determinista s: el tema pesa lo mismo que el ruido, así que dentro de un tema hay
-- vecinos más y menos parecidos, y entre temas la similitud es casi 0. Con ruido 0, la consulta «pura» del tema.
CREATE FUNCTION prueba.vec(t int, s int, ruido real DEFAULT 0.35) RETURNS halfvec(1024) LANGUAGE sql IMMUTABLE AS $f$
  SELECT (array_agg(((CASE WHEN d % 10 = t THEN 1.0 ELSE 0.0 END) + ruido * sin(s * 12.9898 + d * 78.233))::real ORDER BY d))::real[]::halfvec(1024)
    FROM generate_series(0, 1023) d $f$;
CREATE FUNCTION prueba.tema(t int) RETURNS text LANGUAGE sql IMMUTABLE AS $f$
  SELECT (ARRAY[${TEMAS.map((x) => q(x)).join(', ')}])[t + 1] $f$;`);
    // Relleno: 1500 correos de la cuenta principal repartidos en 400 días (5 % en los últimos 20), tema = n % 10.
    await valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at)
SELECT 'gmail', 'principal@example.test', 'p020-' || g, 'remitente' || (g % 50) || '@example.test',
       'Relleno ' || g || ' (' || split_part(prueba.tema(g % 10), ' ', 1) || ')', 'cuerpo', now() - (g % 400) * interval '1 day' - interval '1 hour'
  FROM generate_series(1, 1500) g;
INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at)
SELECT 'outlook', 'secundaria@example.test', 's020-' || g, 'proveedor@example.test', 'Secundaria ' || g || ' (energía)', 'cuerpo',
       now() - (g % 400) * interval '1 day' - interval '2 hours'
  FROM generate_series(1, 1500) g;`);
    // Trozos de unos 900 caracteres, como los de 12 (hasta 1200): con trozos cortos la tabla cabe en pocas páginas y el
    // planificador prefiere leerla entera antes que usar el índice GIN.
    const relleno = q(' Texto de relleno para que el trozo mida como los reales del workflow 12, con palabras comunes del correo diario. '.repeat(7));
    await valor(`INSERT INTO mail.chunks (email_id, source, chunk_index, content, content_sha256, embedding, model)
SELECT e.id, 'body', i, 'Asunto: ' || e.subject || E'\\n' || 'Párrafo ' || i || ' sobre ' || prueba.tema(n % 10) || ' del correo de relleno ' || n || '.' || ${relleno},
       repeat('0', 64), prueba.vec(n % 10, n * 10 + i), '${FALSO}'
  FROM (SELECT id, subject, split_part(message_id, '-', 2)::int AS n FROM mail.emails WHERE message_id LIKE 'p020-%') e,
       generate_series(0, 3) i;
INSERT INTO mail.chunks (email_id, source, chunk_index, content, content_sha256, embedding, model)
SELECT e.id, 'body', i, 'Asunto: ' || e.subject || E'\\n' || 'Factura de energía de la cuenta secundaria, párrafo ' || i || '.' || ${relleno},
       repeat('0', 64), prueba.vec(0, 50000 + n * 10 + i), '${FALSO}'
  FROM (SELECT id, subject, split_part(message_id, '-', 2)::int AS n FROM mail.emails WHERE message_id LIKE 's020-%') e,
       generate_series(0, 1) i;`);
    // Especiales: la referencia (tema viaje, lejos de una consulta de energía), una casi igual, acentos y otro modelo.
    const especial = async (clave, asunto, cuerpo, tema, dias = 3) => Number(await valor(`WITH e AS (
  INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at)
  VALUES ('gmail', 'principal@example.test', 'esp020-${clave}', 'especial@example.test', ${q(asunto)}, ${q(cuerpo)}, now() - interval '${dias} days')
  RETURNING id)
INSERT INTO mail.chunks (email_id, source, chunk_index, content, content_sha256, embedding, model)
SELECT id, 'body', 0, ${q(`Asunto: ${asunto}\n${cuerpo}`)}, repeat('0', 64), prueba.vec(${tema}, 90000 + ${tema}), '${FALSO}' FROM e RETURNING email_id;`));
    pasos.E = {
      ref: await especial('ref', 'Reserva confirmada en Cartagena', 'Su reserva en el hotel del 12 al 15 de diciembre está confirmada. '
        + 'Adjuntamos la factura FAC-2026-0042 por 1.250.000 COP (example.test).', 2),
      casi: await especial('casi', 'Factura FAC-2026-0043 de energía', 'Adjuntamos la factura FAC-2026-0043 de energía eléctrica de noviembre.', 0),
      acento: await especial('acento', 'Facturación electrónica habilitada', 'Desde noviembre recibirá la facturación electrónica de su proveedor ficticio.', 4, 2),
    };
    // Un adjunto del correo de referencia con un texto largo: su documento es (email_id, attachment_id) y el fragmento
    // no pasa de 400 caracteres aunque el trozo tenga más.
    const largo = `${'Detalle de la estadía y servicios del hotel ficticio. '.repeat(20)}Referencia de pago FAC-2026-0042. ${'Condiciones de cancelación. '.repeat(20)}`;
    pasos.A = Number(await valor(`INSERT INTO mail.attachments (email_id, part_index, filename, size_bytes, sha256)
  VALUES (${pasos.E.ref}, 1, 'factura-FAC-2026-0042.pdf', 2048, '${'a'.repeat(64)}') RETURNING id;`));
    await valor(`INSERT INTO mail.chunks (email_id, attachment_id, source, chunk_index, content, content_sha256, embedding, model)
  VALUES (${pasos.E.ref}, ${pasos.A}, 'attachment', 0, ${q(`Adjunto: factura-FAC-2026-0042.pdf\n${largo}`)}, repeat('0', 64), prueba.vec(2, 91000), '${FALSO}');
INSERT INTO mail.chunks (email_id, source, chunk_index, content, content_sha256, embedding, model)
  VALUES (${pasos.E.casi}, 'body', 1, 'Trozo de otro modelo con FAC-2026-0042', repeat('0', 64), prueba.vec(0, 92000), 'otro-modelo');
VACUUM ANALYZE mail.chunks; ANALYZE mail.emails;`);
    // VACUUM vacía la lista pendiente del GIN (fastupdate), como haría autovacuum en el stack; con miles de filas recién
    // insertadas en ella, el planificador no usa el índice.
    const n = await filas(`SELECT model, count(*)::int AS n FROM mail.chunks GROUP BY model ORDER BY model`);
    ok(n.find((x) => x.model === FALSO)?.n === 6000 + 3000 + 4, `${n.map((x) => `${x.n} trozos de ${x.model}`).join(', ')} en ${segundos(t)} s `
      + '(principal: 1500 correos x 4 de 10 temas; secundaria: 1500 x 2, todos de energia)');
  },

  async rrf() {
    log('\n## Criterio 1: dos listas (HNSW y texto completo) combinadas con RRF k = 60');
    const r = await buscar({ tema: 0, query: 'factura de energía' });
    const formula = r.every((x) => Math.abs(Number(x.score) - rrf(x)) < 1e-12);
    const orden = r.every((x, i) => i === 0 || Number(r[i - 1].score) >= Number(x.score));
    ok(r.length === 10 && formula && orden, '10 resultados por defecto; score = suma de 1/(60 + posicion) en cada lista, en orden descendente',
      resumen(r.slice(0, 4)));
    const cols = Object.keys(r[0] || {}).join(',');
    ok(cols === 'email_id,attachment_id,account,from_addr,subject,received_at,source,fragment,score,semantic_rank,text_rank,reference_rank',
      'columnas: email_id, attachment_id, account, from_addr, subject, received_at, source, fragment, score y la posicion en cada lista', cols);
    ok(r.some((x) => x.semantic_rank && x.text_rank) && r.every((x) => x.semantic_rank || x.text_rank) && r.every((x) => !x.reference_rank),
      'hay documentos en las dos listas, todos estan en alguna y, sin codigos en la consulta, no hay lista de referencias');
    const docs = r.map((x) => `${x.email_id}:${x.attachment_id}`);
    ok(new Set(docs).size === docs.length, 'un documento (correo o adjunto) aparece una sola vez aunque tenga varios trozos en las listas');

    const sem = await buscar({ tema: 3 });
    ok(sem.length === 10 && sem.every((x) => x.semantic_rank && !x.text_rank && /\(banco\)/.test(x.subject))
      && sem.every((x, i) => x.semantic_rank === i + 1),
    'solo embedding: lista semantica sola, los 10 del tema banco en orden de posicion', resumen(sem.slice(0, 3)));
    const txt = await buscar({ query: 'facturacion' });
    ok(txt.length >= 1 && txt[0].email_id === pasos.E.acento && txt.every((x) => x.text_rank && !x.semantic_rank),
      'solo query: «facturacion» sin tilde encuentra «Facturación electrónica» (es_unaccent) sin vector', resumen(txt.slice(0, 3)));
    const arr = await buscar({ tema: 3, comoArray: true });
    ok(JSON.stringify(arr.map((x) => x.email_id)) === JSON.stringify(sem.map((x) => x.email_id)),
      'el embedding se acepta como array JSON o como texto \'[...]\' con el mismo resultado');
    const app = await buscar({ tema: 3 }, 'mail_app');
    ok(app.length === 10, 'mail_app tambien puede ejecutarla');
  },

  async referencia() {
    log('\n## Criterio 3: la referencia exacta FAC-2026-0042 entra en el top 3 aunque la parte semantica no la priorice');
    const E = pasos.E;
    const sola = await buscar({ tema: 0 });
    ok(!sola.some((x) => x.email_id === E.ref), 'con el vector de una consulta de energia, la parte semantica sola no la trae en el top 10',
      resumen(sola.slice(0, 3)));
    for (const query of ['FAC-2026-0042', 'factura FAC-2026-0042', '¿me llegó la factura fac-2026-0042 del hotel?', 'factura de energía FAC-2026-0042']) {
      const r = await buscar({ tema: 0, query });
      const i = r.findIndex((x) => x.email_id === E.ref);
      const casi = r.findIndex((x) => x.email_id === E.casi);
      ok(i >= 0 && i < 3 && !r[i].semantic_rank && r[i].reference_rank <= 2 && (casi < 0 || casi > i),
        `«${query}» + vector de energia: el correo de la referencia en la posicion ${i + 1} (top 3) sin estar en la lista semantica, `
        + 'por delante de FAC-2026-0043', resumen(r.slice(0, 4)));
    }
    const r = await buscar({ tema: 0, query: 'FAC-2026-0042', limit: 30 });
    const adj = r.find((x) => x.attachment_id === pasos.A);
    ok(adj && adj.fragment.length <= 400 && adj.fragment.includes('«FAC-2026-0042»') && adj.source === 'attachment',
      `el adjunto es su propio documento; fragmento de ${adj?.fragment.length} caracteres (max 400) alrededor de la coincidencia`, adj?.fragment);
    ok(r.every((x) => !x.text_rank || x.email_id === E.ref), 'solo el correo de la referencia (cuerpo y adjunto) coincide por texto');
    ok(!r.some((x) => x.email_id === E.casi && x.text_rank), 'FAC-2026-0043 no coincide por texto con FAC-2026-0042');
    const otro = await buscar({ tema: 0, query: 'FAC-2026-0042', model: 'otro-modelo' });
    ok(otro.length === 1 && otro[0].email_id === E.casi, 'solo se mezclan trozos del modelo pedido (otro-modelo: su unico trozo)', resumen(otro));
  },

  async filtros() {
    log('\n## Criterio 2: filtros por cuenta y fecha con hnsw.iterative_scan = relaxed_order');
    const cuenta = await buscar({ tema: 0, account: '  Secundaria@Example.TEST ', limit: 20 });
    ok(cuenta.length === 20 && cuenta.every((x) => x.account === 'secundaria@example.test'),
      'cuenta (sin distinguir mayusculas ni espacios): 20 de 20 pedidos, todos de secundaria@example.test', resumen(cuenta.slice(0, 2)));
    const since = 'now() - interval \'40 days\'';
    const recientes = await buscar({ tema: 5, since, limit: 10 });
    const limite = await valor(`SELECT (${since})::text`);
    ok(recientes.length === 10 && recientes.every((x) => x.received_at >= limite.replace(' ', 'T').slice(0, 19) && /\(pedido\)/.test(x.subject)),
      'since (ultimos 40 dias, ~10 % de los trozos): 10 de 10 pedidos, todos del tema y dentro de la ventana', resumen(recientes.slice(0, 3)));
    const ventana = await buscar({ tema: 5, since: 'now() - interval \'200 days\'', until: 'now() - interval \'100 days\'', limit: 30 });
    const fechas = await filas(`SELECT bool_and(received_at >= now() - interval '200 days' AND received_at < now() - interval '100 days') AS dentro
      FROM mail.emails WHERE id IN (${ventana.map((x) => x.email_id).join(',') || 0})`);
    ok(ventana.length === 30 && fechas[0].dentro, 'since + until: 30 de 30 (el maximo), todos en [since, until)');

    // Lo que hace iterative_scan: la cuenta secundaria (un tercio de los trozos, todos de energia) y una consulta de
    // salud. Los vecinos de la consulta son todos de la principal: sin el ajuste, el indice da ef_search candidatos y el
    // filtro los descarta todos.
    const lista = `SELECT c.id FROM mail.chunks c WHERE c.model = '${FALSO}' AND c.account = 'secundaria@example.test'
      ORDER BY c.embedding <=> prueba.vec(4, 0, 0) LIMIT 50`;
    const plan = (await valor(`SET hnsw.ef_search = 100; EXPLAIN (COSTS off) ${lista}`)).split('\n').filter((l) => !/Order By|Sort Key/.test(l)).join('\n');
    const sin = await valor(`SET hnsw.ef_search = 100; SET hnsw.iterative_scan = off; SELECT count(*) FROM (${lista}) x`);
    const con = await valor(`SET hnsw.ef_search = 100; SET hnsw.iterative_scan = relaxed_order; SELECT count(*) FROM (${lista}) x`);
    pasos.iterativo = { sin: Number(sin), con: Number(con) };
    ok(/Index Scan using chunks_embedding_hnsw/.test(plan) && pasos.iterativo.con === 50 && pasos.iterativo.sin < 50,
      `cuenta secundaria + consulta de salud, con el indice HNSW: sin iterative_scan, ${pasos.iterativo.sin} de 50 trozos; con relaxed_order, `
      + `${pasos.iterativo.con} de 50`, plan);
    const salud = await buscar({ tema: 4, account: 'secundaria@example.test', limit: 10 });
    ok(salud.length === 10 && salud.every((x) => x.account === 'secundaria@example.test'),
      'la funcion con ese mismo filtro devuelve los 10 pedidos, todos de la cuenta secundaria', resumen(salud.slice(0, 2)));
    const r = await sql(`SELECT count(*) FROM mail.search_hybrid(${P({ tema: 0, query: 'energía' })}); SHOW hnsw.iterative_scan; SHOW hnsw.ef_search;`, 'mail_reader');
    ok(r.ok && r.out.split('\n').slice(-2).join(',') === 'off,40', 'los ajustes solo valen dentro de la funcion: la sesion sigue con off y 40', r.out || r.err);
  },

  async explain() {
    log('\n## Criterio 4: EXPLAIN de la consulta de la funcion (auto_explain de las sentencias anidadas)');
    // El vector va ya calculado: si no, auto_explain registra también la consulta de prueba.vec.
    const vec = await valor('SELECT prueba.vec(0, 0, 0)::text');
    const r = await sql(`LOAD 'auto_explain';
SET auto_explain.log_min_duration = 0; SET auto_explain.log_nested_statements = on; SET auto_explain.log_level = warning;
SET auto_explain.log_analyze = on; SET auto_explain.log_timing = off;
SELECT count(*) FROM mail.search_hybrid(${P({ vec, query: 'FAC-2026-0042 Cartagena' })});`);
    const anidado = r.err.split(/WARNING:\s+duration/).find((b) => /CTE sem/.test(b)) || r.err;
    pasos.plan = anidado.replace(/\[[-0-9.e,]{200,}\]/g, '[...1024 valores...]').trim();
    ok(r.ok && /Index Scan using chunks_embedding_hnsw on chunks/.test(anidado) && /Bitmap Index Scan on chunks_tsv_idx/.test(anidado),
      'la lista semantica usa el indice HNSW (chunks_embedding_hnsw) y las de texto y referencias el GIN (chunks_tsv_idx)',
      pasos.plan.split('\n').filter((l) => /Scan on|Scan using|CTE (sem|txt|ref)/.test(l)).map((l) => l.trimEnd()).join('\n'));
    log(`      plan completo (auto_explain, ANALYZE sin tiempos):\n      ${pasos.plan.split('\n').join('\n      ')}`);
  },

  async errores() {
    log('\n## Entradas no validas y limites');
    const casos = [
      ['sin embedding ni query', "'{}'::jsonb", /hace falta embedding o query/],
      ['solo palabras vacias', `jsonb_build_object('query', 'de la y el')`, /hace falta embedding o query/],
      ['512 dimensiones', `jsonb_build_object('embedding', to_jsonb(array_fill(0.1::real, ARRAY[512])))`, /1024 dimensiones/],
      ['vector cero', `jsonb_build_object('embedding', to_jsonb(array_fill(0::real, ARRAY[1024])))`, /vector cero/],
      ['embedding que no es array', `jsonb_build_object('embedding', 42)`, /array de 1024/],
      ['p que no es objeto', "'[1,2]'::jsonb", /objeto JSON/],
      ['fecha no valida', `jsonb_build_object('query', 'factura', 'since', 'ayer')`, /invalid input syntax|sintaxis de entrada/],
    ];
    for (const [nombre, p, patron] of casos) {
      const r = await sql(`SELECT * FROM mail.search_hybrid(${p});`, 'mail_reader');
      ok(!r.ok && patron.test(r.err), `${nombre}: error claro`, r.err.split('\n')[0]);
    }
    const uno = await buscar({ tema: 0, limit: 0 });
    const max = await buscar({ tema: 0, limit: 500 });
    ok(uno.length === 1 && max.length === 30, `limit se acota a 1..30 (0 -> ${uno.length}, 500 -> ${max.length})`);
    const largo = await buscar({ tema: 0, query: `${'palabra '.repeat(400)}FAC-2026-0042` });
    ok(largo.length === 10, 'una query de 3600 caracteres se recorta a 500 sin error');
    const iny = await buscar({ query: "'); DROP TABLE mail.chunks; --" });
    ok(Number(await valor('SELECT count(*) FROM mail.chunks')) > 6000 && Array.isArray(iny),
      'una query con SQL dentro es solo texto (sin SQL dinamico): mail.chunks intacta');
  },

  async rendimiento() {
    log('\n## Latencia con ~9000 trozos (sin modelo)');
    const tiempos = [];
    for (const p of [{ tema: 0, query: 'FAC-2026-0042' }, { tema: 5, since: 'now() - interval \'40 days\'' }, { tema: 3, query: 'saldo del extracto' },
      { tema: 0, account: 'secundaria@example.test', query: 'energía' }]) {
      const r = await valor(`EXPLAIN (ANALYZE, TIMING off, SUMMARY on) SELECT * FROM mail.search_hybrid(${P(p)})`, 'mail_reader');
      tiempos.push(Number(r.match(/Execution Time: ([\d.]+)/)?.[1]));
    }
    pasos.latencia = tiempos;
    ok(tiempos.every((x) => x < 2000), `search_hybrid: ${tiempos.map((x) => `${x.toFixed(1)} ms`).join(', ')}`);
  },

  async modelo() {
    if (!CON_MODELO) { log('\n## Modelo real: omitido (usa --modelo)'); return; }
    log(`\n## Modelo real: ${MODELO} en el Ollama unico del stack (${OLLAMA_STACK}), con candado y modo suave`);
    const lista = (await docker(['exec', OLLAMA_STACK, 'ollama', 'list'])).out;
    ok(lista.includes(MODELO), `${MODELO} ya esta descargado en el stack (sin ollama pull)`, lista.split('\n').find((l) => l.startsWith('qwen3-embedding')) || '');
    if (!lista.includes(MODELO)) return;
    let r = await docker(['create', '--name', PUENTE, '--network', EC.RED, '--memory', '256m', '-e', 'MODO=real',
      '-e', `DESTINO=http://${OLLAMA_STACK}:11434`, '--entrypoint', 'node', IMAGEN_N8N, '/tmp/puente-embed.js']);
    puenteCreado = r.status === 0;
    if (r.status === 0) r = await docker(['cp', path.join(RAIZ, 'tests', 'ia', 'puente-embed.js'), `${PUENTE}:/tmp/puente-embed.js`]);
    if (r.status === 0) r = await docker(['network', 'connect', RED_OLLAMA, PUENTE]);
    if (r.status === 0) r = await docker(['start', PUENTE]);
    let estado = null;
    for (let i = 0; i < 20 && !estado; i++) { await dormir(500); estado = await puente('/_registro').catch(() => null); }
    ok(r.status === 0 && estado?.modo === 'real', `puente ${PUENTE} (modo real) en ${EC.RED} y ${RED_OLLAMA} solo para llegar a ${OLLAMA_STACK}`, r.err);
    if (!estado) return;

    const turno = await tomarCandado();
    log(`      candado tomado tras ${turno.esperaS} s; GPU antes: ${turno.gpu.usada} MiB de ${turno.gpu.total}, ${turno.gpu.temp} °C`);
    const muestras = [];
    let midiendo = true;
    const medidor = (async () => { while (midiendo) { muestras.push(await gpu()); await dormir(1000); } })();
    const claves = Object.keys(CORPUS);
    const vectores = {};
    let ps = '';
    try {
      const textos = claves.map((k) => `Asunto: ${CORPUS[k][0]}\n${CORPUS[k][1]}`);
      for (let i = 0; i < textos.length; i += 9) {
        (await embed(textos.slice(i, i + 9))).forEach((v, j) => { vectores[claves[i + j]] = v; });
        await dormir(1000);
      }
      for (const [pregunta] of CONSULTAS) {
        [vectores[`q:${pregunta}`]] = await embed([`${INSTRUCCION}${pregunta}`]);
        await dormir(1000);
      }
      ps = await ollamaPs();
    } finally {
      midiendo = false;
      await medidor;
      soltarCandado();
      log('      candado soltado; el modelo se descarga solo al minuto (keep_alive 1m)');
    }
    const reg = (await puente('/_registro')).registro.sort((a, b) => a.t0 - b.t0);
    const pico = Math.max(...muestras.map((m) => m.usada));
    const temp = Math.max(...muestras.map((m) => m.temp));
    const huecos = reg.slice(1).map((x, i) => x.t0 - (reg[i].t0 + reg[i].ms));
    ok(reg.length === 12 && reg.every((x) => x.estado === 200 && x.dimensiones === 1024) && huecos.every((h) => h >= 900),
      `${reg.length} llamadas a /api/embed (2 de 9 correos y 10 consultas), 1024 dimensiones, una a la vez y con pausa`);
    const docs = reg.slice(0, 2).map((x) => x.ms);
    const consultas = reg.slice(2).map((x) => x.ms);
    pasos.metricasModelo = { docs, consultas, pico, temp, antes: turno.gpu.usada, ps };
    log(`      latencia /api/embed: correos ${docs.join(', ')} ms (9 por llamada); consultas ${consultas.join(', ')} ms (1 por llamada)`);
    log(`      ollama ps:\n      ${ps.split('\n').join('\n      ')}`);
    ok(pico <= 5.5 * 1024 && temp < 85, `VRAM total de la GPU: pico ${pico} MiB (umbral 5632), temperatura maxima ${temp} °C (umbral 85)`,
      `antes ${turno.gpu.usada} MiB; ${muestras.length} muestras`);
    ok(!/glm-ocr|qwen3\.5/.test(ps), 'solo el modelo de embeddings cargado (ni glm-ocr ni qwen3.5 a la vez)', ps.split('\n')[1] || '');

    // Corpus en la cuenta evaluacion@example.test con el modelo real (los trozos fake son de otro modelo).
    const ids = {};
    for (const [i, k] of claves.entries()) {
      const [asunto, cuerpo] = CORPUS[k];
      ids[k] = Number(await valor(`WITH e AS (INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at)
  VALUES ('gmail', 'evaluacion@example.test', 'eval020-${k}', 'remitente@example.test', ${q(asunto)}, ${q(cuerpo)}, now() - interval '${i + 1} days') RETURNING id)
INSERT INTO mail.chunks (email_id, source, chunk_index, content, content_sha256, embedding, model)
SELECT id, 'body', 0, ${q(`Asunto: ${asunto}\n${cuerpo}`)}, repeat('0', 64), '[${vectores[k].join(',')}]', '${MODELO}' FROM e RETURNING email_id;`));
    }
    const nombre = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
    const modos = { hibrida: (v, t) => ({ vec: v, query: t }), semantica: (v) => ({ vec: v }), texto: (v, t) => ({ query: t }) };
    const aciertos = { hibrida: [0, 0, 0], semantica: [0, 0, 0], texto: [0, 0, 0] };
    const tiempos = [];
    for (const [pregunta, esperado] of CONSULTAS) {
      const v = `[${vectores[`q:${pregunta}`].join(',')}]`;
      const fila = [];
      for (const [modo, f] of Object.entries(modos)) {
        const p = { ...f(v, pregunta), model: MODELO, limit: 5 };
        const r = await buscar(p).catch(() => []);
        const pos = r.findIndex((x) => nombre[x.email_id] === esperado);
        [1, 3, 5].forEach((n, j) => { if (pos >= 0 && pos < n) aciertos[modo][j]++; });
        fila.push(`${modo} ${pos >= 0 ? pos + 1 : '-'}`);
        if (modo === 'hibrida') {
          const e = await valor(`EXPLAIN (ANALYZE, TIMING off, SUMMARY on) SELECT * FROM mail.search_hybrid(${P(p)})`, 'mail_reader');
          tiempos.push(Number(e.match(/Execution Time: ([\d.]+)/)?.[1]));
          if (esperado === 'hotel') {
            ok(pos >= 0 && pos < 3, `criterio 3 con el modelo real: «${pregunta}» -> ${CORPUS.hotel[0]} en la posicion ${pos + 1}`, resumen(r.slice(0, 3)));
          }
        }
      }
      log(`      «${pregunta}» (esperado ${esperado}): ${fila.join(', ')}`);
    }
    pasos.aciertos = aciertos;
    log(`      aciertos en top 1 / top 3 / top 5 (de ${CONSULTAS.length}): ${Object.entries(aciertos).map(([m, a]) => `${m} ${a.join('/')}`).join('; ')}`);
    log(`      search_hybrid con el corpus real: ${tiempos.map((x) => x.toFixed(1)).join(', ')} ms`);
    ok(aciertos.hibrida[2] >= 8 && aciertos.hibrida[2] >= aciertos.semantica[2] && aciertos.hibrida[2] >= aciertos.texto[2],
      `la hibrida acierta en el top 5 ${aciertos.hibrida[2]} de ${CONSULTAS.length} (objetivo de #88: 8), al menos tanto como cada lista sola`);
  },

  async deshacer() {
    log('\n## Deshacer la 003 tambien quita la 020 (y la 014); se vuelven a aplicar en orden');
    await valor('DROP SCHEMA prueba CASCADE;');   // prueba.vec devuelve halfvec: impediría DROP EXTENSION vector
    const r = await sql(fs.readFileSync(path.join(RAIZ, 'sql', 'deshacer', '003-trozos-pgvector.sql'), 'utf8'));
    const queda = await valor("SELECT to_regprocedure('mail.search_hybrid(jsonb)') IS NULL AND to_regclass('mail.chunks') IS NULL AND NOT EXISTS "
      + "(SELECT 1 FROM mail.schema_migrations WHERE version IN ('003-trozos-pgvector', '014-embeddings-pendientes', '020-busqueda-hibrida'));");
    ok(r.ok && queda === 't', 'sql/deshacer/003 borra mail.chunks, mail.search_hybrid y las filas de la 003, la 014 y la 020', r.err);
    const errores = [];
    for (const f of ['003-trozos-pgvector', '014-embeddings-pendientes', '020-busqueda-hibrida']) {
      const m = await sql(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('${f}');\n`
        + `${fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', `${f}.sql`), 'utf8')}\nCOMMIT;`);
      if (!m.ok) errores.push(`${f}: ${m.err}`);
    }
    const vacia = errores.length ? null : await buscar({ query: 'FAC-2026-0042' });
    ok(!errores.length && Array.isArray(vacia) && vacia.length === 0,
      '003, 014 y 020 se vuelven a aplicar (como migrate.ps1) y la busqueda responde sin trozos', errores.join('\n'));
  },
};

async function limpiar() {
  log('\n## Limpieza');
  soltarCandado();
  if (puenteCreado) await docker(['rm', '-f', PUENTE]);
  const base = db ? await EC.borrarBase(db).then(() => db.base, (e) => `error: ${e.message}`) : null;
  const quedan = (await docker(['ps', '-a', '--filter', `name=${PUENTE}`, '--format', '{{.Names}}'])).out.trim();
  const sigue = db ? (await docker(['exec', EC.contenedor('postgres'), 'psql', '-X', '-At', '-U', 'prueba', '-d', 'postgres', '-c',
    `SELECT datname FROM pg_database WHERE datname = '${db.base}' UNION ALL SELECT rolname FROM pg_roles WHERE rolname LIKE '${db.base}\\_%'`])).out.trim() : '';
  ok(!quedan && !/^error/.test(base || '') && !sigue, `base ${base}, sus roles${puenteCreado ? ' y el puente' : ''} eliminados`, `${quedan} ${sigue}`.trim());
}

(async () => {
  const t = Date.now();
  try {
    for (const paso of ['preparar', 'funcion', 'datos', 'rrf', 'referencia', 'filtros', 'explain', 'errores', 'rendimiento', 'modelo', 'deshacer']) {
      await pasos[paso]();
    }
  } catch (e) {
    ok(false, 'la prueba se interrumpio', e.stack || e.message);
  } finally {
    await limpiar().catch((e) => ok(false, 'limpieza', e.message));
    log(`\n${fallos ? `FALLOS: ${fallos}` : 'TODO OK'} (${segundos(t)} s)`);
    if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
