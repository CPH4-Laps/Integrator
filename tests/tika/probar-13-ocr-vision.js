#!/usr/bin/env node
// Prueba de las fases 10b (OCR) y 10c (visión) del orquestador 13 (#554) en el entorno compartido mailhub-pruebas
// (tests/lib/entorno-compartido.js): una base propia con todas las migraciones y otra sin la 016 ni la 017, y un n8n
// con 10 y 13 de la rama. En vez de Ollama corre tests/tika/ollama-falso.js en un contenedor propio de
// mailhub-pruebas-net; la copia de 10 que se importa apunta a él (el 10 del repo no cambia). Sin Tika ni ClamAV: los
// casos no dejan trabajo para 09 ni para la fase de Tika. Imágenes fake de tests/tika/archivos-vision.js.
//   1. Contar trabajo frente a los claims (SQL, en transacciones que se deshacen): cada fase cuenta lo que reservaría su
//      claim, gpu_ocupada y no_instalado. Con --base <ref>, también el Contar trabajo de esa versión de 13.
//   2. Decidir y Tras la fase con Node: modo, gpu_ocupada, no_instalado y el motivo de cada servicio.
//   3. 13 de punta a punta: OCR -> visión en el mismo lote, correo con adjuntos por delante, GPU ocupada, Ollama sin
//      modelos y vuelta a la normalidad.
// Al terminar borra sus bases, su n8n y su Ollama falso. No toca el stack real ni el Ollama real.
// Uso: .\scripts\turno-prueba.ps1 -- node tests/tika/probar-13-ocr-vision.js [--base <ref>] [--salida <archivo.txt>]
'use strict';

const { execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../lib/entorno-compartido');
const b = require('../../scripts/fake-mail/binarios');
const { archivos } = require('./archivos-vision');

const RAIZ = path.resolve(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-13v-'));
const ID10 = 'mhExtraerConte10';
const ID13 = 'mhOrquestaLote13';
const DIR = 'prueba-13v';
const CUENTA = 'prueba.orquestador@example.test';
const FALSO = `mailhub-pruebas-ollama-falso-${crypto.randomBytes(4).toString('hex')}`;
const IMAGEN_N8N = `docker.n8n.io/n8nio/n8n:${process.env.N8N_VERSION || '2.42.6'}`;

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');
const BASE_REF = argumento('--base');

let fallos = 0;
const lineas = [];
function log(texto = '') {
  const limpio = String(texto).split(TMP).join('<tmp>').split(RAIZ).join('<repo>').split(os.homedir()).join('<home>');
  lineas.push(limpio);
  console.log(limpio);
}
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (args, { entrada, tiempo = 0 } = {}) => new Promise((resolver) => {
  const hijo = execFile('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: tiempo, windowsHide: true },
    (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
  if (entrada !== undefined) hijo.stdin.end(entrada);
});
const lit = (obj) => `$j$${JSON.stringify(obj)}$j$::jsonb`;

// --- El workflow 13 de la rama (y, con --base, el de esa referencia) ---------------------------------------------
const leer13 = (texto) => {
  const w = JSON.parse(texto);
  const nodo = (n) => w.nodes.find((x) => x.name === n).parameters;
  return { w, nodo, config: new Function(nodo('Config').jsCode)()[0].json, contar: nodo('Contar trabajo').query };
};
const W13 = leer13(fs.readFileSync(path.join(RAIZ, 'workflows', '13-orquestador-lotes.json'), 'utf8'));
const FASES = W13.config.fases;
const indice = (f) => FASES.findIndex((x) => x.fase === f);

async function contar(db, fase, w13 = W13) {
  const fases = w13.config.fases;
  const i = fases.findIndex((x) => x.fase === fase);
  if (i < 0) return null;
  const q = w13.contar.replace(/\$1/g, () => lit({ fases, fase: i, stats: {} })).replace(/;\s*$/, '');
  const [r] = await db.filas(q);
  return { disponibles: Number(r.disponibles), gpu_ocupada: r.gpu_ocupada === true, antivirus_en_espera: r.antivirus_en_espera === true };
}
// Lo que reservaría cada claim, en una transacción que se deshace (con topes holgados).
const CLAIMS = {
  10: 'mail.claim_extraction(200)',
  '10b': 'mail.claim_ocr(20, 200, 200, 50)',
  '10c': 'mail.claim_vision(20, 50, 50)',
};
async function reservaria(db, fase) {
  const r = await db.sql(`BEGIN;\nSELECT count(*) FROM ${CLAIMS[fase]};\nROLLBACK;`, 'mail_app');
  if (!r.ok) throw new Error(`claim de ${fase}: ${r.err}`);
  return Number(r.out.split('\n').filter(Boolean).pop());
}

// --- Datos fake -------------------------------------------------------------------------------------------------
// glm-ocr en bucle (#602): una etiqueta corta que repite hasta num_predict y una foto sin texto que solo devuelve el
// eco del prompt. Las dos tienen menos de 30 letras de verdad y deben llegar a la visión en el mismo lote.
function repeticiones() {
  const a = {};
  const etiqueta = b.lienzo(610, 300, 246);
  b.texto(etiqueta, 120, 120, 'FRAGIL', 6, 25);
  a['fragil-bucle.png'] = { datos: b.png(etiqueta), medidas: '610x300', ocr: 'FRAGIL\n'.repeat(400), corte: true,
    vision: JSON.stringify({ descripcion: 'Etiqueta blanca con una palabra en mayúsculas.', texto_visible: 'FRAGIL' }) };
  const paisaje = b.lienzo(620, 300, 200);
  b.rectangulo(paisaje, 0, 180, 620, 120, 120);
  a['paisaje-eco.png'] = { datos: b.png(paisaje), medidas: '620x300', ocr: 'Text Recognition:\n'.repeat(300), corte: true,
    vision: JSON.stringify({ descripcion: 'Paisaje: un campo bajo un cielo claro.', texto_visible: '' }) };
  for (const x of Object.values(a)) x.sha256 = crypto.createHash('sha256').update(x.datos).digest('hex');
  return a;
}
const A = { ...archivos(), ...repeticiones() };
let secuencia = 0;
const conCuenta = new Set();
async function nuevoCorreo(db, clave) {
  if (!conCuenta.has(db.base)) {
    await db.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
    conCuenta.add(db.base);
  }
  secuencia++;
  return Number(await db.valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', 'prueba-13v-${secuencia}-${clave}', 'proveedor@example.test', 'Prueba 13 ${clave}',
            'Correo fake de la prueba del orquestador (example.test).', true, now()) RETURNING id;`));
}
// Registra un adjunto como 08 y lo lleva al estado pedido por las transiciones permitidas (pending -> scanning -> clean
// -> extracting), con su status_reason y, si hace_min, updated_at de hace ese tiempo.
async function adjunto(db, { correo = null, clave, parte = 0, archivo = null, estado = 'clean', motivo = null, hace_min = 0 }) {
  const emailId = correo ?? await nuevoCorreo(db, clave);
  const x = archivo ? A[archivo] : { datos: Buffer.from(`adjunto fake ${clave}`), sha256: crypto.createHash('sha256').update(`adjunto fake ${clave}`).digest('hex') };
  await db.valor(`SELECT mail.register_attachments(${lit({ email_id: emailId, attachments: [{ part_index: parte, filename: archivo || `${clave}.png`,
    declared_mime: 'application/octet-stream', size_bytes: x.datos.length, sha256: x.sha256, storage_path: `${DIR}/${archivo || `${clave}.png`}` }] })});`, 'mail_app');
  const id = Number(await db.valor(`SELECT id FROM mail.attachments WHERE email_id = ${emailId} AND part_index = ${parte};`));
  const pasos = { pending: [], scanning: ['scanning'], clean: ['scanning', 'clean'], extracting: ['scanning', 'clean', 'extracting'] }[estado];
  const sqlMotivo = motivo === null ? 'NULL' : `'${motivo}'`;
  for (const s of pasos) await db.valor(`UPDATE mail.attachments SET status = '${s}' WHERE id = ${id};`);
  await db.valor(`UPDATE mail.attachments SET status_reason = ${sqlMotivo}, updated_at = now() - interval '${hace_min} minutes' WHERE id = ${id};`);
  return { id, email_id: emailId };
}
const fila = async (db, id) => (await db.filas(`SELECT status, status_reason, extraction_method, attempts FROM mail.attachments WHERE id = ${id}`))[0];
const corto = (f) => `${f.status}/${f.status_reason ?? '-'}${f.extraction_method ? ` (${f.extraction_method})` : ''} intentos ${f.attempts}`;

// --- Nodos Code de 13 con Node (Decidir y Tras la fase) ------------------------------------------------------------
function decidir(lote13, entrada) {
  const f = new Function('$json', W13.nodo('Decidir').jsCode);
  return f({ lote13, ...entrada })[0].json;
}
function trasLaFase(decision, salida) {
  const f = new Function('$', '$input', W13.nodo('Tras la fase').jsCode);
  return f(() => ({ first: () => ({ json: decision }) }), { all: () => salida.map((json) => ({ json })) })[0].json.lote13;
}

const pasos = {
  async contarFrenteAClaims() {
    log('\n## 1. Contar trabajo frente a lo que reservaría cada claim (base con todas las migraciones)');
    const db = this.db;
    await adjunto(db, { clave: 'tika', estado: 'clean' });
    await adjunto(db, { clave: 'tika-atascado', estado: 'extracting', hace_min: 40 });
    await adjunto(db, { clave: 'ocr', estado: 'clean', motivo: 'pending_ocr' });
    await adjunto(db, { clave: 'ocr-atascado', estado: 'extracting', motivo: 'ocr_en_curso', hace_min: 40 });
    await adjunto(db, { clave: 'vision-lista', estado: 'clean', motivo: 'pending_vision' });
    await adjunto(db, { clave: 'vision-atascada', estado: 'extracting', motivo: 'vision_en_curso', hace_min: 40 });
    const enAv = await adjunto(db, { clave: 'vision-espera-av', estado: 'clean', motivo: 'pending_vision' });
    await adjunto(db, { correo: enAv.email_id, clave: 'otro-en-antivirus', parte: 1, estado: 'scanning' });
    const enOcr = await adjunto(db, { clave: 'vision-espera-ocr', estado: 'clean', motivo: 'pending_vision' });
    await adjunto(db, { correo: enOcr.email_id, clave: 'otro-en-ocr', parte: 1, estado: 'clean', motivo: 'pending_ocr' });
    const enTika = await adjunto(db, { clave: 'vision-espera-tika', estado: 'clean', motivo: 'pending_vision' });
    await adjunto(db, { correo: enTika.email_id, clave: 'otro-en-tika', parte: 1, estado: 'clean' });
    await adjunto(db, { clave: 'antivirus', estado: 'pending' });
    log('Adjuntos: para Tika 2 en clean y 1 atascado; para OCR 2 en pending_ocr y 1 atascado; para visión 1 imagen lista y 1');
    log('atascada, y 3 imágenes en pending_vision de correos con otro adjunto en antivirus, OCR o Tika; para 09, 1 pending.');

    const esperado = { 10: 3, '10b': 3, '10c': 2 };
    for (const f of ['10', '10b', '10c']) {
      const c = await contar(db, f);
      const r = await reservaria(db, f);
      ok(c.disponibles === r && r === esperado[f], `fase ${f}: Contar trabajo = ${c.disponibles}, ${CLAIMS[f]} reservaría ${r}`, `esperado ${esperado[f]}`);
      ok(c.gpu_ocupada === false, `fase ${f}: gpu_ocupada false sin nada en curso`);
    }
    const c09 = await contar(db, '09');
    ok(c09.disponibles === 1, `fase 09 sin cambios: cuenta el pending (y no el scanning reciente) = ${c09.disponibles}`);

    if (BASE_REF) {
      const viejo = leer13(execFileSync('git', ['show', `${BASE_REF}:workflows/13-orquestador-lotes.json`], { cwd: RAIZ, encoding: 'utf8' }));
      const c10 = await contar(db, '10', viejo);
      log(`Con 13 de ${BASE_REF}: fases ${viejo.config.fases.map((x) => x.fase).join(', ')}; la fase 10 cuenta ${c10.disponibles} y claim_extraction`
        + ` reservaría ${await reservaria(db, '10')} (cuenta pending_vision y los atascados de OCR y visión: una ronda de Tika para nada).`);
      ok(c10.disponibles > 3, `antes (${BASE_REF}) la fase 10 contaba de más (${c10.disponibles} > 3)`);
    }

    log('\n### GPU ocupada: un adjunto en OCR desde hace 2 min');
    const gpu = await adjunto(db, { clave: 'gpu-ocupada', estado: 'extracting', motivo: 'ocr_en_curso', hace_min: 2 });
    for (const f of ['10b', '10c']) {
      const c = await contar(db, f);
      const r = await reservaria(db, f);
      ok(c.gpu_ocupada === true && r === 0 && c.disponibles > 0, `fase ${f}: gpu_ocupada true, ${CLAIMS[f]} no reservaría nada (${r}) aunque hay ${c.disponibles}`);
    }
    const c10 = await contar(db, '10');
    ok(c10.disponibles === 3 && (await reservaria(db, '10')) === 3, 'fase 10: la OCR en curso no cuenta para Tika (3)');
    await db.valor(`UPDATE mail.attachments SET status = 'skipped', status_reason = 'fin_prueba' WHERE id = ${gpu.id};`);

    log('\n### Base sin las migraciones 016 y 017');
    const migraciones = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((m) => /^\d{3}-.*\.sql$/.test(m) && !/^01[67]-/.test(m)).sort();
    const sin = await E.crearBase('prueba-13v-sin-017', { migraciones, log });
    this.bases.push(sin);
    await adjunto(sin, { clave: 'tika-sin-017', estado: 'clean' });
    const m = await sin.valor("SELECT string_agg(version, ' ' ORDER BY version) FROM mail.schema_migrations;");
    ok(!/01[67]-/.test(m), 'la base no tiene la 016 ni la 017', m.split(' ').pop());
    for (const f of ['09', '10', '10b', '10c']) {
      const c = await contar(sin, f);
      const esperadoSin = { '09': 0, 10: 1, '10b': -1, '10c': -1 }[f];
      ok(c.disponibles === esperadoSin, `fase ${f}: ${c.disponibles}${esperadoSin < 0 ? ' (no_instalado)' : ''}`, `esperado ${esperadoSin}`);
    }
  },

  async codigoDeDecidir() {
    log('\n## 2. Decidir y Tras la fase (código de los nodos, con Node)');
    const l = (fase, stats = {}) => ({ fases: FASES, fase: indice(fase), stats, t0: Date.now(), presupuesto_ms: 720000, lease: 'x', inicio: 'x' });
    let d = decidir(l('10'), { disponibles: 4, gpu_ocupada: true, antivirus_en_espera: false });
    ok(d.accion === 'ejecutar' && !('modo' in d) && d.lote === 4, 'fase 10: ejecuta sin modo (Tika) aunque la GPU esté ocupada', JSON.stringify({ accion: d.accion, modo: d.modo, lote: d.lote }));
    d = decidir(l('10b'), { disponibles: 7, gpu_ocupada: false });
    ok(d.accion === 'ejecutar' && d.modo === 'ocr' && d.lote === 5 && d.workflow === ID10, 'fase 10b: llama a 10 con {modo: ocr, lote: 5}');
    d = decidir(l('10c'), { disponibles: 2, gpu_ocupada: false });
    ok(d.accion === 'ejecutar' && d.modo === 'vision' && d.lote === 2, 'fase 10c: llama a 10 con {modo: vision, lote: 2}');
    d = decidir(l('10b'), { disponibles: 3, gpu_ocupada: true });
    ok(d.accion === 'contar' && d.lote13.stats['10b'].motivo === 'gpu_ocupada' && d.lote13.stats['10b'].rondas === 0,
      'fase 10b con la GPU ocupada: gpu_ocupada sin llamar y sigue con la siguiente fase');
    d = decidir(l('10c'), { disponibles: 0, gpu_ocupada: true });
    ok(d.lote13.stats['10c'].motivo === 'sin_trabajo' && d.accion === 'cerrar', 'fase 10c sin trabajo y GPU ocupada: sin_trabajo y cierra el lote');
    d = decidir(l('10c'), { disponibles: -1 });
    ok(d.lote13.stats['10c'].motivo === 'no_instalado' && d.accion === 'cerrar', 'fase 10c sin su claim: no_instalado');

    for (const [fase, motivo] of [['10', 'tika_no_disponible'], ['10b', 'ocr_no_disponible'], ['10c', 'vision_no_disponible']]) {
      const e1 = decidir(l(fase), { disponibles: 2, gpu_ocupada: false });
      const lote13 = trasLaFase(e1, [{ alertado: false }]);
      const e2 = decidir(lote13, { disponibles: 2, gpu_ocupada: false });
      const st = e2.lote13.stats[fase];
      ok(st.motivo === motivo && st.rondas === 1 && !('servicio' in st) && !('antes' in st), `fase ${fase}: con {alertado} de 10 para como ${motivo} tras 1 ronda`);
      const lote13b = trasLaFase(e1, [{ finish_ocr: '' }]);
      ok(decidir(lote13b, { disponibles: 2 }).lote13.stats[fase].motivo === 'sin_avance', `fase ${fase}: sin {alertado} y sin avance, sin_avance`);
    }
    const lote09 = trasLaFase(decidir(l('09'), { disponibles: 5 }), [{}]);
    ok(decidir(lote09, { disponibles: 5, antivirus_en_espera: true }).lote13.stats['09'].motivo === 'antivirus_en_espera', 'fase 09: antivirus_en_espera como antes');
  },

  async puntaAPunta() {
    log('\n## 3. 13 de punta a punta con n8n y el Ollama falso');
    const db = this.db;
    // Lo del paso 1 queda fuera de las colas para empezar limpio.
    await db.valor("UPDATE mail.attachments SET status = 'scanning' WHERE status = 'pending';");
    await db.valor("UPDATE mail.attachments SET status = 'skipped', status_reason = 'fin_paso_1' WHERE status IN ('clean', 'extracting', 'scanning');");

    let r = await docker(['create', '--name', FALSO, '--network', E.RED, '--label', 'mailhub.pruebas=ollama-falso',
      '--entrypoint', 'node', '--memory', '256m', IMAGEN_N8N, '/tmp/ollama-falso.js']);
    if (r.status === 0) this.falso = true;
    if (r.status === 0) r = await docker(['cp', path.join(__dirname, 'ollama-falso.js'), `${FALSO}:/tmp/ollama-falso.js`]);
    if (r.status === 0) r = await docker(['start', FALSO]);
    if (r.status !== 0) throw new Error(`ollama falso: ${r.err}`);

    const w10 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '10-extraer-contenido.json'), 'utf8'));
    const cfg10 = w10.nodes.find((n) => n.name === 'Config').parameters;
    const n = cfg10.jsCode.split("ollama: 'http://ollama:11434'").length - 1;
    if (n !== 1) throw new Error(`10: esperaba una URL de Ollama en Config y hay ${n}`);
    cfg10.jsCode = cfg10.jsCode.replace("ollama: 'http://ollama:11434'", `ollama: 'http://${FALSO}:11434'`);
    this.n8n = await E.arrancarN8n({ base: db, workflows: [w10, '13-orquestador-lotes.json'], publicar: [ID10], log });
    const N = this.n8n.contenedor;
    for (let s = 0; ; s++) {
      const listo = await db.valor(`SELECT count(*) FROM public.workflow_published_version p, public.workflow_entity w
        WHERE w.id = '${ID10}' AND to_jsonb(p)::text LIKE '%' || w."activeVersionId" || '%';`);
      if (listo === '1') break;
      if (s > 40) throw new Error('n8n no copió la versión publicada de 10 en 40 s');
      await dormir(1000);
    }
    const dir = path.join(TMP, DIR);
    fs.mkdirSync(dir);
    for (const [nombre, x] of Object.entries(A)) fs.writeFileSync(path.join(dir, nombre), x.datos);
    r = await docker(['cp', dir, `${N}:/home/node/.n8n-files/${DIR}`]);
    if (r.status === 0) r = await docker(['exec', '-u', 'root', N, 'chown', '-R', 'node:node', `/home/node/.n8n-files/${DIR}`]);
    if (r.status !== 0) throw new Error(`copia de las imágenes: ${r.err}`);

    const falso = async (ruta, cuerpo) => {
      const js = "let s='';process.stdin.on('data',(d)=>{s+=d}).on('end',()=>fetch('http://127.0.0.1:11434'+process.argv[1],"
        + "s?{method:'POST',body:s}:{}).then((r)=>r.text()).then((t)=>process.stdout.write(t)).catch((e)=>{console.error(e.message);process.exit(1)}))";
      const x = await docker(['exec', '-i', FALSO, 'node', '-e', js, ruta], { entrada: cuerpo ? JSON.stringify(cuerpo) : '' });
      if (x.status !== 0) throw new Error(`ollama falso ${ruta}: ${x.err}`);
      return JSON.parse(x.out);
    };
    const tabla = (campo) => Object.fromEntries(Object.values(A).filter((x) => x[campo] !== undefined)
      .map((x) => [campo === 'ocr' ? (x.ocr_medidas || x.medidas) : x.medidas, x[campo]]));
    for (let s = 0; ; s++) {
      try { await falso('/__registro'); break; } catch (e) { if (s > 30) throw e; await dormir(1000); }
    }
    const configFalso = (extra = {}) => falso('/__config', { modelos: ['glm-ocr:latest', 'qwen3.5:4b'], cargados: [], textos: tabla('ocr'),
      visiones: tabla('vision'), cortes: tabla('corte'), errores: {}, errores_vision: {}, retraso_ms: 0, cortar: 0, ...extra });
    const chats = async () => (await falso('/__registro')).registro.filter((x) => x.ruta === '/api/chat');

    const ejecutar13 = async () => {
      const x = await this.n8n.ejecutarWorkflow(ID13, { tiempo: 1200000 });
      const salidas = (nodo) => (x.runData[nodo] ?? []).map((run) => run?.data?.main?.[0]?.[0]?.json);
      const llamadas = salidas('Decidir').filter((d) => d?.accion === 'ejecutar').map((d) => `${d.workflow}${d.modo ? `:${d.modo}` : ''}:${d.lote}`);
      const cierre = salidas('Cerrar lote')[0];
      const fases = typeof cierre?.last_stats === 'string' ? JSON.parse(cierre.last_stats).fases : cierre?.last_stats?.fases;
      const resumen = Object.entries(fases ?? {}).map(([f, s]) => `${f}: ${s.motivo} (rondas ${s.rondas}, pedidos ${s.pedidos}, pendientes ${s.pendientes})`).join('; ');
      log(`13 en ${(x.ms / 1000).toFixed(1)} s. Llamadas a 10: ${llamadas.join(', ') || 'ninguna'}. last_stats: ${resumen}`);
      if (x.error) ok(false, '13 sin error', x.error);
      return { fases: fases ?? {}, llamadas, error: x.error };
    };

    log('\n### 3.1 OCR -> visión en el mismo lote, sin ronda de Tika');
    await configFalso();
    const caja = await adjunto(db, { clave: 'caja', archivo: 'caja-danada.png', estado: 'clean', motivo: 'pending_ocr' });
    const foto = await adjunto(db, { clave: 'foto', archivo: 'foto-grande.png', estado: 'clean', motivo: 'pending_vision' });
    log('Correo 1: caja-danada.png en pending_ocr (el OCR no lee nada). Correo 2: foto-grande.png ya en pending_vision.');
    let x = await ejecutar13();
    ok(x.fases['10']?.rondas === 0 && x.fases['10']?.motivo === 'sin_trabajo', 'la fase 10 (Tika) no llama a 10: sin_trabajo, 0 rondas');
    ok(x.fases['10b']?.rondas === 1 && x.fases['10b']?.motivo === 'sin_trabajo', 'la fase 10b hace 1 ronda y para sin trabajo');
    ok(x.fases['10c']?.rondas === 1 && x.fases['10c']?.pendientes_al_empezar === 2 && x.fases['10c']?.motivo === 'sin_trabajo',
      'la fase 10c encuentra las 2 imágenes (la del OCR de este lote incluida) y las describe en 1 ronda');
    ok(JSON.stringify(x.llamadas) === JSON.stringify([`${ID10}:ocr:1`, `${ID10}:vision:2`]), 'llamadas en orden: OCR y después visión', x.llamadas.join(', '));
    for (const [nombre, a] of [['caja-danada.png', caja], ['foto-grande.png', foto]]) {
      const f = await fila(db, a.id);
      ok(f.status === 'extracted' && f.extraction_method === 'vlm', `${nombre}: ${corto(f)}`);
    }
    let reg = await chats();
    const modelos = reg.map((c) => c.model);
    ok(JSON.stringify(modelos) === JSON.stringify(['glm-ocr', 'qwen3.5:4b', 'qwen3.5:4b']), 'Ollama recibe glm-ocr y después qwen3.5:4b, nunca intercalados', modelos.join(', '));
    ok(reg.every((c) => c.simultaneas === 1), 'nunca dos peticiones a Ollama a la vez', reg.map((c) => c.simultaneas).join(','));
    ok(reg.filter((c) => c.model.startsWith('qwen')).every((c) => !c.cargados_antes.some((m) => m.startsWith('glm'))),
      'glm-ocr ya no está cargado cuando llega la visión');

    log('\n### 3.2 Imagen de un correo con otro adjunto aún en antivirus');
    await configFalso();
    const espera = await adjunto(db, { clave: 'espera', archivo: 'serie-1.png', estado: 'clean', motivo: 'pending_vision' });
    await adjunto(db, { correo: espera.email_id, clave: 'espera-av', parte: 1, estado: 'scanning' });
    x = await ejecutar13();
    ok(x.fases['10c']?.rondas === 0 && x.fases['10c']?.motivo === 'sin_trabajo' && x.fases['10c']?.pendientes === 0,
      'la fase 10c cuenta 0 y no llama a 10 mientras el correo tiene un adjunto en antivirus');
    ok(x.llamadas.length === 0 && (await chats()).length === 0, 'ninguna llamada a 10 ni a Ollama');
    ok((await fila(db, espera.id)).status_reason === 'pending_vision', 'la imagen sigue en pending_vision');

    log('\n### 3.3 GPU ocupada por otra ejecución (un adjunto en OCR desde hace 1 min)');
    const ocupada = await adjunto(db, { clave: 'ocupada', estado: 'extracting', motivo: 'ocr_en_curso', hace_min: 1 });
    const escaneo = await adjunto(db, { clave: 'escaneo', archivo: 'serie-2.png', estado: 'clean', motivo: 'pending_ocr' });
    const lista = await adjunto(db, { clave: 'lista', archivo: 'serie-3.png', estado: 'clean', motivo: 'pending_vision' });
    x = await ejecutar13();
    ok(x.fases['10b']?.motivo === 'gpu_ocupada' && x.fases['10b']?.rondas === 0, 'la fase 10b para como gpu_ocupada sin llamar a 10');
    ok(x.fases['10c']?.motivo === 'gpu_ocupada' && x.fases['10c']?.rondas === 0, 'la fase 10c para como gpu_ocupada sin llamar a 10');
    ok(x.fases['10']?.motivo === 'sin_trabajo', 'la OCR en curso no cuenta como trabajo de Tika');
    ok(x.llamadas.length === 0 && (await chats()).length === 0, 'ninguna llamada a 10 ni a Ollama');
    await db.valor(`UPDATE mail.attachments SET status = 'skipped', status_reason = 'fin_prueba' WHERE id = ${ocupada.id};`);

    log('\n### 3.4 Ollama sin los modelos');
    await configFalso({ modelos: [] });
    x = await ejecutar13();
    ok(x.fases['10b']?.motivo === 'ocr_no_disponible' && x.fases['10b']?.rondas === 1, 'la fase 10b para como ocr_no_disponible tras 1 ronda');
    ok(x.fases['10c']?.motivo === 'vision_no_disponible' && x.fases['10c']?.rondas === 1, 'la fase 10c para como vision_no_disponible tras 1 ronda');
    ok(x.fases['09']?.motivo === 'sin_trabajo' && x.fases['10']?.motivo === 'sin_trabajo', '09 y 10 como siempre (sin_trabajo)');
    const alertas = await db.valor("SELECT string_agg(rule, ',' ORDER BY rule) FROM mail.notifications WHERE rule IN ('ocr_no_disponible', 'vision_no_disponible');");
    ok(alertas === 'ocr_no_disponible,vision_no_disponible', 'una alerta de cada', alertas);
    const fe = await fila(db, escaneo.id);
    const fl = await fila(db, lista.id);
    ok(fe.status_reason === 'pending_ocr' && fe.attempts === 0 && fl.status_reason === 'pending_vision' && fl.attempts === 0,
      'el escaneo y la imagen siguen en su cola sin gastar intentos', `${corto(fe)}; ${corto(fl)}`);

    log('\n### 3.5 Ollama vuelve');
    await configFalso();
    x = await ejecutar13();
    ok(JSON.stringify(x.llamadas) === JSON.stringify([`${ID10}:ocr:1`, `${ID10}:vision:2`]), 'OCR del escaneo y visión de las 2 imágenes listas', x.llamadas.join(', '));
    for (const [nombre, a] of [['serie-2.png', escaneo], ['serie-3.png', lista]]) {
      const f = await fila(db, a.id);
      ok(f.status === 'extracted' && f.extraction_method === 'vlm', `${nombre}: ${corto(f)}`);
    }
    ok((await fila(db, espera.id)).status_reason === 'pending_vision', 'la imagen del correo con un adjunto en antivirus sigue esperando');
    reg = await chats();
    ok(reg.every((c) => c.simultaneas === 1), 'nunca dos peticiones a Ollama a la vez');

    log('\n### 3.6 glm-ocr en bucle hasta num_predict (#602): las imágenes con poco texto llegan a la visión');
    await configFalso();
    const fragil = await adjunto(db, { clave: 'fragil', archivo: 'fragil-bucle.png', estado: 'clean', motivo: 'pending_ocr' });
    const eco = await adjunto(db, { clave: 'eco', archivo: 'paisaje-eco.png', estado: 'clean', motivo: 'pending_ocr' });
    log('fragil-bucle.png: glm-ocr falso devuelve «FRAGIL» 400 veces con done_reason length. paisaje-eco.png: solo «Text Recognition:» repetido.');
    x = await ejecutar13();
    ok(JSON.stringify(x.llamadas) === JSON.stringify([`${ID10}:ocr:2`, `${ID10}:vision:2`]), 'OCR de las 2 y visión de las 2 en el mismo lote', x.llamadas.join(', '));
    for (const [nombre, a] of [['fragil-bucle.png', fragil], ['paisaje-eco.png', eco]]) {
      const f = await fila(db, a.id);
      ok(f.status === 'extracted' && f.extraction_method === 'vlm', `${nombre}: ${corto(f)}`);
    }
    const texto = await db.valor(`SELECT extracted_text FROM mail.attachments WHERE id = ${fragil.id};`);
    ok(texto.split('FRAGIL').length <= 3 && !/Text Recognition/.test(await db.valor(`SELECT coalesce(extracted_text, '') FROM mail.attachments WHERE id = ${eco.id};`)),
      'el texto guardado es el de la visión: ni «FRAGIL» repetido ni el eco del prompt', texto.split('\n').join(' | '));
    reg = (await chats()).filter((c) => c.model === 'glm-ocr');
    ok(reg.length === 2 && reg.every((c) => c.options.num_predict < 512 && JSON.stringify(c.options.stop) === JSON.stringify(['```', '<|user|>', 'Text Recognition:'])),
      'a glm-ocr le llega un num_predict según el tamaño de la imagen (menos de 512 para 610x300) y stop con el eco del prompt',
      reg.map((c) => `${c.clave}: num_predict ${c.options.num_predict}, stop ${JSON.stringify(c.options.stop)}`).join('; '));
  },
};

async function main() {
  const t0 = Date.now();
  log(`# Fases 10b y 10c del orquestador 13 (#554) en el entorno compartido${BASE_REF ? `, comparado con ${BASE_REF}` : ''}`);
  log(`Fases de Config: ${FASES.map((f) => `${f.fase}${f.modo ? ` (${f.modo})` : ''}`).join(', ')}`);
  const ctx = { bases: [], n8n: null, falso: false, db: null };
  try {
    ctx.db = await E.crearBase('prueba-13v', { log });
    ctx.bases.push(ctx.db);
    await pasos.contarFrenteAClaims.call(ctx);
    await pasos.codigoDeDecidir.call(ctx);
    await pasos.puntaAPunta.call(ctx);
  } catch (e) {
    ok(false, 'la prueba terminó sin excepciones', e.stack || e.message);
  } finally {
    if (ctx.n8n) await ctx.n8n.parar().catch(() => {});
    if (ctx.falso) await docker(['rm', '-f', '-v', FALSO]);
    for (const b of ctx.bases) await E.borrarBase(b).catch(() => {});
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallo(s)`} en ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`);
  process.exit(fallos === 0 ? 0 : 1);
}

main();
