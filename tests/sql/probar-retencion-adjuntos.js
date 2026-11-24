#!/usr/bin/env node
// Prueba de la retención de binarios (#68, tarea #69): migración 011 y la rama de las 03:00 del workflow 14 en un
// proyecto efímero (mailhub-prueba-68-<hex>) levantado desde el docker-compose.yml real, solo con postgres y n8n y sin
// puertos publicados. Escribe archivos fake en el volumen de n8n, siembra adjuntos con fechas simuladas y ejecuta 14
// con la CLI de n8n. Comprueba: extracted de 31 días y unscannable de 8 a 0 bytes con el texto extraído intacto; un
// archivo compartido no se toca hasta que vencen todos sus adjuntos; los adjuntos sin binario se ignoran, un fallo de
// escritura no para el lote y repetir 14 no cambia nada; y que lo que está en plazo o en otro estado no se toca, ni un
// clean de 40 días, que espera extracción (022, #599).
// Al terminar elimina contenedores, redes y volúmenes del proyecto.
// Por defecto usa el entorno de pruebas compartido (#396, tests/lib/stack-prueba.js): base propia en el Postgres
// compartido y n8n propio con turno (#611). Con --efimero levanta el proyecto efímero como antes.
// Uso (Windows, Docker Desktop): node tests/sql/probar-retencion-adjuntos.js [--efimero] [--salida <archivo.txt>]
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stackPrueba, efimero } = require('../lib/stack-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const PROYECTO = `mailhub-prueba-68-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-68-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1` };
const COMPARTIDO = !efimero();
let S = null;
let DB = 'prueba';
const ID14 = 'mhRetencionAdj14';
const W14 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '14-retencion-adjuntos.json'), 'utf8'));
const MIGRACION = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', '011-retencion-adjuntos.sql'), 'utf8');
const BASE = '/home/node/.n8n-files/';
const CUENTA = 'fake.retencion@example.test';
const TEXTO = 'TEXTO-EXTRAIDO-68: factura fake FE-2026-0068 por 123,45 EUR';
const BYTES = 4096;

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
async function falla(texto, rol) {
  try { await valor(texto, rol); return ''; } catch (error) { return String(error.message).split('\n')[0]; }
}

function primerJson(texto) {
  const i = texto.indexOf('{');
  if (i < 0) return null;
  let nivel = 0;
  let enCadena = false;
  for (let j = i; j < texto.length; j += 1) {
    const c = texto[j];
    if (enCadena) {
      if (c === '\\') j += 1;
      else if (c === '"') enCadena = false;
    } else if (c === '"') enCadena = true;
    else if (c === '{') nivel += 1;
    else if (c === '}' && --nivel === 0) return JSON.parse(texto.slice(i, j + 1));
  }
  return null;
}

async function ejecutar14() {
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${ID14}`, '--rawOutput'], { tiempo: 300000 });
  // Tras el JSON, la CLI puede escribir el aviso de Node «A FileHandle object was closed during garbage collection»
  // del nodo Read/Write Files cuando falla una escritura: se lee solo el primer objeto JSON completo.
  let datos = null;
  try { datos = primerJson(r.out); } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-800));
  const runData = datos?.data?.resultData?.runData ?? {};
  const salida = (nodo) => (runData[nodo]?.[0]?.data?.main?.[0] ?? []).map((x) => x.json);
  const nodos = Object.entries(runData).map(([n, v]) => `${n}: ${(v?.[0]?.data?.main?.[0] ?? []).length}`).join('; ');
  return { error, salida, nodos };
}

// Tamaño en bytes de cada archivo (-1 si no existe), leído dentro del contenedor de n8n.
async function tamanos(rutas) {
  const r = await docker(['exec', C.n8n, 'node', '-e',
    `const fs=require('fs');console.log(JSON.stringify(${JSON.stringify(rutas.map((x) => BASE + x))}.map((p)=>{try{return fs.statSync(p).size}catch{return -1}})))`]);
  if (r.status !== 0) throw new Error(`stat: ${r.err}`);
  const lista = JSON.parse(r.out.trim());
  return Object.fromEntries(rutas.map((x, i) => [x, lista[i]]));
}

// Adjunto fake en el estado pedido (las transiciones pasan por el trigger de la 001) con el alta hace `dias` días.
const AYUDANTE = `
CREATE FUNCTION public.prueba_adjunto(p_mid text, p_estado text, p_dias int, p_ruta text, p_motivo text DEFAULT NULL)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v_email bigint; v_id bigint; v_inicial text;
BEGIN
    INSERT INTO mail.emails (provider, account, message_id, subject, body_text, from_addr, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', p_mid, 'Factura fake ' || p_mid, 'Cuerpo fake', 'facturas@proveedor.example.test', true,
            now() - make_interval(days => p_dias))
    RETURNING id INTO v_email;
    v_inicial := CASE WHEN p_estado IN ('skipped', 'unscannable', 'blocked') THEN p_estado ELSE 'pending' END;
    INSERT INTO mail.attachments (email_id, part_index, filename, declared_mime, size_bytes, sha256, storage_path, status, status_reason)
    VALUES (v_email, 0, 'factura-' || p_mid || '.pdf', 'application/pdf', ${BYTES}, encode(sha256(convert_to(coalesce(p_ruta, p_mid), 'UTF8')), 'hex'),
            p_ruta, v_inicial, p_motivo)
    RETURNING id INTO v_id;
    IF p_estado IN ('scanning', 'clean', 'extracting', 'extracted') THEN UPDATE mail.attachments SET status = 'scanning' WHERE id = v_id; END IF;
    IF p_estado IN ('clean', 'extracting', 'extracted') THEN UPDATE mail.attachments SET status = 'clean', av_scanned_at = now() WHERE id = v_id; END IF;
    IF p_estado IN ('extracting', 'extracted') THEN UPDATE mail.attachments SET status = 'extracting' WHERE id = v_id; END IF;
    IF p_estado = 'extracted' THEN
        UPDATE mail.attachments SET status = 'extracted', extracted_text = '${TEXTO}', extraction_method = 'tika', pages = 1 WHERE id = v_id;
    END IF;
    IF p_estado = 'error' THEN UPDATE mail.attachments SET status = 'error', status_reason = 'escaneo_fallido' WHERE id = v_id; END IF;
    UPDATE mail.attachments SET created_at = now() - make_interval(days => p_dias), updated_at = now() - make_interval(days => p_dias) WHERE id = v_id;
    RETURN v_id;
END $$;
INSERT INTO mail.accounts (provider, address, kind, enabled) VALUES ('gmail', '${CUENTA}', 'personal', false);
`;
const adjunto = async (mid, estado, dias, ruta, motivo) =>
  Number(await valor(`SELECT public.prueba_adjunto('${mid}', '${estado}', ${dias}, ${ruta ? `'${ruta}'` : 'NULL'}, ${motivo ? `'${motivo}'` : 'NULL'});`));
const fila = async (id) => (await filas(`SELECT id, status, status_reason, storage_path, binary_purged_at IS NOT NULL AS purgado,
  extracted_text, created_at FROM mail.attachments WHERE id = ${id}`))[0];
const huella = () => valor(`SELECT md5(string_agg(concat_ws('|', id, status, status_reason, storage_path, binary_purged_at, extracted_text, updated_at), ',' ORDER BY id))
  FROM mail.attachments;`);

const E = { id: {} };
const pasos = {
  async preparar() {
    log(`# Prueba de la retención de binarios (#68, #69): ${COMPARTIDO ? 'entorno compartido mailhub-pruebas' : `proyecto ${PROYECTO}`}`);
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
    log('\n## workflows/14-retencion-adjuntos.json y sql/migrations/011-retencion-adjuntos.sql');
    const diario = W14.nodes.find((n) => n.name === 'A las 03:00');
    const intervalo = diario?.parameters.rule.interval[0];
    ok(diario?.type === 'n8n-nodes-base.scheduleTrigger' && intervalo?.field === 'days' && intervalo?.daysInterval === 1 && intervalo?.triggerAtHour === 3
      && intervalo?.triggerAtMinute === 0, 'Schedule «A las 03:00» diario', JSON.stringify(intervalo));
    const cadena = [];
    for (let n = 'A las 03:00'; W14.connections[n]; n = W14.connections[n].main[0][0].node) cadena.push(W14.connections[n].main[0][0].node);
    ok(JSON.stringify(cadena) === JSON.stringify(['Buscar binarios vencidos', 'Preparar vaciado', 'Sobrescribir con 0 bytes', 'Solo los escritos', 'Anotar neutralizado']),
      'cadena: buscar vencidos, preparar, sobrescribir con 0 bytes, solo los escritos, anotar', cadena.join(' -> '));
    const manual = W14.connections['Ejecutar ahora'].main[0].map((c) => c.node).sort();
    ok(JSON.stringify(manual) === JSON.stringify(['Avisar reenvíos retenidos', 'Buscar binarios vencidos']), '«Ejecutar ahora» lanza el aviso (#335) y la retención', manual.join(', '));
    const tipos = W14.nodes.map((n) => n.type);
    const creds = [...new Set(W14.nodes.flatMap((n) => Object.values(n.credentials || {}).map((c) => c.id)))];
    ok(!tipos.some((t) => /executeCommand|ssh/i.test(t)) && JSON.stringify(creds) === '["mailhubPgApp0001"]'
      && W14.nodes.find((n) => n.name === 'Sobrescribir con 0 bytes')?.onError === 'continueRegularOutput',
      'sin Execute Command, solo la credencial mailhubPgApp0001 y la escritura sigue con el lote si falla un archivo', creds.join(', '));
    ok(/expired_attachment_files\(200, 30, 7\)/.test(W14.nodes.find((n) => n.name === 'Buscar binarios vencidos').parameters.query)
      && !/status\s*=|status_reason\s*=/.test(MIGRACION.split('CREATE FUNCTION mail.attachment_file_purged')[1] || 'x'),
      'plazos 30 y 7 días, lote de 200; attachment_file_purged no cambia status ni status_reason');
  },

  async levantar() {
    const t = Date.now();
    if (COMPARTIDO) {
      log('\n## Entorno compartido: base y n8n propios');
      S = await stackPrueba({ nombre: 'retencion-68', agente: 'probar-retencion-adjuntos', n8nEnv: { EXECUTIONS_DATA_SAVE_ON_SUCCESS: 'all' },
        log: (x) => log(`   ${x}`) });
      DB = S.base;
      Object.assign(C, S.C);
      ok(true, `stack de la prueba listo en ${segundos(t)} s (base ${DB})`);
      return;
    }
    log('\n## Arranque (postgres y n8n)');
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '300', 'postgres', 'n8n'], { tiempo: 400000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    const aplicadas = r.out.split('\n').filter((l) => l.startsWith('Aplicada')).map((l) => l.trim());
    ok(r.status === 0 && aplicadas.some((l) => l.includes('011-retencion-adjuntos')), 'migraciones del repo aplicadas, la 011 incluida',
      r.status ? r.out + r.err : aplicadas.join(', '));
    if (r.status !== 0) throw new Error('migrate.ps1');
  },

  async permisos() {
    log('\n## Permisos');
    const priv = await valor(`SELECT has_function_privilege('mail_app', 'mail.expired_attachment_files(int,int,int)', 'EXECUTE')
      || ' ' || has_function_privilege('mail_app', 'mail.attachment_file_purged(jsonb)', 'EXECUTE')
      || ' ' || has_function_privilege('mail_reader', 'mail.attachment_file_purged(jsonb)', 'EXECUTE')
      || ' ' || has_function_privilege('public', 'mail.expired_attachment_files(int,int,int)', 'EXECUTE')
      || ' ' || has_column_privilege('mail_reader', 'mail.attachments', 'binary_purged_at', 'SELECT');`);
    ok(priv === 'true true false false false', 'mail_app ejecuta las dos funciones; mail_reader y PUBLIC no; mail_reader no ve binary_purged_at', priv);
    const lector = await falla('SELECT * FROM mail.expired_attachment_files(1, 30, 7);', 'mail_reader');
    ok(/permission denied/.test(lector), 'mail_reader no puede listar los archivos vencidos', lector);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app y workflow 14 del repo');
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: DB, ...(S ? S.credencial('mail_app') : { user: 'mail_app', password: 'prueba-no-secreta-app' }), ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-68.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-68.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-68.json']);
    r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/import/workflows/14-retencion-adjuntos.json']);
    ok(r.status === 0, '14 importado del repo (sin publicar: los Schedule no corren durante la prueba)', r.status ? r.err : '');
    if (r.status !== 0) throw new Error('import 14');
    const vacio = await ejecutar14();
    ok(!vacio.error && vacio.salida('Solo los escritos').length === 0, 'sin adjuntos en la base, 14 termina sin tocar nada', vacio.error);
  },

  async sembrar() {
    log('\n## Datos fake: archivos en el volumen de n8n y adjuntos con fechas simuladas');
    await docker(['exec', '-u', 'root', C.n8n, 'sh', '-c', `mkdir -p ${BASE}retencion && chown -R node:node ${BASE}`]);
    await valor(AYUDANTE);
    const casos = [
      // [clave, estado, días, ruta, motivo]
      ['extracted31', 'extracted', 31, 'retencion/extracted31.bin'],
      ['unscannable8', 'unscannable', 8, 'retencion/unscannable8.bin', 'encrypted'],
      ['compViejo', 'extracted', 31, 'retencion/compartido.bin'],
      ['compNuevo', 'extracted', 5, 'retencion/compartido.bin'],
      ['skipped31', 'skipped', 31, 'retencion/skipped31.bin', 'archive'],
      ['sinBinBlocked', 'blocked', 40, null, 'mime_mismatch'],
      ['sinBinGrande', 'unscannable', 40, null, 'too_large'],
      ['sinBinLimites', 'unscannable', 40, null, 'limits_exceeded'],
      ['noEscribible', 'extracted', 35, 'retencion/no-escribible.bin'],
      ['clean29', 'clean', 29, 'retencion/clean29.bin'],
      ['clean40', 'clean', 40, 'retencion/clean40.bin'],
      ['extracted10', 'extracted', 10, 'retencion/extracted10.bin'],
      ['unscannable6', 'unscannable', 6, 'retencion/unscannable6.bin', 'encrypted'],
      ['pending40', 'pending', 40, 'retencion/pending40.bin'],
      ['scanning40', 'scanning', 40, 'retencion/scanning40.bin'],
      ['extracting40', 'extracting', 40, 'retencion/extracting40.bin'],
      ['error40', 'error', 40, 'retencion/error40.bin'],
    ];
    for (const [clave, estado, dias, ruta, motivo] of casos) E.id[clave] = await adjunto(`mh68-${clave}`, estado, dias, ruta, motivo);
    E.rutas = [...new Set(casos.map((c) => c[3]).filter(Boolean))];
    const r = await docker(['exec', C.n8n, 'node', '-e',
      `const fs=require('fs');for(const p of ${JSON.stringify(E.rutas.map((x) => BASE + x))})fs.writeFileSync(p,Buffer.alloc(${BYTES},120));`]);
    const ro = await docker(['exec', '-u', 'root', C.n8n, 'sh', '-c', `chown root:root ${BASE}retencion/no-escribible.bin && chmod 444 ${BASE}retencion/no-escribible.bin`]);
    const t = await tamanos(E.rutas);
    ok(r.status === 0 && ro.status === 0 && Object.values(t).every((b) => b === BYTES),
      `${casos.length} adjuntos y ${E.rutas.length} archivos de ${BYTES} B (no-escribible.bin de root con modo 444, para provocar un fallo de escritura)`,
      r.err + ro.err + JSON.stringify(t));
  },

  async indefinida() {
    log('\n## 14 con la retención indefinida (066, #988, por defecto): no vacía nada');
    const antes = await tamanos(E.rutas);
    const h = await huella();
    const r = await ejecutar14();
    ok(!r.error && r.salida('Buscar binarios vencidos').length === 0 && JSON.stringify(await tamanos(E.rutas)) === JSON.stringify(antes)
      && await huella() === h, 'attachments_binary_retention = indefinida: 14 no encuentra vencidos y no cambia archivos ni filas', r.error || r.nodos);
    await valor(`UPDATE mail.settings SET value = 'plazos', updated_at = now() WHERE key = 'attachments_binary_retention';`);
    log('   attachments_binary_retention = plazos para el resto de la prueba (criterios de la 011 y la 022)');
  },

  async primera() {
    log('\n## 14: primera ejecucion');
    E.antes = await tamanos(E.rutas);
    const directos = (await filas('SELECT storage_path FROM mail.expired_attachment_files(200, 30, 7)', 'mail_app')).map((x) => x.storage_path).sort();
    ok(JSON.stringify(directos) === JSON.stringify(['retencion/extracted31.bin', 'retencion/no-escribible.bin', 'retencion/skipped31.bin', 'retencion/unscannable8.bin']),
      `desde SQL como mail_app, expired_attachment_files(200, 30, 7) devuelve: ${directos.join(', ')}`);
    const r = await ejecutar14();
    const buscados = r.salida('Buscar binarios vencidos').map((x) => x.storage_path).sort();
    const escritos = r.salida('Solo los escritos').map((x) => x.storage_path).sort();
    const anotados = r.salida('Anotar neutralizado').reduce((s, x) => s + Number(x.anotados), 0);
    ok(!r.error, `14 termina sin error; vencidos: ${buscados.join(', ')}; escritos: ${escritos.join(', ')}; filas anotadas: ${anotados}`, r.error);
    ok(JSON.stringify(buscados) === JSON.stringify(['retencion/extracted31.bin', 'retencion/no-escribible.bin', 'retencion/skipped31.bin', 'retencion/unscannable8.bin'])
      && JSON.stringify(escritos) === JSON.stringify(['retencion/extracted31.bin', 'retencion/skipped31.bin', 'retencion/unscannable8.bin']) && anotados === 3,
      'elige solo los archivos con todos sus adjuntos vencidos; el que no se puede escribir no se anota y el resto del lote sigue', `items por nodo: ${r.nodos}`);
    E.despues = await tamanos(E.rutas);

    const ext = await fila(E.id.extracted31);
    ok(E.despues['retencion/extracted31.bin'] === 0 && ext.storage_path === null && ext.purgado && ext.status === 'extracted' && ext.extracted_text === TEXTO,
      'criterio 1: extracted de 31 días a 0 bytes, storage_path NULL y binary_purged_at; sigue extracted con su texto', JSON.stringify(ext));
    const uns = await fila(E.id.unscannable8);
    ok(E.despues['retencion/unscannable8.bin'] === 0 && uns.storage_path === null && uns.purgado && uns.status === 'unscannable' && uns.status_reason === 'encrypted',
      'criterio 2: unscannable de 8 días a 0 bytes, con su estado y motivo', JSON.stringify(uns));
    const viejo = await fila(E.id.compViejo);
    const nuevo = await fila(E.id.compNuevo);
    ok(E.despues['retencion/compartido.bin'] === BYTES && viejo.storage_path && nuevo.storage_path && !viejo.purgado,
      'criterio 3: el archivo compartido por un extracted de 31 días y otro de 5 no se toca', `${E.despues['retencion/compartido.bin']} B`);
    const skp = await fila(E.id.skipped31);
    ok(E.despues['retencion/skipped31.bin'] === 0 && skp.storage_path === null && skp.status === 'skipped',
      'skipped de 31 días con archivo (p. ej. archive de 10) también a 0 bytes: es un estado limpio con archivo');
    const sinBin = await filas(`SELECT status, status_reason, storage_path, binary_purged_at FROM mail.attachments
      WHERE id IN (${E.id.sinBinBlocked}, ${E.id.sinBinGrande}, ${E.id.sinBinLimites}) ORDER BY id`);
    ok(sinBin.every((x) => x.storage_path === null && x.binary_purged_at === null),
      'criterio 4: los adjuntos sin binario (blocked, too_large, limits_exceeded) se ignoran sin error', JSON.stringify(sinBin));
    const ro = await fila(E.id.noEscribible);
    ok(E.despues['retencion/no-escribible.bin'] === BYTES && ro.storage_path === 'retencion/no-escribible.bin' && !ro.purgado,
      'criterio 4: el archivo que no se puede escribir conserva su storage_path y se reintentará; el resto del lote siguió');
    const enPlazo = ['clean29', 'clean40', 'extracted10', 'unscannable6', 'pending40', 'scanning40', 'extracting40', 'error40'];
    const tocados = [];
    for (const k of enPlazo) {
      const f = await fila(E.id[k]);
      const ruta = `retencion/${k}.bin`;
      if (E.despues[ruta] !== BYTES || f.storage_path !== ruta || f.purgado) tocados.push(`${k}: ${E.despues[ruta]} B, ${f.storage_path}`);
    }
    ok(tocados.length === 0, `criterio 5: no toca ${enPlazo.join(', ')}`, tocados.join('; '));
  },

  async repetir() {
    log('\n## 14 otra vez: no cambia nada');
    const h = await huella();
    const r = await ejecutar14();
    const buscados = r.salida('Buscar binarios vencidos').map((x) => x.storage_path);
    const t = await tamanos(E.rutas);
    ok(!r.error && JSON.stringify(t) === JSON.stringify(E.despues) && await huella() === h && JSON.stringify(buscados) === '["retencion/no-escribible.bin"]',
      'mismas filas y mismos tamaños; solo vuelve a intentar el archivo que no se pudo escribir', r.error || JSON.stringify(buscados));
  },

  async compartidoVence() {
    log('\n## El segundo adjunto del archivo compartido vence');
    await valor(`UPDATE mail.attachments SET created_at = now() - interval '31 days' WHERE id = ${E.id.compNuevo};`);
    await docker(['exec', '-u', 'root', C.n8n, 'sh', '-c', `chown node:node ${BASE}retencion/no-escribible.bin && chmod 644 ${BASE}retencion/no-escribible.bin`]);
    const r = await ejecutar14();
    const t = await tamanos(E.rutas);
    const viejo = await fila(E.id.compViejo);
    const nuevo = await fila(E.id.compNuevo);
    ok(!r.error && t['retencion/compartido.bin'] === 0 && viejo.storage_path === null && nuevo.storage_path === null && viejo.purgado && nuevo.purgado,
      'criterio 3: con los dos vencidos, el archivo pasa a 0 bytes y se anotan las dos filas', r.error || JSON.stringify([viejo, nuevo]));
    const ro = await fila(E.id.noEscribible);
    ok(t['retencion/no-escribible.bin'] === 0 && ro.storage_path === null && ro.purgado, 'el archivo que fallaba, ya escribible, se vacía en este reintento');
  },

  async aviso335() {
    log('\n## La rama del aviso (#335) sigue igual');
    const r = await ejecutar14();
    const aviso = r.salida('Avisar reenvíos retenidos')[0]?.aviso;
    const datos = typeof aviso === 'string' ? JSON.parse(aviso) : aviso;
    ok(!r.error && datos?.held === 0, '«Ejecutar ahora» también corre el aviso y termina sin alertas (no hay forward)', r.error || JSON.stringify(datos));
  },
};

async function limpiar() {
  log('\n## Limpieza');
  if (COMPARTIDO) {
    const r = S ? await S.limpiar() : { ok: true, quedan: [] };
    ok(r.ok, 'sin contenedores, redes, base ni roles de la prueba en el entorno compartido (el entorno sigue en marcha)', r.quedan.join(', '));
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
        if (['preparar', 'levantar', 'migrar', 'prepararN8n', 'sembrar'].includes(nombre)) break;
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
