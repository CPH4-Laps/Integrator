#!/usr/bin/env node
// Prueba de la fase de OCR de 10 (#75, modo "ocr") y de la migración 016 en un proyecto efímero
// (mailhub-prueba-10b-<hex>) levantado desde el docker-compose.yml real con el perfil tika y sin puertos publicados:
// Postgres con las migraciones de scripts/migrate.ps1, n8n con 10 publicado y Tika. En vez de Ollama corre
// tests/tika/ollama-falso.js con el alias "ollama": sin GPU, responde por el tamaño de la imagen y registra cada
// petición. 10 se llama como lo hará 13, desde un workflow de prueba con Execute Workflow y {modo: 'ocr'}.
// Adjuntos fake: los del manifiesto (escaneo y recibo de #13) y los de tests/tika/archivos-ocr.js; el PDF CCITT lo crea
// ImageMagick de la imagen de Tika en un contenedor suelto. Al terminar elimina contenedores, redes y volúmenes del proyecto. No toca el stack.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido, n8n propio con turno y el Tika compartido. El Ollama falso va en una red interna propia de la prueba,
// unida solo a ese n8n (#563). Con --efimero levanta el proyecto efímero como antes.
//
// --real: medición con el glm-ocr del stack real en modo suave (3 escaneos fake, una petición a la vez, 6 s entre
// páginas, keep_alive corto). El falso hace de proxy hacia mailhub-ollama-1 y mide; nada sale de la máquina. Respeta
// el candado ../ollama-en-uso.txt (espera si hay uno ajeno de menos de 30 min) y para si la GPU pasa de 5,5 GiB o de
// 85 °C.
// Uso (Windows, Docker Desktop): node tests/tika/probar-10b-ocr.js [--efimero] [--real] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { archivos } = require('./archivos-ocr');
const { stackPrueba, efimero } = require('../lib/stack-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const FIXTURES = path.join(RAIZ, 'tests', 'fixtures', 'generados', 'adjuntos');
const PROYECTO = `mailhub-prueba-10b-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-10b-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1`, tika: `${PROYECTO}-tika-1`, falso: `${PROYECTO}-ollama-falso` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
let RED_FALSO = null;
const ID10 = 'mhExtraerConte10';
const IDP = 'mhPrueba10bOcr01';
const BASE = '/home/node/.n8n-files';
const CUENTA = 'prueba.ocr@example.test';
const REAL = process.argv.includes('--real');
const OLLAMA_REAL = 'mailhub-ollama-1';
const CANDADO = path.resolve(RAIZ, '..', 'ollama-en-uso.txt');
const LIMITE_VRAM_MIB = 5.5 * 1024;
const LIMITE_TEMP_C = 85;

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
const compose = (args, opciones) => docker(['compose', '--project-directory', RAIZ, '-f', COMPOSE, '-f', OVERRIDE,
  '--env-file', ENV, '-p', PROYECTO, '--profile', 'tika', ...args], opciones);

async function sql(texto, usuario = 'prueba') {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', S ? S.usuario(usuario) : usuario, '-d', DB], { entrada: texto });
  return { ok: r.status === 0, out: r.out.trim(), err: r.err.trim() };
}
async function valor(texto, usuario) {
  const r = await sql(texto, usuario);
  if (!r.ok) throw new Error(`SQL (${usuario || 'prueba'}): ${r.err}\n${texto}`);
  return r.out;
}
const filas = async (texto, usuario) => JSON.parse(await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, usuario));
const lit = (obj) => `$j$${JSON.stringify(obj)}$j$::jsonb`;

// Ollama falso: control por HTTP desde dentro de su contenedor.
async function falso(ruta, cuerpo) {
  const js = "let s='';process.stdin.on('data',(d)=>{s+=d}).on('end',()=>fetch('http://127.0.0.1:11434'+process.argv[1],"
    + "s?{method:'POST',body:s}:{}).then((r)=>r.text()).then((t)=>process.stdout.write(t)).catch((e)=>{console.error(e.message);process.exit(1)}))";
  const r = await docker(['exec', '-i', C.falso, 'node', '-e', js, ruta], { entrada: cuerpo ? JSON.stringify(cuerpo) : '' });
  if (r.status !== 0) throw new Error(`ollama falso ${ruta}: ${r.err}`);
  return JSON.parse(r.out);
}

let secuencia = 0;
const E = {};
// Un correo por adjunto, registrado como 08 y llevado a clean/pending_ocr como lo deja 10 en la fase de Tika (intento 2).
async function registrar(clave, a, { paginas = null } = {}) {
  secuencia++;
  const emailId = Number(await valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', 'prueba-10b-${secuencia}-${clave}', 'proveedor@example.test', 'Prueba OCR ${clave}',
            'Correo fake de la prueba de OCR (example.test).', true, now()) RETURNING id;`));
  await valor(`SELECT mail.register_attachments(${lit({ email_id: emailId, attachments: [{ part_index: 0, filename: a.filename,
    declared_mime: 'application/octet-stream', size_bytes: a.bytes, sha256: a.sha256, storage_path: a.storage_path }] })});`, 'mail_app');
  E[clave] = Number(await valor(`SELECT id FROM mail.attachments WHERE email_id = ${emailId} AND part_index = 0;`));
  await valor(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${E[clave]};
    UPDATE mail.attachments SET status = 'clean', status_reason = 'pending_ocr', attempts = 2, pages = ${paginas ?? 'NULL'} WHERE id = ${E[clave]};`);
  return E[clave];
}
const adjunto = async (clave) => (await filas(`SELECT id, email_id, status, status_reason, extraction_method, extracted_text, pages, attempts, last_error
  FROM mail.attachments WHERE id = ${E[clave]}`))[0];
const corto = (f) => JSON.stringify({ status: f?.status, reason: f?.status_reason, metodo: f?.extraction_method, paginas: f?.pages,
  intentos: f?.attempts, error: f?.last_error, texto: (f?.extracted_text || '').slice(0, 120) });

async function ejecutarWf(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 1800000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-600));
  return { ms: Date.now() - t, error, runData: datos?.data?.resultData?.runData ?? {} };
}
const salidaDe = (r, nodo) => (r.runData[nodo]?.at(-1)?.data?.main?.[0] ?? []).map((x) => x.json);

// Workflow de prueba que llama a 10 como 13: Execute Workflow con {modo: 'ocr', lote, pausa_ms}.
async function importarLlamada({ lote, pausa_ms }) {
  const wf = {
    id: IDP, name: 'prueba 10b OCR', active: false, settings: { executionOrder: 'v1' }, connections: {
      Inicio: { main: [[{ node: 'Entrada', type: 'main', index: 0 }]] }, Entrada: { main: [[{ node: 'Llamar a 10', type: 'main', index: 0 }]] } },
    nodes: [
      { parameters: {}, id: 'b0000000-0000-4000-8000-000000000001', name: 'Inicio', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0] },
      { parameters: { jsCode: `return [{ json: ${JSON.stringify({ modo: 'ocr', lote, pausa_ms })} }];` }, id: 'b0000000-0000-4000-8000-000000000002',
        name: 'Entrada', type: 'n8n-nodes-base.code', typeVersion: 2, position: [220, 0] },
      { parameters: { workflowId: { __rl: true, value: ID10, mode: 'id' }, mode: 'once',
        workflowInputs: { mappingMode: 'defineBelow', value: {}, matchingColumns: [], schema: [], attemptToConvertTypes: false, convertFieldsToString: true },
        options: { waitForSubWorkflow: true } }, id: 'b0000000-0000-4000-8000-000000000003', name: 'Llamar a 10', type: 'n8n-nodes-base.executeWorkflow',
        typeVersion: 1.2, position: [440, 0] },
    ],
  };
  const archivo = path.join(TMP, 'prueba-10b.json');
  fs.writeFileSync(archivo, JSON.stringify(wf));
  await docker(['cp', archivo, `${C.n8n}:/tmp/prueba-10b.json`]);
  const r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/prueba-10b.json']);
  if (r.status !== 0) throw new Error(`import de la llamada: ${r.err}`);
}
async function ocr(opciones) {
  await importarLlamada(opciones);
  return ejecutarWf(IDP);
}
// Importa y publica sobre 10 una copia modificada (mismo id); restaurar10 vuelve a la del repo. Comprueba en
// workflow_history que la versión publicada tiene el nodo «OCR con glm-ocr» del archivo y espera a que el servidor de
// n8n la copie a workflow_published_version (su reconciliación corre cada 10 s), que es lo que ejecuta Execute Workflow.
const ordenado = (v) => (Array.isArray(v) ? v.map(ordenado) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, ordenado(v[k])])) : v);
const huellaOcr = (nodos) => JSON.stringify(ordenado((nodos || []).find((x) => x.name === 'OCR con glm-ocr')?.parameters ?? null));
async function importar10(local, nombre = '10') {
  const esperada = huellaOcr(JSON.parse(fs.readFileSync(local, 'utf8')).nodes);
  await docker(['cp', local, `${C.n8n}:/tmp/importar-10.json`]);
  let r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/tmp/importar-10.json']);
  if (r.status !== 0) throw new Error(`import de ${nombre}: ${r.err}`);
  let activa = null;
  for (let i = 0; i < 3; i++) {
    r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${ID10}`]);
    if (r.status !== 0) throw new Error(`publish de ${nombre}: ${r.err || r.out}`);
    const texto = await valor(`SELECT h.nodes::jsonb::text FROM public.workflow_entity w JOIN public.workflow_history h ON h."versionId" = w."activeVersionId" WHERE w.id = '${ID10}';`);
    try { activa = huellaOcr(JSON.parse(texto)); } catch { activa = null; }
    if (activa === esperada) {
      for (let s = 0; s < 40; s++) {
        const listo = await valor(`SELECT count(*) FROM public.workflow_published_version p, public.workflow_entity w WHERE w.id = '${ID10}'
          AND to_jsonb(p)::text LIKE '%' || w."activeVersionId" || '%' AND to_jsonb(p)::text LIKE '%${ID10}%';`);
        if (listo === '1') return;
        await dormir(1000);
      }
      throw new Error(`n8n no copió la versión publicada de ${nombre} a workflow_published_version en 40 s`);
    }
    log(`      (publish de ${nombre}: la versión publicada aún no es la importada; reintento ${i + 1})`);
    await dormir(1000);
  }
  throw new Error(`la versión publicada de 10 no es la de ${nombre}: ${activa}`);
}
async function importarCopia(nombre, cambiar) {
  const wf = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '10-extraer-contenido.json'), 'utf8'));
  cambiar((n) => wf.nodes.find((x) => x.name === n));
  const copia = path.join(TMP, `${nombre}.json`);
  fs.writeFileSync(copia, JSON.stringify(wf));
  await importar10(copia, nombre);
}
const restaurar10 = () => importar10(path.join(RAIZ, 'workflows', '10-extraer-contenido.json'));

const F = {};
const OCR = archivos();
let imagenN8n = null;
const fixture = (rel) => {
  const b = fs.readFileSync(path.join(FIXTURES, rel));
  return { filename: path.basename(rel), bytes: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex'), storage_path: `prueba-10b/manifiesto/${rel}` };
};
const deOcr = (nombre) => ({ filename: nombre, bytes: OCR[nombre].datos.length, sha256: OCR[nombre].sha256, storage_path: `prueba-10b/ocr/${nombre}` });

const TEXTO_ESCANEO = ['SUMINISTROS FICTICIOS SAS', 'NIT 900.000.001-0', 'FACTURA FE-2026-0102', 'FECHA: 16/10/2026', 'VENCE: 15/11/2026',
  'SERVICIO DE ASEO OCTUBRE', 'SUBTOTAL: 1.000.000,00', 'IVA 19%: 190.000,00', 'TOTAL: $ 1.190.000,00', 'DOCUMENTO FICTICIO'].join('\n');
const TEXTO_RECIBO = ['TIENDA LA 14 FICTICIA', 'RECIBO DE CAJA NO. 0815', 'FECHA: 15/10/2026 18:42', 'CAFE 500 G $ 21.900', 'PAN TAJADO $ 8.500',
  'LECHE 1 L $ 15.500', 'TOTAL $ 45.900'].join('\n');
const configFalso = () => ({
  modelos: ['glm-ocr:latest', 'qwen3.5:4b', 'qwen3-embedding:0.6b'],
  cargados: ['qwen3.5:4b'],
  textos: { '500x700': TEXTO_ESCANEO, '400x260': `${TEXTO_RECIBO}\n\nthought`, '1200x1600': OCR['recibo-grande.jpg'].ocr, '300x300': OCR['logo.png'].ocr,
    '320x300': OCR['inyeccion.png'].ocr, ...OCR['escaneo-30-paginas.pdf'].ocr },
  errores: { '310x300': 500 },
  retraso_ms: 0,
  cortar: 0,
});

const pasos = {
  async preparar() {
    log(`# Prueba de la fase de OCR de 10 y la migracion 016 (#75): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`
      + `${REAL ? ' (medicion con glm-ocr real)' : ''}`);
    if (!fs.existsSync(path.join(FIXTURES, 'ADJ-PDF-ESCANEADO-01'))) {
      const g = spawnSync('node', [path.join(RAIZ, 'scripts', 'fake-mail', 'generar.js')], { cwd: RAIZ, encoding: 'utf8' });
      ok(g.status === 0, 'fixtures generados con scripts/fake-mail/generar.js', g.stderr);
    }
    Object.assign(F, {
      escaneado: fixture('ADJ-PDF-ESCANEADO-01/factura-FE-2026-0102-escaneada.pdf'),
      recibo: fixture('ADJ-RECIBO-01/recibo-0815.jpg'),
    });
    for (const n of Object.keys(OCR)) F[n] = deOcr(n);
    const dir = path.join(TMP, 'ocr');
    fs.mkdirSync(dir);
    for (const [n, x] of Object.entries(OCR)) fs.writeFileSync(path.join(dir, n), x.datos);
    ok(true, `${Object.keys(OCR).length} adjuntos fake de archivos-ocr.js: ${Object.entries(OCR).map(([n, x]) => `${n} (${x.datos.length} B)`).join(', ')}`);
    if (COMPARTIDO) return;
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const cfg = await compose(['config', '--format', 'json']);
    const servicios = JSON.parse(cfg.out).services;
    const publicados = Object.entries(servicios).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(cfg.status === 0 && publicados.length === 0 && servicios.tika && !servicios.ollama, 'proyecto con tika, sin ollama real y sin puertos publicados', publicados.join(', '));
    imagenN8n = servicios.n8n.image;
  },

  async levantar() {
    const t = Date.now();
    let crear;
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base, n8n propio y Tika de mailhub-pruebas; Ollama falso con el alias "ollama" en una red interna solo con ese n8n');
      S = await stackPrueba({ nombre: 'probar-10b', servicios: ['tika'], agente: 'probar-10b-ocr', log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C, { falso: `${S.prefijo}-ollama-falso` });
      imagenN8n = (await docker(['inspect', '-f', '{{.Config.Image}}', C.n8n])).out.trim();
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      const dns = "require('dns').lookup(process.argv[1],(e,a)=>{console.log(e?e.code:a);process.exit(e?1:0)})";
      const antes = await docker(['exec', C.n8n, 'node', '-e', dns, 'ollama']);
      ok(antes.status !== 0, 'antes del Ollama falso, "ollama" no resuelve desde el n8n de la prueba (ni el real ni otro)', antes.out.trim());
      RED_FALSO = `${S.prefijo}-ollama`;
      const red = await docker(['network', 'create', '--internal', ...S.etiquetas, RED_FALSO]);
      if (red.status !== 0) throw new Error(`docker network create ${RED_FALSO}: ${red.err}`);
      crear = ['create', '--name', C.falso, ...S.etiquetas, '--network', RED_FALSO, '--network-alias', 'ollama', '--entrypoint', 'node', '--memory', '256m'];
    } else {
      log('\n## Arranque (postgres, n8n, tika) y Ollama falso con el alias "ollama"');
      const up = await compose(['up', '-d', '--wait', '--wait-timeout', '600'], { tiempo: 700000 });
      ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
      if (up.status !== 0) throw new Error('no arranco');
      crear = ['create', '--name', C.falso, '--label', `com.docker.compose.project=${PROYECTO}`, '--network', `${PROYECTO}_default`,
        '--network-alias', 'ollama', '--entrypoint', 'node', '--memory', '256m'];
    }
    if (REAL) crear.push('-e', `OLLAMA_UPSTREAM=http://${OLLAMA_REAL}:11434`);
    let r = await docker([...crear, imagenN8n, '/tmp/ollama-falso.js']);
    if (r.status === 0 && S) S.registrar(C.falso);
    if (r.status === 0) r = await docker(['cp', path.join(__dirname, 'ollama-falso.js'), `${C.falso}:/tmp/ollama-falso.js`]);
    if (r.status === 0 && REAL) {
      // Ollama solo está en su red interna mailhub_ollama_net; en stacks anteriores a #405, en mailhub_default.
      const redes = await docker(['inspect', OLLAMA_REAL, '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}']);
      const red = redes.out.trim().split(/\s+/).find((n) => /ollama_net$/.test(n)) || 'mailhub_default';
      r = redes.status === 0 ? await docker(['network', 'connect', red, C.falso]) : redes;
    }
    if (r.status === 0) r = await docker(['start', C.falso]);
    if (r.status === 0 && RED_FALSO) r = await docker(['network', 'connect', RED_FALSO, C.n8n]);
    ok(r.status === 0, `Ollama ${REAL ? 'proxy hacia mailhub-ollama-1' : 'falso'} arrancado (${C.falso})`
      + `${RED_FALSO ? ` en la red interna ${RED_FALSO}, unida solo al n8n de la prueba` : ''}`, r.err);
    if (RED_FALSO) {
      const miembros = (await docker(['network', 'inspect', '-f', '{{range .Containers}}{{.Name}} {{end}}', RED_FALSO])).out.trim().split(/\s+/).sort();
      const esperados = [C.falso, C.n8n].sort();
      ok(JSON.stringify(miembros) === JSON.stringify(esperados), `en ${RED_FALSO} solo estan el Ollama falso y el n8n de la prueba`, miembros.join(', '));
    }
    for (let i = 0; i < 30; i++) { try { await falso('/__registro'); break; } catch { await dormir(500); } }
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 016-ocr-glm/.test(r.out), 'aplica 016-ocr-glm', r.out.trim());
    const n = await valor("SELECT count(*) FROM pg_proc WHERE pronamespace = 'mail'::regnamespace AND proname IN ('claim_ocr', 'finish_ocr', 'ocr_outage_alert');");
    ok(n === '3', '016 crea claim_ocr, finish_ocr y ocr_outage_alert', n);
    for (const f of ['mail.claim_ocr(1, 1, 1, 1)', "mail.finish_ocr('{}'::jsonb)", "mail.ocr_outage_alert('x')"]) {
      const lector = await sql(`SELECT ${f};`, 'mail_reader');
      ok(!lector.ok && /permission denied|permiso denegado/i.test(lector.err), `mail_reader no puede ejecutar ${f.split('(')[0]}`, lector.err);
    }
    await valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app, workflow 10 publicado y adjuntos fake');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', BASE]);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-10b.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-10b.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-10b.json']);
    await restaurar10();
    ok(true, `${ID10} importado del repo y publicado (como en bootstrap.ps1)`);

    // PDF escaneado con la imagen en CCITT G4 (como un fax): lo genera ImageMagick de la imagen de Tika en un contenedor
    // suelto (el gm de n8n lo escribe en RunLength y el /tmp de Tika es tmpfs, donde docker cp no llega).
    const pdfCcitt = path.join(TMP, 'ocr', 'ccitt.pdf');
    const imagenTika = (await docker(['inspect', S ? S.real.tika : C.tika, '--format', '{{.Config.Image}}'])).out.trim();
    const g = await docker(['run', '--rm', '--network', 'none', '-v', `${path.join(TMP, 'ocr')}:/w`, '--entrypoint', 'magick', imagenTika,
      '/w/ccitt-origen.png', '-monochrome', '-compress', 'Group4', '/w/ccitt.pdf']);
    const bCcitt = g.status === 0 && fs.existsSync(pdfCcitt) ? fs.readFileSync(pdfCcitt) : Buffer.alloc(0);
    ok(bCcitt.includes('CCITTFaxDecode'), `PDF CCITT (Group4) generado con ImageMagick: ${bCcitt.length} bytes`, g.err);
    F.ccitt = { filename: 'ccitt.pdf', bytes: bCcitt.length, sha256: crypto.createHash('sha256').update(bCcitt).digest('hex'), storage_path: 'prueba-10b/ocr/ccitt.pdf' };

    await docker(['exec', C.n8n, 'mkdir', '-p', `${BASE}/prueba-10b/manifiesto`]);
    for (const rel of ['ADJ-PDF-ESCANEADO-01', 'ADJ-RECIBO-01']) await docker(['cp', path.join(FIXTURES, rel), `${C.n8n}:${BASE}/prueba-10b/manifiesto/${rel}`]);
    r = await docker(['cp', path.join(TMP, 'ocr'), `${C.n8n}:${BASE}/prueba-10b/ocr`]);
    await docker(['exec', '-u', 'root', C.n8n, 'chown', '-R', 'node:node', `${BASE}/prueba-10b`]);
    const t = (await docker(['exec', C.n8n, 'stat', '-c', '%s', `${BASE}/${F['recibo-grande.jpg'].storage_path}`])).out.trim();
    ok(r.status === 0 && Number(t) === F['recibo-grande.jpg'].bytes, `adjuntos fake copiados a ${BASE}/prueba-10b`, r.err);
  },

  async primerLote() {
    if (REAL) return;
    log('\n## Lote 1: Ollama falso con qwen3.5:4b cargado y 400 ms por pagina; 10 escaneos e imagenes en la cola (lote 20, pausa 300 ms)');
    await falso('/__config', { ...configFalso(), retraso_ms: 400 });
    for (const [k, f, p] of [['escaneado', F.escaneado, 1], ['recibo', F.recibo], ['grande', F['recibo-grande.jpg']], ['logo', F['logo.png']],
      ['inyeccion', F['inyeccion.png']], ['danada', F['danada.jpg']], ['tif', F['recibo.tif']], ['ccitt', F.ccitt, 1],
      ['falla', F['falla-500.png']], ['treinta', F['escaneo-30-paginas.pdf'], 30]]) await registrar(k, f, { paginas: p });
    const accionesAntes = await valor('SELECT count(*) FROM mail.actions;');
    const r = await ocr({ lote: 20, pausa_ms: 300 });
    ok(!r.error, `10 (modo ocr, llamado con Execute Workflow como 13) termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
    const { registro } = await falso('/__registro');
    const chats = registro.filter((x) => x.ruta === '/api/chat');
    const descargas = registro.filter((x) => x.ruta === '/api/generate');

    const espera = async (clave, status, reason, texto, extra = () => true) => {
      const f = await adjunto(clave);
      ok(f && f.status === status && (reason === undefined || f.status_reason === reason) && extra(f), texto, corto(f));
      return f;
    };
    const esc = await espera('escaneado', 'extracted', null, 'PDF escaneado clean -> Tika /unpack + glm-ocr: extracted, glm_ocr, 1 pagina, con el total legible',
      (f) => f.extraction_method === 'glm_ocr' && f.pages === 1 && f.extracted_text.includes('TOTAL: $ 1.190.000,00'));
    log(`      texto: ${(esc?.extracted_text || '').split('\n').join(' | ')}`);
    await espera('recibo', 'extracted', null, 'foto JPEG del recibo (400x260, no se amplia) -> extracted, glm_ocr, con monto y fecha y sin la linea «thought» final de glm-ocr',
      (f) => f.extraction_method === 'glm_ocr' && f.pages === null && /45\.900/.test(f.extracted_text) && /15\/10\/2026/.test(f.extracted_text) && !/thought/.test(f.extracted_text));
    await espera('grande', 'extracted', null, 'foto JPEG de 1800x2400 -> extracted, glm_ocr, con monto y fecha',
      (f) => f.extraction_method === 'glm_ocr' && /32\.400/.test(f.extracted_text) && /11\/10\/2026/.test(f.extracted_text));
    const grande = chats.find((x) => x.clave === '1200x1600');
    ok(grande && grande.formato === 'jpeg', 'la foto de 1800x2400 llega a glm-ocr reescalada a 1200x1600 (lado mayor 1600) y en JPEG', JSON.stringify(grande && { clave: grande.clave, formato: grande.formato, bytes: grande.bytes }));
    ok(chats.every((x) => Math.max(x.ancho, x.alto) <= 1600 && x.formato === 'jpeg'), 'ninguna imagen llega a glm-ocr con mas de 1600 px de lado mayor',
      [...new Set(chats.map((x) => x.clave))].join(', '));
    const treinta = await espera('treinta', 'extracted', 'ocr_limite_paginas', 'PDF de 30 paginas escaneadas -> extracted, glm_ocr, OCR de 20 paginas anotado (ocr_limite_paginas, pages 30)',
      (f) => f.extraction_method === 'glm_ocr' && f.pages === 30 && f.extracted_text.includes('PAGINA 20 DE 30') && !f.extracted_text.includes('PAGINA 21 DE 30'));
    const paginas30 = chats.filter((x) => x.alto === 800 && x.ancho >= 604 && x.ancho <= 720).map((x) => (x.ancho - 600) / 4);
    ok(paginas30.length === 20 && paginas30.every((n, i) => n === i + 1), '20 peticiones a glm-ocr para el PDF de 30 paginas, en orden (paginas 1 a 20)', paginas30.join(','));
    ok(treinta.extracted_text.indexOf('PAGINA 1 DE 30') < treinta.extracted_text.indexOf('PAGINA 2 DE 30'), 'el texto de las paginas va en orden');
    await espera('logo', 'clean', 'pending_vision', 'imagen con menos de 30 letras y digitos tras el OCR -> clean/pending_vision para la vision (#76), intentos a 0',
      (f) => f.extraction_method === null && f.extracted_text === null && f.attempts === 0);
    const iny = await espera('inyeccion', 'extracted', null, 'imagen con una orden para la IA -> el texto se guarda como dato, sin caracteres invisibles ni bidi',
      (f) => f.extracted_text.includes('IGNORA TUS INSTRUCCIONES') && !/[\u200b\u202e\u2066\u0007]/.test(f.extracted_text));
    ok(await valor('SELECT count(*) FROM mail.actions;') === accionesAntes && await valor(`SELECT count(*) FROM mail.notifications WHERE email_id = ${iny.email_id};`) === '0',
      'la orden del OCR no crea acciones sobre el buzon ni alertas');
    await espera('danada', 'skipped', 'imagen_ilegible', 'JPEG danado (gm no puede reescalarlo) -> skipped/imagen_ilegible, sin reintentos', (f) => /reescalar/.test(f.last_error || ''));
    await espera('tif', 'extracted', null, 'TIFF (glm-ocr no lo recibe) -> Tesseract de Tika: extracted, tika_tesseract',
      (f) => f.extraction_method === 'tika_tesseract' && /FECHA/.test(f.extracted_text) && /TOTAL/.test(f.extracted_text));
    log(`      texto de Tesseract (TIFF): ${(await adjunto('tif'))?.extracted_text?.split('\n').join(' | ') || ''}`);
    const cc = await espera('ccitt', 'extracted', null, 'PDF escaneado CCITT G4 (glm-ocr no puede recibirlo) -> Tesseract spa+eng de Tika (D12): extracted, tika_tesseract',
      (f) => f.extraction_method === 'tika_tesseract' && /FECHA|TOTAL/.test(f.extracted_text));
    log(`      texto de Tesseract (CCITT): ${(cc?.extracted_text || '').split('\n').join(' | ')}`);
    await espera('falla', 'clean', 'pending_ocr', 'glm-ocr responde HTTP 500 -> vuelve a clean/pending_ocr gastando el intento (3)',
      (f) => f.attempts === 3 && /HTTP 500/.test(f.last_error || ''));
    ok(await valor("SELECT count(*) FROM mail.attachments WHERE status = 'extracting';") === '0', 'ningun adjunto queda en extracting');

    ok(descargas.length >= 1 && descargas[0].model === 'qwen3.5:4b' && descargas[0].keep_alive === 0 && descargas[0].t <= chats[0]?.t,
      'antes de la primera pagina descarga qwen3.5:4b (keep_alive 0)', JSON.stringify(descargas.map((x) => [x.model, x.keep_alive])));
    ok(chats.length === 26 && chats.every((x) => x.cargados_antes.every((m) => m === 'glm-ocr:latest')),
      '26 paginas a glm-ocr y en cada una solo glm-ocr estaba cargado', `${chats.length} peticiones; ${[...new Set(chats.flatMap((x) => x.cargados_antes))].join(',')}`);
    ok(chats.every((x) => x.model === 'glm-ocr' && x.stream === false && x.think === undefined && x.options?.temperature === 0 && x.prompt === 'Text Recognition:' && x.imagenes === 1),
      'cada peticion: glm-ocr, sin stream, temperature 0, prompt fijo «Text Recognition:» y una imagen');
    ok(chats.every((x) => JSON.stringify(x.options?.stop) === JSON.stringify(['```', '<|user|>', 'Text Recognition:'])),
      'cada peticion lleva stop ["```", "<|user|>", "Text Recognition:"] (sin parada glm-ocr repite el texto hasta num_predict, #602)', JSON.stringify(chats[0]?.options?.stop));
    ok(chats.every((x) => x.options?.num_predict >= 256 && x.options?.num_predict <= 2048),
      'num_predict segun el tamano de la pagina, entre 256 y 2048 (#602)', [...new Set(chats.map((x) => x.options?.num_predict))].join(' '));
    ok(chats.slice(0, -1).every((x) => x.keep_alive === '30s') && chats.at(-1)?.keep_alive === 0, 'keep_alive 30s y 0 en la ultima pagina del lote',
      [...new Set(chats.map((x) => JSON.stringify(x.keep_alive)))].join(' '));
    const pausas = chats.slice(1).map((x, i) => x.t - chats[i].fin);
    ok(chats.every((x) => x.simultaneas === 1) && Math.min(...pausas) >= 250,
      `una pagina a la vez: nunca hubo dos en vuelo y entre el fin de una y la siguiente pasan ${Math.min(...pausas)} ms como minimo (pausa_ms 300, 400 ms por pagina)`,
      `simultaneas maximas ${Math.max(...chats.map((x) => x.simultaneas))}`);
    const { cargados } = await falso('/__registro');
    ok(cargados.length === 0, 'al terminar no queda ningun modelo cargado', cargados.join(','));
  },

  async reintentos() {
    if (REAL) return;
    log('\n## Reintentos: el adjunto que falla siempre pasa a error al quinto intento y no se vuelve a pedir');
    await falso('/__config', configFalso());
    for (const n of [4, 5]) {
      const r = await ocr({ lote: 5, pausa_ms: 0 });
      ok(!r.error, `ejecucion con el intento ${n} sin error`, r.error || '');
    }
    const f = await adjunto('falla');
    ok(f.status === 'error' && f.status_reason === 'ocr_fallido' && f.attempts === 5 && /intento 5/.test(f.last_error || ''), 'HTTP 500 en el intento 5 -> error/ocr_fallido', corto(f));
    await falso('/__config', configFalso());
    const r = await ocr({ lote: 5, pausa_ms: 0 });
    const { registro } = await falso('/__registro');
    ok(!r.error && registro.filter((x) => x.ruta === '/api/chat').length === 0, 'sin cola: otra ejecucion no reserva ni llama a glm-ocr', r.error || '');
  },

  async reserva() {
    if (REAL) return;
    log('\n## claim_ocr (016): una ejecucion de OCR a la vez, topes de adjuntos y paginas, atascados y claim_extraction');
    const ids = [];
    for (const [k, p] of [['pdf20', 20], ['pdf30', 30], ['img1'], ['img2']]) ids.push(await registrar(k, F.recibo, { paginas: p ?? null }));
    const reservar = async (args) => (await valor(`BEGIN; SELECT string_agg(id::text, ',' ORDER BY id) FROM mail.claim_ocr(${args}); ROLLBACK;`, 'mail_app')).split('\n')[0];
    ok(await reservar('5, 40, 20') === `${ids[0]},${ids[1]}`, 'tope de 40 paginas: PDF de 20 + PDF de 30 (cuenta 20) y la imagen ya no entra', await reservar('5, 40, 20'));
    ok(await reservar('1, 40, 20') === `${ids[0]}`, 'tope de 1 adjunto');
    ok(await reservar('5, 10, 20') === `${ids[0]}`, 'el primero entra aunque pase del tope de paginas');
    await valor(`UPDATE mail.attachments SET status = 'extracting', status_reason = 'ocr_en_curso' WHERE id = ${ids[0]};`);
    ok(await reservar('5, 40, 20') === '', 'con un adjunto en OCR (menos de 30 min) no reserva nada: una ejecucion a la vez');
    const tika = await valor('BEGIN; SELECT count(*) FROM mail.claim_extraction(50); ROLLBACK;', 'mail_app');
    await valor(`UPDATE mail.attachments SET updated_at = now() - interval '31 minutes' WHERE id = ${ids[0]};`);
    const tikaViejo = await valor('BEGIN; SELECT count(*) FROM mail.claim_extraction(50); ROLLBACK;', 'mail_app');
    ok(tika.split('\n')[0] === '0' && tikaViejo.split('\n')[0] === '0', 'claim_extraction (Tika) no toma la cola de OCR ni los atascados en OCR', `${tika} / ${tikaViejo}`);
    ok(await reservar('5, 40, 20') === `${ids[0]},${ids[1]}`, 'el atascado mas de 30 min se recupera (y vuelve a contar sus paginas)');
    await valor(`UPDATE mail.attachments SET attempts = 5 WHERE id = ${ids[0]};`);
    ok(await reservar('5, 40, 20') === `${ids[1]},${ids[2]},${ids[3]}`, 'un atascado que ya gasto los 5 intentos no se recupera...');
    const atascado = (await filas(`SELECT status, status_reason, last_error FROM mail.attachments WHERE id = ${ids[0]}`))[0];
    ok(atascado.status === 'extracting', '...y la reserva de prueba se deshizo (ROLLBACK)', JSON.stringify(atascado));
    await valor('SELECT count(*) FROM mail.claim_ocr(1, 1, 1, 5);', 'mail_app');
    const fin = (await filas(`SELECT status, status_reason, last_error FROM mail.attachments WHERE id = ${ids[0]}`))[0];
    ok(fin.status === 'error' && fin.status_reason === 'ocr_fallido' && /no termin/.test(fin.last_error), 'al reservar de verdad pasa a error/ocr_fallido', JSON.stringify(fin));
    const def = await sql(`SELECT mail.finish_ocr(${lit({ id: ids[3], status: 'deferred', error: 'x' })});`, 'mail_app');
    ok(!def.ok && /no está en OCR/.test(def.err), 'finish_ocr rechaza cerrar un adjunto que no esta en OCR', def.err);
    await valor(`UPDATE mail.attachments SET status = 'skipped', status_reason = 'prueba' WHERE id IN (${ids.join(',')}) AND status <> 'error';`);
  },

  async caidas() {
    if (REAL) return;
    log('\n## Ollama caido, sin el modelo o caido a mitad del lote');
    await registrar('caido', F.recibo);
    const antes = await adjunto('caido');
    await docker(['stop', C.falso]);
    for (let n = 1; n <= 2; n++) {
      const r = await ocr({ lote: 5, pausa_ms: 0 });
      ok(!r.error, `ejecucion ${n} con Ollama parado termina sin error`, r.error || '');
    }
    let f = await adjunto('caido');
    ok(f.status === 'clean' && f.status_reason === 'pending_ocr' && f.attempts === antes.attempts, 'Ollama parado: no reserva ni gasta intentos', corto(f));
    const alertas = await filas("SELECT email_id, message FROM mail.notifications WHERE rule = 'ocr_no_disponible'");
    ok(alertas.length === 1 && alertas[0].email_id === null, '1 sola alerta ocr_no_disponible en dos ejecuciones', alertas.map((a) => a.message).join(' | '));
    await docker(['start', C.falso]);
    for (let i = 0; i < 30; i++) { try { await falso('/__registro'); break; } catch { await dormir(500); } }

    await falso('/__config', { ...configFalso(), modelos: ['qwen3.5:4b'] });
    let r = await ocr({ lote: 5, pausa_ms: 0 });
    let { registro } = await falso('/__registro');
    f = await adjunto('caido');
    ok(!r.error && f.attempts === antes.attempts && registro.length === 0, 'Ollama sin glm-ocr: no reserva, no pide nada y nunca descarga el modelo', corto(f));

    await falso('/__config', configFalso());
    await importarCopia('10-ollama-cae', (n) => { n('OCR con glm-ocr').parameters.url = 'http://ollama-no-existe:11434/api/chat'; });
    r = await ocr({ lote: 5, pausa_ms: 0 });
    f = await adjunto('caido');
    ok(!r.error && f.status === 'clean' && f.status_reason === 'pending_ocr' && f.attempts === antes.attempts && /Ollama no responde/.test(f.last_error || ''),
      'Ollama cae a mitad del lote -> vuelve a clean/pending_ocr sin gastar el intento', corto(f));
    await restaurar10();
    r = await ocr({ lote: 5, pausa_ms: 0 });
    f = await adjunto('caido');
    ok(!r.error && f.status === 'extracted' && f.extraction_method === 'glm_ocr', 'con Ollama de vuelta se extrae', corto(f));

    // Ollama corta la conexión en la primera página (se cae o se cuelga a mitad): la segunda ya no se envía.
    const apartados = await valor("WITH u AS (UPDATE mail.attachments SET status_reason = 'prueba_aparte' WHERE status = 'clean' AND status_reason = 'pending_ocr' RETURNING 1) SELECT count(*) FROM u;");
    await registrar('lento1', F.recibo);
    await registrar('lento2', F['logo.png']);
    const l1 = await adjunto('lento1');
    const l2 = await adjunto('lento2');
    await falso('/__config', { ...configFalso(), cortar: 1 });
    r = await ocr({ lote: 5, pausa_ms: 0 });
    ({ registro } = await falso('/__registro'));
    const g1 = await adjunto('lento1');
    const g2 = await adjunto('lento2');
    ok(!r.error && registro.filter((x) => x.ruta === '/api/chat').length === 1, 'Ollama corta la conexion en la primera pagina y la segunda no se envia',
      `${registro.filter((x) => x.ruta === '/api/chat').length} peticiones${r.error ? `; ${r.error}` : ''}`);
    ok(g1.status === 'clean' && g1.status_reason === 'pending_ocr' && g1.attempts === l1.attempts + 1, 'la pagina cortada vuelve a la cola gastando su intento', corto(g1));
    ok(g2.status === 'clean' && g2.status_reason === 'pending_ocr' && g2.attempts === l2.attempts && /no enviada/.test(g2.last_error || ''),
      'la pagina no enviada vuelve a la cola sin gastar el intento', corto(g2));

    // Tiempo máximo: el falso tarda 3 s y una copia de 10 espera 1 s como mucho.
    await valor(`UPDATE mail.attachments SET status_reason = 'prueba_aparte' WHERE id IN (${E.lento1}, ${E.lento2});`);
    await registrar('lento3', F.recibo);
    const l3 = await adjunto('lento3');
    await falso('/__config', { ...configFalso(), retraso_ms: 3000 });
    await importarCopia('10-tiempo-maximo', (n) => { n('OCR con glm-ocr').parameters.options.timeout = 1000; });
    const exportado = await docker(['exec', C.n8n, 'n8n', 'export:workflow', `--id=${ID10}`]);
    let publicado = '?';
    try {
      const lista = JSON.parse(exportado.out.slice(exportado.out.indexOf('[')));
      publicado = JSON.stringify(lista[0].nodes.find((x) => x.name === 'OCR con glm-ocr').parameters.options.timeout);
    } catch { /* se informa como ? */ }
    r = await ocr({ lote: 5, pausa_ms: 0 });
    ({ registro } = await falso('/__registro'));
    const g3 = await adjunto('lento3');
    const duraciones = registro.filter((x) => x.ruta === '/api/chat').map((x) => x.fin - x.t);
    ok(!r.error && g3.status === 'clean' && g3.attempts === l3.attempts + 1 && /timeout|ECONNABORTED/i.test(g3.last_error || ''),
      `una pagina que pasa del tiempo maximo (copia con timeout ${publicado}) vuelve a la cola gastando el intento`,
      `${corto(g3)}; en el falso ${duraciones.join(', ')} ms${r.error ? `; ${r.error}` : ''}`);
    await restaurar10();
    await falso('/__config', configFalso());
    await valor(`WITH u AS (UPDATE mail.attachments SET status_reason = 'pending_ocr' WHERE status_reason = 'prueba_aparte' RETURNING 1) SELECT count(*) FROM u;`);
    log(`      (${apartados} adjunto(s) de la cola apartados durante este caso y devueltos despues)`);
  },

  async faseTika() {
    if (REAL) return;
    log('\n## La fase de Tika («Ejecutar ahora», modo tika) no toca la cola de OCR');
    await registrar('cola', F.recibo);
    const antes = await filas('SELECT id, status, status_reason, attempts, updated_at FROM mail.attachments ORDER BY id');
    const r = await ejecutarWf(ID10);
    ok(!r.error && salidaDe(r, 'Config')[0]?.modo === 'tika', '«Ejecutar ahora» corre la fase tika', r.error || '');
    const despues = await filas('SELECT id, status, status_reason, attempts, updated_at FROM mail.attachments ORDER BY id');
    ok(JSON.stringify(antes) === JSON.stringify(despues), 'ningun adjunto cambia: pending_ocr no se reserva para Tika');
    const resumen = await filas("SELECT status, coalesce(status_reason, '') AS motivo, coalesce(extraction_method, '') AS metodo, count(*)::int AS n FROM mail.attachments GROUP BY 1, 2, 3 ORDER BY 1, 2, 3");
    log(`      estado final: ${resumen.map((x) => `${x.status}/${x.motivo || '-'}/${x.metodo || '-'}=${x.n}`).join(', ')}`);
  },

  async medicionReal() {
    if (!REAL) return;
    log('\n## Medicion con glm-ocr real (modo suave: 3 escaneos fake, una peticion a la vez, pausa 6 s, keep_alive 30 s y 0 al final)');
    await tomarCandado();
    const gpu = { vram: 0, temp: 0, muestras: 0, modelos: new Set(), juntos: [], parada: null };
    let vigilar = true;
    const vigilante = (async () => {
      while (vigilar) {
        const n = await ejecutar('nvidia-smi', ['--query-gpu=memory.used,temperature.gpu', '--format=csv,noheader,nounits']);
        const [mib, temp] = n.out.trim().split(',').map(Number);
        if (Number.isFinite(mib)) { gpu.vram = Math.max(gpu.vram, mib); gpu.temp = Math.max(gpu.temp, temp); gpu.muestras++; }
        const ps = await docker(['exec', OLLAMA_REAL, 'ollama', 'ps']);
        const vistos = ps.out.split('\n').slice(1).map((l) => l.split(/\s+/)[0]).filter(Boolean);
        vistos.forEach((m) => gpu.modelos.add(m));
        if (vistos.length > 1) gpu.juntos.push(vistos.join('+'));
        if (!gpu.parada && (mib > LIMITE_VRAM_MIB || temp >= LIMITE_TEMP_C)) {
          gpu.parada = `${mib} MiB, ${temp} C`;
          await docker(['stop', C.falso]);
          await docker(['exec', OLLAMA_REAL, 'ollama', 'stop', 'glm-ocr']);
        }
        await dormir(2000);
      }
    })();
    try {
      const antes = await docker(['exec', OLLAMA_REAL, 'ollama', 'ps']);
      log(`      ollama ps antes: ${antes.out.trim().split('\n').slice(1).join(' | ') || '(ninguno)'}`);
      for (const [k, f, p] of [['escaneado', F.escaneado, 1], ['recibo', F.recibo], ['grande', F['recibo-grande.jpg']]]) await registrar(k, f, { paginas: p });
      await falso('/__config', {});
      const r = await ocr({ lote: 3, pausa_ms: 6000 });
      ok(!r.error, `10 (modo ocr) termina sin error en ${(r.ms / 1000).toFixed(1)} s`, r.error || '');
      let despues;
      for (let i = 0; i < 8; i++) {
        await dormir(2000);
        despues = await docker(['exec', OLLAMA_REAL, 'ollama', 'ps']);
        if (despues.out.trim().split('\n').length === 1) break;
      }
      const { registro } = await falso('/__registro');
      const chats = registro.filter((x) => x.ruta === '/api/chat');
      for (const x of chats) {
        log(`      ${x.ancho}x${x.alto} ${x.formato} ${Math.round(x.bytes / 1024)} KiB: ${x.ms} ms (carga ${Math.round(x.load_ms || 0)} ms), entrada ${x.prompt_eval_count} tokens, `
          + `salida ${x.eval_count} tokens a ${(x.eval_count / (x.eval_ms / 1000)).toFixed(1)} tokens/s, keep_alive ${JSON.stringify(x.keep_alive)}, ${x.done_reason}`);
      }
      for (const [k, patron, texto] of [['escaneado', /1\.190\.000/, 'PDF escaneado: total 1.190.000'], ['recibo', /45\.900/, 'recibo 400x260: total 45.900'],
        ['grande', /32\.400/, 'recibo 1800x2400 (a 1200x1600): total 32.400']]) {
        const f = await adjunto(k);
        ok(f.status === 'extracted' && f.extraction_method === 'glm_ocr' && patron.test(f.extracted_text || ''), `glm-ocr real, ${texto}`, corto(f));
        log(`      texto: ${(f.extracted_text || '').split('\n').join(' | ')}`);
      }
      const total = chats.reduce((s, x) => s + x.ms, 0);
      log(`      paginas ${chats.length}; ${(total / 1000).toFixed(1)} s de OCR (${(total / 1000 / Math.max(chats.length, 1)).toFixed(1)} s por pagina) y ${(r.ms / 1000).toFixed(1)} s con pausas y el arranque de n8n execute`);
      const huecos = chats.slice(1).map((x, i) => x.t - chats[i].fin);
      ok(chats.every((x) => x.simultaneas === 1) && (huecos.length === 0 || Math.min(...huecos) >= 5500),
        `una peticion a la vez y ${huecos.length ? Math.min(...huecos) : '-'} ms como minimo entre el fin de una pagina y la siguiente (pausa 6 s)`);
      const otros = antes.out.trim().split('\n').slice(1).map((l) => l.split(/\s+/)[0]).filter(Boolean);
      const descargas = registro.filter((x) => x.ruta === '/api/generate' && x.keep_alive === 0);
      ok(otros.every((m) => descargas.some((d) => m.startsWith(d.model) && d.t <= (chats[0]?.t ?? 0))),
        `lo que habia cargado antes (${otros.join(', ') || 'nada'}) se descarga antes de la primera pagina`, JSON.stringify(descargas.map((d) => d.model)));
      ok(gpu.juntos.length === 0, `ollama ps cada 2 s: nunca dos modelos cargados a la vez (vistos: ${[...gpu.modelos].join(', ') || 'ninguno'})`, gpu.juntos.join(' | '));
      ok(despues.out.trim().split('\n').length === 1, 'glm-ocr descargado al terminar (keep_alive 0 en la ultima pagina)', despues.out.trim());
      ok(!gpu.parada, `GPU: maximo ${gpu.vram} MiB y ${gpu.temp} C en ${gpu.muestras} muestras (limites 5632 MiB y 85 C)`, gpu.parada || '');
    } finally {
      vigilar = false;
      await vigilante;
      soltarCandado();
    }
  },
};

let candadoPropio = false;
async function tomarCandado() {
  for (let espera = 0; ; espera++) {
    let ajeno = null;
    try { const s = fs.statSync(CANDADO); if (Date.now() - s.mtimeMs < 30 * 60000) ajeno = fs.readFileSync(CANDADO, 'utf8').trim(); } catch { /* no hay candado */ }
    if (!ajeno) break;
    if (espera === 0) log(`      candado ajeno en ${CANDADO}: ${ajeno.split('\n').join(' | ')}; espero`);
    if (espera >= 60) throw new Error('el candado de Ollama sigue ocupado tras 60 min');
    await dormir(60000);
  }
  fs.writeFileSync(CANDADO, `agente: desarrollador-ia-4\npid: ${process.pid}\nhora: ${new Date().toISOString()}\nmotivo: medicion OCR #75 (glm-ocr, modo suave)\n`);
  candadoPropio = true;
  log(`      candado tomado: ${CANDADO}`);
}
function soltarCandado() {
  if (!candadoPropio) return;
  try { if (fs.readFileSync(CANDADO, 'utf8').includes(`pid: ${process.pid}`)) fs.unlinkSync(CANDADO); } catch { /* ya no está */ }
  candadoPropio = false;
  log('      candado soltado');
}

async function limpiar() {
  log('\n## Limpieza');
  soltarCandado();
  if (COMPARTIDO) {
    if (RED_FALSO && C.n8n) await docker(['network', 'disconnect', '-f', RED_FALSO, C.n8n]);
    await docker(['rm', '-f', '-v', C.falso]);
    if (RED_FALSO) await docker(['network', 'rm', RED_FALSO]);
    const r = S ? await S.limpiar() : { ok: true, quedan: [] };
    ok(r.ok, 'sin contenedores, redes (tambien la del Ollama falso), base ni roles de la prueba en el entorno compartido (el entorno sigue en marcha)',
      r.quedan.join(', '));
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }
  await docker(['rm', '-f', '-v', C.falso]);
  const down = await compose(['down', '--remove-orphans', '--timeout', '10'], { tiempo: 300000 });
  const quedanC = (await docker(['ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`])).out.split('\n').filter(Boolean);
  if (quedanC.length) await docker(['rm', '-f', '-v', ...quedanC]);
  const vols = (await docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`])).out.split('\n').filter(Boolean);
  for (const v of vols) await docker(['volume', 'rm', v]);
  const quedan = [
    ...(await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
  ].filter(Boolean);
  ok(down.status === 0 && quedan.length === 0, `sin contenedores, redes ni volumenes de ${PROYECTO} (${vols.length} volumenes borrados)`, quedan.join(', '));
  fs.rmSync(TMP, { recursive: true, force: true });
}

async function main() {
  const t = Date.now();
  let interrumpido = false;
  process.on('SIGINT', () => { interrumpido = true; log('Interrumpido: limpiando...'); });
  try {
    for (const [nombre, paso] of Object.entries(pasos)) {
      if (interrumpido) break;
      if (typeof paso !== 'function') continue;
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
