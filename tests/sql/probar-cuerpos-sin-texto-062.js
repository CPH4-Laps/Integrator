#!/usr/bin/env node
// Comprueba la migración 062 (#974): mail.body_recovery_mark_sin_texto anota los correos de Gmail sin texto visible y
// mail.body_recovery_finish solo guarda un texto con algo visible (y el extracto vacío), sin cambiar lo de 050 para los
// del tope. Base efímera del entorno compartido con init.sql y todas las migraciones; todo dentro de una transacción que
// se deshace (ROLLBACK), con una cuenta Gmail sintética (example.test) y correos inventados. Nunca toca el stack real.
//   node tests/sql/probar-cuerpos-sin-texto-062.js
'use strict';

const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('cuerpos-062', { migraciones: 'todas' });
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '062-cuerpos-sin-texto';") === '1', '062 aplicada');
    const sql = `\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, ok boolean, detalle text);
CREATE TEMP TABLE ids (clave text PRIMARY KEY, id bigint);
CREATE TEMP TABLE res (clave text, j jsonb);
GRANT ALL ON chk, ids, res TO mail_app;
GRANT USAGE ON SEQUENCE chk_n_seq TO mail_app;
INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'cuerpos.062@example.test', 'personal'),
                                                         ('outlook', 'cuerpos.062@example.test', 'personal');
WITH c(clave, provider, body, snippet) AS (VALUES
    ('salto', 'gmail', E'\\n', ''),
    ('nulo', 'gmail', NULL, NULL),
    ('espacios', 'gmail', E' \\u00A0 \\t ', ''),
    ('con_extracto', 'gmail', E'\\n', 'Extracto fake que ya estaba'),
    ('normal', 'gmail', 'Texto fake normal (example.test).', 'Texto fake normal'),
    ('tope', 'gmail', repeat('x', 20000), 'Texto fake del tope'),
    ('outlook', 'outlook', '', ''))
, e AS (
    INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, snippet, received_at, ingested_at)
    SELECT c.provider, 'cuerpos.062@example.test', 'c062-' || c.clave, 'boletin@boletin.example.test', 'Boletin fake 062',
           c.body, c.snippet, now() - interval '1 day', now() - interval '1 day'
      FROM c
    RETURNING id, message_id)
INSERT INTO ids SELECT substr(message_id, 6), id FROM e;
INSERT INTO chk (nombre, ok, detalle) SELECT 'mark_sin_texto: SECURITY DEFINER con search_path fijo; mail_app la ejecuta, mail_reader y PUBLIC no',
  p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
  AND has_function_privilege('mail_app', p.oid, 'EXECUTE') AND NOT has_function_privilege('mail_reader', p.oid, 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0), p.proacl::text
  FROM pg_proc p WHERE p.oid = 'mail.body_recovery_mark_sin_texto()'::regprocedure;
SET LOCAL ROLE mail_app;
INSERT INTO res SELECT 'tope', to_jsonb(mail.body_recovery_mark());
INSERT INTO res SELECT 'sin_texto', to_jsonb(mail.body_recovery_mark_sin_texto());
INSERT INTO res SELECT 'sin_texto_2', to_jsonb(mail.body_recovery_mark_sin_texto());
RESET ROLE;
INSERT INTO chk (nombre, ok, detalle) SELECT 'mark: 1 en el tope y 4 sin texto visible; la segunda vez, 0 (idempotente)',
  (SELECT j FROM res WHERE clave = 'tope') = '1' AND (SELECT j FROM res WHERE clave = 'sin_texto') = '4'
  AND (SELECT j FROM res WHERE clave = 'sin_texto_2') = '0', (SELECT string_agg(clave || '=' || j, ' ') FROM res);
INSERT INTO chk (nombre, ok, detalle) SELECT 'motivos: tope el de 20000; sin_texto el salto, NULL, espacios y el del extracto; ni el normal ni Outlook',
  string_agg(i.clave || ':' || coalesce(r.motivo, '-'), ',' ORDER BY i.clave)
    = 'con_extracto:sin_texto,espacios:sin_texto,normal:-,nulo:sin_texto,outlook:-,salto:sin_texto,tope:tope',
  string_agg(i.clave || ':' || coalesce(r.motivo, '-'), ',' ORDER BY i.clave)
  FROM ids i LEFT JOIN mail.body_recovery r ON r.email_id = i.id;
SET LOCAL ROLE mail_app;
INSERT INTO res SELECT 'claim', mail.body_recovery_claim('{"account": "cuerpos.062@example.test", "lote": 10}');
INSERT INTO res SELECT 'salto', mail.body_recovery_finish(jsonb_build_object('email_id', (SELECT id FROM ids WHERE clave = 'salto'),
  'ok', true, 'body_text', E'Texto recuperado fake del HTML.\\nSegunda linea fake.', 'snippet', E'Texto recuperado fake del HTML.\\nSegunda linea fake.'));
INSERT INTO res SELECT 'nulo', mail.body_recovery_finish(jsonb_build_object('email_id', (SELECT id FROM ids WHERE clave = 'nulo'),
  'ok', true, 'body_text', E'\\n \\u00A0\\n', 'snippet', ''));
INSERT INTO res SELECT 'espacios', mail.body_recovery_finish(jsonb_build_object('email_id', (SELECT id FROM ids WHERE clave = 'espacios'),
  'ok', false, 'http_status', '404', 'error', 'Not Found para cuerpos.062@example.test'));
INSERT INTO res SELECT 'con_extracto', mail.body_recovery_finish(jsonb_build_object('email_id', (SELECT id FROM ids WHERE clave = 'con_extracto'),
  'ok', true, 'body_text', 'Cuerpo recuperado fake.', 'snippet', 'Extracto nuevo fake'));
INSERT INTO res SELECT 'tope', mail.body_recovery_finish(jsonb_build_object('email_id', (SELECT id FROM ids WHERE clave = 'tope'),
  'ok', true, 'body_text', repeat('x', 25000)));
RESET ROLE;
INSERT INTO chk (nombre, ok, detalle) SELECT 'claim: reserva los 5 anotados de la cuenta Gmail (4 sin texto y 1 del tope)',
  jsonb_array_length(j->'correos') = 5, j::text FROM res WHERE clave = 'claim';
INSERT INTO chk (nombre, ok, detalle) SELECT 'estados: recuperado, sin_cambio (sigue sin texto), no_encontrado (404), recuperado y el del tope recuperado (050)',
  string_agg(r.clave || ':' || (r.j->>'status'), ',' ORDER BY r.clave)
    = 'con_extracto:recuperado,espacios:no_encontrado,nulo:sin_cambio,salto:recuperado,tope:recuperado',
  string_agg(r.clave || ':' || (r.j->>'status'), ',' ORDER BY r.clave) FROM res r WHERE r.clave IN ('salto', 'nulo', 'espacios', 'con_extracto', 'tope');
INSERT INTO chk (nombre, ok, detalle) SELECT 'el recuperado: body_text nuevo, extracto rellenado en una línea, 12 lo ve pendiente',
  e.body_text = E'Texto recuperado fake del HTML.\\nSegunda linea fake.' AND e.snippet = 'Texto recuperado fake del HTML. Segunda linea fake.'
  AND EXISTS (SELECT 1 FROM mail.embedding_pending('modelo-fake') p WHERE p.email_id = e.id AND p.source = 'body'), e.snippet
  FROM mail.emails e WHERE e.id = (SELECT id FROM ids WHERE clave = 'salto');
INSERT INTO chk (nombre, ok, detalle) SELECT 'con extracto previo: cambia el cuerpo y el extracto se conserva',
  e.body_text = 'Cuerpo recuperado fake.' AND e.snippet = 'Extracto fake que ya estaba', e.snippet
  FROM mail.emails e WHERE e.id = (SELECT id FROM ids WHERE clave = 'con_extracto');
INSERT INTO chk (nombre, ok, detalle) SELECT 'sin texto visible en Gmail o 404: el correo local no cambia',
  (SELECT body_text IS NULL FROM mail.emails WHERE id = (SELECT id FROM ids WHERE clave = 'nulo'))
  AND (SELECT body_text = E' \\u00A0 \\t ' FROM mail.emails WHERE id = (SELECT id FROM ids WHERE clave = 'espacios')), NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'el del tope sigue como en 050 (texto más largo)', length(e.body_text) = 25000, length(e.body_text)::text
  FROM mail.emails e WHERE e.id = (SELECT id FROM ids WHERE clave = 'tope');
INSERT INTO chk (nombre, ok, detalle) SELECT 'el error guardado no lleva direcciones', NOT EXISTS (SELECT 1 FROM mail.body_recovery WHERE last_error ~ '@'), NULL;
SELECT (CASE WHEN ok THEN 'ok' ELSE 'FALLO' END) || '|' || nombre || '|' || coalesce(detalle, '') FROM chk ORDER BY n;
ROLLBACK;
`;
    const res = await db.sql(sql);
    ok(res.ok, 'la transacción de prueba se ejecuta entera', res.err);
    for (const linea of res.out.split('\n').filter((l) => /^(ok|FALLO)\|/.test(l))) {
      const [estado, nombre, detalle] = linea.split('|');
      ok(estado === 'ok', nombre, detalle);
    }
    ok(await db.valor('SELECT count(*) FROM mail.accounts;') === '0', 'ROLLBACK: no quedan la cuenta ni los correos sintéticos');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
