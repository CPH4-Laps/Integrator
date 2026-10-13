#!/usr/bin/env node
// Prueba de la mitigación de #661: la libtiff de la imagen de n8n es vulnerable y GraphicsMagick (Edit Image) la usa
// para los TIFF, dentro del contenedor que tiene los tokens OAuth. 10 no puede pasar ningún TIFF por GraphicsMagick,
// en el OCR ni en la visión, ni aunque venga disfrazado de PNG: el tipo sale de los magic bytes.
// Entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres compartido, n8n propio con
// turno y el Tika compartido. Ollama falso (tests/tika/ollama-falso.js) en una red interna solo con ese n8n. En el n8n
// de la prueba, gm se sustituye por un espía que anota los magic bytes de todo lo que recibe y llama al gm real.
// Adjuntos fake de tests/tika/archivos-tiff.js (TIFF, TIFF disfrazado de PNG, multipágina, malformado y BigTIFF).
// Nunca toca el proyecto mailhub ni el Ollama real.
// Uso: .\scripts\turno-prueba.ps1 -- node tests/tika/probar-661-tiff.js [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { archivos } = require('./archivos-tiff');
const { stackPrueba } = require('../lib/stack-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-661-'));
const ID10 = 'mhExtraerConte10';
const IDP = 'mhPrueba661Tif01';
const BASE = '/home/node/.n8n-files';
const CUENTA = 'prueba.tiff@example.test';
const ESPIA = '/tmp/gm-espia.log';
const C = {};
let S = null;
let DB = null;
let RED_FALSO = null;

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');

let fallos = 0;
const lineas = [];
function log(texto = '') {
  const limpio = String(texto).split(TMP).join('<tmp>').split(RAIZ).join('<repo>');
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

async function sql(texto, usuario = 'prueba') {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', S.usuario(usuario), '-d', DB], { entrada: texto });
  return { ok: r.status === 0, out: r.out.trim(), err: r.err.trim() };
}
async function valor(texto, usuario) {
  const r = await sql(texto, usuario);
  if (!r.ok) throw new Error(`SQL (${usuario || 'prueba'}): ${r.err}\n${texto}`);
  return r.out;
}
const filas = async (texto, usuario) => JSON.parse(await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, usuario));
const lit = (obj) => `$j$${JSON.stringify(obj)}$j$::jsonb`;

async function falso(ruta, cuerpo) {
  const js = "let s='';process.stdin.on('data',(d)=>{s+=d}).on('end',()=>fetch('http://127.0.0.1:11434'+process.argv[1],"
    + "s?{method:'POST',body:s}:{}).then((r)=>r.text()).then((t)=>process.stdout.write(t)).catch((e)=>{console.error(e.message);process.exit(1)}))";
  const r = await docker(['exec', '-i', C.falso, 'node', '-e', js, ruta], { entrada: cuerpo ? JSON.stringify(cuerpo) : '' });
  if (r.status !== 0) throw new Error(`ollama falso ${ruta}: ${r.err}`);
  return JSON.parse(r.out);
}

const A = archivos();
const E = {};
let secuencia = 0;
async function nuevoCorreo(clave) {
  secuencia++;
  return Number(await valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', 'prueba-661-${secuencia}-${clave}', 'proveedor@example.test', 'Prueba TIFF ${clave}',
            'Correo fake de la prueba de #661 (example.test).', true, now()) RETURNING id;`));
}
// Adjunto registrado como 08 y llevado a clean (como lo deja el antivirus, para la fase de Tika), a clean/pending_ocr
// (como lo deja la fase de Tika) o a clean/pending_vision.
async function registrar(clave, nombre, { correo = null, parte = 0, estado = 'ocr' } = {}) {
  const x = A[nombre];
  const emailId = correo ?? await nuevoCorreo(clave);
  await valor(`SELECT mail.register_attachments(${lit({ email_id: emailId, attachments: [{ part_index: parte, filename: nombre,
    declared_mime: x.mime || 'application/octet-stream', size_bytes: x.datos.length, sha256: x.sha256, storage_path: `prueba-661/${nombre}` }] })});`, 'mail_app');
  E[clave] = Number(await valor(`SELECT id FROM mail.attachments WHERE email_id = ${emailId} AND part_index = ${parte};`));
  const [reason, intentos] = estado === 'vision' ? ["'pending_vision'", 0] : estado === 'tika' ? ['NULL', 1] : ["'pending_ocr'", 2];
  await valor(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${E[clave]};
    UPDATE mail.attachments SET status = 'clean', status_reason = ${reason}, attempts = ${intentos} WHERE id = ${E[clave]};`);
  return E[clave];
}
const adjunto = async (clave) => (await filas(`SELECT id, email_id, filename, status, status_reason, extraction_method, extracted_text, attempts, last_error
  FROM mail.attachments WHERE id = ${E[clave]}`))[0];
const corto = (f) => JSON.stringify({ status: f?.status, reason: f?.status_reason, metodo: f?.extraction_method, intentos: f?.attempts,
  error: (f?.last_error || '').slice(0, 160), texto: (f?.extracted_text || '').replace(/\n/g, ' | ').slice(0, 160) });

async function ejecutarWf(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 1800000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-600));
  return { ms: Date.now() - t, error };
}
// Llama a 10 como 13: Execute Workflow con {modo, lote, pausa_ms}.
async function llamar10(entrada) {
  const wf = {
    id: IDP, name: 'prueba 661 TIFF', active: false, settings: { executionOrder: 'v1' }, connections: {
      Inicio: { main: [[{ node: 'Entrada', type: 'main', index: 0 }]] }, Entrada: { main: [[{ node: 'Llamar a 10', type: 'main', index: 0 }]] } },
    nodes: [
      { parameters: {}, id: 'd6610000-0000-4000-8000-000000000001', name: 'Inicio', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0] },
      { parameters: { jsCode: `return [{ json: ${JSON.stringify(entrada)} }];` }, id: 'd6610000-0000-4000-8000-000000000002',
        name: 'Entrada', type: 'n8n-nodes-base.code', typeVersion: 2, position: [220, 0] },
      { parameters: { workflowId: { __rl: true, value: ID10, mode: 'id' }, mode: 'once',
        workflowInputs: { mappingMode: 'defineBelow', value: {}, matchingColumns: [], schema: [], attemptToConvertTypes: false, convertFieldsToString: true },
        options: { waitForSubWorkflow: true } }, id: 'd6610000-0000-4000-8000-000000000003', name: 'Llamar a 10', type: 'n8n-nodes-base.executeWorkflow',
        typeVersion: 1.2, position: [440, 0] },
    ],
  };
  const archivo = path.join(TMP, 'prueba-661.json');
  fs.writeFileSync(archivo, JSON.stringify(wf));
  await docker(['cp', archivo, `${C.n8n}:/tmp/prueba-661.json`]);
  const r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/prueba-661.json']);
  if (r.status !== 0) throw new Error(`import de la llamada: ${r.err}`);
  return ejecutarWf(IDP);
}

// Lo que recibió gm desde la última lectura: {magic (8 bytes en hex), bytes, args} por llamada.
async function espia() {
  const r = await docker(['exec', '-u', 'root', C.n8n, 'sh', '-c', `cat ${ESPIA} 2>/dev/null; : > ${ESPIA}`]);
  return r.out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const esTiff = (magic) => /^(49492a00|4d4d002a|49492b00|4d4d002b)/.test(magic);
const formatoMagic = (magic) => (magic.startsWith('ffd8ff') ? 'jpeg' : magic === '89504e470d0a1a0a' ? 'png' : esTiff(magic) ? 'TIFF' : magic);

const configFalso = () => ({
  modelos: ['glm-ocr:latest', 'qwen3.5:4b', 'qwen3-embedding:0.6b'],
  cargados: [],
  textos: Object.fromEntries(Object.values(A).filter((x) => x.ocr !== undefined).map((x) => [x.medidas, x.ocr])),
  visiones: Object.fromEntries(Object.values(A).filter((x) => x.vision !== undefined).map((x) => [x.medidas, x.vision])),
  errores: {},
  retraso_ms: 0,
  cortar: 0,
});

const pasos = {
  async preparar() {
    log('# Prueba de #661: ningun TIFF pasa por GraphicsMagick dentro de n8n (entorno compartido mailhub-pruebas)');
    const dir = path.join(TMP, 'tiff');
    fs.mkdirSync(dir);
    for (const [n, x] of Object.entries(A)) fs.writeFileSync(path.join(dir, n), x.datos);
    ok(true, `${Object.keys(A).length} adjuntos fake de archivos-tiff.js: ${Object.entries(A).map(([n, x]) => `${n} (${x.datos.length} B, magic ${x.datos.subarray(0, 4).toString('hex')})`).join(', ')}`);
    // Estático (#687): las funciones tipo() de las tres fases de 10 reconocen el TIFF y el BigTIFF, en los dos órdenes de bytes.
    const w10 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '10-extraer-contenido.json'), 'utf8'));
    const tipoDe = (nodo) => {
      const c = w10.nodes.find((n) => n.name === nodo).parameters.jsCode;
      const ini = c.indexOf('function tipo(');
      return new Function(`${c.slice(ini, c.indexOf('\n}\n', ini) + 2)}\nreturn tipo;`)();
    };
    const cabeceras = { 'II*': [0x49, 0x49, 0x2a, 0], 'MM*': [0x4d, 0x4d, 0, 0x2a], 'II+': [0x49, 0x49, 0x2b, 0], 'MM+': [0x4d, 0x4d, 0, 0x2b] };
    for (const [nodo, esperado] of [['Clasificar', 'imagen'], ['Clasificar escaneo', 'imagen'], ['Clasificar imagen', 'tiff']]) {
      const tipo = tipoDe(nodo);
      const tipos = Object.entries(cabeceras).map(([k, bytes]) => [k, tipo(Buffer.concat([Buffer.from(bytes), Buffer.alloc(64)]), {})]);
      ok(tipos.every(([, t]) => t === esperado), `«${nodo}»: TIFF y BigTIFF (II*, MM*, II+, MM+) -> ${esperado}`, JSON.stringify(tipos));
    }
  },

  async levantar() {
    const t = Date.now();
    log('\n## Entorno compartido: base, n8n propio y Tika de mailhub-pruebas; Ollama falso en una red interna solo con ese n8n');
    S = await stackPrueba({ nombre: 'probar-661', servicios: ['tika'], agente: 'probar-661-tiff', log: (x) => log(`   ${x}`) });
    DB = S.base;
    Object.assign(C, S.C, { falso: `${S.prefijo}-ollama-falso` });
    const imagenN8n = (await docker(['inspect', '-f', '{{.Config.Image}}', C.n8n])).out.trim();
    ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB}, n8n ${imagenN8n})`);
    RED_FALSO = `${S.prefijo}-ollama`;
    const red = await docker(['network', 'create', '--internal', ...S.etiquetas, RED_FALSO]);
    if (red.status !== 0) throw new Error(`docker network create ${RED_FALSO}: ${red.err}`);
    S.registrar(C.falso);
    let r = await docker(['create', '--name', C.falso, ...S.etiquetas, '--network', RED_FALSO, '--network-alias', 'ollama', '--entrypoint', 'node',
      '--memory', '256m', imagenN8n, '/tmp/ollama-falso.js']);
    if (r.status === 0) r = await docker(['cp', path.join(__dirname, 'ollama-falso.js'), `${C.falso}:/tmp/ollama-falso.js`]);
    if (r.status === 0) r = await docker(['start', C.falso]);
    if (r.status === 0) r = await docker(['network', 'connect', RED_FALSO, C.n8n]);
    ok(r.status === 0, `Ollama falso arrancado (${C.falso}) en la red interna ${RED_FALSO}`, r.err);
    for (let i = 0; i < 30; i++) { try { await falso('/__registro'); break; } catch { await dormir(500); } }

    // Espía de gm en el n8n de la prueba: anota magic bytes, tamaño y argumentos de cada llamada y ejecuta el gm real.
    const gm = (await docker(['exec', C.n8n, 'sh', '-c', 'command -v gm'])).out.trim();
    const envoltorio = path.join(TMP, 'gm-espia.js');
    fs.writeFileSync(envoltorio, ['#!/usr/bin/env node',
      "const fs = require('fs');",
      "const { spawnSync } = require('child_process');",
      'let entrada = Buffer.alloc(0);',
      'try { entrada = fs.readFileSync(0); } catch { /* sin stdin */ }',
      `fs.appendFileSync('${ESPIA}', JSON.stringify({ magic: entrada.subarray(0, 8).toString('hex'), bytes: entrada.length, args: process.argv.slice(2) }) + '\\n');`,
      `const r = spawnSync('${gm}.real', process.argv.slice(2), { input: entrada, maxBuffer: 1 << 30 });`,
      'if (r.stdout) process.stdout.write(r.stdout);',
      'if (r.stderr) process.stderr.write(r.stderr);',
      'process.exitCode = r.status ?? 1;', ''].join('\n'));
    await docker(['cp', envoltorio, `${C.n8n}:/tmp/gm-espia.js`]);
    r = await docker(['exec', '-u', 'root', C.n8n, 'sh', '-c',
      `mv ${gm} ${gm}.real && cp /tmp/gm-espia.js ${gm} && chmod 755 ${gm} && : > ${ESPIA} && chmod 666 ${ESPIA}`]);
    ok(r.status === 0 && gm !== '', `gm (${gm}) sustituido por un espia que anota lo que recibe y llama al gm real`, r.err);
    const version = await docker(['exec', C.n8n, 'sh', '-c', "grep -A1 -E '^P:(tiff|graphicsmagick)$' /lib/apk/db/installed | grep -E '^[PV]:' | paste -sd ' '"]);
    log(`      paquetes de la imagen de n8n de la prueba: ${version.out.trim()}`);
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 017-vision-qwen/.test(r.out), 'migraciones aplicadas (hasta la 017 de vision como minimo)', r.status ? r.out.trim().slice(-800) : '');
    await valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app, workflow 10 de la rama publicado y adjuntos fake');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', BASE]);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...S.credencial('mail_app'), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-661.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-661.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-661.json']);
    await docker(['cp', path.join(RAIZ, 'workflows', '10-extraer-contenido.json'), `${C.n8n}:/tmp/importar-10.json`]);
    r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/importar-10.json']);
    if (r.status !== 0) throw new Error(`import de 10: ${r.err}`);
    r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${ID10}`]);
    if (r.status !== 0) throw new Error(`publish de 10: ${r.err || r.out}`);
    let listo = '0';
    for (let s = 0; s < 40 && listo !== '1'; s++) {
      listo = await valor(`SELECT count(*) FROM public.workflow_published_version p, public.workflow_entity w
        JOIN public.workflow_history h ON h."versionId" = w."activeVersionId" WHERE w.id = '${ID10}'
        AND to_jsonb(p)::text LIKE '%' || w."activeVersionId" || '%' AND to_jsonb(p)::text LIKE '%${ID10}%'
        AND h.nodes::text LIKE '%formato_bloqueado%';`);
      if (listo !== '1') await dormir(1000);
    }
    ok(listo === '1', `${ID10} de la rama (con formato_bloqueado) importado y publicado`);
    r = await docker(['cp', path.join(TMP, 'tiff'), `${C.n8n}:${BASE}/prueba-661`]);
    await docker(['exec', '-u', 'root', C.n8n, 'chown', '-R', 'node:node', `${BASE}/prueba-661`]);
    ok(r.status === 0, `adjuntos fake copiados a ${BASE}/prueba-661`, r.err);
  },

  async riesgo() {
    log('\n## Por que hace falta: gm elige el decodificador por el contenido, no por el nombre');
    const r = await docker(['exec', '-i', C.n8n, 'sh', '-c', `$(command -v gm).real identify -`], { entrada: A['foto-disfrazada.png'].datos });
    ok(/TIFF/.test(r.out), 'foto-disfrazada.png (TIFF con nombre .png) entregado a gm por stdin se decodifica como TIFF, con libtiff', (r.out || r.err).trim());
    await espia();
  },

  async tika() {
    log('\n## Tika (modo tika, #687): el BigTIFF (II+ y MM+) sigue el camino del TIFF: clean/pending_ocr, nunca skipped/unsupported');
    for (const [k, n] of [['tika_tiff', 'plano.tif'], ['tika_big_ii', 'grande.tif'], ['tika_big_mm', 'grande-mm.tif']]) await registrar(k, n, { estado: 'tika' });
    const r = await llamar10({ modo: 'tika', lote: 10, pausa_ms: 0 });
    ok(!r.error, `10 (modo tika) termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const gm = await espia();
    ok(gm.length === 0, 'la fase de Tika no llama a GraphicsMagick', JSON.stringify(gm.map((x) => x.magic)));
    for (const k of ['tika_tiff', 'tika_big_ii', 'tika_big_mm']) {
      const f = await adjunto(k);
      ok(f.status === 'clean' && f.status_reason === 'pending_ocr', `${f.filename} (magic ${A[f.filename].datos.subarray(0, 4).toString('hex')}) -> clean/pending_ocr, como un TIFF`, corto(f));
    }
  },

  async ocr() {
    log('\n## OCR (modo ocr): los TIFF y BigTIFF van a Tesseract en Tika; a gm solo llegan JPEG y PNG');
    await falso('/__config', configFalso());
    for (const [k, n] of [['plano', 'plano.tif'], ['recibo', 'recibo.tif'], ['disfrazada', 'factura-disfrazada.png'], ['multi', 'multipagina.tif'],
      ['malformado', 'malformado.tif'], ['control', 'control.png']]) await registrar(k, n);
    const correos = await valor('SELECT count(*) FROM mail.emails;');
    const r = await llamar10({ modo: 'ocr', lote: 10, pausa_ms: 0 });
    ok(!r.error, `10 (modo ocr) termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const gm = await espia();
    log(`      gm recibio: ${gm.map((x) => `${formatoMagic(x.magic)} ${x.bytes} B`).join(', ') || '(nada)'}`);
    ok(gm.length > 0 && gm.every((x) => formatoMagic(x.magic) === 'png' && x.bytes === A['control.png'].datos.length),
      `GraphicsMagick solo recibe el PNG de control (${gm.length} llamadas: identify y convert): ningun TIFF, tampoco el disfrazado, el multipagina ni el malformado`,
      JSON.stringify(gm.map((x) => ({ magic: x.magic, bytes: x.bytes, op: x.args[0] }))));
    const { registro } = await falso('/__registro');
    const chats = registro.filter((x) => x.ruta === '/api/chat');
    ok(chats.length === 1 && chats[0].clave === '640x480', 'glm-ocr solo recibe el PNG de control', chats.map((x) => x.clave).join(', '));

    // Con la fuente de mapa de bits de los fixtures, Tesseract confunde letras y dígitos (FECIBEO, 4461): basta con un
    // tercio de las palabras de 4 o más letras o dígitos.
    const contiene = (f, lineas) => {
      const texto = (f?.extracted_text || '').toUpperCase();
      const palabras = lineas.join(' ').match(/[A-Z0-9]{4,}/g) ?? [];
      return palabras.filter((p) => texto.includes(p)).length * 3 >= palabras.length;
    };
    const recibo = await adjunto('recibo');
    ok(recibo.status === 'extracted' && recibo.extraction_method === 'tika_tesseract' && contiene(recibo, A['recibo.tif'].texto),
      'recibo.tif -> Tesseract de Tika: extracted, tika_tesseract, con su texto', corto(recibo));
    const disfrazada = await adjunto('disfrazada');
    ok(disfrazada.status === 'extracted' && disfrazada.extraction_method === 'tika_tesseract' && contiene(disfrazada, A['factura-disfrazada.png'].texto),
      'factura-disfrazada.png (TIFF por magic bytes) -> Tesseract, nunca glm-ocr ni gm', corto(disfrazada));
    const multi = await adjunto('multi');
    const totales = ((multi?.extracted_text || '').match(/TOTAL/g) ?? []).length;
    ok(multi.status === 'extracted' && multi.extraction_method === 'tika_tesseract' && contiene(multi, A['multipagina.tif'].texto) && totales === 2,
      'multipagina.tif -> Tesseract: extracted con el texto de sus 2 paginas (2 lineas TOTAL)', corto(multi));
    const plano = await adjunto('plano');
    ok(plano.status === 'clean' && plano.status_reason === 'pending_vision', 'plano.tif sin texto -> Tesseract no lee nada -> clean/pending_vision', corto(plano));
    const malo = await adjunto('malformado');
    ok(malo.status !== 'extracting' && malo.extraction_method !== 'glm_ocr' && !(malo.extracted_text || '').trim(),
      `malformado.tif -> lo intenta Tesseract en Tika (fuera de n8n) y queda ${malo.status}/${malo.status_reason || '-'} sin texto`, corto(malo));
    const control = await adjunto('control');
    ok(control.status === 'clean' && control.status_reason === 'pending_vision', 'control.png -> glm-ocr (sin texto) -> pending_vision', corto(control));
    for (const k of ['tika_tiff', 'tika_big_ii', 'tika_big_mm']) {
      const f = await adjunto(k);
      ok(f.status === 'clean' && f.status_reason === 'pending_vision' && f.extraction_method !== 'glm_ocr' && !(f.extracted_text || '').trim(),
        `${f.filename} (desde la fase de Tika) -> Tesseract en Tika no lee nada -> clean/pending_vision, sin glm-ocr`, corto(f));
    }
    ok(await valor('SELECT count(*) FROM mail.emails;') === correos && await valor("SELECT count(*) FROM mail.attachments WHERE status = 'extracting';") === '0',
      'ningun correo se pierde y ningun adjunto queda en extracting');
  },

  async vision() {
    log('\n## Vision (modo vision): ningun TIFF llega a gm; quedan skipped/formato_bloqueado con alerta y el correo sigue');
    // Además del plano.tif que dejó el OCR: los demás TIFF directamente en la cola de visión, y un correo mixto.
    await registrar('foto_disfrazada', 'foto-disfrazada.png', { estado: 'vision' });
    await registrar('multi_v', 'multipagina.tif', { estado: 'vision' });
    await registrar('malformado_v', 'malformado.tif', { estado: 'vision' });
    await registrar('bigtiff', 'grande.tif', { estado: 'vision' });
    const mixto = await nuevoCorreo('mixto');
    await registrar('mixto_tif', 'recibo.tif', { correo: mixto, parte: 0, estado: 'vision' });
    await registrar('mixto_png', 'control-2.png', { correo: mixto, parte: 1, estado: 'vision' });
    await falso('/__config', configFalso());
    const accionesAntes = await valor('SELECT count(*) FROM mail.actions;');
    const correos = await valor('SELECT count(*) FROM mail.emails;');
    const r = await llamar10({ modo: 'vision', lote: 20, pausa_ms: 0 });
    ok(!r.error, `10 (modo vision) termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const gm = await espia();
    log(`      gm recibio: ${gm.map((x) => `${formatoMagic(x.magic)} ${x.bytes} B`).join(', ') || '(nada)'}`);
    const pngs = new Set([A['control.png'].datos.length, A['control-2.png'].datos.length]);
    ok(gm.length > 0 && gm.every((x) => formatoMagic(x.magic) === 'png' && pngs.has(x.bytes)) && new Set(gm.map((x) => x.bytes)).size === 2,
      `GraphicsMagick solo recibe los 2 PNG de control (${gm.length} llamadas): ningun TIFF ni BigTIFF`,
      JSON.stringify(gm.map((x) => ({ magic: x.magic, bytes: x.bytes, op: x.args[0] }))));
    const { registro } = await falso('/__registro');
    const chats = registro.filter((x) => x.ruta === '/api/chat');
    ok(chats.length === 2 && chats.every((x) => x.model === 'qwen3.5:4b' && x.formato === 'jpeg'), 'qwen3.5:4b solo recibe los 2 PNG de control, convertidos a JPEG',
      chats.map((x) => `${x.clave} ${x.formato}`).join(', '));

    // plano.tif y malformado.tif llegan desde el OCR (Tesseract no leyó nada) y los tika_* desde la fase de Tika y el OCR
    // (#687); los demás, directamente a la cola.
    for (const k of ['plano', 'malformado', 'tika_tiff', 'tika_big_ii', 'tika_big_mm', 'foto_disfrazada', 'multi_v', 'malformado_v', 'bigtiff', 'mixto_tif']) {
      const f = await adjunto(k);
      const alertas = await filas(`SELECT rule, message FROM mail.notifications WHERE email_id = ${f.email_id} AND rule = 'adjunto_formato_bloqueado'`);
      ok(f.status === 'skipped' && f.status_reason === 'formato_bloqueado' && /#661/.test(f.last_error || '') && f.extraction_method !== 'vlm'
        && alertas.length === 1 && alertas[0].message.includes(f.filename) && /#661/.test(alertas[0].message),
      `${f.filename}: skipped/formato_bloqueado, motivo con #661 y una alerta adjunto_formato_bloqueado del correo`, `${corto(f)} alerta: ${alertas.map((a) => a.message).join(' | ')}`);
    }
    const png = await adjunto('mixto_png');
    ok(png.status === 'extracted' && png.extraction_method === 'vlm', 'correo mixto: su PNG sigue pasando por vision (extracted, vlm)', corto(png));
    const control = await adjunto('control');
    ok(control.status === 'extracted' && control.extraction_method === 'vlm', 'control.png: extracted, vlm', corto(control));
    ok(await valor('SELECT count(*) FROM mail.emails;') === correos && await valor('SELECT count(*) FROM mail.actions;') === accionesAntes
      && await valor("SELECT count(*) FROM mail.attachments WHERE status = 'extracting';") === '0',
    'ningun correo se pierde, no hay acciones sobre el buzon y ningun adjunto queda en extracting');
    const total = await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'adjunto_formato_bloqueado';");
    ok(total === '10', '10 alertas adjunto_formato_bloqueado, una por TIFF o BigTIFF bloqueado (los PNG no alertan)', total);
    const otra = await llamar10({ modo: 'vision', lote: 20, pausa_ms: 0 });
    const gmOtra = await espia();
    const totalOtra = await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'adjunto_formato_bloqueado';");
    ok(!otra.error && gmOtra.length === 0 && totalOtra === '10', 'otra ejecucion de vision no vuelve a tomar los TIFF ni repite las alertas',
      `${otra.error || ''} gm: ${gmOtra.length}, alertas: ${totalOtra}`);
    const resumen = await filas("SELECT status, coalesce(status_reason, '') AS motivo, coalesce(extraction_method, '') AS metodo, count(*)::int AS n FROM mail.attachments GROUP BY 1, 2, 3 ORDER BY 1, 2, 3");
    log(`      estado final: ${resumen.map((x) => `${x.status}/${x.motivo || '-'}/${x.metodo || '-'}=${x.n}`).join(', ')}`);
  },
};

async function limpiar() {
  log('\n## Limpieza');
  if (S) {
    if (RED_FALSO && C.n8n) await docker(['network', 'disconnect', '-f', RED_FALSO, C.n8n]);
    if (C.falso) await docker(['rm', '-f', '-v', C.falso]);
    if (RED_FALSO) await docker(['network', 'rm', RED_FALSO]);
    const r = await S.limpiar();
    ok(r.ok, `sin contenedores, redes (tambien la del Ollama falso), base ni roles de la prueba (${DB}); el entorno compartido sigue en marcha`, r.quedan.join(', '));
  }
  fs.rmSync(TMP, { recursive: true, force: true });
}

async function main() {
  const t = Date.now();
  let interrumpido = false;
  process.on('SIGINT', () => { interrumpido = true; log('Interrumpido: limpiando...'); });
  try {
    for (const [nombre, paso] of Object.entries(pasos)) {
      if (interrumpido) break;
      try { await paso(); } catch (error) {
        ok(false, `paso ${nombre}`, error.stack || error);
        if (['preparar', 'levantar', 'migrar', 'prepararN8n'].includes(nombre)) break;
      }
    }
  } finally {
    await limpiar();
  }
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${segundos(t)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos === 0 ? 0 : 1);
}

if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status !== 0) {
  console.error('Docker no responde');
  process.exit(1);
}
main();
