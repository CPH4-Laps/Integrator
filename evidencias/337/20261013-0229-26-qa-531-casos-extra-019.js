'use strict';
// QA #531 (migración 019, #337 hallazgo 3): casos propios sobre la fusión con develop, en el entorno compartido
// (tests/lib/entorno-compartido.js: bases t_* propias en el Postgres de mailhub-pruebas). Solo datos fake example.test.
// Uso: scripts\turno-prueba.ps1 -Agente qa-mailhub-531 -- node %TEMP%\qa531\qa531-extra.js <raiz-del-worktree>
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(process.argv[2]);
const E = require(path.join(RAIZ, 'tests', 'lib', 'entorno-compartido'));
const CUENTA = 'qa.adjuntos531@example.test';
const MOTOR = 'ClamAV 1.5.4/27800/Fake';
let fallos = 0;
// QA531_FORWARD_DESPUES=1: los forward se crean después de cerrar los infected/unscannable (esquiva el fallo con la 009 para probar el resto).
const DESPUES = process.env.QA531_FORWARD_DESPUES === '1';
const ok = (c, t, d) => { if (!c) fallos++; console.log(`${c ? 'ok   ' : 'FALLO'} ${t}${!c && d ? `\n      ${String(d).trim().replace(/\n/g, '\n      ')}` : ''}`); };
const nota = (t) => console.log(`INFO  ${t}`);
const err1 = (e) => (e || '').split('\n').find((l) => /ERROR/.test(l))?.replace(/^psql:<stdin>:\d+: /, '') || (e || '').trim();
const lit = (v) => `$j$${typeof v === 'string' ? v : JSON.stringify(v)}$j$`;
const conParam = (q, p) => (p === undefined ? q : q.replace(/\$1\b/g, `${lit(p)}::text`));
const sha = (n) => n.toString(16).padStart(64, '0');
const nodo = (archivo, nombre) => {
  const wf = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8'));
  return wf.nodes.find((n) => n.name === nombre).parameters.query.trim().replace(/;\s*$/, '');
};
const Q = {
  registrar: nodo('08-guardar-adjuntos.json', 'Registrar adjunto'),
  reservar09: nodo('09-antivirus-adjuntos.json', 'Reservar adjuntos'),
  cerrar09: nodo('09-antivirus-adjuntos.json', 'Cerrar adjunto'),
  reutilizar09: nodo('09-antivirus-adjuntos.json', 'Reutilizar veredicto'),
  reservar10: nodo('10-extraer-contenido.json', 'Reservar adjuntos'),
  cerrar10: nodo('10-extraer-contenido.json', 'Cerrar adjunto'),
  reutilizar10: nodo('10-extraer-contenido.json', 'Reutilizar texto'),
  reservarOcr: nodo('10-extraer-contenido.json', 'Reservar escaneos'),
  cerrarOcr: nodo('10-extraer-contenido.json', 'Cerrar OCR'),
  vencidos14: nodo('14-retencion-adjuntos.json', 'Buscar binarios vencidos'),
  anotar14: nodo('14-retencion-adjuntos.json', 'Anotar neutralizado'),
};

let db = null;
let rest = null;
async function main() {
  db = await E.crearBase('qa531', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
  const app = (t) => db.sql(t, 'mail_app');
  const filas = async (q, p) => {
    const r = await app(`SELECT coalesce(json_agg(x), '[]') FROM (\n${conParam(q, p)}\n) x;`);
    if (!r.ok) throw new Error(`${q.split('\n').pop()}: ${r.err}`);
    return JSON.parse(r.out);
  };
  const ej = async (q, p) => { const r = await app(`${conParam(q, p)};`); if (!r.ok) throw new Error(`${q.split('\n').pop()}: ${r.err}`); return r.out; };
  const fila = async (id) => JSON.parse(await db.valor(`SELECT row_to_json(x) FROM (SELECT status, status_reason, av_scanned_at IS NOT NULL AS veredicto,
    storage_path, binary_purged_at IS NOT NULL AS purgado, attempts, mail.attachment_forwardable(status, av_scanned_at) AS apto FROM mail.attachments WHERE id = ${id}) x;`));
  const idDe = async (e, p) => Number(await db.valor(`SELECT id FROM mail.attachments WHERE email_id = ${e} AND part_index = ${p};`));
  const negado = async (texto, sentencia, id, patron) => {
    const antes = id ? JSON.stringify(await fila(id)) : null;
    const r = await app(sentencia);
    const despues = id ? JSON.stringify(await fila(id)) : null;
    ok(!r.ok && antes === despues && (!patron || patron.test(r.err)), `${texto}: ${r.ok ? 'PERMITIDO' : err1(r.err)}`, despues);
  };

  console.log(`ok    base ${db.base}: init.sql + ${db.migraciones.length} migraciones (${db.migraciones.map((m) => m.slice(0, 3)).join(', ')})`);
  ok(db.migraciones.indexOf('019-veredicto-antivirus-protegido.sql') === db.migraciones.length - 1
    && db.migraciones.includes('011-retencion-adjuntos.sql') && db.migraciones.includes('016-ocr-glm.sql'),
  'la 019 se aplica la última, después de la 011 (#376), la 016 (#502) y la 018');

  console.log('\n## 1. Permisos, dueños y miembros');
  const acl = JSON.parse(await db.valor(`SELECT json_agg(json_build_object('f', oid::regprocedure::text, 'acl', proacl::text,
      'app', has_function_privilege('mail_app', oid, 'EXECUTE'), 'lector', has_function_privilege('mail_reader', oid, 'EXECUTE'),
      'ia', has_function_privilege('mail_ai', oid, 'EXECUTE'))) FROM pg_proc
    WHERE oid IN ('mail.finish_attachment(jsonb)'::regprocedure, 'mail.reuse_clean_scan(bigint)'::regprocedure);`));
  for (const a of acl) {
    ok(a.app && !a.lector && !a.ia && !/(^|[{,])=X/.test(a.acl || ''), `${a.f}: EXECUTE solo para mail_app (y su dueño mail_av); ni PUBLIC, ni mail_reader, ni mail_ai (${a.acl})`);
  }
  const miembros = await db.valor(`SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE r.rolname = 'mail_av';`);
  ok(miembros === '0', `mail_av no tiene miembros: nadie puede hacer SET ROLE mail_av (${miembros})`);
  const invoker = await db.valor(`SELECT string_agg(p.proname || ':' || p.prosecdef || ':' || pg_get_userbyid(p.proowner), ', ' ORDER BY p.proname) FROM pg_proc p
    WHERE p.pronamespace = 'mail'::regnamespace AND p.proname IN ('finish_scan', 'finish_extraction', 'finish_ocr', 'claim_ocr', 'claim_extraction', 'claim_attachments',
      'register_attachments', 'attachment_neutralized', 'expired_attachment_files', 'attachment_file_purged', 'reuse_extraction');`);
  ok(!/:true:/.test(invoker), `las demás funciones de adjuntos siguen INVOKER (no heredan los permisos de mail_av): ${invoker}`);
  const definer = await db.valor(`SELECT string_agg(oid::regprocedure::text || '@' || pg_get_userbyid(proowner), ', ' ORDER BY 1) FROM pg_proc
    WHERE pronamespace = 'mail'::regnamespace AND prosecdef;`);
  nota(`funciones SECURITY DEFINER de mail tras la 019: ${definer}`);
  const conf = await db.valor(`SELECT count(*) FROM pg_proc WHERE pronamespace = 'mail'::regnamespace AND prosecdef
    AND NOT coalesce(proconfig::text LIKE '%search_path=mail, pg_temp%', false);`);
  ok(conf === '0', `todas las SECURITY DEFINER de mail fijan search_path = mail, pg_temp (${conf} sin fijar)`);
  ok((await db.valor("SELECT has_table_privilege('mail_app', 'mail.attachments', 'DELETE')::text || has_table_privilege('mail_app', 'mail.attachments', 'TRUNCATE')::text;")) === 'falsefalse',
    'mail_app no tiene DELETE ni TRUNCATE en mail.attachments (no puede borrar el adjunto infectado de un correo)');
  const otros = await db.valor(`SELECT coalesce(string_agg(tgname || '@' || tgrelid::regclass, ', '), '') FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN
    ('mail.attachments'::regclass, 'mail.actions'::regclass, 'mail.notifications'::regclass);`);
  nota(`triggers en attachments, actions y notifications (corren como mail_av dentro de las funciones): ${otros}`);

  console.log('\n## 2. Flujo real 08 -> 09 -> 10 (Tika) -> OCR (016) -> retención (011), como mail_app con las consultas de los workflows');
  await db.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
  const correo = async (mid) => Number(await db.valor(`SELECT email_id FROM mail.upsert_email(${lit({ provider: 'gmail', account: CUENTA, message_id: mid,
    subject: `Fake ${mid}`, from_addr: 'envios@proveedor.example.test', has_attachments: true, received_at: new Date().toISOString() })}::jsonb);`, 'mail_app'));
  const adj = (p, n) => ({ part_index: p, filename: `fake-${p}.pdf`, declared_mime: 'application/pdf', detected_mime: 'application/pdf', size_bytes: 2000 + n, sha256: sha(5310 + n), storage_path: `${sha(5310 + n)}.bin` });
  const eA = await correo('qa531-a');
  await ej(Q.registrar, { email_id: eA, parts: 6, attachments: [0, 1, 2, 3, 4, 5].map((p) => adj(p, p)) });
  const fwdA = () => db.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES ('gmail', '${CUENTA}', ${eA}, 'forward', '{"to":["conta@empresa.example.test"]}', 'rule', 'qa-531');`);
  if (!DESPUES) await fwdA();
  const A = await Promise.all([0, 1, 2, 3, 4, 5].map((p) => idDe(eA, p)));
  const r09 = await filas(Q.reservar09, '20');
  ok(r09.length === 6, `09 Reservar adjuntos: ${r09.length} pending -> scanning`);
  for (const id of A.slice(0, 5)) await ej(Q.cerrar09, { id, status: 'clean', av_engine: MOTOR });
  await ej(Q.cerrar09, { id: A[5], status: 'unscannable', reason: 'cifrado', av_engine: MOTOR });
  if (DESPUES) await fwdA();
  ok((await fila(A[0])).apto && (await fila(A[5])).status === 'unscannable', '09 Cerrar adjunto (finish_scan -> finish_attachment DEFINER): 5 clean y 1 unscannable');

  const r10 = await filas(Q.reservar10, '20');
  ok(r10.length === 5, `10 Reservar adjuntos (claim_extraction): ${r10.length} clean -> extracting`);
  await ej(Q.cerrar10, { id: A[0], status: 'extracted', extraction_method: 'tika', extracted_text: 'Factura fake', pages: 1 });
  for (const id of [A[1], A[2], A[3]]) await ej(Q.cerrar10, { id, status: 'clean', reason: 'pending_ocr' });
  await ej(Q.cerrar10, { id: A[4], status: 'deferred', error: 'tika caido (fake)' });
  const f4 = await fila(A[4]);
  ok((await fila(A[0])).status === 'extracted' && (await fila(A[1])).status_reason === 'pending_ocr' && f4.status === 'clean' && f4.apto,
    '10 Cerrar adjunto (finish_extraction): extracted, clean/pending_ocr (escaneo) y deferred (extracting -> clean) permitidos');

  const ocr = await filas(Q.reservarOcr, { lote: 5, paginas: 40, por_pdf: 20, intentos: 2 });
  ok(ocr.map((x) => x.id).sort().join() === [A[1], A[2], A[3]].sort().join(), `OCR Reservar escaneos (claim_ocr): clean/pending_ocr -> extracting/ocr_en_curso (${ocr.map((x) => x.id).join(', ')})`);
  await ej(Q.cerrarOcr, { id: A[1], status: 'extracted', extraction_method: 'glm_ocr', extracted_text: 'Texto OCR fake', pages: 1 });
  await ej(Q.cerrarOcr, { id: A[2], status: 'deferred', error: 'ollama caido (fake)' });
  await ej(Q.cerrarOcr, { id: A[3], status: 'clean', error: 'pagina ilegible (fake)' });
  const [o1, o2, o3] = [await fila(A[1]), await fila(A[2]), await fila(A[3])];
  ok(o1.status === 'extracted' && o2.status === 'clean' && o2.status_reason === 'pending_ocr' && o3.status === 'clean' && o3.status_reason === 'pending_ocr' && o2.apto,
    `OCR Cerrar OCR (finish_ocr): extracted, deferred y clean vuelven a la cola como antes (${o2.status}/${o2.status_reason}, ${o3.status}/${o3.status_reason})`);
  await filas(Q.reservarOcr, { lote: 5, paginas: 40, por_pdf: 20, intentos: 2 });
  await ej(Q.cerrarOcr, { id: A[2], status: 'skipped', reason: 'imagen_ilegible', error: 'fake' });
  ok((await fila(A[2])).status === 'skipped' && (await fila(A[2])).apto, 'OCR skipped imagen_ilegible (finish_ocr -> finish_attachment): permitido y sigue apto (tiene veredicto)');
  await db.valor(`UPDATE mail.attachments SET updated_at = now() - interval '31 minutes' WHERE id = ${A[3]};`);
  await filas(Q.reservarOcr, { lote: 5, paginas: 40, por_pdf: 20, intentos: 2 });
  const o3b = await fila(A[3]);
  ok(o3b.status === 'error' && o3b.status_reason === 'ocr_fallido', `claim_ocr cierra como error/ocr_fallido el OCR atascado que agotó los intentos (${o3b.status}/${o3b.status_reason})`);
  await negado('error -> extracting a mano (ganaría aptitud)', `UPDATE mail.attachments SET status = 'extracting' WHERE id = ${A[3]};`, A[3], /sin veredicto del antivirus/);

  await filas(Q.reservar10, '20');
  const eB = await correo('qa531-b');
  await ej(Q.registrar, { email_id: eB, parts: 1, attachments: [adj(0, 0)] });
  const b0 = await idDe(eB, 0);
  await filas(Q.reservar09, '20');
  ok((await ej(Q.reutilizar09, String(b0))) === 't', '09 Reutilizar veredicto (reuse_clean_scan DEFINER): el mismo PDF en otro correo copia el veredicto');
  await filas(Q.reservar10, '20');
  ok((await ej(Q.reutilizar10, String(b0))) === 't' && (await fila(b0)).status === 'extracted', '10 Reutilizar texto (reuse_extraction): extracting -> extracted permitido');

  await db.valor(`UPDATE mail.attachments SET created_at = now() - interval '31 days' WHERE id IN (${A[0]}, ${b0});
                  UPDATE mail.attachments SET created_at = now() - interval '8 days' WHERE id = ${A[5]};`);
  const venc = await filas(Q.vencidos14);
  ok(venc.length === 2, `14 Buscar binarios vencidos (011): ${venc.map((v) => `${v.storage_path.slice(0, 8)}…=[${v.ids}]`).join(', ')}`);
  for (const v of venc) await ej(Q.anotar14, { storage_path: v.storage_path, ids: v.ids });
  const [p0, pb, p5] = [await fila(A[0]), await fila(b0), await fila(A[5])];
  ok(p0.storage_path === null && p0.purgado && pb.storage_path === null && pb.purgado && p5.storage_path === null && p5.purgado && p0.status === 'extracted',
    '14 Anotar neutralizado (attachment_file_purged, INVOKER como mail_app): storage_path NULL y binary_purged_at en el archivo compartido y en el unscannable; el estado no cambia');
  await negado('volver a poner una ruta en un adjunto ya vaciado', `UPDATE mail.attachments SET storage_path = '${sha(1)}.bin' WHERE id = ${A[0]};`, A[0], /la ruta solo puede vaciarse/);

  console.log('\n## 3. Intentos de salto que no cubre la prueba del PR (como mail_app)');
  const eC = await correo('qa531-c');
  await ej(Q.registrar, { email_id: eC, parts: 3, attachments: [adj(0, 40), adj(1, 41), adj(2, 42)] });
  const fwdC = () => db.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES ('gmail', '${CUENTA}', ${eC}, 'forward', '{"to":["conta@empresa.example.test"]}', 'rule', 'qa-531');`);
  if (!DESPUES) await fwdC();
  const C = await Promise.all([0, 1, 2].map((p) => idDe(eC, p)));
  await negado('finish_attachment clean sobre un adjunto pending', `SELECT mail.finish_attachment(${lit({ id: C[0], status: 'clean', av_engine: MOTOR })}::jsonb);`, C[0], /pending -> clean no permitida/);
  await negado('finish_ocr extracted sobre un adjunto pending', `SELECT mail.finish_ocr(${lit({ id: C[0], status: 'extracted', extracted_text: 'x' })}::jsonb);`, C[0]);
  await filas(Q.reservar09, '20');
  await negado('cambiar el sha256 de un adjunto en scanning al de un PDF limpio para que reuse_clean_scan copie su veredicto',
    `UPDATE mail.attachments SET sha256 = '${sha(5310)}', size_bytes = 2000 WHERE id = ${C[1]};`, C[1], /sha256/);
  ok((await ej(Q.reutilizar09, String(C[1]))) === 'f' && (await fila(C[1])).status === 'scanning', '  y reuse_clean_scan no encuentra veredicto que copiar: sigue en scanning');
  await ej(Q.cerrar09, { id: C[2], status: 'infected', av_engine: MOTOR, av_signature: 'Eicar-Test-Signature' });
  if (DESPUES) await fwdC();
  await ej(Q.cerrar09, { id: C[0], status: 'clean', av_engine: MOTOR });
  await ej(Q.cerrar09, { id: C[1], status: 'clean', av_engine: MOTOR });
  await negado('DELETE del adjunto infectado para que el correo parezca limpio', `DELETE FROM mail.attachments WHERE id = ${C[2]};`, C[2], /permission denied/);
  await negado('refrescar av_scanned_at de un adjunto limpio (alargaría la ventana de 24 h del dedupe)', `UPDATE mail.attachments SET av_scanned_at = now() + interval '1 day' WHERE id = ${C[0]};`, C[0], /solo el antivirus/);
  await negado('borrar la firma de un infectado', `UPDATE mail.attachments SET av_signature = NULL WHERE id = ${C[2]};`, C[2]);
  const desbloqueo = await app(`UPDATE mail.actions SET status = 'pending', attempts = 0, last_error = NULL WHERE email_id = ${eC};`);
  const recl = await db.valor(`SELECT count(*) FROM mail.claim_actions(20) c WHERE (c.email->>'id')::bigint = ${eC};`, 'mail_app');
  ok(desbloqueo.ok && recl === '0', `aunque mail_app vuelva a poner el forward en pending, claim_actions no lo reclama: el infectado sigue sin aptitud (${recl})`);
  await negado('SET ROLE mail_av', 'SET ROLE mail_av;', null, /permission denied/);
  await negado('ALTER FUNCTION finish_attachment SECURITY INVOKER', 'ALTER FUNCTION mail.finish_attachment(jsonb) SECURITY INVOKER;', null, /must be owner|debe ser dueño/);
  await negado('CREATE OR REPLACE de reuse_clean_scan', 'CREATE OR REPLACE FUNCTION mail.reuse_clean_scan(bigint) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;', null);
  const eD = await correo('qa531-d');
  await ej(Q.registrar, { email_id: eD, parts: 1, attachments: [adj(0, 50)] });
  const d0 = await idDe(eD, 0);
  await filas(Q.reservar09, '20');
  const forjado = await app(`SELECT mail.finish_scan(${lit({ id: d0, status: 'clean', av_engine: 'inventado' })}::jsonb);`);
  nota(`riesgo residual declarado en el PR: un mail_app comprometido aún puede cerrar con finish_scan un adjunto en scanning con un veredicto inventado (${forjado.ok ? 'permitido' : err1(forjado.err)})`);

  console.log('\n## 4. Copia y restauración como backup.ps1 (pg_dump -Fp -E UTF8) y restore.ps1 (psql -1 ON_ERROR_STOP)');
  const pgc = E.contenedor('postgres');
  const dump = spawnSync('docker', ['exec', pgc, 'pg_dump', '-U', 'prueba', '-d', db.base, '-E', 'UTF8', '-Fp'], { maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  const texto = dump.stdout.toString('utf8');
  ok(dump.status === 0 && /OWNER TO mail_av;/.test(texto) && /SECURITY DEFINER/.test(texto), `pg_dump de ${db.base}: ${Math.round(texto.length / 1024)} KiB, con OWNER TO mail_av y SECURITY DEFINER`, dump.stderr.toString());
  const nombreRest = `t_qa531rest_${crypto.randomBytes(4).toString('hex')}`;
  const meta = JSON.stringify({ pid: process.pid, agente: 'qa-mailhub-531', creada: new Date().toISOString(), nombre: 'qa531-restauracion', rama: path.basename(RAIZ) }).replace(/'/g, "''");
  const cr = spawnSync('docker', ['exec', '-i', pgc, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', 'postgres'], { input: `CREATE DATABASE ${nombreRest};\nCOMMENT ON DATABASE ${nombreRest} IS '${meta}';\n`, windowsHide: true });
  if (cr.status !== 0) throw new Error(`CREATE DATABASE: ${cr.stderr}`);
  rest = nombreRest;
  const rs = spawnSync('docker', ['exec', '-i', pgc, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1', '-U', 'prueba', '-d', nombreRest], { input: dump.stdout, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  ok(rs.status === 0, `restauración en ${nombreRest} en una sola transacción, sin errores`, rs.stderr.toString());
  const vr = (t) => { const r = spawnSync('docker', ['exec', '-i', '-e', 'PGCLIENTENCODING=UTF8', pgc, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', nombreRest], { input: t, windowsHide: true }); return { ok: r.status === 0, out: r.stdout.toString().trim(), err: r.stderr.toString() }; };
  const cat = vr(`SELECT string_agg(proname || ':' || prosecdef || ':' || pg_get_userbyid(proowner), ',' ORDER BY proname) FROM pg_proc WHERE pronamespace = 'mail'::regnamespace AND proname IN ('finish_attachment', 'reuse_clean_scan');
SELECT count(*) FROM pg_trigger WHERE tgname = 'attachments_guard' AND tgrelid = 'mail.attachments'::regclass;`);
  ok(cat.ok && cat.out === 'finish_attachment:true:mail_av,reuse_clean_scan:true:mail_av\n1', `tras restaurar: dueño mail_av, SECURITY DEFINER y el trigger (${cat.out.replace('\n', ' | ')})`, cat.err);
  const eR = Number(vr(`SELECT email_id FROM mail.attachments WHERE id = ${C[0]};`).out);
  const salto = vr(`SET ROLE mail_app;\nUPDATE mail.attachments SET status = 'pending' WHERE email_id = ${eR} AND status = 'clean';`);
  const reg = vr(`SET ROLE mail_app;\nSELECT mail.register_attachments(${lit({ email_id: eR, attachments: [{ ...adj(7, 70) }] })}::jsonb);
SELECT count(*) FROM mail.claim_attachments('pending', 'scanning', 5);`);
  const nuevo = vr(`SELECT id FROM mail.attachments WHERE email_id = ${eR} AND part_index = 7;`).out;
  const mano = vr(`SET ROLE mail_app;\nUPDATE mail.attachments SET status = 'clean' WHERE id = ${nuevo};`);
  const fin = vr(`SET ROLE mail_app;\nSELECT mail.finish_scan(${lit({ id: Number(nuevo), status: 'clean', av_engine: MOTOR })}::jsonb);\nSELECT status || ' ' || (av_scanned_at IS NOT NULL) FROM mail.attachments WHERE id = ${nuevo};`);
  ok(salto.ok && reg.ok && !mano.ok && /sin veredicto del antivirus/.test(mano.err) && fin.ok && fin.out.endsWith('clean true'),
    `en la base restaurada (SET ROLE mail_app): scanning -> clean a mano rechazado (${err1(mano.err)}) y finish_scan clean sigue funcionando (${fin.out.split('\n').pop()})`,
    `${salto.err}${reg.err}${fin.err}`);
}

(async () => {
  const t = Date.now();
  try {
    await main();
  } catch (e) {
    fallos++;
    console.log(`FALLO ${e.stack || e.message}`);
  } finally {
    for (const b of [db, rest]) {
      if (!b) continue;
      const n = await E.borrarBase(b).catch((e) => { fallos++; console.log(`FALLO borrar: ${e.message}`); return null; });
      if (n) console.log(`      base ${n} borrada`);
    }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
