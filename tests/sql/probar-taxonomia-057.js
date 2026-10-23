#!/usr/bin/env node
// Comprueba la migración 057 (#958): tax-v3 en 17 sin reclasificar el histórico. Base efímera del entorno compartido con
// init.sql y las migraciones hasta la 057; todo dentro de una transacción que se deshace (ROLLBACK), con una cuenta y correos
// sintéticos (example.test). Nunca toca el stack real.
//   node tests/sql/probar-taxonomia-057.js
'use strict';

const path = require('path');
const fs = require('fs');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));
// Hasta la 057: la 059 (#965) cambia la versión y lo que se repite de tax-v3 (tests/sql/probar-taxonomia-059.js).
const HASTA_057 = fs.readdirSync(path.join(__dirname, '..', '..', 'sql', 'migrations')).filter((f) => /^\d{3}-.*\.sql$/.test(f) && f < '058').sort();

let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('taxonomia-057', { migraciones: HASTA_057 });
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '057-taxonomia-tax-v3';") === '1', '057 aplicada');
    // Correos de una persona (sin listas ni etiquetas): candidatos de 17 y sin contexto determinista.
    // e1 tax-v2 sin nada, e2 tax-v2 con etiqueta, e3 nuevo, e4 tax-v1 sin nada.
    const sql = `\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, ok boolean, detalle text);
GRANT ALL ON chk TO mail_app;
GRANT USAGE ON SEQUENCE chk_n_seq TO mail_app;
CREATE TEMP TABLE ids (k text PRIMARY KEY, id bigint);
GRANT ALL ON ids TO mail_app;
CREATE TEMP TABLE r (k text, j jsonb);
GRANT ALL ON r TO mail_app;
INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'taxonomia.a@example.test', 'personal');
WITH n AS (
    INSERT INTO mail.emails (provider, account, message_id, from_addr, from_name, subject, body_text, received_at)
    SELECT 'gmail', 'taxonomia.a@example.test', 'm' || k, 'ana.' || k || '@empresa.example.test', 'Ana Prueba', 'Asunto ' || k,
           'Hola, ¿me confirmas lo del jueves?', now() - (k || ' minutes')::interval
      FROM generate_series(1, 4) k
    RETURNING id, message_id)
INSERT INTO ids SELECT 'e' || substr(message_id, 2), id FROM n;
INSERT INTO mail.taxonomy_results (email_id, prompt_version, status, labels)
SELECT id, 'tax-v2', 'clasificado', '{}' FROM ids WHERE k = 'e1'
UNION ALL SELECT id, 'tax-v2', 'clasificado', ARRAY['02 TRABAJO/Proyectos'] FROM ids WHERE k = 'e2'
UNION ALL SELECT id, 'tax-v1', 'clasificado', '{}' FROM ids WHERE k = 'e4';

INSERT INTO chk (nombre, ok, detalle) SELECT 'taxonomy_version es tax-v3', mail.taxonomy_version() = 'tax-v3', mail.taxonomy_version();
INSERT INTO chk (nombre, ok, detalle) SELECT 'ajuste taxonomia_reclasificar = no por defecto', value = 'no', value FROM mail.settings WHERE key = 'taxonomia_reclasificar';
INSERT INTO chk (nombre, ok, detalle) SELECT 'taxonomy_rerun es STABLE (lee el ajuste)', provolatile = 's', provolatile::text FROM pg_proc WHERE oid = 'mail.taxonomy_rerun(mail.taxonomy_results)'::regprocedure;
DO $$
BEGIN
    UPDATE mail.settings SET value = 'otro' WHERE key = 'taxonomia_reclasificar';
    INSERT INTO chk (nombre, ok) VALUES ('el ajuste solo admite no, vacios o todos', false);
EXCEPTION WHEN check_violation THEN
    INSERT INTO chk (nombre, ok) VALUES ('el ajuste solo admite no, vacios o todos', true);
END $$;
INSERT INTO chk (nombre, ok, detalle) SELECT 'los cuatro son candidatos sin contexto determinista',
  bool_and(mail.taxonomy_candidate(e) AND NOT EXISTS (SELECT 1 FROM unnest(mail.taxonomy_det(e)) y WHERE y !~ '^01 ')), NULL
  FROM mail.emails e JOIN ids USING (id);
INSERT INTO r SELECT 'estimar_no', mail.taxonomy_reclasificar_estimar();
INSERT INTO chk (nombre, ok, detalle) SELECT 'estimar: 1 vacío y 2 en total de tax-v2, solo números', (j->>'vacios')::int = 1 AND (j->>'todos')::int = 2 AND j->>'ajuste' = 'no' AND j::text !~ '@', j::text FROM r WHERE k = 'estimar_no';

SET LOCAL ROLE mail_app;
INSERT INTO r SELECT 'no', mail.claim_taxonomy('{"prompt_version": "tax-v3", "lote": 10}');
INSERT INTO chk (nombre, ok, detalle) SELECT 'con no: solo el nuevo y el de tax-v1 sin nada, no los de tax-v2',
  (SELECT array_agg(k ORDER BY k) FROM ids WHERE id IN (SELECT (c->>'email_id')::bigint FROM jsonb_array_elements(j->'correos') c)) = ARRAY['e3', 'e4'], (j->'correos')::text
  FROM r WHERE k = 'no';
INSERT INTO chk (nombre, ok, detalle) SELECT 'cada correo reservado lleva intentos = 1 y las señales',
  bool_and((c->>'intentos')::int = 1 AND c->'senales' ? 'dominio'), NULL
  FROM r, jsonb_array_elements(r.j->'correos') c WHERE r.k = 'no';
INSERT INTO chk (nombre, ok, detalle) SELECT 'los tax-v2 siguen con su resultado (ni en_curso ni tax-v3)',
  bool_and(x.prompt_version = 'tax-v2' AND x.status = 'clasificado'), NULL
  FROM mail.taxonomy_results x JOIN ids ON ids.id = x.email_id WHERE ids.k IN ('e1', 'e2');
RESET ROLE;

-- Un error de tax-v3 a los 10 min se reintenta con el intento siguiente.
UPDATE mail.taxonomy_results SET status = 'error', updated_at = now() - interval '11 minutes' FROM ids WHERE email_id = ids.id AND ids.k = 'e3';
SET LOCAL ROLE mail_app;
INSERT INTO r SELECT 'error', mail.claim_taxonomy('{"prompt_version": "tax-v3", "lote": 10}');
INSERT INTO chk (nombre, ok, detalle) SELECT 'un error se reintenta con intentos = 2',
  jsonb_array_length(j->'correos') = 1 AND (j->'correos'->0->>'intentos')::int = 2, (j->'correos')::text FROM r WHERE k = 'error';
RESET ROLE;

UPDATE mail.settings SET value = 'vacios' WHERE key = 'taxonomia_reclasificar';
SET LOCAL ROLE mail_app;
INSERT INTO r SELECT 'vacios', mail.claim_taxonomy('{"prompt_version": "tax-v3", "lote": 10}');
INSERT INTO chk (nombre, ok, detalle) SELECT 'con vacios: el de tax-v2 sin nada, no el que tiene etiquetas',
  (SELECT array_agg(k ORDER BY k) FROM ids WHERE id IN (SELECT (c->>'email_id')::bigint FROM jsonb_array_elements(j->'correos') c)) = ARRAY['e1'], (j->'correos')::text
  FROM r WHERE k = 'vacios';
RESET ROLE;

UPDATE mail.settings SET value = 'todos' WHERE key = 'taxonomia_reclasificar';
SET LOCAL ROLE mail_app;
INSERT INTO r SELECT 'todos', mail.claim_taxonomy('{"prompt_version": "tax-v3", "lote": 10}');
INSERT INTO chk (nombre, ok, detalle) SELECT 'con todos: también el de tax-v2 con etiquetas',
  (SELECT array_agg(k ORDER BY k) FROM ids WHERE id IN (SELECT (c->>'email_id')::bigint FROM jsonb_array_elements(j->'correos') c)) = ARRAY['e2'], (j->'correos')::text
  FROM r WHERE k = 'todos';
RESET ROLE;

SELECT (CASE WHEN ok THEN 'ok' ELSE 'FALLO' END) || '|' || nombre || '|' || coalesce(detalle, '') FROM chk ORDER BY n;
ROLLBACK;
`;
    const res = await db.sql(sql);
    ok(res.ok, 'la transacción de prueba se ejecuta entera', res.err);
    for (const linea of res.out.split('\n').filter((l) => /^(ok|FALLO)\|/.test(l))) {
      const [estado, nombre, detalle] = linea.split('|');
      ok(estado === 'ok', nombre, detalle);
    }
    ok(await db.valor('SELECT count(*) FROM mail.emails;') === '0', 'ROLLBACK: no quedan los correos sintéticos');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
