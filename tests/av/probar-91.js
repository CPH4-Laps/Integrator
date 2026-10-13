#!/usr/bin/env node
// Prueba del workflow 91 Prueba de adjuntos (#53, tarea #54) en un proyecto efímero (mailhub-prueba-91-<hex>) levantado
// desde el docker-compose.yml real, solo con postgres y n8n y sin puertos publicados. En lugar de ClamAV (varios GB de
// RAM) usa tests/av/clamav-falso.js, un doble con el contrato HTTP de clamav-rest, en la red av_net del proyecto con
// el alias clamav-rest; el ClamAV real lo cubre tests/av/probar-09.js.
// Comprueba: que la lista de casos de 91 coincide con el manifiesto y no lleva binarios ni la firma EICAR; que sin
// fixtures 91 falla con un mensaje claro; que fixtures-91.ps1 los escribe en el volumen con el sha256 esperado; que 91
// deja cada adjunto en su estado (Resumen Pasa en todos) y lo confirma en la base; que repetirlo no duplica nada; que el
// SQL de limpieza del README deja la base como estaba; que con el antivirus caído Resumen marca Falla y que, al volver,
// 91 termina lo pendiente; y que 90 no cambia. Al terminar elimina contenedores, redes y volúmenes del proyecto.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido, n8n propio con turno y el doble en su red privada; con --efimero levanta el proyecto efímero como antes.
// Uso (Windows, Docker Desktop): node tests/av/probar-91.js [--efimero] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');
// Esta prueba reenvía: activa los reenvíos (D35, #659) como haría el usuario con scripts/reenvios.ps1 -Activar.
const REENVIOS = require('../lib/reenvios');
const { esperarPublicacion } = require('../lib/publicacion-n8n');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const PROYECTO = `mailhub-prueba-91-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-91-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1`, av: `${PROYECTO}-clamav-falso` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const ID = { w02: 'mhNormalizarGua2', w03: 'mhReglasCorreo03', w08: 'mhAdjGuardar0008', w09: 'mhAntivirusAdj09',
  w90: 'mhPruebaSinCta90', w91: 'mhPruebaAdjunt91' };
const CUENTA = 'fake.adjuntos@example.test';
const MANIFIESTO = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'manifiesto.json'), 'utf8'));
const W91_TEXTO = fs.readFileSync(path.join(RAIZ, 'workflows', '91-prueba-adjuntos.json'), 'utf8');
const W91 = JSON.parse(W91_TEXTO);
const CASOS = JSON.parse(/^const CASOS = (.*);$/m.exec(W91.nodes.find((n) => n.name === 'Casos').parameters.jsCode)[1]);
const README = fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'README.md'), 'utf8');
const { SHA256_EICAR } = require(path.join(RAIZ, 'scripts', 'fake-mail', 'eicar.js'));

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
  '--env-file', ENV, '-p', PROYECTO, ...args], opciones);

async function valor(texto, rol) {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', DB],
    { entrada: (rol ? `SET ROLE ${rol};\n` : '') + texto });
  if (r.status !== 0) throw new Error(`SQL (${rol || 'prueba'}): ${r.err}\n${texto}`);
  return r.out.trim();
}
const filas = async (texto, rol) => JSON.parse(await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, rol));

async function nExecute(id) {
  const t = Date.now();
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${id}`, '--rawOutput'], { tiempo: 900000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : `salida ${r.status}: ${(r.err || r.out).trim().slice(-800)}`);
  const runData = datos?.data?.resultData?.runData ?? {};
  const salida = (nodo) => (runData[nodo]?.[0]?.data?.main?.[0] ?? []).map((x) => x.json);
  return { ms: Date.now() - t, error, salida };
}
async function ejecuciones(id) {
  const r = await filas(`SELECT status, count(*)::int AS n FROM public.execution_entity WHERE "workflowId" = '${id}' GROUP BY status ORDER BY status`);
  return Object.fromEntries(r.map((x) => [x.status, x.n]));
}
const recuento = () => valor(`SELECT json_build_object('correos', (SELECT count(*) FROM mail.emails), 'adjuntos', (SELECT count(*) FROM mail.attachments),
  'partes', (SELECT count(*) FROM mail.attachment_parts), 'acciones', (SELECT count(*) FROM mail.actions),
  'notificaciones', (SELECT count(*) FROM mail.notifications), 'cuentas', (SELECT count(*) FROM mail.accounts))::text;`);
const peticionesAv = async () => (await docker(['logs', C.av])).out.split('\n').filter((l) => l.includes('"/api/v1/scan"')).map((l) => JSON.parse(l));

function mostrarResumen(resumen) {
  for (const r of resumen) log(`        ${r.resultado.padEnd(5)} ${r.caso.padEnd(12)} ${r.obtenido}${r.detalle ? ` | ${r.detalle}` : ''}`);
}

const E = {};
const pasos = {
  async preparar() {
    log(`# Prueba del workflow 91 Prueba de adjuntos (#53, #54): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
    if (COMPARTIDO) return;
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, 'EXECUTIONS_DATA_SAVE_ON_SUCCESS=all', ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const config = await compose(['config', '--format', 'json']);
    const publicados = Object.entries(JSON.parse(config.out).services).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(config.status === 0 && publicados.length === 0, 'proyecto sin puertos publicados', publicados.join(', '));
  },

  async estructura() {
    log('\n## workflows/91-prueba-adjuntos.json');
    ok(W91.id === ID.w91 && /^[A-Za-z0-9]{16}$/.test(W91.id) && W91.name === '91 Prueba de adjuntos', `id ${W91.id} y nombre «${W91.name}»`);
    const llamadas = W91.nodes.filter((n) => n.type === 'n8n-nodes-base.executeWorkflow').map((n) => n.parameters.workflowId.value);
    const creds = [...new Set(W91.nodes.flatMap((n) => Object.values(n.credentials || {}).map((c) => c.id)))];
    ok(JSON.stringify(llamadas) === JSON.stringify([ID.w02, ID.w09]) && JSON.stringify(creds) === '["mailhubPgApp0001"]',
      'llama a 02 y a 09 y solo usa la credencial fija mailhubPgApp0001', `${llamadas} ${creds}`);
    const guardia = await ejecutar('node', [path.join(RAIZ, 'scripts', 'guardia-eicar.js')]);
    ok(guardia.status === 0 && !/EICAR-STANDARD/i.test(W91_TEXTO), 'sin la firma EICAR (guardia-eicar.js en verde y sin el texto de la firma en el JSON)',
      guardia.status ? guardia.out + guardia.err : '');
    const base64Largo = W91_TEXTO.match(/[A-Za-z0-9+/]{200,}={0,2}/g) || [];
    ok(base64Largo.length === 0 && W91_TEXTO.length < 40000, `sin binarios embebidos (${W91_TEXTO.length} caracteres, ningun bloque base64 largo)`, base64Largo.length);

    const pedidos = { limpio: 'PDF-LIMPIO', EICAR: 'EICAR', 'EICAR en ZIP': 'EICAR-ZIP', 'ZIP cifrado': 'ZIP-CIFRADO', 'PDF cifrado': 'PDF-CIFRADO',
      pixel: 'PIXEL', grande: 'GRANDE', MZ: 'MZ' };
    const faltan = Object.entries(pedidos).filter(([, id]) => !CASOS.some((c) => c.id === id)).map(([k]) => k);
    ok(faltan.length === 0 && CASOS.length === 8, `casos de la HU: ${Object.keys(pedidos).join(', ')}`, faltan.join(', '));
    const difs = [];
    for (const caso of CASOS) {
      if (!caso.message_id.startsWith('mh91-')) difs.push(`${caso.id}: message_id sin prefijo mh91-`);
      if (!caso.de.direccion.endsWith('.example.test') && !caso.de.direccion.endsWith('@example.test')) difs.push(`${caso.id}: remitente fuera de example.test`);
      for (const a of caso.adjuntos) {
        const e = a.esperado;
        if (caso.manifiesto.startsWith('EICAR')) {
          if (caso.manifiesto === 'EICAR-01' && a.sha256 !== SHA256_EICAR) difs.push(`${caso.id}: sha256 distinto del de eicar.js`);
          if (a.final.estado !== 'infected' || !e.neutralizado || !e.alerta) difs.push(`${caso.id}: el README espera infected, alerta y binario a 0 bytes`);
          continue;
        }
        const esc = MANIFIESTO.escenarios.find((x) => x.id === caso.manifiesto);
        const m = esc?.esperado.adjuntos.find((x) => x.nombre === a.nombre);
        if (!m) { difs.push(`${caso.id}: ${a.nombre} no esta en ${caso.manifiesto}`); continue; }
        for (const [campo, valorM] of [['sha256', m.sha256], ['bytes', m.bytes], ['mime', m.mime_declarado], ['inline', m.inline]]) {
          if (a[campo] !== valorM) difs.push(`${caso.id}: ${campo} ${a[campo]}, manifiesto ${valorM}`);
        }
        if (caso.has_attachments !== esc.esperado.has_attachments) difs.push(`${caso.id}: has_attachments distinto del manifiesto`);
        if (a.final.estado !== m.estado || a.final.motivo !== m.motivo) difs.push(`${caso.id}: final ${a.final.estado}/${a.final.motivo}, manifiesto ${m.estado}/${m.motivo}`);
        // Tras 08 y 09 el estado ya es el final, salvo los que extrae 10 (antes quedan clean).
        const coherente = m.estado === 'extracted' ? e.estados.includes('clean') && e.estados.includes('extracted')
          : JSON.stringify(e.estados) === JSON.stringify([m.estado]) && JSON.stringify(e.motivos) === JSON.stringify([m.motivo]);
        if (!coherente) difs.push(`${caso.id}: esperado tras 09 ${JSON.stringify(e)} no encaja con el final del manifiesto ${m.estado}/${m.motivo}`);
      }
    }
    ok(difs.length === 0, 'cada caso coincide con su escenario del manifiesto (sha256, bytes, MIME, inline, has_attachments y estado final) y su estado tras 09 encaja',
      difs.join('\n'));
  },

  async levantar() {
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios, sin ClamAV (lo sustituye el doble)');
      const t = Date.now();
      // 3 GiB: "n8n execute" con el adjunto de 30 MiB comparte el contenedor con el servidor n8n.
      S = await stackPrueba({ nombre: 'probar-91', servicios: [], n8nEnv: { EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all' }, n8nMemoria: '3g',
        log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C, { av: `${S.prefijo}-clamav-falso` });
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      return;
    }
    log('\n## Arranque (postgres y n8n, sin el perfil av)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '300', 'postgres', 'n8n'], { tiempo: 400000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    ok(r.status === 0, 'migraciones del repo aplicadas', r.status ? r.out + r.err : r.out.split('\n').filter((l) => l.startsWith('Aplicada')).join(', '));
    await valor(REENVIOS.ACTIVAR);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app y workflows del repo');
    await docker(['exec', '-u', 'root', C.n8n, 'chown', 'node:node', '/home/node/.n8n-files']);
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-91.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-91.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-91.json']);
    const errores = [];
    // 03 con reenvio-ejemplo reenviando, como antes de #659: el caso EICAR comprueba que su forward se bloquea.
    const reglas = path.join(TMP, '03-reglas.json');
    fs.writeFileSync(reglas, JSON.stringify(REENVIOS.reglasConReenvio(JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '03-reglas.json'), 'utf8')))));
    await docker(['cp', reglas, `${C.n8n}:/tmp/03-reglas-91.json`]);
    for (const archivo of ['02-normalizar-y-guardar.json', '03-reglas.json', '08-guardar-adjuntos.json', '09-antivirus-adjuntos.json',
      '90-prueba-sin-cuentas.json', '91-prueba-adjuntos.json']) {
      const origen = archivo === '03-reglas.json' ? '/tmp/03-reglas-91.json' : `/import/workflows/${archivo}`;
      r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=${origen}`]);
      if (r.status !== 0) errores.push(`${archivo}: ${r.err}`);
    }
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/03-reglas-91.json']);
    for (const id of [ID.w02, ID.w03, ID.w08, ID.w09]) {
      r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${id}`]);
      if (r.status !== 0) errores.push(`${id}: ${r.err}`);
    }
    if (!errores.length) await esperarPublicacion((q) => valor(q), [ID.w02, ID.w03, ID.w08, ID.w09]).catch((e) => errores.push(e.message));
    ok(errores.length === 0, '02, 03, 08, 09, 90 y 91 importados del repo; 02, 03, 08 y 09 publicados (91 es manual y no se publica)', errores.join('\n'));
  },

  async antivirusFalso() {
    log(`\n## Doble de clamav-rest en la red ${COMPARTIDO ? 'privada de la prueba' : 'av_net del proyecto'} (alias clamav-rest)`);
    const red = COMPARTIDO ? S.red : `${PROYECTO}_av_net`;
    const imagen = (await docker(['inspect', '-f', '{{.Config.Image}}', C.n8n])).out.trim();
    let r = await docker(['create', '--name', C.av, ...(COMPARTIDO ? S.etiquetas : []), '--network', red, '--network-alias', 'clamav-rest',
      '--memory', '128m', '--entrypoint', 'node', imagen, '/tmp/clamav-falso.js', '8080']);
    if (r.status !== 0) throw new Error(`docker create: ${r.err}`);
    if (COMPARTIDO) S.registrar(C.av);
    r = await docker(['cp', path.join(__dirname, 'clamav-falso.js'), `${C.av}:/tmp/clamav-falso.js`]);
    if (r.status !== 0) throw new Error(`docker cp: ${r.err}`);
    await docker(['start', C.av]);
    let version = '';
    for (let i = 0; i < 20 && !version.includes('ClamAV'); i++) {
      await new Promise((res) => setTimeout(res, 1000));
      version = (await docker(['exec', C.n8n, 'node', '-e',
        "fetch('http://clamav-rest:8080/api/v1/version').then((r) => r.text()).then(console.log).catch((e) => console.log(e.message))"])).out.trim();
    }
    ok(version.includes('"success":true') && version.includes('ClamAV'), 'n8n llega a clamav-rest:8080 y responde a /api/v1/version', version);
  },

  async fixtures() {
    log('\n## Sin fixtures en el volumen: 91 se para con un mensaje claro');
    E.antes = await recuento();
    E.tmpAntes = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('mailhub-fixtures91-')).length;
    let r = await nExecute(ID.w91);
    ok(/Faltan adjuntos de prueba en el volumen: .*fixtures-91\.ps1/s.test(r.error ?? ''), 'error «Faltan adjuntos de prueba ... fixtures-91.ps1»',
      (r.error ?? 'sin error').slice(0, 400));
    const tras = JSON.parse(await recuento());
    ok(tras.correos === JSON.parse(E.antes).correos, 'no guarda ningun correo', JSON.stringify(tras));

    log('\n## scripts/fake-mail/fixtures-91.ps1 -Container (genera los adjuntos dentro del contenedor)');
    const t = Date.now();
    r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'fake-mail', 'fixtures-91.ps1'),
      '-Container', C.n8n], { tiempo: 300000 });
    const escritos = new Map([...`${r.out}`.matchAll(/^([0-9a-f]{64})\s+(\d+) bytes\s+\/home\/node\/\.n8n-files\/fixtures\/(\S+)$/gm)]
      .map(([, sha, bytes, archivo]) => [archivo, { sha, bytes: Number(bytes) }]));
    const difs = CASOS.flatMap((c) => c.adjuntos).filter((a) => escritos.get(a.archivo)?.sha !== a.sha256 || escritos.get(a.archivo)?.bytes !== a.bytes)
      .map((a) => `${a.archivo}: ${JSON.stringify(escritos.get(a.archivo) ?? null)}, esperado ${a.sha256} ${a.bytes}`);
    ok(r.status === 0 && escritos.size === 8 && difs.length === 0, `8 archivos en /home/node/.n8n-files/fixtures con el sha256 y el tamano de los casos (${segundos(t)} s)`,
      r.status ? r.out + r.err : difs.join('\n'));
    log(`      ${[...escritos].map(([a, v]) => `${a} ${v.bytes} B`).join(', ')}`);
    const duenos = (await docker(['exec', C.n8n, 'sh', '-c', 'find /home/node/.n8n-files/fixtures -type f ! -user node | wc -l'])).out.trim();
    const tmpDespues = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('mailhub-fixtures91-')).length;
    const tmpRemoto = (await docker(['exec', C.n8n, 'sh', '-c', 'ls -d /tmp/mailhub-fixtures91-* 2>/dev/null | wc -l'])).out.trim();
    ok(duenos === '0' && tmpDespues === E.tmpAntes && tmpRemoto === '0',
      'archivos del usuario node; sin temporales en Windows ni en el contenedor (en Windows solo se copiaron los scripts)', `${duenos} ${tmpDespues} ${tmpRemoto}`);
  },

  async primera() {
    log('\n## 91: primera ejecucion');
    const r = await nExecute(ID.w91);
    const resumen = r.salida('Resumen');
    E.resumen1 = resumen;
    mostrarResumen(resumen);
    const total = resumen.find((x) => x.caso === 'TOTAL');
    ok(!r.error && resumen.length === 9 && total?.resultado === 'Pasa' && resumen.every((x) => x.resultado === 'Pasa'),
      `91 termina sin error en ${(r.ms / 1000).toFixed(1)} s y Resumen da Pasa en los 8 casos y en el TOTAL`, r.error || total?.obtenido);

    log('\n## Comprobacion independiente en la base');
    const correos = await filas(`SELECT e.id, e.message_id, e.has_attachments FROM mail.emails e WHERE e.account = '${CUENTA}' ORDER BY e.message_id`);
    const cuenta = await filas(`SELECT enabled, kind FROM mail.accounts WHERE address = '${CUENTA}'`);
    ok(correos.length === 8 && cuenta.length === 1 && cuenta[0].enabled === false && cuenta[0].kind === 'personal',
      `8 correos en ${CUENTA}, cuenta personal desactivada`, JSON.stringify({ correos: correos.length, cuenta }));
    const adj = await filas(`SELECT e.message_id, a.filename, a.sha256, a.status, a.status_reason, a.storage_path, a.av_signature
      FROM mail.attachments a JOIN mail.emails e ON e.id = a.email_id WHERE e.account = '${CUENTA}' ORDER BY e.message_id, a.part_index`);
    const difs = [];
    for (const caso of CASOS) {
      const a = caso.adjuntos[0];
      const fila = adj.find((x) => x.message_id === caso.message_id);
      if (!fila) { difs.push(`${caso.id}: sin fila`); continue; }
      const estadoTras09 = caso.id === 'PDF-LIMPIO' ? 'clean' : a.esperado.estados[0];
      if (fila.status !== estadoTras09 || (a.esperado.motivos && fila.status_reason !== a.esperado.motivos[0]) || fila.sha256 !== a.sha256) {
        difs.push(`${caso.id}: ${JSON.stringify(fila)}`);
      }
      // 08 solo guarda lo que queda pending (también el pixel, #291); 09 vacía los infectados y las inline filtradas y
      // conserva limpios y no escaneables.
      const conBinario = ['PDF-LIMPIO', 'ZIP-CIFRADO', 'PDF-CIFRADO'].includes(caso.id);
      if ((fila.storage_path !== null) !== conBinario) difs.push(`${caso.id}: storage_path ${fila.storage_path}`);
    }
    ok(difs.length === 0, 'estado, motivo y sha256 de cada adjunto; binario guardado solo en el PDF limpio y los cifrados (los EICAR y el pixel ya sin storage_path)', difs.join('\n'));
    log(`      ${adj.map((x) => `${x.filename}: ${x.status}${x.status_reason ? `/${x.status_reason}` : ''}${x.av_signature ? ` (${x.av_signature})` : ''}`).join(', ')}`);

    const eicar = CASOS.filter((c) => c.id.startsWith('EICAR')).map((c) => c.adjuntos[0].sha256);
    const tamanos = (await docker(['exec', C.n8n, 'sh', '-c', `cd /home/node/.n8n-files && stat -c '%s %n' ${eicar.join(' ')}`])).out.trim();
    ok(tamanos.split('\n').length === 2 && tamanos.split('\n').every((l) => l.startsWith('0 ')), 'los binarios EICAR guardados por 08 quedan a 0 bytes (D15)', tamanos);

    const alertas = await filas(`SELECT e.message_id, count(n.id)::int AS n, string_agg(n.message, ' | ') AS texto FROM mail.emails e
      LEFT JOIN mail.notifications n ON n.email_id = e.id AND n.rule = 'antivirus' WHERE e.account = '${CUENTA}' GROUP BY e.message_id ORDER BY e.message_id`);
    const malAlertas = CASOS.filter((c) => (alertas.find((x) => x.message_id === c.message_id)?.n > 0) !== c.adjuntos[0].esperado.alerta);
    ok(malAlertas.length === 0, 'alerta del antivirus en EICAR, EICAR en ZIP, cifrados, grande y MZ; ninguna en el PDF limpio ni en el pixel',
      malAlertas.map((c) => c.id).join(', ') || alertas.filter((x) => x.n).map((x) => x.texto).join(' | '));

    const reenvio = await filas(`SELECT x.status, x.attempts, x.last_error FROM mail.actions x JOIN mail.emails e ON e.id = x.email_id
      WHERE e.message_id = 'mh91-eicar' AND x.action = 'forward'`);
    ok(reenvio.length === 1 && reenvio[0].status === 'error' && reenvio[0].last_error === 'bloqueado por antivirus',
      'el reenvio que 03 encola para el correo con EICAR (regla reenvio-ejemplo) queda en error: bloqueado por antivirus', JSON.stringify(reenvio));

    const peticiones = await peticionesAv();
    ok(peticiones.length === 6, `09 envia al antivirus solo los 6 que 08 deja pending (PDF limpio, 2 EICAR, 2 cifrados y el pixel, #291): ${peticiones.map((p) => p.veredicto).join(', ')}`,
      peticiones.length);
    const ej08 = await ejecuciones(ID.w08);
    E.ej08 = ej08;
    ok(ej08.success === 8 && !ej08.error, `08 se llama una vez por correo (${JSON.stringify(ej08)})`);
  },

  async repetir() {
    log('\n## 91 otra vez: sin duplicados');
    const antes = await recuento();
    const avAntes = (await peticionesAv()).length;
    const r = await nExecute(ID.w91);
    const resumen = r.salida('Resumen');
    const despues = await recuento();
    const ej08 = await ejecuciones(ID.w08);
    ok(!r.error && resumen.every((x) => x.resultado === 'Pasa'), 'Resumen sigue dando Pasa en todos', r.error || JSON.stringify(resumen.filter((x) => x.resultado !== 'Pasa')));
    ok(antes === despues && JSON.stringify(ej08) === JSON.stringify(E.ej08) && (await peticionesAv()).length === avAntes,
      `mismos correos, adjuntos, partes, acciones, notificaciones y cuentas (${despues}); ni 08 ni el antivirus vuelven a trabajar`, antes);
  },

  async limpieza() {
    log('\n## SQL de limpieza documentado en tests/fixtures/README.md (seccion «Workflow 91»)');
    const seccion = README.split('### Workflow 91')[1] ?? '';
    const bloque = /```sql\r?\n([\s\S]*?)```/.exec(seccion)?.[1] ?? '';
    ok(/DELETE FROM mail\.emails/.test(bloque) && !/LIKE '%@example\.test'/.test(bloque) && bloque.includes(CUENTA),
      'el README documenta el SQL y solo toca la cuenta de 91', bloque.trim().replace(/\n/g, ' '));
    await valor(bloque);
    const despues = await recuento();
    ok(despues === E.antes, `la base queda como antes de la primera ejecucion de 91: ${despues}`, E.antes);
  },

  async sinAntivirus() {
    log('\n## Antivirus caido: Resumen marca Falla en lo que espera a 09');
    await docker(['stop', '-t', '2', C.av]);
    const r = await nExecute(ID.w91);
    const resumen = r.salida('Resumen');
    mostrarResumen(resumen);
    const fallan = resumen.filter((x) => x.resultado === 'Falla').map((x) => x.caso).sort();
    const total = resumen.find((x) => x.caso === 'TOTAL');
    ok(!r.error && JSON.stringify(fallan) === JSON.stringify(['EICAR', 'EICAR-ZIP', 'PDF-CIFRADO', 'PDF-LIMPIO', 'PIXEL', 'TOTAL', 'ZIP-CIFRADO'])
      && /siguen pending/.test(total?.detalle ?? ''),
    '91 no falla: Falla en los 6 que dependen de 09 (tambien el pixel, #291) y en el TOTAL, con el aviso de pending; Pasa en grande y MZ (los decide 08)', r.error || JSON.stringify(fallan));
  },

  async vuelveAntivirus() {
    log('\n## El antivirus vuelve: 91 termina lo pendiente');
    await docker(['start', C.av]);
    // 09 espera 5 min antes de volver a comprobar un antivirus caido (mail.av_service): la prueba no espera.
    await valor('UPDATE mail.av_service SET retry_after = NULL;');
    await new Promise((res) => setTimeout(res, 2000));
    const r = await nExecute(ID.w91);
    const resumen = r.salida('Resumen');
    const correos = await valor(`SELECT count(*) FROM mail.emails WHERE account = '${CUENTA}';`);
    ok(!r.error && resumen.every((x) => x.resultado === 'Pasa') && correos === '8', `Pasa en todos y siguen siendo 8 correos (${correos})`,
      r.error || JSON.stringify(resumen.filter((x) => x.resultado !== 'Pasa')));
  },

  async regresion90() {
    log('\n## 90: prueba sin cuentas');
    const r = await nExecute(ID.w90);
    const demo = Number(await valor(`SELECT count(*) FROM mail.emails WHERE account NOT LIKE 'fake.%@example.test';`));
    ok(!r.error && demo > 0, `90 sin errores: ${demo} correos de ejemplo guardados`, r.error);
    const err02 = await ejecuciones(ID.w02);
    const err91 = await ejecuciones(ID.w91);
    ok(!err02.error && err91.error === 1, `02 sin ejecuciones fallidas (${JSON.stringify(err02)}); 91 solo fallo la vez sin fixtures (${JSON.stringify(err91)})`);
  },
};

async function limpiar() {
  log('\n## Limpieza');
  if (COMPARTIDO) {
    const r = S ? await S.limpiar() : { ok: true, quedan: [] };
    ok(r.ok, 'sin contenedores (tambien el doble), red ni base de la prueba en el entorno compartido (el entorno sigue en marcha)', r.quedan.join(', '));
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }
  const contenedores = (await docker(['ps', '-aq', '--filter', `name=${PROYECTO}`])).out.split('\n').filter(Boolean);
  const montados = new Set();
  for (const c of contenedores) {
    const r = await docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', c]);
    for (const v of r.out.trim().split(/\s+/).filter(Boolean)) montados.add(v);
  }
  if (contenedores.length) await docker(['rm', '-f', '-v', ...contenedores]);
  const down = await compose(['down', '--remove-orphans', '--timeout', '10'], { tiempo: 300000 });
  const vols = (await docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`])).out.split('\n')
    .filter((v) => v.startsWith(`${PROYECTO}_`));
  for (const v of vols) await docker(['volume', 'rm', v]);
  const existentes = new Set((await docker(['volume', 'ls', '-q'])).out.split('\n').filter(Boolean));
  const anonimos = [...montados].filter((v) => !v.startsWith(`${PROYECTO}_`) && existentes.has(v));
  const quedan = [
    ...(await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...anonimos,
  ].filter(Boolean);
  ok(down.status === 0 && quedan.length === 0,
    `sin contenedores, redes ni volumenes de ${PROYECTO} (${vols.length} volumenes con nombre borrados; ${montados.size - vols.length} anonimos montados, ninguno queda)`,
    quedan.join(', '));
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
        if (['preparar', 'levantar', 'migrar', 'prepararN8n', 'antivirusFalso', 'fixtures'].includes(nombre)) break;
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
