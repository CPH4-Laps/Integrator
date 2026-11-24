#!/usr/bin/env node
// Visor local del correo (#981, migración 065) de extremo a extremo: base efímera del entorno compartido con init.sql y
// todas las migraciones, correos y adjuntos inventados (example.test; uno borrado en Gmail, uno 404 de Outlook, uno con
// el cuerpo cortado sin recuperar y otro sin texto), un volumen propio con el binario de un adjunto limpio, una carpeta
// de informes sintéticos con enlaces de Gmail y Outlook, y el panel construido desde esta rama en un contenedor propio
// (puerto libre de 127.0.0.1). Comprueba panel.correo, panel.adjunto, panel.ids_por_mensaje y sus permisos, el visor
// /correo/<id>, la descarga de adjuntos, la reescritura de enlaces de HTML, Markdown y Excel (local, descarga y remoto
// cifrado) y la política de PANEL_REMOTO_CORREOS. Al terminar borra base, rol, contenedor, volumen, imagen y carpeta,
// también si falla. Nunca toca el stack real. Solo imprime comprobaciones.
//   .\scripts\turno-prueba.ps1 -- node tests/sql/probar-visor-065.js
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));
const { escribirXlsx } = require(path.join(__dirname, '..', '..', 'scripts', 'xlsx-simple.js'));

const RAIZ = path.join(__dirname, '..', '..');
const SUFIJO = crypto.randomBytes(4).toString('hex');
const IMAGEN = `mailhub-panel:prueba-981-${SUFIJO}`;
const CONTENEDOR = `mailhub-pruebas-panel-981-${SUFIJO}`;
const VOLUMEN = `mailhub-pruebas-adjuntos-981-${SUFIJO}`;
const TOKEN = crypto.randomBytes(30).toString('base64url');
const HOST_REMOTO = 'visor.example.test';
const GA = 'visor.gmail@example.test';
const OA = 'visor.outlook@example.test';
const OUTLOOK_ID = 'AQMkADAwATM0MDAAMS1hYmNkLTAwAi0wMAoARgAAA9prueba981==';
const OUTLOOK_ID2 = 'AQMkADAwATM0MDAAMS1hYmNkLTAwAi0wMAoARgAAA9prueba982==';
const ADJUNTO = Buffer.from('Adjunto ficticio de la prueba 981 (example.test). No es un correo real.\n');
const SHA = crypto.createHash('sha256').update(ADJUNTO).digest('hex');

let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};
const docker = (args, entrada) => spawnSync('docker', args, { input: entrada, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });

function puertoLibre() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function pedir(puerto, metodo, ruta, cabeceras = {}, cuerpo) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: puerto, method: metodo, path: ruta, headers: { Host: `127.0.0.1:${puerto}`, ...cabeceras } }, (res) => {
      const trozos = [];
      res.on('data', (t) => trozos.push(t));
      res.on('end', () => resolve({ estado: res.statusCode, h: res.headers, cuerpo: Buffer.concat(trozos) }));
    });
    r.on('error', reject);
    r.end(cuerpo);
  });
}

// Protocolo remoto v1 (#915), como panel/test/humo-remoto.mjs.
const derivar = (t, info) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(t), 'mailhub-panel-e2e-v1', info, 32));
const K = { auth: derivar(TOKEN, 'mailhub-panel auth v1'), cifrado: derivar(TOKEN, 'mailhub-panel cifrado v1') };
const linea = (tipo, m, r, ts, n) => [`mailhub-panel v1 ${tipo}`, m, r, ts, n].join('\n');
function cifrar(datos, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', K.cifrado, iv, { authTagLength: 16 }).setAAD(Buffer.from(aad));
  const cuerpo = Buffer.concat([c.update(datos), c.final()]);
  return Buffer.concat([iv, cuerpo, c.getAuthTag()]);
}
function descifrar(datos, aad) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', K.cifrado, datos.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(aad));
    d.setAuthTag(datos.subarray(datos.length - 16));
    return Buffer.concat([d.update(datos.subarray(12, datos.length - 16)), d.final()]);
  } catch {
    return null;
  }
}
function remota(puerto, metodo, ruta, claro) {
  const tunel = { Host: `localhost:${puerto}`, 'X-Forwarded-Host': HOST_REMOTO, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '198.51.100.7' };
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('base64url');
  const cuerpo = claro === undefined ? Buffer.alloc(0) : cifrar(Buffer.from(JSON.stringify(claro)), linea('peticion', metodo, ruta, ts, nonce));
  const hash = crypto.createHash('sha256').update(cuerpo).digest('hex');
  const firma = crypto.createHmac('sha256', K.auth).update(['mailhub-panel v1 firma', metodo, ruta, ts, nonce, hash].join('\n')).digest('base64url');
  const h = { ...tunel, 'X-Panel-Ts': ts, 'X-Panel-Nonce': nonce, 'X-Panel-Firma': firma };
  if (metodo === 'POST') Object.assign(h, { 'Content-Type': 'application/octet-stream', Origin: `https://${HOST_REMOTO}` });
  return pedir(puerto, metodo, ruta, h, cuerpo).then((r) => ({ ...r, claro: r.h['x-panel-cifrado'] === 'v1' ? descifrar(r.cuerpo, linea('respuesta', metodo, ruta, ts, nonce)) : null }));
}
const tunelSinFirma = (puerto) => ({ Host: `localhost:${puerto}`, 'X-Forwarded-Host': HOST_REMOTO, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '198.51.100.7' });

function leerZip(zip) {
  const zlib = require('zlib');
  let fin = zip.length - 22;
  while (fin >= 0 && zip.readUInt32LE(fin) !== 0x06054b50) fin--;
  const salida = {};
  let p = zip.readUInt32LE(fin + 16);
  for (let k = 0; k < zip.readUInt16LE(fin + 10); k++) {
    const comp = zip.readUInt32LE(p + 20);
    const n = zip.readUInt16LE(p + 28);
    const nombre = zip.subarray(p + 46, p + 46 + n).toString();
    const local = zip.readUInt32LE(p + 42);
    const inicio = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    salida[nombre] = zlib.inflateRawSync(zip.subarray(inicio, inicio + comp)).toString();
    p += 46 + n + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  return salida;
}

async function esperarPanel(puerto) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await pedir(puerto, 'GET', '/healthz');
      if (r.estado === 200) return true;
    } catch { /* arrancando */ }
    await new Promise((s) => setTimeout(s, 500));
  }
  // El registro del panel solo lleva eventos y códigos (nunca la clave ni contenido).
  const l = docker(['logs', '--tail', '15', CONTENEDOR]);
  console.log(`${l.stdout || ''}${l.stderr || ''}`.split('\n').map((x) => `  | ${x.slice(0, 200)}`).join('\n'));
  return false;
}

function arrancarPanel(db, rolPanel, clave, puerto, informes, remotoCorreos) {
  docker(['rm', '-f', CONTENEDOR]);
  // La red del entorno compartido es interna (sin puertos publicados): el panel nace en la red por defecto, con su puerto
  // en 127.0.0.1, y se une a la del entorno para llegar a Postgres antes de arrancar.
  const r = docker(['create', '--name', CONTENEDOR, '-p', `127.0.0.1:${puerto}:8080`,
    '--label', 'mailhub.pruebas=prueba', '--label', `mailhub.pruebas.pid=${process.pid}`,
    '--read-only', '--tmpfs', '/tmp:size=16m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '256m',
    '-e', `PANEL_TOKEN=${TOKEN}`, '-e', 'PANEL_DB_HOST=postgres', '-e', `PANEL_DB_NAME=${db.base}`, '-e', `PANEL_DB_USER=${rolPanel}`,
    '-e', `PANEL_DB_PASSWORD=${clave}`, '-e', `PANEL_PUBLIC_PORT=${puerto}`, '-e', `PANEL_ALLOWED_HOSTS=${HOST_REMOTO}`,
    '-e', `PANEL_REMOTO_CORREOS=${remotoCorreos}`, '-e', 'PANEL_REMOTO_INFORMES=true', '-e', 'PANEL_INFORMES_DIR=/informes',
    '-e', 'PANEL_ADJUNTOS_DIR=/adjuntos', '-e', 'PANEL_N8N_URL=http://127.0.0.1:9', '-e', 'PANEL_OLLAMA_URL=http://127.0.0.1:9',
    '-e', 'PANEL_TIKA_URL=http://127.0.0.1:9', '-e', 'PANEL_CLAMAV_URL=http://127.0.0.1:9',
    '-v', `${informes}:/informes:ro`, '-v', `${VOLUMEN}:/adjuntos:ro`, IMAGEN]);
  if (r.status !== 0) throw new Error(`docker create del panel: ${(r.stderr || '').split('\n')[0]}`);
  for (const args of [['network', 'connect', E.RED, CONTENEDOR], ['start', CONTENEDOR]]) {
    const x = docker(args);
    if (x.status !== 0) throw new Error(`docker ${args[0]}: ${(x.stderr || '').split('\n')[0]}`);
  }
}

(async () => {
  const informes = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-visor-981-'));
  let db = null;
  let rolPanel = null;
  try {
    console.log('construyendo el panel de la rama (npm ci, typecheck, build y pruebas)...');
    const b = docker(['build', '-q', '-t', IMAGEN, path.join(RAIZ, 'panel')]);
    ok(b.status === 0, 'la imagen del panel se construye (incluye typecheck y npm test)', (b.stderr || '').split('\n').slice(-5).join(' '));
    if (b.status !== 0) return;

    await E.asegurarEntorno({ servicios: ['postgres'] });
    db = await E.crearBase('visor-065', { migraciones: 'todas' });
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '065-visor-correo-local';") === '1', '065 aplicada');

    const ids = JSON.parse(await db.valor(`
INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${GA}', 'personal'), ('outlook', '${OA}', 'personal');
WITH e AS (
  INSERT INTO mail.emails (provider, account, message_id, from_addr, from_name, to_addrs, subject, body_text, has_attachments, received_at)
  VALUES ('gmail', '${GA}', '18f0a1b2c3d4e5f6', 'boletin@proveedor.example.test', 'Boletín ficticio', ARRAY['${GA}'], 'Curso ficticio de prueba',
          'Texto completo ficticio de la prueba 981 (example.test).', true, now() - interval '3 days'),
         ('gmail', '${GA}', '18f0a1b2c3d4e5f7', 'avisos@tienda.example.test', NULL, ARRAY['${GA}'], 'Borrado en Gmail ficticio',
          'Este correo ficticio ya no está en el buzón.', false, now() - interval '4 days'),
         ('gmail', '${GA}', '18f0a1b2c3d4e5f8', 'largo@proveedor.example.test', NULL, ARRAY['${GA}'], 'Cuerpo cortado ficticio',
          repeat('texto ficticio ', 1400), false, now() - interval '5 days'),
         ('gmail', '${GA}', '18f0a1b2c3d4e5f9', 'imagenes@proveedor.example.test', NULL, ARRAY['${GA}'], 'Solo imágenes ficticio',
          E'\\n', false, now() - interval '6 days'),
         ('outlook', '${OA}', '${OUTLOOK_ID}', 'outlook@proveedor.example.test', NULL, ARRAY['${OA}'], 'Outlook 404 ficticio',
          'Correo ficticio de Outlook que ya no está.', false, now() - interval '7 days'),
         ('outlook', '${OA}', '${OUTLOOK_ID2}', 'outlook2@proveedor.example.test', NULL, ARRAY['${OA}'], 'Outlook 404 anotado ficticio',
          'Otro correo ficticio de Outlook que ya no está.', false, now() - interval '8 days')
  RETURNING id, message_id)
SELECT json_object_agg(message_id, id) FROM e;`));
    const [E1, E2, E3, E4, E5, E6] = ['18f0a1b2c3d4e5f6', '18f0a1b2c3d4e5f7', '18f0a1b2c3d4e5f8', '18f0a1b2c3d4e5f9', OUTLOOK_ID, OUTLOOK_ID2].map((m) => ids[m]);
    const adj = JSON.parse(await db.valor(`
INSERT INTO mail.gmail_deleted (email_id, origen) VALUES (${E2}, 'barrido'), (${E6}, '404');
INSERT INTO mail.body_recovery (email_id, status, motivo) VALUES (${E3}, 'no_encontrado', 'tope');
INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule, status, attempts, last_error)
VALUES ('outlook', '${OA}', ${E5}, 'add_labels', '{}', 'rule', 'mailhub-etiquetas', 'error', 99, 'no está en Outlook (404): el correo se movió o se borró');
INSERT INTO mail.tema_catalogo (tema_id, nombre, version) VALUES ('magia-prueba', 'Magia de prueba', 'prueba') ON CONFLICT DO NOTHING;
INSERT INTO mail.tema_asignaciones (email_id, tema_id, posicion, metodo, version) VALUES (${E1}, 'magia-prueba', 1, 'terminos', 'prueba');
WITH a AS (
  INSERT INTO mail.attachments (email_id, part_index, filename, declared_mime, size_bytes, sha256, storage_path, status)
  VALUES (${E1}, 0, 'temario ficticio.txt', 'text/plain', ${ADJUNTO.length}, '${SHA}', '${SHA}', 'pending'),
         (${E1}, 1, 'malo.zip', 'application/zip', 68, '${'a'.repeat(64)}', NULL, 'pending'),
         (${E1}, 2, 'logo.png', 'image/png', 90, '${'b'.repeat(64)}', NULL, 'skipped')
  RETURNING id, part_index)
SELECT json_object_agg(part_index, id) FROM a;`));
    await db.valor(`
UPDATE mail.attachments SET status = 'scanning' WHERE id IN (${adj[0]}, ${adj[1]});
UPDATE mail.attachments SET status = 'clean', av_scanned_at = now(), av_engine = 'prueba' WHERE id = ${adj[0]};
UPDATE mail.attachments SET status = 'infected', av_scanned_at = now(), av_engine = 'prueba', av_signature = 'Prueba.Ficticia' WHERE id = ${adj[1]};
SELECT 1;`);

    // Permisos y SQL directo.
    const permisos = await db.filas(`SELECT
      has_function_privilege('mail_panel', 'panel.adjunto(bigint,bigint)', 'EXECUTE') AS adjunto_panel,
      has_function_privilege('mail_panel', 'panel.ids_por_mensaje(jsonb)', 'EXECUTE') AS ids_panel,
      has_function_privilege('${db.roles.mail_reader.usuario}', 'panel.adjunto(bigint,bigint)', 'EXECUTE') AS adjunto_lector,
      has_function_privilege('${db.roles.mail_app.usuario}', 'panel.ids_por_mensaje(jsonb)', 'EXECUTE') AS ids_app,
      has_function_privilege('mail_panel', 'panel.adjunto_descargable(mail.attachments)', 'EXECUTE') AS descargable_panel,
      (SELECT bool_and(p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']) FROM pg_proc p
        WHERE p.oid IN ('panel.adjunto(bigint,bigint)'::regprocedure, 'panel.ids_por_mensaje(jsonb)'::regprocedure, 'panel.correo(bigint)'::regprocedure)) AS definer`);
    const pm = permisos[0];
    ok(pm.adjunto_panel && pm.ids_panel, 'mail_panel ejecuta panel.adjunto y panel.ids_por_mensaje');
    ok(!pm.adjunto_lector && !pm.ids_app && !pm.descargable_panel, 'mail_reader y mail_app no; panel.adjunto_descargable solo por dentro', JSON.stringify(pm));
    ok(pm.definer, 'SECURITY DEFINER con search_path fijo');
    const demasiados = await db.sql(`SELECT panel.ids_por_mensaje((SELECT jsonb_agg(jsonb_build_object('p', 'gmail', 'm', g::text)) FROM generate_series(1, 5001) g));`);
    ok(!demasiados.ok && /demasiados ids/.test(demasiados.err), 'ids_por_mensaje: más de 5000, error');

    // Rol de conexión del panel (solo esta base) y binario del adjunto en un volumen propio.
    rolPanel = `${db.base}_panel`;
    const clavePanel = crypto.randomBytes(18).toString('base64url');
    await db.valor(`CREATE ROLE ${rolPanel} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT PASSWORD '${clavePanel}' IN ROLE mail_panel;
GRANT CONNECT ON DATABASE ${db.base} TO ${rolPanel};`);
    docker(['volume', 'create', '--label', 'mailhub.pruebas=prueba', '--label', `mailhub.pruebas.pid=${process.pid}`, VOLUMEN]);
    const w = docker(['run', '--rm', '-i', '--network', 'none', '-v', `${VOLUMEN}:/a`, '--entrypoint', 'sh', 'postgres:17-alpine',
      '-c', `cat > /a/${SHA} && chmod 644 /a/${SHA}`], ADJUNTO);
    ok(w.status === 0, 'binario del adjunto en el volumen de prueba', (w.stderr || '').split('\n')[0]);

    // Informes sintéticos con enlaces de Gmail (con y sin authuser), Outlook y uno sin copia.
    const g = (id, cuenta) => `https://mail.google.com/mail/u/0/${cuenta ? `?authuser=${encodeURIComponent(cuenta)}` : ''}#all/${id}`;
    const ol = `https://outlook.live.com/owa/?ItemID=${encodeURIComponent(OUTLOOK_ID)}&exvsurl=1&viewmodel=ReadMessageItem`;
    fs.writeFileSync(path.join(informes, 'informe-temas-prueba.html'), `<!doctype html><meta charset="utf-8"><ul>
<li><a href="${g('18f0a1b2c3d4e5f6', GA)}" target="_blank">uno</a></li>
<li><a href="${g('18f0a1b2c3d4e5f7')}">borrado</a></li>
<li><a href="${g('0123456789abcdef', GA)}">sin copia</a></li>
<li><a href="${ol.replace(/&/g, '&amp;')}">outlook</a></li>
<li><a href="https://recurso.example.test/curso">recurso</a></li></ul>`);
    fs.writeFileSync(path.join(informes, 'guia-estudio-prueba.md'), `# Guía ficticia\n\n- [correo](${g('18f0a1b2c3d4e5f6', GA)})\n- [outlook](${ol})\n`);
    escribirXlsx(path.join(informes, 'informe-temas-prueba.xlsx'), [{ nombre: 'Recursos', filas: [['Asunto'], [{ v: 'Curso ficticio', enlace: g('18f0a1b2c3d4e5f6', GA) }]], anchos: [30], cabecera: 0 }]);
    const disco = fs.readFileSync(path.join(informes, 'informe-temas-prueba.html'));

    const puerto = await puertoLibre();
    arrancarPanel(db, rolPanel, clavePanel, puerto, informes, false);
    ok(await esperarPanel(puerto), 'el panel de prueba arranca');
    const T = { 'X-Panel-Token': TOKEN };

    // Visor y API en local.
    const vista = await pedir(puerto, 'GET', `/correo/${E1}`);
    ok(vista.estado === 200 && /text\/html/.test(vista.h['content-type']) && vista.cuerpo.includes('id="raiz"') && !vista.cuerpo.includes('Curso ficticio'),
      '/correo/<id>: 200, el index.html del panel y ningún dato del correo', `HTTP ${vista.estado}`);
    ok((await pedir(puerto, 'GET', '/correo/sin-copia')).estado === 200, '/correo/sin-copia: 200');
    ok((await pedir(puerto, 'GET', '/correo/abc')).estado === 404, '/correo/abc: 404');
    ok((await pedir(puerto, 'GET', `/api/correos/${E1}`)).estado === 401, 'API sin clave: 401');
    const det = async (id) => JSON.parse((await pedir(puerto, 'GET', `/api/correos/${id}`, T)).cuerpo.toString());
    const c1 = await det(E1);
    ok(c1.id === E1 && c1.asunto === 'Curso ficticio de prueba' && c1.borrado_en_buzon === false && c1.cuerpo_estado === 'completo',
      'correo normal: asunto, no borrado, cuerpo completo', JSON.stringify({ b: c1.borrado_en_buzon, e: c1.cuerpo_estado }));
    ok(JSON.stringify(c1.temas) === JSON.stringify([{ tema: 'magia-prueba', nombre: 'Magia de prueba' }]), 'correo normal: tema del informe por temas', JSON.stringify(c1.temas));
    ok(JSON.stringify(c1.archivos.map((a) => [a.estado, a.descargable])) === JSON.stringify([['clean', true], ['infected', false], ['skipped', false]]),
      'adjuntos: solo el limpio con binario es descargable', JSON.stringify(c1.archivos.map((a) => [a.estado, a.descargable])));
    const c2 = await det(E2);
    ok(c2.borrado_en_buzon === true && c2.borrado_motivo === 'gmail_barrido' && c2.borrado_en_gmail === true && c2.cuerpo.includes('ya no está'),
      'borrado en Gmail: se ve entero, con borrado_en_buzon y motivo gmail_barrido', JSON.stringify({ b: c2.borrado_en_buzon, m: c2.borrado_motivo }));
    const c3 = await det(E3);
    ok(c3.cuerpo_estado === 'cortado' && c3.borrado_motivo === 'no_encontrado', 'cuerpo cortado sin recuperar: cortado y no encontrado en el buzón', JSON.stringify({ e: c3.cuerpo_estado, m: c3.borrado_motivo }));
    const c4 = await det(E4);
    ok(c4.cuerpo_estado === 'sin_texto' && c4.borrado_en_buzon === false, 'sin texto: sin_texto', c4.cuerpo_estado);
    const c5 = await det(E5);
    ok(c5.borrado_en_buzon === true && c5.borrado_motivo === 'outlook_404' && c5.borrado_en_gmail === false, 'Outlook 404 (acción): borrado_en_buzon con motivo outlook_404', JSON.stringify({ b: c5.borrado_en_buzon, m: c5.borrado_motivo }));
    const c6 = await det(E6);
    ok(c6.borrado_en_buzon === true && c6.borrado_motivo === 'outlook_404' && c6.borrado_en_gmail === false, 'Outlook 404 anotado en gmail_deleted: motivo outlook_404, no «Gmail»', JSON.stringify({ b: c6.borrado_en_buzon, m: c6.borrado_motivo, g: c6.borrado_en_gmail }));

    const d1 = await pedir(puerto, 'GET', `/api/correos/${E1}/adjuntos/${adj[0]}`, T);
    ok(d1.estado === 200 && d1.cuerpo.equals(ADJUNTO) && d1.h['content-type'] === 'application/octet-stream' && /^attachment;/.test(d1.h['content-disposition'])
      && /sandbox/.test(d1.h['content-security-policy']) && d1.h['x-content-type-options'] === 'nosniff',
    'adjunto limpio: el binario exacto, como octet-stream, attachment, sandbox y nosniff', `HTTP ${d1.estado}`);
    ok((await pedir(puerto, 'GET', `/api/correos/${E1}/adjuntos/${adj[1]}`, T)).estado === 404, 'adjunto infectado: 404');
    ok((await pedir(puerto, 'GET', `/api/correos/${E1}/adjuntos/${adj[2]}`, T)).estado === 404, 'adjunto sin analizar ni binario: 404');
    ok((await pedir(puerto, 'GET', `/api/correos/${E2}/adjuntos/${adj[0]}`, T)).estado === 404, 'adjunto pedido con otro correo: 404');
    ok((await pedir(puerto, 'GET', `/api/correos/${E1}/adjuntos/${adj[0]}`)).estado === 401, 'adjunto sin clave: 401');

    // Informes reescritos al servirlos.
    const h = (await pedir(puerto, 'GET', '/informes/informe-temas-prueba.html')).cuerpo.toString();
    ok(h.includes(`href="/correo/${E1}" target="_blank">uno`) && h.includes(`href="/correo/${E2}">borrado`) && h.includes('href="/correo/sin-copia">sin copia')
      && h.includes(`href="/correo/${E5}">outlook`), 'HTML en el panel: Gmail (con y sin authuser) y Outlook al visor relativo; sin copia a /correo/sin-copia');
    ok(!/mail\.google\.com|outlook\.live|authuser|visor\.gmail/.test(h) && h.includes('https://recurso.example.test/curso'), 'HTML: ningún enlace al proveedor ni la dirección de la cuenta; los recursos intactos');
    const hd = (await pedir(puerto, 'GET', '/informes/informe-temas-prueba.html?descargar=1')).cuerpo.toString();
    ok(hd.includes(`href="http://127.0.0.1:${puerto}/correo/${E1}"`), 'HTML descargado: enlace absoluto a 127.0.0.1');
    const md = (await pedir(puerto, 'GET', '/informes/guia-estudio-prueba.md')).cuerpo.toString();
    ok(md.includes(`[correo](/correo/${E1})`) && md.includes(`[outlook](/correo/${E5})`) && !/google|outlook\.live/.test(md), 'Markdown: al visor');
    const xz = leerZip((await pedir(puerto, 'GET', '/informes/informe-temas-prueba.xlsx')).cuerpo);
    const rels = xz['xl/worksheets/_rels/sheet1.xml.rels'] || '';
    ok(rels.includes(`Target="http://127.0.0.1:${puerto}/correo/${E1}"`) && !rels.includes('google') && (xz['xl/worksheets/sheet1.xml'] || '').includes('Curso ficticio'),
      'Excel: hipervínculo absoluto al visor y la hoja intacta');
    ok(fs.readFileSync(path.join(informes, 'informe-temas-prueba.html')).equals(disco), 'el archivo en disco no se toca al servirlo');

    // Remoto con PANEL_REMOTO_CORREOS=false.
    const rv = await pedir(puerto, 'GET', `/correo/${E1}`, tunelSinFirma(puerto));
    ok(rv.estado === 200 && !rv.cuerpo.includes('Curso ficticio'), 'remoto /correo/<id>: 200 sin datos (el visor dirá «Disponible solo en local»)', `HTTP ${rv.estado}`);
    const rc = await remota(puerto, 'GET', `/api/correos/${E1}`);
    ok(rc.estado === 403 && rc.claro && /solo|remoto/.test(rc.claro.toString()), 'remoto firmado /api/correos/<id>: 403 cifrado', `HTTP ${rc.estado}`);
    const ra = await remota(puerto, 'GET', `/api/correos/${E1}/adjuntos/${adj[0]}`);
    ok(ra.estado === 403, 'remoto firmado adjunto: 403', `HTTP ${ra.estado}`);
    const ri = await remota(puerto, 'POST', '/api/informes/archivo', { ruta: 'informe-temas-prueba.html' });
    const riTxt = ri.claro ? ri.claro.toString() : '';
    ok(ri.estado === 200 && riTxt.includes(`href="/correo/${E1}"`) && !/mail\.google\.com|outlook\.live|authuser/.test(riTxt), 'remoto: informe cifrado con enlaces relativos al visor y ninguno al proveedor', `HTTP ${ri.estado}`);

    // Remoto con PANEL_REMOTO_CORREOS=true: el detalle cifrado; los adjuntos siguen solo en local.
    arrancarPanel(db, rolPanel, clavePanel, puerto, informes, true);
    ok(await esperarPanel(puerto), 'el panel de prueba arranca con PANEL_REMOTO_CORREOS=true');
    const rc2 = await remota(puerto, 'GET', `/api/correos/${E2}`);
    const j2 = rc2.claro ? JSON.parse(rc2.claro.toString()) : null;
    ok(rc2.estado === 200 && j2?.id === E2 && j2.borrado_en_buzon === true, 'remoto con correos: detalle cifrado (también el borrado en el buzón)', `HTTP ${rc2.estado}`);
    ok((await remota(puerto, 'GET', `/api/correos/${E1}/adjuntos/${adj[0]}`)).estado === 403, 'remoto con correos: adjuntos 403');

    // Reescritura en disco con la orden del panel.
    const sim = docker(['run', '--rm', '--network', E.RED, '-e', `PANEL_TOKEN=${TOKEN}`, '-e', 'PANEL_DB_HOST=postgres', '-e', `PANEL_DB_NAME=${db.base}`,
      '-e', `PANEL_DB_USER=${rolPanel}`, '-e', `PANEL_DB_PASSWORD=${clavePanel}`, '-v', `${informes}:/informes-rw`, IMAGEN, 'node', 'dist/server/reescribir-informes.js', '/informes-rw']);
    ok(sim.status === 0 && /simulacion/.test(sim.stdout) && fs.readFileSync(path.join(informes, 'informe-temas-prueba.html')).equals(disco), 'reescribir-informes sin --escribir: cuenta y no cambia nada', (sim.stderr || '').split('\n')[0]);
    const mtime = fs.statSync(path.join(informes, 'informe-temas-prueba.html')).mtimeMs;
    const esc = docker(['run', '--rm', '--network', E.RED, '-e', `PANEL_TOKEN=${TOKEN}`, '-e', 'PANEL_DB_HOST=postgres', '-e', `PANEL_DB_NAME=${db.base}`,
      '-e', `PANEL_DB_USER=${rolPanel}`, '-e', `PANEL_DB_PASSWORD=${clavePanel}`, '-v', `${informes}:/informes-rw`, IMAGEN, 'node', 'dist/server/reescribir-informes.js', '/informes-rw', '--escribir']);
    const enDisco = fs.readFileSync(path.join(informes, 'informe-temas-prueba.html'), 'utf8');
    ok(esc.status === 0 && enDisco.includes(`href="http://127.0.0.1:5680/correo/${E1}"`) && !/mail\.google\.com|outlook\.live/.test(enDisco)
      && !/mail\.google\.com/.test(fs.readFileSync(path.join(informes, 'guia-estudio-prueba.md'), 'utf8'))
      && !(leerZip(fs.readFileSync(path.join(informes, 'informe-temas-prueba.xlsx')))['xl/worksheets/_rels/sheet1.xml.rels'] || '').includes('google'),
    'reescribir-informes --escribir: HTML, Markdown y Excel en disco con http://127.0.0.1:5680/correo/<id>', (esc.stderr || '').split('\n')[0]);
    ok(Math.abs(fs.statSync(path.join(informes, 'informe-temas-prueba.html')).mtimeMs - mtime) < 2000, 'conserva la fecha del archivo');
    ok(!fs.readdirSync(informes).some((n) => n.endsWith('.reescribiendo')), 'no deja temporales');
    ok(!/example\.test|Curso ficticio/.test(`${sim.stdout}${esc.stdout}`), 'la orden solo imprime nombres de archivo y números');

    // --mantener <s>: deja el panel de prueba (datos fake) para capturas; puerto, clave de prueba e ids en un archivo
    // temporal (no en la consola). Termina antes si se borra ese archivo.
    const i = process.argv.indexOf('--mantener');
    if (i > 0) {
      const acceso = path.join(os.tmpdir(), 'visor-981-acceso.json');
      fs.writeFileSync(acceso, JSON.stringify({ puerto, token: TOKEN, correos: { E1, E2, E3, E4, E5 } }));
      const hasta = Date.now() + Math.min(Number(process.argv[i + 1]) || 300, 1800) * 1000;
      console.log(`panel de prueba en marcha (datos fake); acceso en ${acceso}`);
      while (Date.now() < hasta && fs.existsSync(acceso)) await new Promise((s) => setTimeout(s, 2000));
      fs.rmSync(acceso, { force: true });
    }
  } finally {
    docker(['rm', '-f', CONTENEDOR]);
    docker(['volume', 'rm', '-f', VOLUMEN]);
    docker(['image', 'rm', '-f', IMAGEN]);
    if (db) await E.borrarBase(db).catch(() => {});
    if (rolPanel) docker(['exec', E.contenedor('postgres'), 'psql', '-X', '-q', '-U', E.SUPERUSUARIO, '-d', 'postgres', '-c', `DROP ROLE IF EXISTS ${rolPanel};`]);
    fs.rmSync(informes, { recursive: true, force: true });
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e && e.message ? e.message : e); process.exitCode = 1; });
