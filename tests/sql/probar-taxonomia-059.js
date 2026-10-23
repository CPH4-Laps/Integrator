#!/usr/bin/env node
// Comprueba la migración 059 (#965): tax-v4 en 17, el proveedor en las señales y lo de tax-v3 se repite siempre (aunque
// tenga contexto determinista), sin tocar lo de tax-v2. Base efímera del entorno compartido con init.sql y todas las
// migraciones; todo dentro de una transacción que se deshace (ROLLBACK), con una cuenta Gmail y una Outlook y correos
// sintéticos (example.test). Nunca toca el stack real.
//   node tests/sql/probar-taxonomia-059.js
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
  const db = await E.crearBase('taxonomia-059', { migraciones: 'todas' });
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '059-taxonomia-tax-v4';") === '1', '059 aplicada');
    // g1 Gmail tax-v2 sin nada, g2 Gmail tax-v3 con contexto determinista (radicado en el asunto), o1 Outlook tax-v3,
    // o2 Outlook nuevo.
    const sql = `\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, ok boolean, detalle text);
GRANT ALL ON chk TO mail_app;
GRANT USAGE ON SEQUENCE chk_n_seq TO mail_app;
CREATE TEMP TABLE ids (k text PRIMARY KEY, id bigint);
GRANT ALL ON ids TO mail_app;
CREATE TEMP TABLE r (k text, j jsonb);
GRANT ALL ON r TO mail_app;
INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'taxonomia.g@example.test', 'personal'),
                                                          ('outlook', 'taxonomia.o@example.test', 'personal');
WITH n AS (
    INSERT INTO mail.emails (provider, account, message_id, from_addr, from_name, subject, body_text, received_at)
    VALUES ('gmail', 'taxonomia.g@example.test', 'g1', 'ana.g1@empresa.example.test', 'Ana Prueba', 'Asunto g1', 'Hola', now() - interval '1 minute'),
           ('gmail', 'taxonomia.g@example.test', 'g2', 'ana.g2@empresa.example.test', 'Ana Prueba', 'Radicado 4455 de tu solicitud', 'Hola', now() - interval '2 minutes'),
           ('outlook', 'taxonomia.o@example.test', 'o1', 'ana.o1@empresa.example.test', 'Ana Prueba', 'Asunto o1', 'Hola', now() - interval '3 minutes'),
           ('outlook', 'taxonomia.o@example.test', 'o2', 'ana.o2@empresa.example.test', 'Ana Prueba', 'Asunto o2', 'Hola', now() - interval '4 minutes')
    RETURNING id, message_id)
INSERT INTO ids SELECT message_id, id FROM n;
INSERT INTO mail.taxonomy_results (email_id, prompt_version, status, labels)
SELECT id, 'tax-v2', 'clasificado', '{}' FROM ids WHERE k = 'g1'
UNION ALL SELECT id, 'tax-v3', 'clasificado', ARRAY['08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'] FROM ids WHERE k IN ('g2', 'o1');

INSERT INTO chk (nombre, ok, detalle) SELECT 'taxonomy_version es tax-v4', mail.taxonomy_version() = 'tax-v4', mail.taxonomy_version();
INSERT INTO chk (nombre, ok, detalle) SELECT 'g2 tiene contexto determinista y es candidato',
  mail.taxonomy_candidate(e) AND EXISTS (SELECT 1 FROM unnest(mail.taxonomy_det(e)) y WHERE y ~ '^0[2-9] '), mail.taxonomy_det(e)::text
  FROM mail.emails e JOIN ids ON ids.id = e.id WHERE ids.k = 'g2';
INSERT INTO r SELECT 'estimar', mail.taxonomy_reclasificar_estimar();
INSERT INTO chk (nombre, ok, detalle) SELECT 'estimar: solo lo de tax-v2 (1), sin lo de tax-v3', (j->>'todos')::int = 1 AND (j->>'vacios')::int = 1, j::text FROM r WHERE k = 'estimar';

SET LOCAL ROLE mail_app;
INSERT INTO r SELECT 'no', mail.claim_taxonomy('{"prompt_version": "tax-v4", "lote": 10}');
INSERT INTO chk (nombre, ok, detalle) SELECT 'con no: lo de tax-v3 (también con contexto determinista) y el nuevo; no lo de tax-v2',
  (SELECT array_agg(k ORDER BY k) FROM ids WHERE id IN (SELECT (c->>'email_id')::bigint FROM jsonb_array_elements(j->'correos') c)) = ARRAY['g2', 'o1', 'o2'], (j->'correos')::text
  FROM r WHERE k = 'no';
INSERT INTO chk (nombre, ok, detalle) SELECT 'las señales llevan el proveedor de cada correo',
  bool_and(c->'senales'->>'proveedor' = CASE WHEN ids.k LIKE 'g%' THEN 'gmail' ELSE 'outlook' END), NULL
  FROM r, jsonb_array_elements(r.j->'correos') c JOIN ids ON ids.id = (c->>'email_id')::bigint WHERE r.k = 'no';
INSERT INTO chk (nombre, ok, detalle) SELECT 'lo de tax-v3 pasa a tax-v4 en_curso con intentos = 1',
  bool_and(x.prompt_version = 'tax-v4' AND x.status = 'en_curso' AND x.attempts = 1), NULL
  FROM mail.taxonomy_results x JOIN ids ON ids.id = x.email_id WHERE ids.k IN ('g2', 'o1');
INSERT INTO chk (nombre, ok, detalle) SELECT 'lo de tax-v2 sigue igual', x.prompt_version = 'tax-v2' AND x.status = 'clasificado', x.prompt_version
  FROM mail.taxonomy_results x JOIN ids ON ids.id = x.email_id WHERE ids.k = 'g1';
RESET ROLE;

-- Mientras no termina, el correo de tax-v3 con más de 6 h conserva sus etiquetas (no se ponen y se quitan).
UPDATE mail.taxonomy_results SET prompt_version = 'tax-v3', status = 'clasificado' FROM ids WHERE email_id = ids.id AND ids.k = 'o1';
INSERT INTO chk (nombre, ok, detalle) SELECT 'taxonomy_rerun pide repetir lo de tax-v3', mail.taxonomy_rerun(x), NULL
  FROM mail.taxonomy_results x JOIN ids ON ids.id = x.email_id WHERE ids.k = 'o1';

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
