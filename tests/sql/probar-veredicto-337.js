#!/usr/bin/env node
// Prueba de la migración 019 (#337, hallazgo 3) en el entorno de pruebas compartido (tests/lib/entorno-compartido.js):
// una base t_* propia con sql/init.sql y todas las migraciones, y otra sin la 019 para reproducir el hallazgo. Datos
// fake example.test. No toca el stack real ni arranca Postgres propio.
//   - mail_app ya no puede dejar un adjunto apto para reenviar sin veredicto (UPDATE o INSERT a mano), ni anotar
//     av_*, ni cambiar a qué binario apunta un veredicto.
//   - El flujo real sigue igual: consultas de 08, 09 y 10 (las de los JSON de workflows/) y claim_actions, como
//     mail_app; y las transiciones de los PR abiertos de OCR, visión y retención (#502, #511, #376).
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-veredicto-337.js
'use strict';

const fs = require('fs');
const path = require('path');
const E = require('../lib/entorno-compartido');
const REENVIOS = require('../lib/reenvios');

const RAIZ = path.resolve(__dirname, '..', '..');
const MIGRACION = '019-veredicto-antivirus-protegido';
const CUENTA = 'fake.adjuntos@example.test';
const MOTOR = 'ClamAV 1.5.4/27800/Fake';
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const nodo = (archivo, nombre) => {
  const wf = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8'));
  return wf.nodes.find((n) => n.name === nombre).parameters.query.trim().replace(/;$/, '');
};
const Q = {
  registrar: nodo('08-guardar-adjuntos.json', 'Registrar adjunto'),
  reservar09: nodo('09-antivirus-adjuntos.json', 'Reservar adjuntos'),
  reutilizar09: nodo('09-antivirus-adjuntos.json', 'Reutilizar veredicto'),
  cerrar09: nodo('09-antivirus-adjuntos.json', 'Cerrar adjunto'),
  neutralizar09: nodo('09-antivirus-adjuntos.json', 'Por neutralizar'),
  reservar10: nodo('10-extraer-contenido.json', 'Reservar adjuntos'),
  reutilizar10: nodo('10-extraer-contenido.json', 'Reutilizar texto'),
  cerrar10: nodo('10-extraer-contenido.json', 'Cerrar adjunto'),
};
const lit = (v) => `$j$${typeof v === 'string' ? v : JSON.stringify(v)}$j$`;
// Como el nodo Postgres de n8n: $1 llega como texto y la consulta lo convierte (::int, ::bigint, ::jsonb).
const conParam = (q, p) => (p === undefined ? q : q.replace(/\$1\b/g, `${lit(p)}::text`));
const sha = (n) => n.toString(16).padStart(64, '0');
const limpiar = (err) => (err || '').split('\n').find((l) => /ERROR/.test(l))?.replace(/^psql:<stdin>:\d+: /, '') || err;

async function preparar(db) {
  await db.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
  const correo = async (mid, asunto) => Number(await db.valor(`SELECT email_id FROM mail.upsert_email(${lit({ provider: 'gmail', account: CUENTA,
    message_id: mid, subject: asunto, from_addr: 'envios@proveedor.example.test', has_attachments: true, received_at: new Date().toISOString() })}::jsonb);`, 'mail_app'));
  return correo;
}
const adjunto = (parte, n, extra = {}) => ({ part_index: parte, filename: `fake-${parte}.pdf`, declared_mime: 'application/pdf', detected_mime: 'application/pdf',
  size_bytes: 1000 + n, sha256: sha(n), storage_path: `${sha(n)}.bin`, ...extra });

async function main(db, antes) {
  let r;
  const sql = (texto, rol) => db.sql(texto, rol);
  const app = (texto) => sql(texto, 'mail_app');
  const filas = async (q, p, rol = 'mail_app') => {
    const r = await sql(`SELECT coalesce(json_agg(x), '[]') FROM (\n${conParam(q, p)}\n) x;`, rol);
    if (!r.ok) throw new Error(`${q.split('\n')[0]}: ${r.err}`);
    return JSON.parse(r.out);
  };
  const ejecutar = async (q, p) => {
    const r = await app(`${conParam(q, p)};`);
    if (!r.ok) throw new Error(`${q.split('\n').pop()}: ${r.err}`);
    return r.out;
  };
  const fila = async (id) => JSON.parse(await db.valor(`SELECT row_to_json(x) FROM (SELECT status, status_reason, av_engine, av_signature, av_scanned_at IS NOT NULL AS veredicto,
    storage_path, sha256, attempts, mail.attachment_forwardable(status, av_scanned_at) AS apto FROM mail.attachments WHERE id = ${id}) x;`));
  const idDe = (email, parte) => db.valor(`SELECT id FROM mail.attachments WHERE email_id = ${email} AND part_index = ${parte};`).then(Number);

  ok((await db.valor(`SELECT count(*) FROM mail.schema_migrations WHERE version = '${MIGRACION}';`)) === '1',
    `base ${db.base} con init.sql y ${db.migraciones.length} migraciones (${db.migraciones.map((m) => m.slice(0, 3)).join(', ')}), 019 registrada`);

  console.log('\n## Rol mail_av, funciones y trigger');
  const rol = await db.valor(`SELECT rolcanlogin || ' ' || rolsuper || ' ' || pg_has_role('mail_av', 'mail_app', 'MEMBER') || ' ' || pg_has_role('mail_av', 'mail_reader', 'MEMBER')
    || ' ' || pg_has_role('mail_app', 'mail_av', 'MEMBER') || ' ' || pg_has_role('mail_reader', 'mail_av', 'MEMBER') FROM pg_roles WHERE rolname = 'mail_av';`);
  ok(rol === 'false false false false false false', `mail_av sin login ni superusuario; no es miembro de mail_app ni de mail_reader, ni ellos de mail_av (${rol})`);
  for (const f of ['mail.finish_attachment(jsonb)', 'mail.reuse_clean_scan(bigint)']) {
    const a = await db.valor(`SELECT prosecdef || ' ' || pg_get_userbyid(proowner) || ' ' || array_to_string(proconfig, ',') || ' ' || has_function_privilege('mail_app', oid, 'EXECUTE')
      || ' ' || has_function_privilege('mail_reader', oid, 'EXECUTE') FROM pg_proc WHERE oid = '${f}'::regprocedure;`);
    ok(a === 'true mail_av search_path=mail, pg_temp true false', `${f}: SECURITY DEFINER de mail_av, search_path fijo; la ejecuta mail_app y no mail_reader (${a})`);
  }
  const tablas = await db.valor(`SELECT string_agg(c.relname || ':' || concat_ws('/', CASE WHEN has_table_privilege('mail_av', c.oid, 'SELECT') THEN 'S' END,
      CASE WHEN has_table_privilege('mail_av', c.oid, 'INSERT') THEN 'I' END, CASE WHEN has_table_privilege('mail_av', c.oid, 'UPDATE') THEN 'U' END,
      CASE WHEN has_table_privilege('mail_av', c.oid, 'DELETE') THEN 'D' END), ', ' ORDER BY c.relname)
    FROM pg_class c WHERE c.relnamespace = 'mail'::regnamespace AND c.relkind IN ('r', 'v', 'p')
     AND (has_table_privilege('mail_av', c.oid, 'SELECT') OR has_table_privilege('mail_av', c.oid, 'INSERT') OR has_table_privilege('mail_av', c.oid, 'UPDATE')
          OR has_table_privilege('mail_av', c.oid, 'DELETE'));`);
  ok(tablas === 'actions:S/U, attachments:S/U, notifications:I', `tablas de mail con permisos de mail_av: ${tablas}`);
  const columnas = await db.valor(`SELECT string_agg(c.relname || '.' || a.attname, ',' ORDER BY c.relname, a.attname) FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relnamespace = 'mail'::regnamespace AND c.relkind IN ('r', 'v', 'p') AND NOT has_table_privilege('mail_av', c.oid, 'SELECT')
       AND has_column_privilege('mail_av', c.oid, a.attname, 'SELECT');`);
  ok(columnas === 'accounts.address,accounts.kind,accounts.provider,emails.account,emails.id,emails.provider,notifications.message,notifications.rule',
    `columnas que lee mail_av por los triggers de la 009 (sin cuerpo, asunto ni remitente): ${columnas}`);
  const m365 = await db.valor(`SELECT string_agg(p.proname || ':' || has_function_privilege('mail_av', p.oid, 'EXECUTE'), ',' ORDER BY p.proname) FROM pg_proc p
     WHERE p.pronamespace = 'mail'::regnamespace AND p.proname IN ('m365_forward_reason', 'alert_m365_forward', 'cancel_m365_forwards');`);
  ok(m365 === 'alert_m365_forward:true,cancel_m365_forwards:false,m365_forward_reason:true', `funciones M365 que ejecuta mail_av: ${m365}`);
  const trig = await db.valor(`SELECT string_agg(a.attname, ',' ORDER BY a.attname) FROM pg_trigger t
    JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr) WHERE t.tgname = 'attachments_guard';`);
  ok(trig === 'av_engine,av_scanned_at,av_signature,email_id,part_index,sha256,size_bytes,status,storage_path', `attachments_guard salta con INSERT y con UPDATE de ${trig}`);

  console.log('\n## mail_app no puede dejar un adjunto apto para reenviar a mano (hallazgo 3)');
  const correo = await preparar(db);
  const eA = await correo('v337-a', 'Saltarse el antivirus');
  await ejecutar(Q.registrar, { email_id: eA, parts: 4, attachments: [adjunto(0, 1), adjunto(1, 2), adjunto(2, 3, { is_inline: true, reason: 'tracking_pixel', declared_mime: 'image/gif', detected_mime: 'image/gif' }), adjunto(3, 4)] });
  await db.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES ('gmail', '${CUENTA}', ${eA}, 'forward', '{"to":["contabilidad@empresa.example.test"]}', 'rule', 'fake-337');`);
  const [a0, a1, a2, a3] = await Promise.all([0, 1, 2, 3].map((p) => idDe(eA, p)));
  const intento = async (texto, sentencia, id) => {
    const antesFila = id ? await fila(id) : null;
    const r = await app(sentencia);
    const despues = id ? await fila(id) : null;
    ok(!r.ok && (!id || JSON.stringify(antesFila) === JSON.stringify(despues)), `${texto}: ${r.ok ? 'PERMITIDO' : limpiar(r.err)}`, JSON.stringify(despues));
  };
  r = await app(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${a0};`);
  ok(r.ok, 'pending -> scanning a mano sigue permitido (no da aptitud; es lo que hace claim_attachments)', r.err);
  await intento('scanning -> clean sin veredicto (el caso de la issue)', `UPDATE mail.attachments SET status = 'clean' WHERE id = ${a0};`, a0);
  await intento('scanning -> clean anotando a mano motor y fecha', `UPDATE mail.attachments SET status = 'clean', av_engine = '${MOTOR}', av_scanned_at = now() WHERE id = ${a0};`, a0);
  await intento('pending -> skipped con av_scanned_at (apto desde la 007)', `UPDATE mail.attachments SET status = 'skipped', av_scanned_at = now() WHERE id = ${a1};`, a1);
  await intento('pending -> extracting', `UPDATE mail.attachments SET status = 'extracting' WHERE id = ${a1};`, a1);
  await intento('pending -> extracted', `UPDATE mail.attachments SET status = 'extracted', extracted_text = 'x' WHERE id = ${a1};`, a1);
  await intento('rellenar av_scanned_at de una inline filtrada sin escanear', `UPDATE mail.attachments SET av_scanned_at = now() WHERE id = ${a2};`, a2);
  await intento('inline filtrada pending -> skipped con av_scanned_at', `UPDATE mail.attachments SET status = 'skipped', av_scanned_at = now() WHERE id = ${a2};`, a2);
  await intento('INSERT de un adjunto skipped con av_scanned_at', `INSERT INTO mail.attachments (email_id, part_index, filename, size_bytes, sha256, status, av_scanned_at)
    VALUES (${eA}, 9, 'colado.pdf', 10, '${sha(99)}', 'skipped', now());`);
  await intento('INSERT de un adjunto con av_engine', `INSERT INTO mail.attachments (email_id, part_index, filename, size_bytes, sha256, status, av_engine)
    VALUES (${eA}, 9, 'colado.pdf', 10, '${sha(99)}', 'pending', '${MOTOR}');`);
  const seguros = await db.valor(`SELECT mail.attachments_safe(${eA}) || ' ' || (SELECT count(*) FROM mail.claim_actions(20));`, 'mail_app');
  ok(seguros === 'false 0', `el correo sigue sin poder reenviarse: attachments_safe false y claim_actions no reclama su forward (${seguros})`);

  console.log('\n## El flujo real de 08, 09 y 10 sigue funcionando (consultas de los workflows, como mail_app)');
  await app(`UPDATE mail.attachments SET status = 'pending' WHERE id = ${a0};`);
  const eB = await correo('v337-b', 'Mismo PDF en otro correo');
  await ejecutar(Q.registrar, { email_id: eB, parts: 1, attachments: [adjunto(0, 1)] });
  await db.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES ('gmail', '${CUENTA}', ${eB}, 'forward', '{"to":["contabilidad@empresa.example.test"]}', 'rule', 'fake-337');`);
  const b0 = await idDe(eB, 0);
  let reservados = await filas(Q.reservar09, '10');
  ok(reservados.map((x) => x.id).sort((x, y) => x - y).join(',') === [a0, a1, a2, a3, b0].sort((x, y) => x - y).join(','),
    `09 "Reservar adjuntos": reserva los 5 adjuntos pending (${reservados.map((x) => x.id).join(', ')})`);
  await ejecutar(Q.cerrar09, { id: a0, status: 'clean', av_engine: MOTOR });
  let f = await fila(a0);
  ok(f.status === 'clean' && f.veredicto && f.av_engine === MOTOR && f.apto, `09 "Cerrar adjunto" clean: clean con motor y fecha del veredicto (${JSON.stringify(f)})`);
  await ejecutar(Q.cerrar09, { id: a1, status: 'infected', av_engine: MOTOR, av_signature: 'Eicar-Test-Signature' });
  f = await fila(a1);
  const bloqueo = await db.valor(`SELECT status || ' ' || attempts || ' ' || last_error FROM mail.actions WHERE email_id = ${eA};`);
  ok(f.status === 'infected' && f.av_signature === 'Eicar-Test-Signature' && /^error 99 bloqueado por antivirus$/.test(bloqueo)
    && (await db.valor(`SELECT count(*) FROM mail.notifications WHERE email_id = ${eA} AND rule = 'antivirus';`)) === '1',
  `09 "Cerrar adjunto" infected: firma, alerta antivirus y forward del correo bloqueado (${bloqueo})`);
  await ejecutar(Q.cerrar09, { id: a2, status: 'clean', av_engine: MOTOR });
  f = await fila(a2);
  ok(f.status === 'skipped' && f.status_reason === 'tracking_pixel' && f.veredicto && f.apto, `09 inline filtrada limpia: skipped con su motivo y veredicto (${JSON.stringify(f)})`);
  await ejecutar(Q.cerrar09, { id: a3, status: 'deferred', error: 'antivirus caido (fake)' });
  f = await fila(a3);
  ok(f.status === 'pending' && f.attempts === 0 && !f.veredicto, `09 deferred: vuelve a pending sin gastar el intento (${JSON.stringify(f)})`);
  const reutilizado = await ejecutar(Q.reutilizar09, String(b0));
  f = await fila(b0);
  ok(reutilizado === 't' && f.status === 'clean' && f.status_reason === 'dedupe_24h' && f.av_engine === MOTOR && f.veredicto,
    `09 "Reutilizar veredicto": el mismo PDF en otro correo queda clean dedupe_24h con el veredicto copiado (${JSON.stringify(f)})`);
  const porNeutralizar = await filas(Q.neutralizar09);
  for (const x of porNeutralizar) await ejecutar('SELECT mail.attachment_neutralized($1::bigint)', String(x.id));
  ok(porNeutralizar.map((x) => x.id).sort((x, y) => x - y).join(',') === [a1, a2].sort((x, y) => x - y).join(',')
    && (await fila(a1)).storage_path === null && (await fila(a2)).storage_path === null,
  `09 "Por neutralizar" y attachment_neutralized: vacían el binario del infectado y de la inline filtrada (${porNeutralizar.map((x) => x.id).join(', ')})`);

  reservados = await filas(Q.reservar10, '10');
  ok(reservados.map((x) => x.id).sort((x, y) => x - y).join(',') === [a0, b0].sort((x, y) => x - y).join(','), `10 "Reservar adjuntos": clean -> extracting (${reservados.map((x) => x.id).join(', ')})`);
  await ejecutar(Q.cerrar10, { id: a0, status: 'extracted', extraction_method: 'tika', extracted_text: 'Texto fake del PDF', pages: 1 });
  await ejecutar(Q.cerrar10, { id: b0, status: 'deferred', error: 'tika caido (fake)' });
  const fb = await fila(b0);
  ok((await fila(a0)).status === 'extracted' && fb.status === 'clean' && fb.apto, `10 "Cerrar adjunto": extracted y deferred (extracting -> clean) como antes`);
  await filas(Q.reservar10, '10');
  const texto = await ejecutar(Q.reutilizar10, String(b0));
  ok(texto === 't' && (await fila(b0)).status === 'extracted', '10 "Reutilizar texto": el segundo PDF copia el texto (extracted dedupe_sha256)');
  const reclamadas = JSON.parse(await db.valor("SELECT coalesce(json_agg(email->>'id'), '[]') FROM mail.claim_actions(20);", 'mail_app'));
  ok(reclamadas.length === 1 && Number(reclamadas[0]) === eB, `claim_actions reclama solo el forward del correo limpio ${eB}, no el del infectado ${eA} (reclamados: ${reclamadas.join(', ')})`);

  console.log('\n## mail_app no puede cambiar a qué binario apunta un veredicto');
  await intento('cambiar storage_path de un adjunto limpio a otro archivo', `UPDATE mail.attachments SET storage_path = '${sha(66)}.bin' WHERE id = ${b0};`, b0);
  await intento('cambiar el sha256 de un adjunto limpio', `UPDATE mail.attachments SET sha256 = '${sha(66)}' WHERE id = ${b0};`, b0);
  await intento('mover un adjunto limpio a otro correo', `UPDATE mail.attachments SET email_id = ${eA}, part_index = 7 WHERE id = ${b0};`, b0);
  await intento('cambiar el tamaño de un adjunto limpio', `UPDATE mail.attachments SET size_bytes = 1 WHERE id = ${b0};`, b0);
  r = await app(`UPDATE mail.attachments SET storage_path = NULL WHERE id = ${b0};`);
  ok(r.ok && (await fila(b0)).storage_path === null, 'vaciar storage_path sigue permitido (retención de binarios, #376)', r.err);

  console.log('\n## Transiciones de los PR abiertos de OCR, visión y retención (#502, #511, #376), como mail_app');
  const eC = await correo('v337-c', 'PDF escaneado fake');
  await ejecutar(Q.registrar, { email_id: eC, parts: 2, attachments: [adjunto(0, 10), adjunto(1, 11)] });
  await filas(Q.reservar09, '10');
  const [c0, c1] = await Promise.all([0, 1].map((p) => idDe(eC, p)));
  for (const id of [c0, c1]) await ejecutar(Q.cerrar09, { id, status: 'clean', av_engine: MOTOR });
  const pasos = [
    ['clean pending_ocr -> extracting ocr_en_curso (claim del OCR)', `UPDATE mail.attachments SET status_reason = 'pending_ocr' WHERE id = ${c0}; UPDATE mail.attachments SET status = 'extracting', status_reason = 'ocr_en_curso', attempts = attempts + 1 WHERE id = ${c0};`],
    ['extracting -> clean pending_ocr (OCR aplazado)', `UPDATE mail.attachments SET status = 'clean', status_reason = 'pending_ocr' WHERE id = ${c0};`],
    ['clean -> skipped limite_vision (visión, #511)', `UPDATE mail.attachments SET status = 'skipped', status_reason = 'limite_vision' WHERE id = ${c0};`],
    ['clean -> extracting -> error ocr_fallido', `UPDATE mail.attachments SET status = 'extracting' WHERE id = ${c1}; UPDATE mail.attachments SET status = 'error', status_reason = 'ocr_fallido' WHERE id = ${c1};`],
  ];
  for (const [texto, sentencia] of pasos) {
    r = await app(sentencia);
    ok(r.ok, `${texto}: permitido`, r.err);
  }
  f = await fila(c0);
  ok(f.status === 'skipped' && f.apto && f.veredicto, `  el skipped por límite de visión conserva el veredicto y sigue apto (${JSON.stringify(f)})`);
  await intento('error -> clean a mano', `UPDATE mail.attachments SET status = 'clean' WHERE id = ${c1};`, c1);

  console.log('\n## 09 cierra infected y unscannable con un forward pendiente (triggers de la política M365, 009)');
  const forwardDe = (email) => db.valor(`SELECT status || ' ' || attempts || ' ' || last_error FROM mail.actions WHERE email_id = ${email} AND action = 'forward';`);
  const alertas = (email, regla) => db.valor(`SELECT count(*) FROM mail.notifications WHERE email_id = ${email} AND rule = '${regla}';`).then(Number);
  const conForward = async (email, n) => {
    await ejecutar(Q.registrar, { email_id: email, parts: 1, attachments: [adjunto(0, n)] });
    const id = await idDe(email, 0);
    await app(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${id};`);
    return id;
  };
  const eU = await correo('v337-u', 'Adjunto cifrado con reenvío');
  const u0 = await conForward(eU, 30);
  await db.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES ('gmail', '${CUENTA}', ${eU}, 'forward', '{"to":["contabilidad@empresa.example.test"]}', 'rule', 'fake-337');`);
  r = await app(`${conParam(Q.cerrar09, { id: u0, status: 'unscannable', reason: 'encrypted' })};`);
  f = await fila(u0);
  const fwdU = await forwardDe(eU);
  ok(r.ok && f.status === 'unscannable' && f.veredicto && /^error 99 bloqueado por antivirus$/.test(fwdU) && (await alertas(eU, 'antivirus')) === 1,
    `cuenta personal, unscannable: cierra con veredicto, alerta antivirus y forward bloqueado (${fwdU})`, r.err || JSON.stringify(f));
  const M365 = 'fake.m365-337@example.test';
  await db.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('outlook', '${M365}', 'm365');`);
  const eM = Number(await db.valor(`SELECT email_id FROM mail.upsert_email(${lit({ provider: 'outlook', account: M365, account_kind: 'm365', message_id: 'v337-m',
    subject: 'EICAR en m365', from_addr: 'envios@proveedor.example.test', has_attachments: true, received_at: new Date().toISOString() })}::jsonb);`, 'mail_app'));
  const m0 = await conForward(eM, 31);
  // Un forward m365 pendiente de antes de la 009: hoy el trigger ya no deja insertarlo.
  await db.valor(`SET session_replication_role = replica;
INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES ('outlook', '${M365}', ${eM}, 'forward', '{"to":["externo@otra.example.test"]}', 'rule', 'fake-337');
RESET session_replication_role;`);
  r = await app(`${conParam(Q.cerrar09, { id: m0, status: 'infected', av_engine: MOTOR, av_signature: 'Eicar-Test-Signature' })};`);
  f = await fila(m0);
  const fwdM = await forwardDe(eM);
  ok(r.ok && f.status === 'infected' && f.av_signature === 'Eicar-Test-Signature' && /^error 99 bloqueado: política M365/.test(fwdM)
    && (await alertas(eM, 'antivirus')) === 1 && (await alertas(eM, 'politica_m365')) === 1,
  `cuenta m365, infected: cierra con firma, alerta antivirus, forward cerrado por la política M365 y su alerta (${fwdM})`, r.err || JSON.stringify(f));
  const porNeutralizar2 = (await filas(Q.neutralizar09)).map((x) => x.id);
  ok(porNeutralizar2.includes(m0), `09 "Por neutralizar" incluye el infectado de m365 (${porNeutralizar2.join(', ')})`);

  console.log('\n## El superusuario (migraciones y restauraciones) y mail_reader');
  r = await sql(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${a3}; UPDATE mail.attachments SET status = 'clean', av_engine = '${MOTOR}', av_scanned_at = now() WHERE id = ${a3};`);
  ok(r.ok && (await fila(a3)).apto, 'el superusuario sí puede fijar un veredicto (migraciones, datos de prueba, restauraciones)', r.err);
  const lector = await sql(`SELECT mail.finish_attachment(${lit({ id: c1, status: 'clean' })}::jsonb);`, 'mail_reader');
  ok(!lector.ok && /permission denied/.test(lector.err), `mail_reader no ejecuta finish_attachment: ${limpiar(lector.err)}`);

  console.log('\n## Reproducción del hallazgo en una base sin la 019');
  const correoAntes = await preparar(antes);
  const eX = await correoAntes('v337-x', 'Sin 019');
  await antes.valor(`SELECT mail.register_attachments(${lit({ email_id: eX, attachments: [adjunto(0, 20), adjunto(1, 21)] })}::jsonb);`, 'mail_app');
  r = await antes.sql(`UPDATE mail.attachments SET status = 'scanning' WHERE email_id = ${eX} AND part_index = 0;
UPDATE mail.attachments SET status = 'clean' WHERE email_id = ${eX} AND part_index = 0;
UPDATE mail.attachments SET status = 'skipped', av_scanned_at = now() WHERE email_id = ${eX} AND part_index = 1;
SELECT mail.attachments_safe(${eX});`, 'mail_app');
  ok(r.ok && r.out === 't', `sin la 019, mail_app dejaba el correo apto para reenviar sin antivirus (scanning -> clean y skipped con av_scanned_at): attachments_safe ${r.out || r.err}`);

  console.log('\n## La 019 se puede volver a ejecutar');
  const cuerpo = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', `${MIGRACION}.sql`), 'utf8');
  r = await sql(`BEGIN;\n${cuerpo}\nCOMMIT;`);
  ok(r.ok && (await db.valor("SELECT count(*) FROM pg_trigger WHERE tgname = 'attachments_guard';")) === '1', 'segunda ejecución sin errores, con un solo trigger', r.err);
  ok(!/019: \d+ adjuntos aptos/.test(r.err), 'sin el aviso de adjuntos aptos sin veredicto: todos los de la prueba lo tienen', r.err);
  await db.valor(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${c1};
UPDATE mail.attachments SET status = 'clean', av_scanned_at = NULL WHERE id = ${c1};`);
  r = await sql(`BEGIN;\n${cuerpo}\nROLLBACK;`);
  const aviso = (r.err.match(/NOTICE:.*$/m) || [''])[0];
  ok(r.ok && /019: 1 adjuntos aptos para reenviar sin av_scanned_at/.test(aviso) && (await fila(c1)).status === 'clean',
    `con un adjunto apto sin veredicto (puesto por el superusuario, como un cambio a mano antiguo), la migración avisa y no lo toca: ${aviso}`, r.err);
}

(async () => {
  const t = Date.now();
  let db = null;
  let antes = null;
  try {
    db = await E.crearBase('veredicto-337', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
    antes = await E.crearBase('veredicto-337-antes', { migraciones: db.migraciones.filter((m) => !m.startsWith(MIGRACION)), log: (x) => console.log(`      ${x}`) });
    // Esta prueba reenvía: activa los reenvíos (D35, #659) como haría el usuario con scripts/reenvios.ps1 -Activar.
    for (const b of [db, antes]) await b.valor(REENVIOS.ACTIVAR);
    await main(db, antes);
  } catch (e) {
    fallos++;
    console.log(`FALLO ${e.stack || e.message}`);
  } finally {
    for (const b of [db, antes]) {
      if (!b) continue;
      const nombre = await E.borrarBase(b).catch((e) => { fallos++; console.log(`FALLO borrar ${b.base}: ${e.message}`); return null; });
      if (nombre) console.log(`      base ${nombre} borrada con sus roles`);
    }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
