#!/usr/bin/env node
// QA de #517 (Refs #337): comprobaciones propias de la migración 018 en el entorno de pruebas compartido.
// Bases t_* propias (se borran al final). Datos fake example.test. No toca el stack real.
// Uso: scripts\turno-prueba.ps1 -Agente qa-mailhub-517 -- node %TEMP%\qa517\qa517-extra.js <raiz-del-worktree>
'use strict';
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(process.argv[2] || '<repo>/Integrator-qa-517');
const E = require(path.join(RAIZ, 'tests', 'lib', 'entorno-compartido'));
const DIR = path.join(process.env.TEMP, 'qa517');
const MIG = '018-rol-ia-y-borradores-m365';
const M365 = 'fake.m365@example.test';
const GMAIL = 'fake.gmail@example.test';
const DUAL = 'fake.dual@example.test';
const SHA = (c) => c.repeat(64);
const lit = (o) => `$j$${JSON.stringify(o)}$j$`;
const leer = (f) => fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
const sinPyC = (q) => q.trim().replace(/;\s*$/, '');
const preparar = (q, p) => `PREPARE q(text) AS ${sinPyC(q)};\nEXECUTE q(${typeof p === 'string' ? `$j$${p}$j$` : lit(p)});`;
const linea = (s) => String(s || '').split('\n')[0].replace(/^psql:<stdin>:\d+: /, '');
let fallos = 0;
let info = 0;
function ok(c, texto, det) {
  if (!c) fallos++;
  console.log(`${c ? 'ok   ' : 'FALLO'} ${texto}${!c && det ? `\n      ${String(det).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
function nota(texto) { info++; console.log(`INFO  ${texto}`); }

const SNAP = `SELECT string_agg(x, E'\\n' ORDER BY x) FROM (
  SELECT 'tab:' || c.relname || ':' || coalesce(c.relacl::text, '-') AS x FROM pg_class c WHERE c.relnamespace = 'mail'::regnamespace
  UNION ALL SELECT 'col:' || c.relname || '.' || a.attname || ':' || a.attacl::text FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
     WHERE c.relnamespace = 'mail'::regnamespace AND a.attacl IS NOT NULL
  UNION ALL SELECT 'fn:' || p.oid::regprocedure || ':' || coalesce(p.proacl::text, 'PUBLIC') || ':' || p.prosecdef || ':' || pg_get_userbyid(p.proowner)
     || ':' || coalesce(array_to_string(p.proconfig, ','), '-') || ':' || md5(pg_get_functiondef(p.oid)) FROM pg_proc p WHERE p.pronamespace = 'mail'::regnamespace
  UNION ALL SELECT 'ns:' || nspname || ':' || coalesce(nspacl::text, '-') FROM pg_namespace WHERE nspname = 'mail'
) s;`;
// Las ACL nombran a los roles por base (<base>_app...) solo si se les concede algo directamente; se normaliza el prefijo.
const norm = (s, base) => String(s).split(base).join('<base>');
const sinIa = (s) => s.split('\n').map((l) => l.replace(/,?mail_ai=[a-zA-Z*]*\/[a-z_0-9]+/g, '').replace(/\{,/g, '{'))
  .filter((l) => !/^fn:mail\.(apply_ai_result|request_draft)\(jsonb\)/.test(l) && !/^col:.*:\{\}$/.test(l)).join('\n');

async function aplicar(db, f, texto) {
  return db.sql(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('${f}') ON CONFLICT DO NOTHING;\n${texto}\n;COMMIT;\n`);
}

async function main(B) {
  const todas = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => /^\d{3}-[a-z0-9][a-z0-9-]*\.sql$/.test(f)).sort();
  const sin018 = todas.filter((m) => !m.startsWith(MIG));
  const log = (x) => console.log(`      ${x}`);

  console.log('## 1. Cadena de migraciones de develop + 018');
  ok(todas[todas.length - 1] === `${MIG}.sql`, `orden de sql/migrations: ${todas.map((m) => m.slice(0, 3)).join(', ')} (la 018 la última)`);
  ok(['007', '008', '010', '012'].every((n) => todas.some((m) => m.startsWith(n))), 'incluye 007, 008, 010 y 012 de develop');
  B.db = await E.crearBase('qa517-todas', { migraciones: 'todas', log });
  const reg = await B.db.valor("SELECT string_agg(version, ',' ORDER BY applied_at, version) FROM mail.schema_migrations;");
  ok(reg === todas.map((m) => m.replace(/\.sql$/, '')).join(','), `base nueva: init.sql + ${todas.length} migraciones en orden, registradas (${reg.split(',').map((v) => v.slice(0, 3)).join(',')})`);

  // Estado del stack real (sin consultarlo: según la última lectura antes de congelarse): 001 002 004 005 006 010.
  const real = ['001', '002', '004', '005', '006', '010'];
  B.real = await E.crearBase('qa517-real', { migraciones: real, log });
  const pend = todas.filter((m) => !real.some((r) => m.startsWith(r)));
  let bien = true; const pasos = [];
  for (const f of pend) {
    const r = await aplicar(B.real, f.replace(/\.sql$/, ''), leer(path.join(RAIZ, 'sql', 'migrations', f)));
    pasos.push(`${f.slice(0, 3)}:${r.ok ? 'ok' : linea(r.err)}`); if (!r.ok) bien = false;
  }
  ok(bien, `estado tipo stack real (001 002 004 005 006 010) + pendientes en orden de nombre como migrate.ps1: ${pasos.join(' ')}`);
  const sDb = await B.db.valor(SNAP); const sReal = await B.real.valor(SNAP);
  ok(norm(sDb, B.db.base) === norm(sReal, B.real.base), 'permisos, dueños, search_path y cuerpos de funciones idénticos por los dos caminos');

  console.log('\n## 2. Idempotencia: la 018 dos veces, y en paralelo en dos bases');
  B.a = await E.crearBase('qa517-sin018-a', { migraciones: sin018, log });
  B.b = await E.crearBase('qa517-sin018-b', { migraciones: sin018, log });
  const antes = await B.a.valor(SNAP);
  const t018 = leer(path.join(RAIZ, 'sql', 'migrations', `${MIG}.sql`));
  const par = await Promise.all([aplicar(B.a, MIG, t018), aplicar(B.b, MIG, t018)]);
  ok(par.every((r) => r.ok), 'primera aplicación en paralelo en dos bases (rol global mail_ai ya existente): sin errores', par.map((r) => r.err).join(' | '));
  const tras1 = await B.a.valor(SNAP);
  const r2 = await B.a.sql(`BEGIN;\n${t018}\n;COMMIT;`);
  const tras2 = await B.a.valor(SNAP);
  ok(r2.ok && tras1 === tras2, 'segunda aplicación en la misma base: sin errores y con permisos/funciones idénticos a la primera', r2.err);
  const r3 = await B.a.sql(`${t018}`);
  ok(r3.ok && (await B.a.valor(SNAP)) === tras1, 'tercera aplicación fuera de transacción (psql -f a mano): igual', r3.err);
  ok(norm(tras1, B.a.base) === norm(sDb, B.db.base), 'resultado igual que en la base con la cadena completa');
  const dA = sinIa(norm(antes, B.a.base)); const dB = sinIa(norm(tras1, B.a.base));
  const solo = (x, y) => x.split('\n').filter((l) => !y.split('\n').includes(l));
  ok(dA === dB, 'fuera de mail_ai y de las dos funciones tocadas, ningún permiso de mail_app/mail_reader/PUBLIC cambia',
    `antes: ${solo(dA, dB).join(' | ')}\ndespués: ${solo(dB, dA).join(' | ')}`);

  console.log('\n## 3. Rol mail_ai: atributos, miembros y objetos');
  const db = B.db;
  ok((await db.valor("SELECT count(*) FROM pg_auth_members WHERE roleid = 'mail_ai'::regrole OR member = 'mail_ai'::regrole;")) === '0',
    'nadie es miembro de mail_ai y mail_ai no es miembro de ningún rol (nadie puede SET ROLE salvo superusuario)');
  ok((await db.valor("SELECT (SELECT count(*) FROM pg_class WHERE relowner = 'mail_ai'::regrole) + (SELECT count(*) FROM pg_proc WHERE proowner = 'mail_ai'::regrole);")) === '0',
    'mail_ai no es dueño de ninguna tabla ni función');
  ok((await db.valor("SELECT has_schema_privilege('mail_ai', 'mail', 'CREATE') || ' ' || has_schema_privilege('mail_ai', 'public', 'CREATE') || ' ' || has_database_privilege('mail_ai', current_database(), 'CREATE');")) === 'false false false',
    'sin CREATE en el esquema mail, en public ni en la base');

  // Datos fake.
  await db.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('outlook', '${M365}', 'm365'), ('gmail', '${GMAIL}', 'personal'),
    ('gmail', '${DUAL}', 'personal'), ('outlook', '${DUAL}', 'm365');`);
  const correo = (o) => db.valor(`SELECT email_id FROM mail.upsert_email(${lit({ received_at: new Date(Date.now() - 86400000).toISOString(), body_text: 'Texto fake', ...o })}::jsonb);`, 'mail_app');
  const e1 = Number(await correo({ provider: 'gmail', account: GMAIL, message_id: 'q517-1', subject: 'Factura fake', from_addr: 'facturas@proveedor.example.test' }));
  const e2 = Number(await correo({ provider: 'outlook', account: M365, account_kind: 'm365', message_id: 'q517-2', subject: 'Consulta fake', from_addr: 'cliente@otra-empresa.example.test' }));
  await db.valor(`INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, raw_output, model, prompt_version, input_sha256, confidence, validation_status)
    VALUES (${e2}, 'otro', 'baja', false, 'x', '{}', '{"secreto":"salida fake"}', 'm', 'ext-v0', '${SHA('d')}', 0.5, 'valid');`);

  console.log('\n## 4. Lo que mail_ai no puede hacer (además de la prueba del autor)');
  const ia = (t) => db.sql(`SET ROLE mail_ai;\n${t}`);
  const negado = async (texto, t, re = /permission denied|must be owner|not allowed/) => {
    const r = await ia(t);
    ok(!r.ok && re.test(r.err), `${texto}: ${r.ok ? `PERMITIDO ${r.out}` : linea(r.err)}`);
  };
  const ins = (extra, vals, ret = '') => `INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, model, prompt_version, input_sha256, confidence, validation_status${extra})
    VALUES (${e1}, 'otro', 'baja', false, 'x', '{}', 'm', 'ext-q', '${SHA('e')}', 0.5, 'valid'${vals})${ret};`;
  await negado('INSERT en mail.actions (encolar)', `INSERT INTO mail.actions (provider, account, email_id, action, payload, source) VALUES ('gmail', '${GMAIL}', ${e1}, 'forward', '{"to":["x@otra.example.test"]}', 'rule');`);
  await negado('UPDATE de mail.actions (aprobar/reactivar)', "UPDATE mail.actions SET status = 'pending';");
  await negado('mail.request_draft como mail_app tras SET ROLE', `SELECT mail.request_draft(${lit({ account: GMAIL, to: ['x@otra.example.test'], body: 'x' })}::jsonb);`);
  await negado('mail.upsert_email (crear correos)', `SELECT mail.upsert_email(${lit({ provider: 'gmail', account: GMAIL, message_id: 'q517-x', received_at: new Date().toISOString() })}::jsonb);`);
  await negado('INSERT directo en mail.emails', `INSERT INTO mail.emails (provider, account, message_id, received_at) VALUES ('gmail', '${GMAIL}', 'q517-y', now());`);
  await negado('INSERT en mail.attachments', `INSERT INTO mail.attachments (email_id, part_index, filename, status) VALUES (${e1}, 9, 'x.pdf', 'clean');`);
  await negado('UPDATE de extracted_text de un adjunto', 'UPDATE mail.attachments SET extracted_text = $$inyectado$$;');
  await negado('TRUNCATE mail.extractions', 'TRUNCATE mail.extractions;');
  await negado('INSERT con id explícito en extractions', ins(', id', ', 999999'));
  await negado('INSERT ... RETURNING raw_output (leer lo insertado)', ins(', raw_output', `, '{}'`, ' RETURNING raw_output'));
  await negado('INSERT ... RETURNING *', ins('', '', ' RETURNING *'));
  await negado('SELECT * de extractions (incluye raw_output)', 'SELECT * FROM mail.extractions;');
  await negado('COPY de raw_output', 'COPY mail.extractions (raw_output) TO STDOUT;');
  await negado('raw_output dentro de una función de agregado', 'SELECT count(*) FROM mail.extractions WHERE raw_output IS NOT NULL;');
  await negado('setval de extractions_id_seq', "SELECT setval('mail.extractions_id_seq', 1);");
  await negado('SELECT * de mail.emails (body_html, to_addrs...)', 'SELECT * FROM mail.emails;');
  await negado('SELECT de mail.notifications', 'SELECT * FROM mail.notifications;');
  await negado('SELECT de mail.actions', 'SELECT * FROM mail.actions;');
  await negado('SELECT de mail.digests', 'SELECT * FROM mail.digests;');
  await negado('SELECT ... FOR UPDATE en mail.emails (bloquear filas)', 'SELECT id FROM mail.emails FOR UPDATE;');
  await negado('LOCK TABLE mail.emails ACCESS EXCLUSIVE (bloquear la tabla)', 'BEGIN; LOCK TABLE mail.emails IN ACCESS EXCLUSIVE MODE; COMMIT;');
  await negado('CREATE TABLE en mail', 'CREATE TABLE mail.q517 (i int);');
  await negado('CREATE FUNCTION en mail (secuestro de nombres)', 'CREATE FUNCTION mail.lower(text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$;');
  await negado('CREATE TABLE en public', 'CREATE TABLE public.q517 (i int);');
  await negado('ALTER FUNCTION apply_ai_result (no es dueño)', 'ALTER FUNCTION mail.apply_ai_result(jsonb) SECURITY INVOKER;');
  await negado('mail.search_emails (herramienta MCP)', "SELECT * FROM mail.search_emails('{}'::jsonb);");
  await negado('mail.list_accounts', 'SELECT * FROM mail.list_accounts();');
  // Abusos de apply_ai_result (SECURITY DEFINER como mail_app): sigue limitado a etiquetas ia:* y alertas ia.
  const abuso = async (texto, p, re) => { const r = await ia(`SELECT mail.apply_ai_result(${lit(p)}::jsonb);`); ok(!r.ok && re.test(r.err), `${texto}: ${r.ok ? `PERMITIDO ${r.out}` : linea(r.err)}`); };
  await abuso('apply_ai_result con alerta de regla vip', { email_id: e1, tags: ['ia:x'], notifications: [{ rule: 'vip', message: 'x' }] }, /alertas con regla ia/);
  await abuso('apply_ai_result con mensaje de 501 caracteres', { email_id: e1, tags: ['ia:x'], notifications: [{ message: 'x'.repeat(501) }] }, /1 a 500/);
  await abuso('apply_ai_result con 11 etiquetas', { email_id: e1, tags: Array.from({ length: 11 }, (_, i) => `ia:t${i}`) }, /como mucho 10/);
  await abuso('apply_ai_result con etiqueta ia: con mayúsculas o espacios', { email_id: e1, tags: ['ia:Urgente vip'] }, /etiquetas ia:/);
  const accAntes = await db.valor('SELECT count(*) FROM mail.actions;');
  const rx = await ia(`SELECT mail.apply_ai_result(${lit({ email_id: e1, tags: ['ia:q517'], actions: [{ action: 'mark_read' }, { action: 'archive' }, { action: 'draft_new', payload: { to: ['x@otra.example.test'] } }] })}::jsonb);`);
  ok(rx.ok && JSON.parse(rx.out).actions_ignored === 3 && (await db.valor('SELECT count(*) FROM mail.actions;')) === accAntes,
    `apply_ai_result con mark_read, archive y draft_new: las tres ignoradas y mail.actions sin cambios (${rx.out || rx.err})`);
  const rz = await ia(`SELECT mail.apply_ai_result(${lit({ email_id: 987654321, tags: ['ia:q517'] })}::jsonb);`);
  const filasFantasma = await db.valor("SELECT count(*) FROM mail.notifications WHERE email_id = 987654321;");
  ok(filasFantasma === '0', `apply_ai_result con email_id inexistente: no crea nada (${rz.ok ? rz.out : linea(rz.err)})`);

  console.log('\n## 4b. Con un rol de login que solo es miembro de mail_ai (como sería la credencial del 11)');
  B.rolIa = `${db.base}_ia`;
  await db.sql(`CREATE ROLE ${B.rolIa} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT IN ROLE mail_ai PASSWORD 'qa517-fake';
GRANT CONNECT ON DATABASE ${db.base} TO ${B.rolIa};`).then((r) => { if (!r.ok) throw new Error(r.err); });
  const login = (t) => db.sql(t, B.rolIa);
  const negLogin = async (texto, t) => { const r = await login(t); ok(!r.ok && /permission denied/.test(r.err), `login ia: ${texto}: ${r.ok ? `PERMITIDO ${r.out}` : linea(r.err)}`); };
  ok((await login('SELECT current_user;')).out === B.rolIa, `conecta como ${B.rolIa} (miembro solo de mail_ai)`);
  await negLogin('SET ROLE mail_app', 'SET ROLE mail_app;');
  await negLogin('SET ROLE mail_reader', 'SET ROLE mail_reader;');
  await negLogin('SET SESSION AUTHORIZATION mail_app', 'SET SESSION AUTHORIZATION mail_app;');
  await negLogin('INSERT en mail.actions', `INSERT INTO mail.actions (provider, account, email_id, action, payload, source) VALUES ('gmail', '${GMAIL}', ${e1}, 'forward', '{}', 'rule');`);
  await negLogin('request_draft', `SELECT mail.request_draft(${lit({ account: GMAIL, to: ['x@otra.example.test'], body: 'x' })}::jsonb);`);
  await negLogin('leer raw_output', 'SELECT raw_output FROM mail.extractions;');
  await negLogin('fijar created_at', ins(', created_at', ", now() + interval '1 year'"));
  await negLogin('UPDATE de mail.emails', "UPDATE mail.emails SET tags = ARRAY['vip'];");
  const ok11 = await login(`SELECT mail.apply_ai_result(${lit({ email_id: e1, tags: ['ia:login'] })}::jsonb);`);
  ok(ok11.ok && /actions_ignored/.test(ok11.out), `login ia: apply_ai_result funciona (${ok11.out || linea(ok11.err)})`);

  console.log('\n## 5. search_path en las funciones SECURITY DEFINER');
  const sd = JSON.parse(await db.valor(`SELECT json_agg(json_build_object('f', p.oid::regprocedure::text, 'cfg', array_to_string(p.proconfig, ','), 'pub', p.proacl IS NULL OR has_function_privilege('public', p.oid, 'EXECUTE')) ORDER BY p.oid::regprocedure::text)
    FROM pg_proc p WHERE p.pronamespace = 'mail'::regnamespace AND p.prosecdef;`));
  for (const x of sd) {
    const bueno = /^search_path=/.test(x.cfg || '') && !/pg_temp\s*,/.test(x.cfg) && !/"\$user"|public/.test(x.cfg);
    ok(bueno, `${x.f}: ${x.cfg || 'SIN search_path'}${x.pub ? ' (EXECUTE para PUBLIC)' : ''}`);
  }
  ok(sd.some((x) => x.f === 'mail.apply_ai_result(jsonb)') && sd.some((x) => x.f === 'mail.request_draft(jsonb)'), `las dos funciones de la 018 están entre las ${sd.length} SECURITY DEFINER`);
  const pub = sd.filter((x) => x.pub).map((x) => x.f);
  ok(!pub.includes('mail.apply_ai_result(jsonb)') && !pub.includes('mail.request_draft(jsonb)'), `ninguna de las dos es ejecutable por PUBLIC${pub.length ? ` (otras SECURITY DEFINER con PUBLIC: ${pub.join(', ')})` : ''}`);

  console.log('\n## 6. request_draft en m365: mayúsculas, subdominios, espacios y listas mixtas');
  const nAcc = async () => Number(await db.valor('SELECT count(*) FROM mail.actions;'));
  const M = /cuentas m365 solo pueden crear borradores nuevos/; const INV = /to contiene direcciones no v/; const LISTA = /to debe ser una lista/; const NOEX = /no existe/;
  const casos = [
    ['m365, destinatario de su dominio en mayúsculas', M365, ['COLEGA@EXAMPLE.TEST'], 'ok'],
    ['cuenta en mayúsculas, destinatario interno', 'FAKE.M365@EXAMPLE.TEST', ['colega@example.test'], 'ok'],
    ['interno repetido', M365, ['colega@example.test', 'colega@example.test'], 'ok'],
    ['externo en mayúsculas', M365, ['CLIENTE@OTRA-EMPRESA.EXAMPLE.TEST'], M],
    ['cuenta en mayúsculas, externo', 'Fake.M365@Example.Test', ['cliente@otra-empresa.example.test'], M],
    ['subdominio', M365, ['x@sub.example.test'], M],
    ['subdominio en mayúsculas', M365, ['x@SUB.EXAMPLE.TEST'], M],
    ['dominio que termina igual (evilexample.test)', M365, ['x@evilexample.test'], M],
    ['dominio que empieza igual (example.test.evil.test)', M365, ['x@example.test.evil.test'], M],
    ['dominio con punto final (example.test.)', M365, ['x@example.test.'], M],
    ['dominio con comentario (otra.test(c))', M365, ['x@otra.test(c)'], M],
    ['espacio delante', M365, [' colega@example.test'], INV],
    ['espacio detrás', M365, ['colega@example.test '], INV],
    ['espacio antes de la arroba', M365, ['colega @example.test'], INV],
    ['tabulador detrás', M365, ['colega@example.test\t'], INV],
    ['salto de línea + Bcc', M365, ['colega@example.test\nBcc: x@otra.example.test'], INV],
    ['dos direcciones con coma en un elemento', M365, ['colega@example.test,x@otra.example.test'], INV],
    ['formato Nombre <dir>', M365, ['Colega <colega@example.test>'], INV],
    ['local entrecomillado con arroba', M365, ['"x@otra.example.test"@example.test'], INV],
    ['número en la lista', M365, [123], INV],
    ['lista mixta interno, interno mayúsculas, externo', M365, ['colega@example.test', 'COLEGA2@Example.Test', 'x@otra.example.test'], M],
    ['lista mixta externo primero', M365, ['x@otra.example.test', 'colega@example.test'], M],
    ['lista mixta interno + subdominio', M365, ['colega@example.test', 'y@sub.example.test'], M],
    ['lista mixta interno + inválida', M365, ['colega@example.test', 'sin-arroba'], INV],
    ['lista vacía', M365, [], LISTA],
    ['cuenta con espacio delante', ` ${M365}`, ['colega@example.test'], NOEX],
    ['misma dirección como gmail personal y outlook m365, externo', DUAL, ['x@otra.example.test'], M],
    ['misma dirección dual, interno', DUAL, ['colega@example.test'], 'ok'],
    ['gmail personal: externos y subdominios siguen permitidos', GMAIL, ['X@OTRA.EXAMPLE.TEST', 'y@sub.example.test'], 'ok'],
  ];
  for (const [nombre, account, to, esperado] of casos) {
    const a0 = await nAcc();
    const r = await db.sql(`SELECT mail.request_draft(${lit({ account, to, subject: 'Hola', body: 'Texto fake' })}::jsonb);`, 'mail_reader');
    const a1 = await nAcc();
    const bien = esperado === 'ok' ? r.ok && a1 === a0 + 1 : !r.ok && esperado.test(r.err) && a1 === a0;
    ok(bien, `${nombre}: ${r.ok ? `encola (${a1 - a0})` : linea(r.err).slice(0, 110)}`);
  }
  for (const rol of ['mail_app', null]) {
    const a0 = await nAcc();
    const r = await db.sql(`SELECT mail.request_draft(${lit({ account: M365, to: ['x@otra.example.test'], body: 'x' })}::jsonb);`, rol || undefined);
    ok(!r.ok && M.test(r.err) && (await nAcc()) === a0, `la regla se aplica también llamando como ${rol || 'superusuario'}: ${linea(r.err).slice(0, 80)}`);
  }
  const rr = await db.sql(`SELECT mail.request_draft(${lit({ account: M365, reply_to_email_id: e2, to: ['otro@otra2.example.test'], body: 'Respuesta fake' })}::jsonb);`, 'mail_reader');
  ok(rr.ok && /"account": "fake.m365@example.test"/.test(rr.out), `draft_reply de m365 a un remitente externo sigue funcionando (${rr.out || rr.err})`);
  const rrAcc = await db.valor("SELECT action || ':' || coalesce(payload::text, '') FROM mail.actions ORDER BY id DESC LIMIT 1;");
  ok(/^draft_reply:/.test(rrAcc) && !/otra2/.test(rrAcc), `  se encola draft_reply sin el "to" extra que pasó la llamada (${rrAcc.slice(0, 120)})`);

  console.log('\n## 7. Consultas actuales del workflow 05 (credencial de solo lectura)');
  const wf05 = JSON.parse(leer(path.join(RAIZ, 'workflows', '05-servidor-mcp.json')));
  const q05 = (n) => wf05.nodes.find((x) => x.name === n).parameters.query;
  const aId = await db.valor("SELECT max(id) FROM mail.actions;");
  const p05 = {
    buscar_correos: { q: '', account: '', from: '', tag: '', unread_only: false, since: '', until: '', limit: 20 },
    leer_correo: { id: e2 }, listar_cuentas: null, alertas_recientes: null, ultimo_resumen: null, estado_accion: aId,
  };
  for (const [n, p] of Object.entries(p05)) {
    const r = p === null ? await db.sql(`${q05(n)}`, 'mail_reader') : await db.sql(preparar(q05(n), typeof p === 'object' ? p : String(p)), 'mail_reader');
    ok(r.ok, `05 ${n}: ${r.ok ? `${r.out.split('\n').filter(Boolean).length} filas` : linea(r.err)}`);
  }
  const casos05 = [
    ['crear_borrador_nuevo m365 "colega@example.test, X@OTRA.EXAMPLE.TEST" (split del nodo)', { account: M365, to: ['colega@example.test', 'X@OTRA.EXAMPLE.TEST'], subject: 'h', body: 'x' }, 'json-error'],
    ['crear_borrador_nuevo m365 " COLEGA@EXAMPLE.TEST " recortado por el nodo', { account: M365, to: ['COLEGA@EXAMPLE.TEST'], subject: 'h', body: 'x' }, 'ok'],
    ['crear_borrador_nuevo gmail a externo', { account: GMAIL, to: ['x@otra.example.test'], subject: 'h', body: 'x' }, 'ok'],
    ['crear_borrador_nuevo dual a externo', { account: DUAL, to: ['x@otra.example.test'], subject: 'h', body: 'x' }, 'json-error'],
  ];
  for (const [n, p, esp] of casos05) {
    const a0 = await nAcc();
    const r = await db.sql(preparar(q05('crear_borrador_nuevo'), p), 'mail_reader');
    const v = r.ok ? JSON.parse(r.out) : null; const a1 = await nAcc();
    const bien = esp === 'ok' ? v && Number.isInteger(v.action_id) && a1 === a0 + 1 : v && /m365/.test(v.error || '') && a1 === a0;
    ok(bien, `05 ${n}: ${r.ok ? r.out.slice(0, 110) : linea(r.err)}`);
  }

  console.log('\n## 8. Consultas del workflow 11 de los PR #393 y #434 (tal cual, como mail_app y como mail_ai)');
  let k = 0;
  for (const pr of ['393', '434']) {
    const wf = JSON.parse(leer(path.join(DIR, `11-${pr}.json`)));
    const q = (n) => wf.nodes.find((x) => x.name === n).parameters.query;
    for (const rol of ['mail_app', 'mail_ai']) {
      const run = (t) => (rol === 'mail_ai' ? ia(t) : db.sql(t, 'mail_app'));
      k++;
      const s = await run(preparar(q('Seleccionar correos'), { lote: 10, dias: 30, prompt_version: `ext-q${k}` }));
      ok(s.ok, `#${pr} ${rol} "Seleccionar correos": ${s.ok ? `${s.out.split('\n').filter(Boolean).length} filas` : linea(s.err)}`);
      const fila = { email_id: e1, categoria: 'factura', prioridad: 'media', requiere_accion: false, resumen: 'fake', data: {}, raw_output: { a: 1 }, model: 'qwen3.5:4b',
        prompt_version: `ext-q${k}`, input_sha256: SHA(String(k)), confidence: 0.8, validation_status: 'valid', validation_errors: [], duration_ms: 10, tags: ['ia:factura'],
        evidence: [], evidencias: [] };
      const g = await run(preparar(q('Guardar extracción'), fila));
      ok(g.ok && g.out !== '', `#${pr} ${rol} "Guardar extracción": ${g.ok ? g.out : linea(g.err)}`);
      const y = await run(preparar(q('Ya extraídos'), { prompt_version: `ext-q${k}`, claves: [{ email_id: e1, input_sha256: SHA(String(k)) }] }));
      ok(y.ok && y.out.trim() === String(e1), `#${pr} ${rol} "Ya extraídos": ${y.ok ? y.out : linea(y.err)}`);
      const a = await run(preparar(q('Aplicar resultado'), { email_id: e1, tags: ['ia:factura'] }));
      ok(a.ok && /actions_ignored/.test(a.out), `#${pr} ${rol} "Aplicar resultado": ${a.ok ? a.out : linea(a.err)}`);
    }
  }

  console.log('\n## 9. Informativo: migraciones de PR abiertos aplicadas DESPUÉS de la 018 (orden de despliegue posible)');
  for (const [f, v] of [['011-376.sql', '011-retencion-adjuntos'], ['009-363.sql', '009-politica-m365']]) {
    const r = await aplicar(B.real, v, leer(path.join(DIR, f)));
    nota(`${v} (${f.replace('.sql', '').replace(/^\d+-/, '#')}) sobre la base tipo stack real con 018 ya aplicada: ${r.ok ? 'aplica' : linea(r.err)}`);
  }
  const tras = await B.real.valor(`SELECT prosecdef || ' ' || pg_get_userbyid(proowner) || ' ' || array_to_string(proconfig, ',') FROM pg_proc WHERE oid = 'mail.request_draft(jsonb)'::regprocedure;`);
  const regla = await B.real.valor("SELECT position('cuentas m365 solo pueden' in pg_get_functiondef('mail.request_draft(jsonb)'::regprocedure)) > 0;");
  nota(`tras 011 y 009, request_draft: ${tras}; conserva la regla m365: ${regla}`);
}

(async () => {
  const t = Date.now();
  const B = {};
  try { await main(B); } catch (e) { fallos++; console.log(`FALLO ${e.stack || e.message}`); } finally {
    const rolIa = B.rolIa; delete B.rolIa;
    if (rolIa && B.db) {
      const r = await B.db.sql(`REVOKE ALL ON DATABASE ${B.db.base} FROM ${rolIa};\nDROP ROLE IF EXISTS ${rolIa};`);
      if (r.ok) console.log(`      rol ${rolIa} borrado`); else { fallos++; console.log(`FALLO borrar rol ${rolIa}: ${r.err}`); }
    }
    for (const b of Object.values(B)) {
      const n = await E.borrarBase(b).catch((e) => { fallos++; console.log(`FALLO borrar ${b.base}: ${e.message}`); return null; });
      if (n) console.log(`      base ${n} borrada con sus roles`);
    }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}${info ? ` (${info} notas informativas)` : ''} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
