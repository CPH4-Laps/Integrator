#!/usr/bin/env node
// Prueba de la migración 018 (#337, hallazgos 4 y 5) en el entorno de pruebas compartido (tests/lib/entorno-compartido.js):
// una base t_* propia con sql/init.sql y todas las migraciones, y otra sin la 018 para reproducir el hallazgo. Datos fake
// example.test. No toca el stack real ni arranca Postgres propio.
//   - mail_ai: hace todo lo que necesita el workflow 11 (sus consultas, como mail_ai) y nada más: ni acciones, ni
//     borradores, ni cambiar correos, adjuntos o extracciones, ni leer raw_output.
//   - mail.request_draft rechaza borradores nuevos de m365 a otro dominio por cualquier camino (también con la consulta
//     de crear_borrador_respuesta del 05 sin reply_to_email_id), y el resto sigue igual.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-seguridad-337.js
'use strict';

const fs = require('fs');
const path = require('path');
const E = require('../lib/entorno-compartido');

const RAIZ = path.resolve(__dirname, '..', '..');
const MIGRACION = '018-rol-ia-y-borradores-m365';
const M365 = 'fake.m365@example.test';
const GMAIL = 'fake.gmail@example.test';
const SHA = (c) => c.repeat(64);
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

// Consultas del workflow 11: las del archivo si ya está en la rama; si no, copia de las de los PR #393 y #434
// (workflows/pendientes/11-extraccion-llm.json, iguales en los dos) sin sus comentarios.
const ARCHIVO_11 = path.join(RAIZ, 'workflows', 'pendientes', '11-extraccion-llm.json');
const COPIA_11 = {
  'Seleccionar correos': `WITH p AS (SELECT ($1::jsonb->>'lote')::int AS lote, ($1::jsonb->>'dias')::int AS dias, $1::jsonb->>'prompt_version' AS version)
SELECT e.id AS email_id, e.account, e.received_at, e.from_name, e.from_addr, e.subject,
       coalesce(nullif(e.body_text, ''), e.snippet, '') AS cuerpo,
       coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'nombre', a.filename, 'mime', coalesce(a.detected_mime, a.declared_mime),
                                                     'texto', a.extracted_text) ORDER BY a.part_index)
                   FROM mail.attachments a
                  WHERE a.email_id = e.id AND a.status = 'extracted' AND a.extracted_text IS NOT NULL), '[]'::jsonb) AS adjuntos,
       coalesce((SELECT jsonb_agg(a.id ORDER BY a.part_index)
                   FROM mail.attachments a
                  WHERE a.email_id = e.id AND a.status = 'clean' AND a.status_reason = 'pending_ocr'), '[]'::jsonb) AS sin_texto
  FROM mail.emails e, p
 WHERE e.received_at >= now() - make_interval(days => p.dias)
   AND (e.has_attachments OR NOT (e.tags && ARRAY['boletin'] OR e.labels && ARRAY['CATEGORY_PROMOTIONS']))
   AND NOT mail.attachments_incomplete(e.id)
   AND NOT EXISTS (SELECT 1 FROM mail.attachments a
                    WHERE a.email_id = e.id
                      AND (a.status IN ('pending', 'scanning', 'extracting')
                           OR (a.status = 'clean' AND a.status_reason IS DISTINCT FROM 'pending_ocr')))
   AND NOT EXISTS (SELECT 1 FROM mail.extractions x
                    WHERE x.email_id = e.id AND x.prompt_version = p.version
                      AND x.created_at >= coalesce((SELECT max(a.updated_at) FROM mail.attachments a WHERE a.email_id = e.id), '-infinity'))
 ORDER BY EXISTS (SELECT 1 FROM mail.extractions x WHERE x.email_id = e.id AND x.prompt_version = p.version), e.received_at DESC
 LIMIT (SELECT lote FROM p);`,
  'Ya extraídos': `SELECT x.email_id
  FROM mail.extractions x
  JOIN jsonb_to_recordset($1::jsonb->'claves') AS k(email_id bigint, input_sha256 text)
    ON x.email_id = k.email_id AND x.input_sha256 = k.input_sha256
 WHERE x.prompt_version = $1::jsonb->>'prompt_version';`,
  'Guardar extracción': `WITH f AS (SELECT $1::jsonb AS p)
INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, raw_output, model, prompt_version,
                              input_sha256, confidence, validation_status, validation_errors, duration_ms)
SELECT (p->>'email_id')::bigint, p->>'categoria', p->>'prioridad', (p->>'requiere_accion')::boolean, p->>'resumen', p->'data',
       p->'raw_output', p->>'model', p->>'prompt_version', p->>'input_sha256', (p->>'confidence')::numeric(3, 2),
       p->>'validation_status', p->'validation_errors', (p->>'duration_ms')::int
  FROM f
ON CONFLICT (email_id, prompt_version, input_sha256) DO NOTHING
RETURNING id, email_id, validation_status, (SELECT p->'tags' FROM f) AS tags;`,
  'Aplicar resultado': `SELECT mail.apply_ai_result(p) AS resultado
  FROM (SELECT $1::jsonb AS p) s
 WHERE jsonb_array_length(p->'tags') > 0;`,
};
const sinPuntoYComa = (q) => q.trim().replace(/;$/, '');
let ORIGEN_11 = 'copia de las consultas de los PR #393 y #434';
let Q11 = COPIA_11;
if (fs.existsSync(ARCHIVO_11)) {
  const wf = JSON.parse(fs.readFileSync(ARCHIVO_11, 'utf8'));
  Q11 = Object.fromEntries(Object.keys(COPIA_11).map((n) => [n, (wf.nodes.find((x) => x.name === n) || {}).parameters?.query || COPIA_11[n]]));
  ORIGEN_11 = 'workflows/pendientes/11-extraccion-llm.json';
}
for (const n of Object.keys(Q11)) Q11[n] = sinPuntoYComa(Q11[n]);

const wf05 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '05-servidor-mcp.json'), 'utf8'));
const consulta05 = (nombre) => sinPuntoYComa(wf05.nodes.find((n) => n.name === nombre).parameters.query);
const NUEVO = consulta05('crear_borrador_nuevo');
const RESPUESTA = consulta05('crear_borrador_respuesta');

const lit = (o) => `$j$${JSON.stringify(o)}$j$`;

// Como el nodo Postgres de n8n: el parámetro $1 llega como texto y la consulta lo convierte a jsonb.
function preparar(q, p) {
  return `PREPARE q(text) AS ${q};\nEXECUTE q(${lit(p)});`;
}

async function main(db, antes) {
  const como = (rol) => (texto) => (rol === 'mail_ai' ? db.sql(`SET ROLE mail_ai;\n${texto}`) : db.sql(texto, rol));
  const ia = como('mail_ai');
  const lector = como('mail_reader');
  const json = async (r) => (r.ok ? { valor: r.out === '' ? null : JSON.parse(r.out) } : { error: r.err });
  const filasIa = async (q, p) => json(await ia(`SELECT coalesce(json_agg(x), '[]') FROM (${q.replace(/\$1\b/g, `${lit(p)}::text`)}) x;`));
  const negado = async (texto, sentencia, rol = 'mail_ai') => {
    const r = await como(rol)(sentencia);
    ok(!r.ok && /permission denied/.test(r.err), `${texto}: ${r.ok ? 'PERMITIDO' : r.err.split('\n')[0].replace(/^psql:<stdin>:\d+: /, '')}`, r.out);
  };
  const n = async (q) => Number(await db.valor(q));

  ok((await db.valor(`SELECT count(*) FROM mail.schema_migrations WHERE version = '${MIGRACION}';`)) === '1',
    `base ${db.base} con init.sql y ${db.migraciones.length} migraciones (${db.migraciones.map((m) => m.slice(0, 3)).join(', ')}), 018 registrada`);

  // Datos fake: una cuenta m365 y otra personal, tres correos recientes (uno con un adjunto aún sin escanear).
  await db.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('outlook', '${M365}', 'm365'), ('gmail', '${GMAIL}', 'personal');`);
  const correo = (o) => db.valor(`SELECT email_id FROM mail.upsert_email(${lit({ received_at: new Date(Date.now() - 86400000).toISOString(), body_text: 'Texto fake', ...o })}::jsonb);`, 'mail_app');
  const e1 = Number(await correo({ provider: 'gmail', account: GMAIL, message_id: 's337-1', subject: 'Factura fake 1', from_addr: 'facturas@proveedor.example.test' }));
  const e2 = Number(await correo({ provider: 'outlook', account: M365, account_kind: 'm365', message_id: 's337-2', subject: 'Consulta fake', from_addr: 'cliente@otra-empresa.example.test' }));
  const e3 = Number(await correo({ provider: 'gmail', account: GMAIL, message_id: 's337-3', subject: 'Con adjunto fake', from_addr: 'envios@proveedor.example.test', has_attachments: true }));
  await db.valor(`INSERT INTO mail.attachments (email_id, part_index, filename, declared_mime, size_bytes, sha256, status)
VALUES (${e3}, 0, 'factura-fake.pdf', 'application/pdf', 1234, '${SHA('c')}', 'pending');`);

  console.log('\n## Rol mail_ai y funciones');
  const rol = await db.valor(`SELECT rolcanlogin || ' ' || rolsuper || ' ' || rolinherit || ' ' || rolcreaterole || ' ' || rolcreatedb || ' ' || rolbypassrls
    || ' ' || pg_has_role('mail_ai', 'mail_app', 'MEMBER') || ' ' || pg_has_role('mail_ai', 'mail_reader', 'MEMBER') FROM pg_roles WHERE rolname = 'mail_ai';`);
  ok(rol === 'false false true false false false false false',
    `mail_ai existe sin login ni atributos especiales y no es miembro de mail_app ni de mail_reader (login super inherit createrole createdb bypassrls app reader: ${rol})`);
  const atributos = (f) => db.valor(`SELECT prosecdef || ' ' || pg_get_userbyid(proowner) || ' ' || array_to_string(proconfig, ',') FROM pg_proc WHERE oid = '${f}'::regprocedure;`);
  for (const f of ['mail.apply_ai_result(jsonb)', 'mail.request_draft(jsonb)']) {
    const a = await atributos(f);
    ok(a === 'true mail_app search_path=mail, pg_temp', `${f}: SECURITY DEFINER, dueño mail_app y search_path fijo (${a})`);
  }
  const funciones = await db.valor(`SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) FROM pg_proc p
    WHERE p.pronamespace = 'mail'::regnamespace AND has_function_privilege('mail_ai', p.oid, 'EXECUTE');`);
  ok(funciones === 'mail.apply_ai_result(jsonb), mail.attachments_incomplete(bigint)', `funciones de mail que puede ejecutar mail_ai: ${funciones}`);
  const tablas = await db.valor(`SELECT string_agg(c.relname || ':' || concat_ws('/',
      CASE WHEN has_any_column_privilege('mail_ai', c.oid, 'SELECT') THEN 'S' END, CASE WHEN has_any_column_privilege('mail_ai', c.oid, 'INSERT') THEN 'I' END,
      CASE WHEN has_any_column_privilege('mail_ai', c.oid, 'UPDATE') THEN 'U' END, CASE WHEN has_table_privilege('mail_ai', c.oid, 'DELETE') THEN 'D' END,
      CASE WHEN has_table_privilege('mail_ai', c.oid, 'TRUNCATE') THEN 'T' END, CASE WHEN has_table_privilege('mail_ai', c.oid, 'SELECT') THEN 'S*' END),
      ', ' ORDER BY c.relname)
    FROM pg_class c WHERE c.relnamespace = 'mail'::regnamespace AND c.relkind IN ('r', 'v', 'm', 'p')
     AND (has_any_column_privilege('mail_ai', c.oid, 'SELECT') OR has_any_column_privilege('mail_ai', c.oid, 'INSERT')
          OR has_any_column_privilege('mail_ai', c.oid, 'UPDATE') OR has_table_privilege('mail_ai', c.oid, 'DELETE') OR has_table_privilege('mail_ai', c.oid, 'TRUNCATE'));`);
  ok(tablas === 'attachment_parts:S, attachments:S, emails:S, extractions:S/I',
    `tablas y vistas de mail con algún permiso de mail_ai (S columnas, I insertar; sin UPDATE, DELETE, TRUNCATE ni tabla entera): ${tablas}`);

  console.log(`\n## El workflow 11 funciona como mail_ai (${ORIGEN_11})`);
  const sel = await filasIa(Q11['Seleccionar correos'], { lote: 10, dias: 30, prompt_version: 'ext-v2' });
  const ids = (sel.valor || []).map((x) => x.email_id).sort((a, b) => a - b);
  ok(JSON.stringify(ids) === JSON.stringify([e1, e2].sort((a, b) => a - b)),
    `"Seleccionar correos": correos ${ids.join(', ')} (el ${e3} tiene un adjunto sin escanear y se queda fuera)`, sel.error || JSON.stringify(sel.valor));
  const claves = { claves: [{ email_id: e1, input_sha256: SHA('a') }], prompt_version: 'ext-v2' };
  let ya = await filasIa(Q11['Ya extraídos'], claves);
  ok(ya.valor && ya.valor.length === 0, '"Ya extraídos": ninguno todavía', ya.error);
  const extraccion = {
    email_id: e1, categoria: 'factura', prioridad: 'media', requiere_accion: false, resumen: 'Factura fake de proveedor', data: { montos: [] },
    raw_output: { categoria: 'factura' }, model: 'qwen3.5:4b', prompt_version: 'ext-v2', input_sha256: SHA('a'), confidence: 0.9,
    validation_status: 'valid', validation_errors: [], duration_ms: 1200, tags: ['ia:factura'],
  };
  let r = await ia(preparar(Q11['Guardar extracción'], extraccion));
  ok(r.ok && /^\d+\|\d+\|valid\|\["ia:factura"\]$/.test(r.out), `"Guardar extracción": inserta y devuelve id, correo, estado y etiquetas (${r.out || r.err})`);
  r = await ia(preparar(Q11['Guardar extracción'], extraccion));
  ok(r.ok && r.out === '' && (await n(`SELECT count(*) FROM mail.extractions WHERE email_id = ${e1};`)) === 1,
    '"Guardar extracción" con la misma entrada: ON CONFLICT DO NOTHING, sin duplicado', r.err || r.out);
  ya = await filasIa(Q11['Ya extraídos'], claves);
  ok(ya.valor && ya.valor.length === 1 && ya.valor[0].email_id === e1, `"Ya extraídos": ahora devuelve el correo ${e1}`, ya.error || JSON.stringify(ya.valor));
  const accionesAntes = await n('SELECT count(*) FROM mail.actions;');
  r = await ia(preparar(Q11['Aplicar resultado'], { email_id: e1, tags: ['ia:factura'], notifications: [{ message: 'Factura fake detectada' }],
    actions: [{ action: 'forward', payload: { to: ['fuera@otra-empresa.example.test'] } }] }));
  const res = r.ok ? JSON.parse(r.out) : {};
  ok(r.ok && res.actions_ignored === 1, `"Aplicar resultado": aplica y devuelve actions_ignored = 1 (${r.out || r.err})`);
  ok((await db.valor(`SELECT array_to_string(tags, ',') FROM mail.emails WHERE id = ${e1};`)).split(',').includes('ia:factura')
    && (await n(`SELECT count(*) FROM mail.notifications WHERE email_id = ${e1} AND rule = 'ia';`)) === 1,
  '  el correo lleva la etiqueta ia:factura y hay una alerta con regla ia');
  ok((await n('SELECT count(*) FROM mail.actions;')) === accionesAntes, `  mail.actions no cambia (${accionesAntes} filas): la acción pedida se ignora`);
  r = await ia(`SELECT mail.apply_ai_result(${lit({ email_id: e1, tags: ['urgente'] })}::jsonb);`);
  ok(!r.ok && /solo se permiten etiquetas ia:/.test(r.err), 'apply_ai_result sigue rechazando etiquetas que no son ia:*', r.err || r.out);
  r = await ia(`SELECT json_agg(x) FROM (SELECT id, email_id, part_index, filename, declared_mime, detected_mime, status, status_reason, extracted_text, updated_at
    FROM mail.attachments WHERE email_id = ${e3}) x;`);
  ok(r.ok && JSON.parse(r.out)[0].filename === 'factura-fake.pdf', 'lee las columnas de mail.attachments que usa 11', r.err);

  console.log('\n## Lo que mail_ai no puede hacer');
  await negado('encolar un reenvío en mail.actions', `INSERT INTO mail.actions (provider, account, email_id, action, payload, source)
    VALUES ('gmail', '${GMAIL}', ${e1}, 'forward', '{"to":["fuera@otra-empresa.example.test"]}', 'rule');`);
  await negado('reenviar con apply_rule_result', `SELECT mail.apply_rule_result(${lit({ email_id: e1, tags: [], notifications: [], actions: [{ action: 'forward', payload: { to: ['fuera@otra-empresa.example.test'] } }] })}::jsonb);`);
  await negado('crear borradores con request_draft', `SELECT mail.request_draft(${lit({ account: GMAIL, to: ['fuera@otra-empresa.example.test'], body: 'Texto fake' })}::jsonb);`);
  await negado('reclamar acciones con claim_actions', 'SELECT * FROM mail.claim_actions(5);');
  await negado('cambiar etiquetas de un correo directamente', `UPDATE mail.emails SET tags = ARRAY['vip'] WHERE id = ${e1};`);
  await negado('borrar correos', `DELETE FROM mail.emails WHERE id = ${e2};`);
  await negado('marcar un adjunto como limpio', `UPDATE mail.attachments SET status = 'clean' WHERE email_id = ${e3};`);
  await negado('registrar adjuntos', `SELECT mail.register_attachments(${lit({ email_id: e1, attachments: [] })}::jsonb);`);
  await negado('modificar extracciones', `UPDATE mail.extractions SET validation_status = 'valid' WHERE email_id = ${e1};`);
  await negado('borrar extracciones', `DELETE FROM mail.extractions WHERE email_id = ${e1};`);
  await negado('fijar created_at al insertar (decide qué se reprocesa)', `INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, model,
    prompt_version, input_sha256, confidence, validation_status, created_at) VALUES (${e2}, 'otro', 'baja', false, 'x', '{}', 'm', 'ext-v2', '${SHA('b')}', 0.5, 'valid', now() + interval '1 year');`);
  await negado('leer raw_output', 'SELECT raw_output FROM mail.extractions;');
  await negado('crear alertas directamente', `INSERT INTO mail.notifications (email_id, rule, message) VALUES (${e1}, 'vip', 'x');`);
  await negado('leer las cuentas', 'SELECT * FROM mail.accounts;');
  await negado('leer columnas no usadas de mail.emails (to_addrs)', 'SELECT to_addrs FROM mail.emails;');
  await negado('leer storage_path de los adjuntos', 'SELECT storage_path FROM mail.attachments;');

  console.log('\n## mail_app y mail_reader no cambian');
  r = await db.sql(`SELECT mail.apply_ai_result(${lit({ email_id: e2, tags: ['ia:consulta'] })}::jsonb);`, 'mail_app');
  ok(r.ok && JSON.parse(r.out).actions_ignored === 0, 'mail_app sigue ejecutando apply_ai_result (workflow 11 actual)', r.err);
  await negado('mail_reader no ejecuta apply_ai_result', `SELECT mail.apply_ai_result(${lit({ email_id: e2, tags: ['ia:x'] })}::jsonb);`, 'mail_reader');
  await negado('mail_reader no inserta extracciones', `INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, model,
    prompt_version, input_sha256, confidence, validation_status) VALUES (${e2}, 'otro', 'baja', false, 'x', '{}', 'm', 'ext-v2', '${SHA('b')}', 0.5, 'valid');`, 'mail_reader');

  console.log('\n## request_draft: m365 solo crea borradores nuevos para su dominio (hallazgo 5)');
  const acciones = () => n('SELECT count(*) FROM mail.actions;');
  const directo = async (p) => json(await lector(`SELECT mail.request_draft(${lit(p)}::jsonb);`));
  const rechazos = [
    ['un destinatario externo', { account: M365, to: ['cliente@otra-empresa.example.test'], subject: 'Hola', body: 'Texto fake' }],
    ['uno interno y otro externo', { account: M365, to: ['colega@example.test', 'cliente@otra-empresa.example.test'], subject: 'Hola', body: 'Texto fake' }],
    ['subdominio de la cuenta', { account: M365, to: ['alguien@sub.example.test'], subject: 'Hola', body: 'Texto fake' }],
    ['cuenta en mayúsculas', { account: 'FAKE.M365@example.test', to: ['cliente@otra-empresa.example.test'], subject: 'Hola', body: 'Texto fake' }],
  ];
  for (const [nombre, p] of rechazos) {
    const a0 = await acciones();
    const x = await directo(p);
    ok(x.error && /cuentas m365 solo pueden crear borradores nuevos para destinatarios de su mismo dominio \(@example\.test\)/.test(x.error)
      && (await acciones()) === a0, `${nombre} (llamada directa como mail_reader): se rechaza sin encolar nada`, x.error || JSON.stringify(x.valor));
  }
  const mensaje = (await directo(rechazos[0][1])).error;
  console.log(`      mensaje: ${(mensaje || '').split('\n')[0].replace(/^psql:<stdin>:\d+: /, '')}`);
  let a0 = await acciones();
  const atajo = await json(await lector(preparar(RESPUESTA, rechazos[0][1])));
  ok(atajo.error && /cuentas m365/.test(atajo.error) && (await acciones()) === a0,
    'consulta de crear_borrador_respuesta (05) sin reply_to_email_id y con destinatario externo: ahora se rechaza', atajo.error || JSON.stringify(atajo.valor));
  a0 = await acciones();
  const nuevo05 = await json(await lector(preparar(NUEVO, rechazos[0][1])));
  ok(nuevo05.valor && /m365/.test(nuevo05.valor.error || '') && nuevo05.valor.action_id === undefined && (await acciones()) === a0,
    'consulta de crear_borrador_nuevo (05): sigue devolviendo su error en JSON, sin cambios', nuevo05.error || JSON.stringify(nuevo05.valor));

  const interno = await directo({ account: M365, to: ['colega@example.test', 'Otro.Colega@EXAMPLE.TEST'], subject: 'Interno', body: 'Texto fake' });
  ok(interno.valor && Number.isInteger(interno.valor.action_id) && interno.valor.account === M365,
    'm365 con destinatarios de su dominio (sin distinguir mayúsculas): encola draft_new', interno.error || JSON.stringify(interno.valor));
  const personal = await directo({ account: GMAIL, to: ['cliente@otra-empresa.example.test'], subject: 'Hola', body: 'Texto fake' });
  ok(personal.valor && Number.isInteger(personal.valor.action_id), 'cuenta personal con destinatario externo: encola draft_new como antes', personal.error);
  const respuesta = await json(await lector(preparar(RESPUESTA, { reply_to_email_id: e2, body: 'Respuesta fake' })));
  ok(respuesta.valor && Number.isInteger(respuesta.valor.action_id) && respuesta.valor.account === M365,
    'crear_borrador_respuesta (05) en m365 a un remitente externo: encola draft_reply como antes', respuesta.error || JSON.stringify(respuesta.valor));
  const invalido = await directo({ account: M365, to: 'no-es-una-lista', body: 'Texto fake' });
  ok(invalido.error && /to debe ser una lista/.test(invalido.error), 'to que no es una lista: el mismo error de antes', invalido.error);
  const malo = await directo({ account: M365, to: ['sin-arroba'], body: 'Texto fake' });
  ok(malo.error && /to contiene direcciones no válidas/.test(malo.error), 'dirección no válida: el mismo error de antes (antes que la regla m365)', malo.error);
  const sinCuenta = await directo({ account: 'nadie@example.test', to: ['colega@example.test'], body: 'Texto fake' });
  ok(sinCuenta.error && /no existe/.test(sinCuenta.error), 'cuenta inexistente: el mismo error de antes', sinCuenta.error);
  console.log(`      mail.actions (mcp): ${await db.valor("SELECT string_agg(action || ':' || account, ' ' ORDER BY id) FROM mail.actions WHERE source = 'mcp';")}`);

  console.log('\n## Reproducción del hallazgo en una base sin la 018');
  await antes.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('outlook', '${M365}', 'm365');`);
  const viejo = await antes.sql(preparar(RESPUESTA, rechazos[0][1]), 'mail_reader');
  ok(viejo.ok && Number.isInteger(JSON.parse(viejo.out).action_id),
    'sin la 018, la consulta de crear_borrador_respuesta sin reply_to_email_id encolaba un borrador externo desde m365', viejo.err || viejo.out);
  const sinRol = await antes.valor(`SELECT prosecdef || ' ' || pg_get_userbyid(proowner) FROM pg_proc WHERE oid = 'mail.apply_ai_result(jsonb)'::regprocedure;`);
  ok(sinRol === 'false prueba', `sin la 018, apply_ai_result era SECURITY INVOKER del superusuario: 11 necesitaba mail_app (${sinRol})`);

  console.log('\n## La 018 se puede volver a ejecutar (el rol ya existe)');
  const cuerpo = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', `${MIGRACION}.sql`), 'utf8');
  r = await db.sql(`BEGIN;\n${cuerpo}\nCOMMIT;`);
  ok(r.ok && (await atributos('mail.apply_ai_result(jsonb)')) === 'true mail_app search_path=mail, pg_temp'
    && (await db.valor("SELECT count(*) FROM pg_roles WHERE rolname = 'mail_ai';")) === '1', 'segunda ejecución sin errores y con el mismo resultado', r.err);
}

(async () => {
  const t = Date.now();
  let db = null;
  let antes = null;
  try {
    db = await E.crearBase('seguridad-337', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
    const todas = db.migraciones.filter((m) => !m.startsWith(MIGRACION));
    antes = await E.crearBase('seguridad-337-antes', { migraciones: todas, log: (x) => console.log(`      ${x}`) });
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
