#!/usr/bin/env node
// Prueba del workflow 13 (orquestador de lotes, #65; last_stats leído con mail_reader, #366) en un proyecto efímero (mailhub-prueba-13-<hex>) levantado desde
// el docker-compose.yml real con perfiles av y tika y sin puertos publicados: Postgres con las migraciones aplicadas por
// scripts/migrate.ps1, n8n con 09, 10 y 13 del repo, ClamAV y Tika. Los adjuntos son textos y RTF fake generados dentro
// del contenedor de n8n. Al terminar elimina contenedores, redes y volúmenes del proyecto. No toca el stack.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido, n8n propio con turno y el ClamAV y el Tika compartidos; "tika parado" y "clamav-rest parado" paran o
// pausan los proxies de la prueba, nunca los servicios compartidos. Con --efimero levanta el proyecto efímero como antes.
// Uso (Windows, Docker Desktop): node tests/av/probar-13.js [--efimero] [--semilla <volumen de firmas>] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');
const { esperarPublicacion } = require('../lib/publicacion-n8n');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const WORKFLOW = path.join(RAIZ, 'workflows', '13-orquestador-lotes.json');
const PROYECTO = `mailhub-prueba-13-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-13-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1`, rest: `${PROYECTO}-clamav-rest-1`, tika: `${PROYECTO}-tika-1` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const ID = { w09: 'mhAntivirusAdj09', w10: 'mhExtraerConte10', w13: 'mhOrquestaLote13', presupuesto: 'mhOrquestaPres13', orden: 'mhOrquestaOrdn13',
  fase10: 'mhPruebaFase10x1' };
const DIR = '/home/node/.n8n-files/prueba-13';
const CUENTA = 'prueba.lotes@example.test';
const LEASE = 'orquestador_lotes';

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SEMILLA = argumento('--semilla');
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
  '--env-file', ENV, '-p', PROYECTO, '--profile', 'av', '--profile', 'tika', ...args], opciones);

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

// Adjuntos fake: textos distintos (sin deduplicación) en ~/.n8n-files/prueba-13, registrados en correos de 10. Los RTF
// (RTFS) son los únicos que 10 manda a Tika; los .txt los cierra como skipped/unsupported sin llamarlo.
let ARCHIVOS = [];
let RTFS = [];
let usados = 0;
let secuencia = 0;
async function pendientes(n, origen = null) {
  const ids = [];
  for (let k = 0; k < n; k += 10) {
    const lote = origen ? origen.slice(k, k + Math.min(10, n - k)) : ARCHIVOS.slice(usados, usados + Math.min(10, n - k));
    if (!origen) usados += lote.length;
    secuencia++;
    const email = Number(await valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, has_attachments, received_at)
      VALUES ('gmail', '${CUENTA}', 'prueba-13-${secuencia}', 'proveedor@example.test', 'Prueba 13 lote ${secuencia}',
              'Correo fake de la prueba del orquestador (example.test).', true, now()) RETURNING id;`));
    await valor(`SELECT mail.register_attachments(${lit({ email_id: email, attachments: lote.map((a, i) => ({ part_index: i, filename: a.n,
      declared_mime: a.n.endsWith('.rtf') ? 'application/rtf' : 'text/plain', size_bytes: a.bytes, sha256: a.sha256,
      storage_path: `prueba-13/${a.n}` })) })});`, 'mail_app');
    ids.push(email);
  }
  return ids;
}
const estados = async () => Object.fromEntries((await filas('SELECT status, count(*)::int AS n FROM mail.attachments GROUP BY status'))
  .sort((a, b) => a.status.localeCompare(b.status)).map((x) => [x.status, x.n]));
const lote = async () => (await filas(`SELECT last_started::text, last_finished::text, lease_until <= now() AS libre, last_stats FROM mail.batch_runs WHERE name = '${LEASE}'`))[0];
const ejecuciones = async (id) => Number(await valor(`SELECT count(*) FROM public.execution_entity WHERE "workflowId" = '${id}';`));
const alertasTika = async () => Number(await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'tika_no_disponible';"));
const intentosClean = async () => await valor("SELECT count(*) || ' ' || coalesce(sum(attempts), 0) FROM mail.attachments WHERE status = 'clean';");
const publicado = async (id) => await valor(`SELECT coalesce((SELECT (active AND "activeVersionId" IS NOT NULL)::text
  FROM public.workflow_entity WHERE id = '${id}'), 'ausente');`);
async function sano(contenedor, intentos = 90) {
  let s = '';
  for (let i = 0; i < intentos && s !== 'healthy'; i++) {
    s = (await docker(['inspect', '-f', '{{.State.Health.Status}}', contenedor])).out.trim();
    if (s !== 'healthy') await new Promise((res) => setTimeout(res, 2000));
  }
  return s;
}
async function script(nombre, espera) {
  const t = Date.now();
  const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', nombre),
    '-Container', C.n8n, '-EsperaSeg', String(espera)], { tiempo: 180000 });
  return { status: r.status, texto: `${r.out}${r.err}`.replace(/\s+/g, ' ').trim(), s: segundos(t) };
}

async function ejecutar13(id = ID.w13, puerto = 5690) {
  const t = Date.now();
  const r = await docker(['exec', '-e', `N8N_RUNNERS_BROKER_PORT=${puerto}`, C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 1200000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-800));
  const runData = datos?.data?.resultData?.runData ?? {};
  const salidas = (nodo) => (runData[nodo] ?? []).map((run) => run?.data?.main?.[0]?.[0]?.json);
  const decisiones = salidas('Decidir').filter((d) => d?.accion === 'ejecutar').map((d) => `${d.workflow}:${d.lote}`);
  return { ms: Date.now() - t, error, runData, salidas, decisiones, cierre: salidas('Cerrar lote')[0] };
}
async function importar(nombre, wf) {
  const archivo = path.join(TMP, `${nombre}.json`);
  fs.writeFileSync(archivo, JSON.stringify(wf));
  await docker(['cp', archivo, `${C.n8n}:/tmp/${nombre}.json`]);
  const r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/tmp/${nombre}.json`]);
  if (r.status !== 0) throw new Error(`import de ${nombre}: ${r.err}`);
}
// Copia de 13 con otro id (se ejecuta sin publicar) y la Config o los nodos cambiados.
function copia13(id, cambiar) {
  const wf = JSON.parse(fs.readFileSync(WORKFLOW, 'utf8'));
  wf.id = id;
  wf.name = `zz Prueba 13 ${id}`;
  cambiar((n) => wf.nodes.find((x) => x.name === n));
  return wf;
}

const W = JSON.parse(fs.readFileSync(WORKFLOW, 'utf8'));
const nodo = (n) => W.nodes.find((x) => x.name === n);
const E = {};

const pasos = {
  async estructura() {
    log(`# Prueba del workflow 13 (#65): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    log('\n## 13 en el repo');
    const cron = nodo('Cada 15 minutos')?.parameters?.rule?.interval?.[0];
    ok(W.id === ID.w13 && cron?.field === 'minutes' && cron?.minutesInterval === 15 && nodo('Ejecutar ahora')?.type === 'n8n-nodes-base.manualTrigger',
      `${ID.w13}: schedule cada 15 min y Ejecutar ahora`, JSON.stringify(cron));
    const cfg = new Function(nodo('Config').parameters.jsCode)()[0].json;
    const fc = (f) => cfg.fases.find((x) => x.fase === f) ?? {};
    const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    ok(cfg.lease === 'orquestador_lotes' && cfg.lease_min === 20 && cfg.presupuesto_min === 12
      && igual(cfg.fases.map((x) => x.fase), ['09', '10', '10b', '10c'])
      && igual(fc('09'), { fase: '09', workflow: 'mhAntivirusAdj09', desde: 'pending', hacia: 'scanning', lote: 50, max: 200 })
      && fc('10').lote === 50 && fc('10').max === 50 && !fc('10').modo
      && igual([fc('10b').modo, fc('10b').lote, fc('10b').max, fc('10c').modo, fc('10c').lote, fc('10c').max], ['ocr', 5, 15, 'vision', 5, 15]),
    'Config: lease de 20 min, presupuesto de 12 min, fase 09 con rondas de 50 hasta 200, fase 10 con 50 documentos y despues 10b (OCR) y 10c (vision) con rondas de 5 hasta 15 (plan, seccion 8.1; #554)');
    const contar = nodo('Contar trabajo').parameters.query;
    ok(/= ANY \(m\.excluir\)/.test(contar) && /f\.fase->'solo_motivo' IS NULL/.test(contar) && /to_regprocedure/.test(contar) && /AS gpu_ocupada/.test(contar)
      && igual(fc('10').excluir_motivo, ['pending_ocr', 'pending_vision', 'ocr_en_curso', 'vision_en_curso']),
    'Contar trabajo cuenta como cada claim: 10 sin las colas de OCR y vision (claim_extraction, 017), 10b y 10c con su motivo, gpu_ocupada y no_instalado; 09 como antes (#554)');
    ok(/'alertado' in j/.test(nodo('Tras la fase').parameters.jsCode) && /tika_no_disponible/.test(nodo('Decidir').parameters.jsCode),
      'Tras la fase reconoce la salida de 10 sin Tika (Avisar sin Tika) y Decidir para la fase como tika_no_disponible');
    const fase = nodo('Ejecutar fase');
    ok(fase.onError === 'continueRegularOutput' && fase.parameters.options?.waitForSubWorkflow === true && fase.parameters.mode === 'once',
      'Ejecutar fase espera al sub-workflow y sigue si falla (onError continueRegularOutput)');
    const pg = W.nodes.filter((n) => n.type === 'n8n-nodes-base.postgres');
    ok(pg.length === 3 && pg.every((n) => n.credentials?.postgres?.id === 'mailhubPgApp0001'), 'los 3 nodos Postgres usan mail_app (mailhubPgApp0001)');
    ok(!/av_wait_state/.test(JSON.stringify(W)), '13 no llama a av_wait_state (la alerta horaria de la caida es de 09)');
  },

  async preparar() {
    if (COMPARTIDO) return;
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, 'EXECUTIONS_DATA_SAVE_ON_SUCCESS=all', ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const config = await compose(['config', '--format', 'json']);
    const servicios = JSON.parse(config.out).services;
    const publicados = Object.entries(servicios).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(config.status === 0 && publicados.length === 0, 'proyecto sin puertos publicados', publicados.join(', '));
    if (SEMILLA) {
      const vol = `${PROYECTO}_clam_db`;
      await docker(['volume', 'create', '--label', `com.docker.compose.project=${PROYECTO}`, '--label', 'com.docker.compose.volume=clam_db', vol]);
      const r = await docker(['run', '--rm', '-v', `${SEMILLA}:/de:ro`, '-v', `${vol}:/a`, '--entrypoint', 'cp', servicios.clamd.image, '-a', '/de/.', '/a/']);
      ok(r.status === 0, `firmas copiadas de ${SEMILLA} (sin descarga)`, r.err);
    }
  },

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios (3 GiB: dos n8n execute a la vez); ClamAV y Tika de mailhub-pruebas (proxies parables)');
      const t = Date.now();
      S = await stackPrueba({ nombre: 'probar-13', servicios: ['clamav', 'tika'], parables: ['tika', 'clamav-rest'], n8nMemoria: '3g',
        n8nEnv: { EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all' }, semilla: SEMILLA, agente: 'probar-13', log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C);
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      return;
    }
    log('\n## Arranque (postgres, n8n, freshclam, clamd, clamav-rest, tika)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '1200'], { tiempo: 1300000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0 && /Aplicada 001-adjuntos/.test(r.out) && /Aplicada 004-antivirus-reenvios/.test(r.out), 'aplica 001 y 004 (y las siguientes)', r.status ? r.out + r.err : '');
    await valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app, 09 publicado, 10 y 13 importados y adjuntos fake (dentro del contenedor)');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', '/home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-13.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-13.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-13.json']);
    const errores = [];
    for (const archivo of ['09-antivirus-adjuntos.json', '10-extraer-contenido.json', '13-orquestador-lotes.json']) {
      r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
      if (r.status !== 0) errores.push(`${archivo}: ${r.err}`);
    }
    r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${ID.w09}`]);
    if (r.status !== 0) errores.push(`publish ${ID.w09}: ${r.err}`);
    if (!errores.length) await esperarPublicacion((q) => valor(q), [ID.w09]).catch((e) => errores.push(e.message));
    ok(errores.length === 0, '09, 10 y 13 importados del repo; 09 publicado como en bootstrap.ps1 (10 lo publica publicar-extraccion.ps1; 13 se ejecuta sin publicar)',
      errores.join('\n'));

    const generar = "const fs=require('fs'),c=require('crypto');const d=process.argv[1];fs.mkdirSync(d,{recursive:true});const o=[];"
      + "const add=(n,b)=>{fs.writeFileSync(d+'/'+n,b);o.push({n,bytes:b.length,sha256:c.createHash('sha256').update(b).digest('hex')});};"
      + "for(let i=1;i<=Number(process.argv[2]);i++)add('f'+String(i).padStart(3,'0')+'.txt',"
      + "Buffer.from('Adjunto fake '+i+' de la prueba del orquestador 13 (example.test)\\n'));"
      + "for(let i=1;i<=3;i++)add('r'+String(i).padStart(3,'0')+'.rtf',"
      + "Buffer.from('{\\\\rtf1\\\\ansi Factura fake RTF-13-'+i+' de Proveedor Ficticio (example.test). Total 1000'+i+' COP.\\\\par}\\n'));"
      + 'console.log(JSON.stringify(o));';
    r = await docker(['exec', '-u', 'node', C.n8n, 'node', '-e', generar, DIR, '360']);
    const todos = r.status === 0 ? JSON.parse(r.out) : [];
    ARCHIVOS = todos.filter((a) => a.n.endsWith('.txt'));
    RTFS = todos.filter((a) => a.n.endsWith('.rtf'));
    ok(ARCHIVOS.length === 360 && RTFS.length === 3 && new Set(todos.map((a) => a.sha256)).size === 363,
      `360 textos y 3 RTF fake distintos en ${DIR}`, r.err);
  },

  async publicarExtraccion() {
    log('\n## scripts/publicar-extraccion.ps1 (lo llama bootstrap.ps1): publica 10 solo si tika responde');
    const boot = fs.readFileSync(path.join(RAIZ, 'scripts', 'bootstrap.ps1'), 'utf8');
    const reglas = fs.readFileSync(path.join(RAIZ, 'scripts', 'publicar-workflows.ps1'), 'utf8');
    ok(boot.indexOf('publicar-workflows.ps1') > 0 && boot.indexOf('publicar-workflows.ps1') < boot.lastIndexOf('compose restart n8n')
      && reglas.lastIndexOf('publicar-extraccion.ps1') < reglas.lastIndexOf('publicar-orquestador.ps1')
      && !/'mhExtraerConte10'/.test(reglas.match(/\$autoPublishIds = .*/)[0]),
    'bootstrap.ps1 publica con publicar-workflows.ps1 antes de reiniciar n8n; este llama a publicar-extraccion.ps1 antes que a publicar-orquestador.ps1 y 10 no esta en $autoPublishIds');
    ok(await publicado(ID.w10) === 'false', '10 importado y sin publicar');
    const parar = await docker(['stop', '-t', '5', C.tika]);
    let r = await script('publicar-extraccion.ps1', 15);
    ok(parar.status === 0 && r.status === 0 && /queda SIN PUBLICAR: tika no responde \((ENOTFOUND|EAI_AGAIN)\)/.test(r.texto) && /--profile tika up -d/.test(r.texto)
      && await publicado(ID.w10) === 'false', `tika parado: avisa, no publica y termina sin error (sin esperar: ${r.s} s)`, r.texto);
    const arranca = await docker(['start', C.tika]);
    const s1 = await sano(C.tika);
    ok(arranca.status === 0 && s1 === 'healthy', 'tika arrancado de nuevo y healthy', arranca.err || s1);
    const pausa = await docker(['pause', C.tika]);
    r = await script('publicar-extraccion.ps1', 15);
    await docker(['unpause', C.tika]);
    ok(pausa.status === 0 && r.status === 0 && /queda SIN PUBLICAR: tika no responde \(TimeoutError\)/.test(r.texto) && Number(r.s) >= 15
      && await publicado(ID.w10) === 'false', `tika existe pero no contesta (pausado): reintenta durante -EsperaSeg 15, avisa y no publica (${r.s} s)`, r.texto);
    const s2 = await sano(C.tika);
    r = await script('publicar-extraccion.ps1', 15);
    ok(s2 === 'healthy' && r.status === 0 && /10 Extraer contenido de adjuntos \(mhExtraerConte10\) publicado: tika responde \(Apache Tika /.test(r.texto)
      && await publicado(ID.w10) === 'true', 'tika responde: publica 10', r.texto);
    r = await script('publicar-extraccion.ps1', 15);
    ok(r.status === 0 && await publicado(ID.w10) === 'true', 'repetirlo es idempotente', r.texto);
    const otraVez = await docker(['stop', '-t', '5', C.tika]);
    ok(otraVez.status === 0, 'tika parado para los lotes siguientes (Tika caido no debe parar 13)', otraVez.err);
  },

  async leaseOcupado() {
    log('\n## Lease ocupado: 13 termina sin hacer nada');
    await pendientes(230);
    ok(await valor(`SELECT mail.try_lease('${LEASE}', 20);`, 'mail_app') === 't', 'otra ejecucion toma el lease orquestador_lotes (20 min)');
    const antes = await lote();
    const r = await ejecutar13();
    const despues = await lote();
    ok(!r.error && r.salidas('Tomar lease')[0]?.tomado === false && !r.runData['Preparar lote'] && !r.runData['Ejecutar fase'],
      'try_lease devuelve false y 13 termina en ¿Lease tomado? sin contar ni llamar a 09', r.error || JSON.stringify(r.salidas('Tomar lease')));
    ok(JSON.stringify(await estados()) === '{"pending":230}' && await ejecuciones(ID.w09) === 0 && await ejecuciones(ID.w10) === 0
      && despues.last_started === antes.last_started && despues.last_finished === null,
    'los 230 adjuntos siguen pending, ni 09 ni 10 se ejecutan y batch_runs no cambia', JSON.stringify({ antes, despues }));
    await valor(`UPDATE mail.batch_runs SET lease_until = now() - interval '1 second' WHERE name = '${LEASE}';`);
  },

  async dosALaVez() {
    log('\n## Dos ejecuciones a la vez con 230 pendientes y Tika parado: una trabaja (09 en rondas de 50 hasta 200, despues 10) y la otra no hace nada');
    const [a, b] = await Promise.all([ejecutar13(ID.w13, 5690), ejecutar13(ID.w13, 5691)]);
    const [gana, pierde] = a.runData['Preparar lote'] ? [a, b] : [b, a];
    const inicio = (r, n) => r.runData[n]?.[0]?.startTime;
    ok(!a.error && !b.error && gana.runData['Preparar lote'] && !pierde.runData['Preparar lote'] && pierde.salidas('Tomar lease')[0]?.tomado === false,
      'exactamente una toma el lease; la otra termina sin hacer nada', a.error || b.error || '');
    const solapadas = inicio(pierde, 'Tomar lease') >= inicio(gana, 'Tomar lease') && inicio(pierde, 'Tomar lease') <= inicio(gana, 'Cerrar lote');
    ok(solapadas, 'la segunda intento tomar el lease mientras la primera trabajaba',
      `gana ${inicio(gana, 'Tomar lease')}-${inicio(gana, 'Cerrar lote')}, pierde ${inicio(pierde, 'Tomar lease')}`);
    ok(gana.decisiones.join(',') === [...Array(4).fill(`${ID.w09}:50`), `${ID.w10}:50`].join(',') && await ejecuciones(ID.w09) === 4
      && await ejecuciones(ID.w10) === 1, '09 se llama 4 veces con lote 50 y despues 10 una vez con lote 50', gana.decisiones.join(','));
    ok(JSON.stringify(await estados()) === '{"clean":200,"pending":30}', 'limite de 09: 200 clean y 30 siguen pending para el siguiente lote; 10 sin Tika no reserva nada',
      JSON.stringify(await estados()));
    const l = await lote();
    const [f, f10] = [l.last_stats?.fases?.['09'], l.last_stats?.fases?.['10']];
    ok(!gana.error && l.last_finished !== null && l.libre === true && f?.rondas === 4 && f.pedidos === 200 && f.motivo === 'limite_fase' && f.pendientes === 30
      && f.pendientes_al_empezar === 230 && JSON.stringify(f.veredictos) === '{"clean":200}' && Number.isInteger(l.last_stats.duracion_s),
    `batch_runs: last_finished, lease suelto y last_stats por fase (en ${(gana.ms / 1000).toFixed(1)} s)`, JSON.stringify(l));
    ok(f10?.rondas === 1 && f10.pedidos === 50 && f10.motivo === 'tika_no_disponible' && f10.pendientes === 200 && f10.pendientes_al_empezar === 200
      && !f10.error && !('tika' in f10) && await alertasTika() === 1,
    'Tika parado: la fase 10 para tras una ronda (tika_no_disponible), 13 cierra el lote y 10 crea una alerta tika_no_disponible',
    `${JSON.stringify(f10)} alertas ${await alertasTika()}`);
    E.ultimo = l;
  },

  async siguienteLote() {
    log('\n## Siguiente lote (Tika sigue parado): toma lo que quedo');
    const antes = await intentosClean();
    const r = await ejecutar13();
    const l = await lote();
    const [f, f10] = [l.last_stats?.fases?.['09'], l.last_stats?.fases?.['10']];
    ok(!r.error && r.decisiones.join(',') === `${ID.w09}:30,${ID.w10}:50` && JSON.stringify(await estados()) === '{"clean":230}',
      'una ronda de 30 de 09, despues 10, y los 230 quedan clean', r.error || r.decisiones.join(','));
    ok(f?.rondas === 1 && f.pedidos === 30 && f.motivo === 'sin_trabajo' && f.pendientes === 0 && JSON.stringify(f.veredictos) === '{"clean":30}'
      && l.last_started > E.ultimo.last_started && l.last_finished > E.ultimo.last_finished,
    'last_stats del lote nuevo: 1 ronda, 30 pedidos, sin_trabajo (veredictos solo de este lote)', JSON.stringify(l.last_stats));
    const despues = await valor(`SELECT count(*) || ' ' || coalesce(sum(attempts), 0) FROM mail.attachments
      WHERE status = 'clean' AND id IN (SELECT id FROM mail.attachments ORDER BY id LIMIT 200);`);
    ok(f10?.motivo === 'tika_no_disponible' && f10.pendientes === 230 && await alertasTika() === 1 && despues === antes,
      'Tika parado otra vez: 10 no gasta intentos de los 200 clean anteriores y no repite la alerta (una cada 24 h)',
      `${JSON.stringify(f10)} alertas ${await alertasTika()} intentos ${antes} -> ${despues}`);

    // #366: la consulta de last_stats del README, con mail_reader, sobre este lote real.
    const consulta = (/psql -U mail_reader -d n8n -c "(SELECT last_started, last_finished, last_stats FROM mail\.batch_runs WHERE name = 'orquestador_lotes';)"/
      .exec(fs.readFileSync(path.join(RAIZ, 'README.md'), 'utf8')) || [])[1];
    const lector = consulta ? await sql(`SELECT coalesce(json_agg(x), '[]') FROM (${consulta.replace(/;$/, '')}) x;`, 'mail_reader')
      : { ok: false, err: 'el README no da la consulta con mail_reader' };
    const vista = lector.ok ? JSON.parse(lector.out)[0] : null;
    ok(vista?.last_started && vista.last_finished && vista.last_stats?.fases?.['09']?.motivo === 'sin_trabajo',
      'mail_reader ejecuta la consulta de last_stats del README sobre este lote (migracion 012, #366)', lector.err || JSON.stringify(vista));
    const texto = JSON.stringify(vista?.last_stats ?? null);
    const sensibles = (await filas(`SELECT DISTINCT v FROM (SELECT subject AS v FROM mail.emails UNION SELECT from_addr FROM mail.emails
      UNION SELECT account FROM mail.emails UNION SELECT body_text FROM mail.emails UNION SELECT filename FROM mail.attachments) s
      WHERE coalesce(v, '') <> ''`)).map((s) => s.v);
    const fugas = sensibles.filter((v) => texto.includes(v));
    ok(vista && !texto.includes('@') && fugas.length === 0 && sensibles.length > 0,
      `last_stats solo tiene tiempos, contadores, motivos y veredictos: ninguna de las ${sensibles.length} direcciones, asuntos, textos o nombres de archivo`,
      fugas.join(', ') || texto);
  },

  async presupuesto() {
    log('\n## Presupuesto agotado (copia de 13 con 3 s de presupuesto y una fase 10 de prueba detras)');
    await importar('fase10', {
      id: ID.fase10, name: 'zz Prueba 13 fase 10', active: false, settings: { executionOrder: 'v1' },
      nodes: [
        { id: '13f00000-0000-4000-8000-000000000001', name: 'Llamado desde 13', type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1,
          position: [0, 0], parameters: { inputSource: 'passthrough' } },
        { id: '13f00000-0000-4000-8000-000000000002', name: 'Nada', type: 'n8n-nodes-base.code', typeVersion: 2, position: [240, 0],
          parameters: { jsCode: 'return [{ json: { fase10: true, lote: $input.first().json.lote } }];' } },
      ],
      connections: { 'Llamado desde 13': { main: [[{ node: 'Nada', type: 'main', index: 0 }]] } },
    });
    const pub = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${ID.fase10}`]);
    const lista = pub.status === 0 ? await esperarPublicacion((q) => valor(q), [ID.fase10]).then(() => '', (e) => e.message) : '';
    ok(pub.status === 0 && !lista, `fase 10 de prueba (${ID.fase10}) publicada: no reserva nada`, pub.err || lista);
    // Tras la primera ronda, 3,5 s de espera para pasar del presupuesto de 3 s sin depender de lo que tarde 09.
    await importar('13-presupuesto', copia13(ID.presupuesto, (n) => {
      n('Config').parameters.jsCode = n('Config').parameters.jsCode.replace('presupuesto_min: 12,', 'presupuesto_min: 0.05,')
        .replace(`workflow: '${ID.w10}'`, `workflow: '${ID.fase10}'`);
      n('Tras la fase').parameters.jsCode = `const fin = Date.now() + 3500;\nwhile (Date.now() < fin);\n${n('Tras la fase').parameters.jsCode}`;
    }));
    await pendientes(60);
    const r = await ejecutar13(ID.presupuesto);
    const l = await lote();
    const [f9, f10] = [l.last_stats?.fases?.['09'], l.last_stats?.fases?.['10']];
    ok(!r.error && r.decisiones.join(',') === `${ID.w09}:50` && JSON.stringify(await estados()) === '{"clean":280,"pending":10}',
      'la ronda empezada termina (50 clean) y no empieza otra: 10 siguen pending', r.error || `${r.decisiones.join(',')} ${JSON.stringify(await estados())}`);
    ok(f9?.rondas === 1 && f9.motivo === 'presupuesto' && f9.pendientes === 10 && f10?.rondas === 0 && f10.motivo === 'presupuesto'
      && await ejecuciones(ID.fase10) === 0 && l.libre === true,
    'last_stats: 09 y la fase 10 paran por presupuesto; la fase 10 no se llama', JSON.stringify(l.last_stats));
  },

  async ordenYSinAvance() {
    log('\n## Fases en orden y parada sin avance (copia de 13 con la fase 10 de prueba)');
    await importar('13-orden', copia13(ID.orden, (n) => {
      n('Config').parameters.jsCode = n('Config').parameters.jsCode.replace(`workflow: '${ID.w10}'`, `workflow: '${ID.fase10}'`);
    }));
    const r = await ejecutar13(ID.orden);
    const l = await lote();
    const [f9, f10] = [l.last_stats?.fases?.['09'], l.last_stats?.fases?.['10']];
    ok(!r.error && r.decisiones.join(',') === `${ID.w09}:10,${ID.fase10}:50`, 'primero 09 (10 pendientes) y despues la fase 10 (lote 50)', r.error || r.decisiones.join(','));
    ok(r.salidas('Ejecutar fase').some((x) => x?.fase10 === true && x.lote === 50), 'la fase 10 recibe {lote: 50}', JSON.stringify(r.salidas('Ejecutar fase')));
    ok(f9?.motivo === 'sin_trabajo' && f9.rondas === 1 && f10?.rondas === 1 && f10.motivo === 'sin_avance' && f10.pendientes === 290,
      'la fase 10 no reduce lo pendiente (y no es Tika caido): para tras una ronda (sin_avance) en vez de repetir', JSON.stringify(l.last_stats));
  },

  async tikaResponde() {
    log('\n## Tika responde: 09 -> 10 en orden y 10 con su tope de 50 documentos por lote (13 del repo)');
    const arranca = await docker(['start', C.tika]);
    const s = await sano(C.tika);
    ok(arranca.status === 0 && s === 'healthy', 'tika arrancado y healthy', arranca.err || s);
    // Lo clean de los escenarios anteriores se da por procesado para que los RTF entren en el primer lote de 10.
    await valor("UPDATE mail.attachments SET status = 'skipped', status_reason = 'unsupported' WHERE status = 'clean';");
    const ej09 = await ejecuciones(ID.w09);
    const ej10 = await ejecuciones(ID.w10);
    await pendientes(3, RTFS);
    await pendientes(57);
    const r = await ejecutar13();
    const l = await lote();
    const [f9, f10] = [l.last_stats?.fases?.['09'], l.last_stats?.fases?.['10']];
    ok(!r.error && r.decisiones.join(',') === `${ID.w09}:50,${ID.w09}:10,${ID.w10}:50`, '09 en dos rondas (50 y 10) y despues 10 con lote 50',
      r.error || r.decisiones.join(','));
    const orden = await filas(`SELECT "workflowId" AS w, "startedAt" AS inicio, "stoppedAt" AS fin, status FROM public.execution_entity
      WHERE "workflowId" IN ('${ID.w09}', '${ID.w10}') AND "startedAt" >= '${l.last_started}'::timestamptz ORDER BY "startedAt"`);
    ok(orden.map((x) => x.w).join(',') === `${ID.w09},${ID.w09},${ID.w10}` && orden.every((x) => x.status === 'success')
      && new Date(orden[2].inicio) >= new Date(orden[1].fin),
    '10 empieza cuando ha terminado la ultima ronda de 09 (execution_entity)', JSON.stringify(orden));
    const rtf = await filas(`SELECT a.filename, a.status, a.extraction_method, left(a.extracted_text, 60) AS texto FROM mail.attachments a
      WHERE a.filename LIKE 'r%.rtf' ORDER BY a.id`);
    ok(rtf.length === 3 && rtf.every((x) => x.status === 'extracted' && x.extraction_method === 'tika' && /Factura fake RTF-13-/.test(x.texto)),
      'los 3 RTF los extrae Tika (extracted, tika)', JSON.stringify(rtf));
    ok(JSON.stringify(await estados()) === '{"clean":10,"extracted":3,"skipped":337}',
      'tope de 10: 50 documentos (3 RTF extraidos y 47 textos skipped/unsupported); 10 siguen clean para el siguiente lote', JSON.stringify(await estados()));
    ok(f9?.rondas === 2 && f9.pedidos === 60 && f9.motivo === 'sin_trabajo' && f10?.rondas === 1 && f10.pedidos === 50 && f10.motivo === 'limite_fase'
      && f10.pendientes === 10 && f10.pendientes_al_empezar === 60 && !f10.error && await ejecuciones(ID.w09) === ej09 + 2 && await ejecuciones(ID.w10) === ej10 + 1,
    'last_stats: 09 sin_trabajo y 10 para por limite_fase (50) con 10 pendientes', JSON.stringify(l.last_stats));

    const r2 = await ejecutar13();
    const l2 = await lote();
    const g10 = l2.last_stats?.fases?.['10'];
    ok(!r2.error && r2.decisiones.join(',') === `${ID.w10}:10` && g10?.rondas === 1 && g10.motivo === 'sin_trabajo' && g10.pendientes === 0
      && l2.last_stats?.fases?.['09']?.motivo === 'sin_trabajo' && JSON.stringify(await estados()) === '{"extracted":3,"skipped":347}',
    'siguiente lote: 09 sin trabajo y 10 toma los 10 que quedaron (sin_trabajo al terminar)', r2.error || JSON.stringify(l2.last_stats));
  },

  async antivirusCaido() {
    log('\n## Antivirus caido (clamav-rest parado): 09 lo anota y 13 no insiste');
    await pendientes(5);
    const parar = await docker(['stop', '-t', '5', C.rest]);
    ok(parar.status === 0, 'clamav-rest parado', parar.err);
    let r = await ejecutar13();
    let l = await lote();
    let f = l.last_stats?.fases?.['09'];
    const alertas = async () => Number(await valor("SELECT count(*) FROM mail.notifications WHERE rule = 'antivirus_no_disponible';"));
    ok(!r.error && r.decisiones.join(',') === `${ID.w09}:5` && f?.rondas === 1 && f.motivo === 'antivirus_en_espera' && f.pendientes === 5,
      'una ronda: 09 marca el antivirus caido y 13 para (antivirus_en_espera)', r.error || JSON.stringify(l.last_stats));
    ok(await valor("SELECT count(*) || ' ' || max(attempts) FROM mail.attachments WHERE status = 'pending';") === '5 0' && await alertas() === 1,
      'los 5 siguen pending sin gastar intentos y hay una alerta antivirus_no_disponible');
    r = await ejecutar13();
    l = await lote();
    f = l.last_stats?.fases?.['09'];
    ok(!r.error && f?.rondas === 1 && f.motivo === 'antivirus_en_espera' && await alertas() === 1,
      'dentro de la espera: una ronda (09 sale sin consultar) y sin alerta nueva', r.error || JSON.stringify(l.last_stats));
  },

  async cierreAjeno() {
    log('\n## Cerrar lote no pisa el lease de otra ejecucion');
    const consulta = nodo('Cerrar lote').parameters.query;
    const antes = await lote();
    const ajeno = { lease: LEASE, inicio: '2000-01-01 00:00:00+00', stats: {} };
    const r = await sql(consulta.split('$1::jsonb').join(lit(ajeno)), 'mail_app');
    ok(r.ok && r.out === '' && JSON.stringify(await lote()) === JSON.stringify(antes), 'con un inicio que no es el last_started actual no actualiza nada', r.err || r.out);
  },

  async publicarOrquestador() {
    log('\n## scripts/publicar-orquestador.ps1 (lo llama bootstrap.ps1): publica 13 solo si clamav-rest responde');
    const boot = fs.readFileSync(path.join(RAIZ, 'scripts', 'bootstrap.ps1'), 'utf8');
    const reglas = fs.readFileSync(path.join(RAIZ, 'scripts', 'publicar-workflows.ps1'), 'utf8');
    ok(/publicar-orquestador\.ps1/.test(reglas) && boot.indexOf('publicar-workflows.ps1') < boot.lastIndexOf('compose restart n8n')
      && !/'mhOrquestaLote13'/.test(reglas.match(/\$autoPublishIds = .*/)[0]),
    'publicar-workflows.ps1 (lo llama bootstrap.ps1 antes de reiniciar n8n) llama a publicar-orquestador.ps1 y 13 no esta en $autoPublishIds');
    const publicado = async () => await valor(`SELECT coalesce((SELECT (active AND "activeVersionId" IS NOT NULL)::text
      FROM public.workflow_entity WHERE id = '${ID.w13}'), 'ausente');`);
    const script = async () => {
      const t = Date.now();
      const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'publicar-orquestador.ps1'),
        '-Container', C.n8n, '-EsperaSeg', '20'], { tiempo: 180000 });
      return { status: r.status, texto: `${r.out}${r.err}`.replace(/\s+/g, ' ').trim(), s: segundos(t) };
    };
    ok(await publicado() === 'false', '13 importado y sin publicar');
    let r = await script();
    ok(r.status === 0 && /queda SIN PUBLICAR: clamav-rest no responde \((ENOTFOUND|EAI_AGAIN)\)/.test(r.texto) && /--profile av up -d/.test(r.texto)
      && await publicado() === 'false', `clamav-rest parado: avisa, no publica y termina sin error (sin esperar: ${r.s} s)`, r.texto);
    const sano = async () => {
      let s = '';
      for (let i = 0; i < 60 && s !== 'healthy'; i++) {
        s = (await docker(['inspect', '-f', '{{.State.Health.Status}}', C.rest])).out.trim();
        if (s !== 'healthy') await new Promise((res) => setTimeout(res, 2000));
      }
      return s;
    };
    const arranca = await docker(['start', C.rest]);
    const s1 = await sano();
    ok(arranca.status === 0 && s1 === 'healthy', 'clamav-rest arrancado de nuevo y healthy', arranca.err || s1);
    const pausa = await docker(['pause', C.rest]);
    r = await script();
    await docker(['unpause', C.rest]);
    ok(pausa.status === 0 && r.status === 0 && /queda SIN PUBLICAR: clamav-rest no responde \(TimeoutError\)/.test(r.texto) && Number(r.s) >= 20
      && await publicado() === 'false', `clamav-rest existe pero no contesta (pausado): reintenta durante -EsperaSeg 20, avisa y no publica (${r.s} s)`, r.texto);
    const s2 = await sano();
    r = await script();
    ok(s2 === 'healthy' && r.status === 0 && /13 Orquestador de lotes \(mhOrquestaLote13\) publicado: clamav-rest responde \(ClamAV /.test(r.texto) && await publicado() === 'true',
      'clamav-rest responde: publica 13', r.texto);
    r = await script();
    ok(r.status === 0 && await publicado() === 'true', 'repetirlo es idempotente', r.texto);
  },
};

async function limpiar() {
  log('\n## Limpieza');
  if (COMPARTIDO) {
    const r = S ? await S.limpiar() : { ok: true, quedan: [] };
    ok(r.ok, 'sin contenedores, red, base ni roles de la prueba en el entorno compartido (el entorno sigue en marcha)', r.quedan.join(', '));
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }
  const down = await compose(['down', '--remove-orphans', '--timeout', '10'], { tiempo: 300000 });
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
