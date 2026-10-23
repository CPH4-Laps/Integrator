#!/usr/bin/env node
// Comprueba la migración 058 (#960): reglas remitente -> tema de estudio y categoría de aprendizaje. Base del entorno
// compartido con init.sql y todas las migraciones; todo dentro de una transacción que se deshace (ROLLBACK), con
// cuentas y correos sintéticos (example.test). Nunca toca el stack real.
//   node tests/sql/probar-reglas-tema-058.js
'use strict';

const fs = require('fs');
const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

// Etiquetas por el final del nombre: así el SQL de la prueba no lleva tildes.
const ET = (fin) => `(SELECT name FROM mail.gmail_managed_labels WHERE name LIKE '%/${fin}')`;

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('reglas-tema-058', { migraciones: 'todas' });
  const app = db.roles.mail_app.usuario;
  const reader = db.roles.mail_reader.usuario;
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '058-reglas-remitente-tema';") === '1', '058 aplicada');
    const repetir = await db.sql(fs.readFileSync(path.join(__dirname, '..', '..', 'sql', 'migrations', '058-reglas-remitente-tema.sql'), 'utf8'));
    ok(repetir.ok, 'volver a aplicar la 058 no falla', repetir.err);
    ok(await db.valor("SELECT string_agg(proname, ',' ORDER BY proname) FROM pg_proc WHERE pronamespace = 'mail'::regnamespace AND proname LIKE 'taxonomy\\_labels%';")
      === 'taxonomy_labels,taxonomy_labels_base', 'tras repetirla: una taxonomy_labels (envoltorio) y una taxonomy_labels_base');
    const sql = `\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, ok boolean, detalle text);
GRANT ALL ON chk TO ${app};
GRANT USAGE ON SEQUENCE chk_n_seq TO ${app};
CREATE TEMP TABLE antes (id bigint PRIMARY KEY, l text[]);
CREATE FUNCTION pg_temp.err(p text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN EXECUTE p; RETURN 'sin error'; EXCEPTION WHEN OTHERS THEN RETURN SQLERRM; END $f$;

INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'regla.a@example.test', 'personal'),
                                                          ('outlook', 'regla.b@example.test', 'personal');
UPDATE mail.accounts SET gmail_trash_candidates = true WHERE address = 'regla.a@example.test';
INSERT INTO mail.tema_catalogo (tema_id, nombre, version) VALUES ('magia', 'Magia', 'prueba'), ('psicologia', 'Psicologia', 'prueba'),
                                                                ('otros', 'Otros', 'prueba');
-- 1 promo y papelera, 2 boletín, 3 factura, 4 destacado, 5 otra dirección del mismo dominio, 6 recién llegado (17 no
-- lo ha visto), 7 dominio con regla solo en la cuenta B, 8 el mismo dominio en la cuenta A, 9 dirección con regla
-- propia dentro de ese dominio, 10 sin regla.
INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at, ingested_at, labels, tags, raw) VALUES
 ('gmail', 'regla.a@example.test', 'r58-1', 'maestra@boletin-magia.example.test', 'Oferta', 'Compra ya el curso con 50 % de descuento', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX','CATEGORY_PROMOTIONS'], ARRAY['promocion','candidato-papelera'], '{}'),
 ('gmail', 'regla.a@example.test', 'r58-2', 'Maestra@Boletin-Magia.example.test', 'Carta', 'Texto de estudio', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX'], ARRAY['boletin'], '{"headers": {"list-unsubscribe": "<mailto:baja@boletin-magia.example.test>"}}'),
 ('gmail', 'regla.a@example.test', 'r58-3', 'maestra@boletin-magia.example.test', 'Factura', 'Factura de tu compra', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX'], ARRAY['factura'], '{}'),
 ('gmail', 'regla.a@example.test', 'r58-4', 'maestra@boletin-magia.example.test', 'Destacado', 'Texto', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX','STARRED','CATEGORY_PROMOTIONS'], ARRAY['promocion'], '{}'),
 ('gmail', 'regla.a@example.test', 'r58-5', 'ventas@boletin-magia.example.test', 'Otra', 'Compra ya', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX','CATEGORY_PROMOTIONS'], ARRAY['promocion','candidato-papelera'], '{}'),
 ('gmail', 'regla.a@example.test', 'r58-6', 'maestra@boletin-magia.example.test', 'Nuevo', 'Texto nuevo', now(), now(), ARRAY['INBOX'], '{}', '{}'),
 ('outlook', 'regla.b@example.test', 'r58-7', 'aviso@news.psico.example.test', 'Psico', 'Texto', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX'], ARRAY['boletin'], '{}'),
 ('gmail', 'regla.a@example.test', 'r58-8', 'aviso@news.psico.example.test', 'Psico A', 'Texto', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX'], ARRAY['boletin'], '{}'),
 ('outlook', 'regla.b@example.test', 'r58-9', 'magia@news.psico.example.test', 'Magia en B', 'Texto', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX'], '{}', '{}'),
 ('gmail', 'regla.a@example.test', 'r58-10', 'nadie@otro.example.test', 'Sin regla', 'Texto', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX','CATEGORY_PROMOTIONS'], ARRAY['promocion'], '{}');
INSERT INTO antes SELECT e.id, mail.taxonomy_labels(e) FROM mail.emails e WHERE e.message_id LIKE 'r58-%';
INSERT INTO chk (nombre, ok, detalle) SELECT 'sin reglas, el envoltorio da lo mismo que la base (también NULL del recién llegado)',
  bool_and(a.l IS NOT DISTINCT FROM mail.taxonomy_labels_base(e)) AND bool_or(a.l IS NULL), NULL
  FROM antes a JOIN mail.emails e ON e.id = a.id;
INSERT INTO chk (nombre, ok, detalle) SELECT 'antes de la regla, el 1 es Marketing y Candidato a papelera',
  a.l @> ARRAY[${ET('Marketing y promociones')}, ${ET('Candidato a papelera')}], a.l::text
  FROM antes a JOIN mail.emails e ON e.id = a.id WHERE e.message_id = 'r58-1';

-- Reglas: dirección (todas las cuentas) -> magia / Lectura pendiente; dominio solo en B -> psicologia / Cursos;
-- dirección dentro de ese dominio -> magia.
INSERT INTO mail.sender_topic_rules (account_id, address, domain, tema_id, label) VALUES
 (NULL, ' Maestra@Boletin-Magia.example.test ', NULL, 'magia', ${ET('Lectura pendiente')}),
 ((SELECT id FROM mail.accounts WHERE address = 'regla.b@example.test'), NULL, 'psico.example.test', 'psicologia', ${ET('Cursos')}),
 (NULL, 'magia@news.psico.example.test', NULL, 'magia', ${ET('Lectura pendiente')});
INSERT INTO chk (nombre, ok, detalle) SELECT 'la dirección se guarda en minúsculas y sin espacios', count(*) = 1, NULL
  FROM mail.sender_topic_rules WHERE address = 'maestra@boletin-magia.example.test';

CREATE TEMP TABLE despues AS SELECT e.message_id AS m, mail.taxonomy_labels(e) AS l, (mail.sender_topic_rule(e)).tema_id AS t
  FROM mail.emails e WHERE e.message_id LIKE 'r58-%';
INSERT INTO chk (nombre, ok, detalle) SELECT 'promo con regla: Lectura pendiente, sin Marketing, papelera ni Boletines',
  l @> ARRAY[${ET('Lectura pendiente')}] AND NOT l && mail.sender_topic_quitar() AND t = 'magia', l::text FROM despues WHERE m = 'r58-1';
INSERT INTO chk (nombre, ok, detalle) SELECT 'boletín con regla (remitente en mayúsculas): Lectura pendiente sin Boletines',
  l = ARRAY[${ET('Lectura pendiente')}], l::text FROM despues WHERE m = 'r58-2';
INSERT INTO chk (nombre, ok, detalle) SELECT 'factura con regla: conserva Facturas y añade Lectura pendiente',
  l @> ARRAY[${ET('Facturas')}, ${ET('Lectura pendiente')}], l::text FROM despues WHERE m = 'r58-3';
INSERT INTO chk (nombre, ok, detalle) SELECT 'destacado con regla: sin etiquetas', l = '{}', l::text FROM despues WHERE m = 'r58-4';
INSERT INTO chk (nombre, ok, detalle) SELECT 'otra dirección del mismo dominio: sin regla y como antes',
  d.t IS NULL AND d.l IS NOT DISTINCT FROM a.l, d.l::text FROM despues d JOIN mail.emails e ON e.message_id = d.m JOIN antes a ON a.id = e.id WHERE d.m = 'r58-5';
INSERT INTO chk (nombre, ok, detalle) SELECT 'recién llegado con regla: no espera a 17 (no NULL)', l = ARRAY[${ET('Lectura pendiente')}], coalesce(l::text, 'NULL') FROM despues WHERE m = 'r58-6';
INSERT INTO chk (nombre, ok, detalle) SELECT 'dominio con regla en la cuenta B (subdominio): psicologia y Cursos',
  t = 'psicologia' AND l @> ARRAY[${ET('Cursos')}] AND NOT l && mail.sender_topic_quitar(), l::text FROM despues WHERE m = 'r58-7';
INSERT INTO chk (nombre, ok, detalle) SELECT 'el mismo dominio en la cuenta A: sin regla y como antes',
  d.t IS NULL AND d.l IS NOT DISTINCT FROM a.l, d.l::text FROM despues d JOIN mail.emails e ON e.message_id = d.m JOIN antes a ON a.id = e.id WHERE d.m = 'r58-8';
INSERT INTO chk (nombre, ok, detalle) SELECT 'la dirección manda sobre el dominio', t = 'magia', t FROM despues WHERE m = 'r58-9';
INSERT INTO chk (nombre, ok, detalle) SELECT 'sin regla: como antes', d.t IS NULL AND d.l IS NOT DISTINCT FROM a.l, d.l::text
  FROM despues d JOIN mail.emails e ON e.message_id = d.m JOIN antes a ON a.id = e.id WHERE d.m = 'r58-10';
INSERT INTO chk (nombre, ok, detalle) SELECT 'sender_topic_correos coincide con sender_topic_rule',
  (SELECT array_agg(c.email_id || ':' || c.tema_id ORDER BY c.email_id) FROM mail.sender_topic_correos() c)
  = (SELECT array_agg(e.id || ':' || (mail.sender_topic_rule(e)).tema_id ORDER BY e.id) FROM mail.emails e WHERE (mail.sender_topic_rule(e)).tema_id IS NOT NULL), NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'plan de Gmail: el 1 añade Lectura pendiente y no Marketing',
  p.agregar @> ARRAY[${ET('Lectura pendiente')}] AND NOT p.agregar && mail.sender_topic_quitar(), p.agregar::text
  FROM mail.gmail_label_plan('regla.a@example.test') p JOIN mail.emails e ON e.id = p.email_id WHERE e.message_id = 'r58-1';

-- Temas del histórico: una corrección del usuario se respeta; luego, pausar la regla de dominio quita sus filas.
INSERT INTO mail.tema_asignaciones (email_id, tema_id, posicion, metodo, version)
  SELECT id, 'psicologia', 1, 'similitud', 'prueba' FROM mail.emails WHERE message_id IN ('r58-1', 'r58-2');
INSERT INTO mail.tema_correcciones (email_id, tema_asignado, tema_correcto)
  SELECT id, 'psicologia', 'psicologia' FROM mail.emails WHERE message_id = 'r58-2';
CREATE TEMP TABLE ap (j jsonb);
INSERT INTO ap SELECT mail.sender_topic_aplicar();
INSERT INTO chk (nombre, ok, detalle) SELECT 'aplicar: 7 correos con regla, 6 asignados, 1 con corrección',
  (j->>'correos')::int = 7 AND (j->>'asignados')::int = 6 AND (j->>'con_correccion')::int = 1, j::text FROM ap;
INSERT INTO chk (nombre, ok, detalle) SELECT 'aplicar: la asignación anterior del 1 pasa a magia por regla y la corregida no cambia',
  (SELECT array_agg(x.tema_id || '/' || x.metodo) FROM mail.tema_asignaciones x JOIN mail.emails e ON e.id = x.email_id WHERE e.message_id = 'r58-1') = ARRAY['magia/regla_remitente']
  AND (SELECT array_agg(x.tema_id || '/' || x.metodo) FROM mail.tema_asignaciones x JOIN mail.emails e ON e.id = x.email_id WHERE e.message_id = 'r58-2') = ARRAY['psicologia/similitud'], NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'aplicar no devuelve direcciones', j::text !~ '@', NULL FROM ap;
UPDATE mail.sender_topic_rules SET estado = 'pausada' WHERE domain = 'psico.example.test';
DELETE FROM ap; INSERT INTO ap SELECT mail.sender_topic_aplicar();
INSERT INTO chk (nombre, ok, detalle) SELECT 'regla pausada: sus correos vuelven a la base y pierden el tema por regla',
  NOT EXISTS (SELECT 1 FROM mail.tema_asignaciones x JOIN mail.emails e ON e.id = x.email_id WHERE e.message_id = 'r58-7')
  AND (SELECT mail.taxonomy_labels(e) FROM mail.emails e WHERE e.message_id = 'r58-7') IS NOT DISTINCT FROM (SELECT a.l FROM antes a JOIN mail.emails e ON e.id = a.id WHERE e.message_id = 'r58-7'),
  (SELECT j::text FROM ap);

-- Guía de estudio: descartados con regla -> pendientes; excluido y sin regla, igual.
INSERT INTO mail.study_extractions (email_id, prompt_version, prefilter_version, status, motivo)
  SELECT id, 'est-v4', 'pre-v1', 'descartado', CASE message_id WHEN 'r58-3' THEN 'excluido' ELSE 'sin_senal_amplio' END
    FROM mail.emails WHERE message_id IN ('r58-1', 'r58-3', 'r58-5');

-- Como mail_app (n8n, guia-estudio.js): leer reglas por funciones, pasar a pendientes y guardar un correo nuevo.
SET LOCAL ROLE ${app};
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_app: estudio pasa 1 a pendientes', mail.sender_topic_estudio('est-v4') = 1, NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_app: el 1 queda pendiente regla_remitente; excluido y sin regla, descartados',
  string_agg(e.message_id || '=' || s.status || '/' || s.motivo, ',' ORDER BY e.message_id) = 'r58-1=pendiente/regla_remitente,r58-3=descartado/excluido,r58-5=descartado/sin_senal_amplio',
  string_agg(e.message_id || '=' || s.status || '/' || s.motivo, ',' ORDER BY e.message_id)
  FROM mail.study_extractions s JOIN mail.emails e ON e.id = s.email_id WHERE e.message_id LIKE 'r58-%';
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_app: versión no válida rechazada', pg_temp.err($q$SELECT mail.sender_topic_estudio('x y')$q$) ~ 'version no valida', NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_app: no puede crear reglas',
  pg_temp.err($q$INSERT INTO mail.sender_topic_rules (address, tema_id, label) VALUES ('x@y.example.test', 'magia', 'z')$q$) ~ 'permission denied', NULL;
INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at, labels, tags, raw)
VALUES ('gmail', 'regla.a@example.test', 'r58-11', 'maestra@boletin-magia.example.test', 'Nuevo', 'Texto', now(), ARRAY['INBOX'], '{}', '{}');
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_app: un correo nuevo del remitente entra en magia por regla',
  EXISTS (SELECT 1 FROM mail.tema_asignaciones x JOIN mail.emails e ON e.id = x.email_id
           WHERE e.message_id = 'r58-11' AND x.tema_id = 'magia' AND x.metodo = 'regla_remitente' AND x.posicion = 1), NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_app: taxonomy_labels del correo nuevo, Lectura pendiente',
  mail.taxonomy_labels(e) = ARRAY[${ET('Lectura pendiente')}], mail.taxonomy_labels(e)::text FROM mail.emails e WHERE e.message_id = 'r58-11';
RESET ROLE;

-- Validación de las reglas.
INSERT INTO chk (nombre, ok, detalle) SELECT 'regla con Marketing: rechazada',
  pg_temp.err(format('INSERT INTO mail.sender_topic_rules (address, tema_id, label) VALUES (%L, %L, %L)', 'a@b.example.test', 'magia',
                     ${ET('Marketing y promociones')})) ~ 'etiqueta no permitida', NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'regla con tema otros: rechazada',
  pg_temp.err(format('INSERT INTO mail.sender_topic_rules (address, tema_id, label) VALUES (%L, %L, %L)', 'a@b.example.test', 'otros',
                     ${ET('Lectura pendiente')})) ~ 'otros', NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'regla de dominio webmail: rechazada',
  pg_temp.err(format('INSERT INTO mail.sender_topic_rules (domain, tema_id, label) VALUES (%L, %L, %L)', 'gmail.com', 'magia',
                     ${ET('Lectura pendiente')})) ~ 'webmail', NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'regla con la dirección de una cuenta propia: rechazada',
  pg_temp.err(format('INSERT INTO mail.sender_topic_rules (address, tema_id, label) VALUES (%L, %L, %L)', 'regla.a@example.test', 'magia',
                     ${ET('Lectura pendiente')})) ~ 'cuenta propia', NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'regla sin dirección ni dominio: rechazada',
  pg_temp.err(format('INSERT INTO mail.sender_topic_rules (tema_id, label) VALUES (%L, %L)', 'magia', ${ET('Lectura pendiente')})) ~ 'check', NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'regla repetida: rechazada (índice único)',
  pg_temp.err(format('INSERT INTO mail.sender_topic_rules (address, tema_id, label) VALUES (%L, %L, %L)', 'maestra@boletin-magia.example.test', 'psicologia',
                     ${ET('Lectura pendiente')})) ~ 'duplicate', NULL;

-- Permisos.
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_reader no lee las reglas; PUBLIC sin permisos',
  NOT has_table_privilege('${reader}', 'mail.sender_topic_rules', 'SELECT')
  AND NOT has_table_privilege('public', 'mail.sender_topic_rules', 'SELECT')
  AND NOT has_function_privilege('public', 'mail.taxonomy_labels(mail.emails)', 'EXECUTE')
  AND has_function_privilege('${app}', 'mail.taxonomy_labels(mail.emails)', 'EXECUTE')
  AND NOT has_function_privilege('${app}', 'mail.sender_topic_aplicar(bigint)', 'EXECUTE'), NULL;
SELECT (CASE WHEN ok THEN 'ok' ELSE 'FALLO' END) || '|' || nombre || '|' || coalesce(detalle, '') FROM chk ORDER BY n;
ROLLBACK;
`;
    const res = await db.sql(sql);
    ok(res.ok, 'la transacción de prueba se ejecuta entera', res.err);
    for (const linea of res.out.split('\n').filter((l) => /^(ok|FALLO)\|/.test(l))) {
      const [estado, nombre, detalle] = linea.split('|');
      ok(estado === 'ok', nombre, detalle);
    }
    ok(await db.valor('SELECT count(*) FROM mail.accounts;') === '0', 'ROLLBACK: no quedan las cuentas sintéticas');
    ok(await db.valor('SELECT count(*) FROM mail.sender_topic_rules;') === '0', 'ROLLBACK: no quedan reglas');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
