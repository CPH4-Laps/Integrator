#!/usr/bin/env node
// Comprueba la migración 052 (#902, fase 2): índice remitente→carpeta de Outlook, carpeta sugerida, categoría por
// carpeta y propuestas de reglas. Base efímera del entorno compartido con init.sql y todas las migraciones; todo dentro
// de una transacción que se deshace (ROLLBACK), con una cuenta sintética, carpetas y remitentes inventados
// (example.test) y dos filas técnicas sin asunto ni cuerpo. Nunca toca el stack real.
//   node tests/sql/probar-indice-052.js
'use strict';

const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

const CTA = 'cuenta.indice902@example.test';
const B = 'https://graph.microsoft.com/v1.0/me/mailFolders';
const SEL = '$select=id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden';
const MSG = '/messages?$select=from,sender,parentFolderId,receivedDateTime&$top=500';

let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};
const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
const js = (o) => `${lit(JSON.stringify(o))}::jsonb`;
const carpeta = (id, nombre, padre, hijas, total = 1) => ({ id, nombre, padre, hijas, total, no_leidos: 0 });
const r = (url, x) => ({ url, status: 200, ...x });
const rem = (s, n, ultimo = '2026-10-10T10:00:00Z') => ({ s, n, primero: '2026-01-01T10:00:00Z', ultimo });

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('indice-052', { migraciones: 'todas' });
  const app = db.roles.mail_app.usuario;
  const reader = db.roles.mail_reader.usuario;
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '052-outlook-indice-remitentes';") === '1', '052 aplicada');
    const paso = `mail.outlook_carpetas_paso(${js({ account: CTA })})`;
    const guardar = (res) => `mail.outlook_carpetas_guardar(${js({ account: CTA, resultados: res })})`;
    const conocidas = [
      r(`${B}/inbox?${SEL}`, { carpetas: [carpeta('FInbox', 'Bandeja de entrada', 'FRaiz', 1, 9)] }),
      r(`${B}/drafts?${SEL}`, { carpetas: [carpeta('FDrafts', 'Borradores', 'FRaiz', 0)] }),
      r(`${B}/outbox?${SEL}`, { carpetas: [carpeta('FOut', 'Bandeja de salida', 'FRaiz', 0)] }),
      r(`${B}/sentitems?${SEL}`, { carpetas: [carpeta('FSent', 'Enviados', 'FRaiz', 0)] }),
      r(`${B}/deleteditems?${SEL}`, { carpetas: [carpeta('FDel', 'Eliminados', 'FRaiz', 1)] }),
      r(`${B}/junkemail?${SEL}`, { carpetas: [carpeta('FJunk', 'No deseado', 'FRaiz', 0)] }),
      { url: `${B}/archive?${SEL}`, status: 404 },
      r(`${B}?$top=100&${SEL}`, { carpetas: [carpeta('FInbox', 'Bandeja de entrada', 'FRaiz', 1, 9), carpeta('FFacturas', 'Facturas', 'FRaiz', 0, 7),
        carpeta('FProyectos', 'Proyecto Alfa', 'FRaiz', 0, 6), carpeta('FDel', 'Eliminados', 'FRaiz', 1)] }),
    ];
    const hijas = [
      r(`${B}/FInbox/childFolders?$top=100&${SEL}`, { carpetas: [carpeta('FInboxSub', 'Bancos', 'FInbox', 0, 5)] }),
      r(`${B}/FDel/childFolders?$top=100&${SEL}`, { carpetas: [carpeta('FDelSub', 'Viejos', 'FDel', 0, 3)] }),
    ];
    const pag2 = `${B}/FFacturas/messages?%24select=from%2Csender%2CparentFolderId%2CreceivedDateTime&%24top=500&%24skip=500`;
    const mensajes = [
      r(`${B}/FFacturas${MSG}`, { remitentes: [rem('facturas@tienda.example.test', 4), rem('mixto@example.test', 1), rem('repartido@example.test', 2)], next: pag2 }),
      r(`${B}/FProyectos${MSG}`, { remitentes: [rem('mixto@example.test', 1), rem('jefe@empresa.example.test', 3), rem('repartido@example.test', 2), { s: 'no-es-direccion', n: 4 }] }),
      r(`${B}/FInboxSub${MSG}`, { remitentes: [rem('aviso@banco.example.test', 5, '2026-10-12T08:00:00Z')] }),
    ];
    const sql = `\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, ok boolean, detalle text);
GRANT ALL ON chk TO ${app};
GRANT USAGE ON SEQUENCE chk_n_seq TO ${app};
INSERT INTO mail.accounts (provider, address, kind) VALUES ('outlook', ${lit(CTA)}, 'personal');
INSERT INTO chk (nombre, ok, detalle) SELECT 'outlook_indice_remitentes activado por defecto', outlook_indice_remitentes, NULL
  FROM mail.accounts WHERE address = ${lit(CTA)};
SET LOCAL ROLE ${app};
SELECT ${paso} IS NOT NULL AS x \\gset
SELECT ${guardar(conocidas)} IS NOT NULL AS x \\gset
SELECT ${paso} IS NOT NULL AS x \\gset
SELECT ${guardar(hijas)} IS NOT NULL AS x \\gset
CREATE TEMP TABLE p1 AS SELECT ${paso} AS p;
INSERT INTO chk (nombre, ok, detalle) SELECT 'índice: solo las carpetas propias (también bajo la Bandeja de entrada), nunca Bandeja, Borradores, Enviados, Eliminados, No deseado ni Salida',
  p->>'accion' = 'listar' AND (SELECT array_agg(u->>'ref' ORDER BY u->>'ref') FROM jsonb_array_elements(p->'urls') u) = ARRAY['FFacturas', 'FInboxSub', 'FProyectos'],
  p::text FROM p1;
INSERT INTO chk (nombre, ok, detalle) SELECT 'índice: cada GET de mensajes pide solo from, sender, parentFolderId y receivedDateTime',
  NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p->'urls') u WHERE u->>'url' !~ '/messages\\?\\$select=from,sender,parentFolderId,receivedDateTime&\\$top=500$'), NULL FROM p1;
SELECT ${guardar(mensajes)} IS NOT NULL AS x \\gset
CREATE TEMP TABLE p2 AS SELECT ${paso} AS p;
INSERT INTO chk (nombre, ok, detalle) SELECT 'índice: sigue la página siguiente (@odata.nextLink) de la misma carpeta',
  p->>'accion' = 'listar' AND p->'urls'->0->>'url' = ${lit(pag2)}, p::text FROM p2;
SELECT ${guardar([r(pag2, { remitentes: [rem('facturas@tienda.example.test', 1, '2026-10-15T09:00:00Z')] })])} IS NOT NULL AS x \\gset
CREATE TEMP TABLE p3 AS SELECT ${paso} AS p;
RESET ROLE;
INSERT INTO chk (nombre, ok, detalle) SELECT 'índice terminado', (SELECT state FROM mail.mail_folder_scans WHERE account = ${lit(CTA)}) = 'terminado', p::text FROM p3;
INSERT INTO chk (nombre, ok, detalle) SELECT 'agregados: remitente, dominio, carpeta, número y fechas; las dos páginas suman 5',
  (SELECT n FROM mail.outlook_sender_folders WHERE account = ${lit(CTA)} AND sender = 'facturas@tienda.example.test') = 5
  AND (SELECT count(*) FROM mail.outlook_sender_folders WHERE account = ${lit(CTA)}) = 7
  AND (SELECT last_at FROM mail.outlook_sender_folders WHERE account = ${lit(CTA)} AND sender = 'facturas@tienda.example.test') = '2026-10-15T09:00:00Z',
  (SELECT string_agg(folder_id || ':' || n, ',' ORDER BY folder_id, n) FROM mail.outlook_sender_folders WHERE account = ${lit(CTA)});
INSERT INTO chk (nombre, ok, detalle) SELECT 'la tabla del índice no tiene columnas de ids de mensaje, asunto ni cuerpo',
  NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'mail' AND table_name = 'outlook_sender_folders'
               AND column_name ~ '(message|subject|body|snippet|asunto|cuerpo)'), NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'una dirección no válida no entra en el índice',
  NOT EXISTS (SELECT 1 FROM mail.outlook_sender_folders WHERE sender !~ '@'), NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'tras la última página, cada carpeta indexada queda al día (indexed_at y full_indexed_at)',
  count(*) = 3 AND bool_and(indexed_at IS NOT NULL AND full_indexed_at IS NOT NULL), count(*)::text
  FROM mail.mail_folders WHERE account = ${lit(CTA)} AND indexable;
INSERT INTO chk (nombre, ok, detalle) SELECT 'propuesta automática carpeta→categoría por el nombre (Facturas, Proyecto, Bancos)',
  (SELECT string_agg(folder_id || '=' || label, ' | ' ORDER BY folder_id) FROM mail.outlook_folder_categories WHERE account = ${lit(CTA)})
    = 'FFacturas=06 COMPRAS Y SERVICIOS/Facturas | FInboxSub=05 FINANZAS/Bancos | FProyectos=02 TRABAJO/Proyectos',
  (SELECT string_agg(folder_id || '=' || label, ' | ' ORDER BY folder_id) FROM mail.outlook_folder_categories WHERE account = ${lit(CTA)});

-- Señal para la Bandeja de entrada: tres filas técnicas sin asunto ni cuerpo.
INSERT INTO mail.emails (provider, account, message_id, received_at, raw, from_addr) VALUES
  ('outlook', ${lit(CTA)}, 'AAMkIdx1', now(), '{"parentFolderId": "FInbox"}', 'facturas@tienda.example.test'),
  ('outlook', ${lit(CTA)}, 'AAMkIdx2', now(), '{"parentFolderId": "FInbox"}', 'nuevo@tienda.example.test'),
  ('outlook', ${lit(CTA)}, 'AAMkIdx3', now(), '{"parentFolderId": "FInbox"}', 'mixto@example.test');
SET LOCAL ROLE ${app};
SELECT mail.outlook_sugerir(${lit(CTA)}, true) IS NOT NULL AS x \\gset
RESET ROLE;
INSERT INTO chk (nombre, ok, detalle) SELECT 'carpeta sugerida: por remitente (≥ 3 y ≥ 60 %), por dominio (≥ 5) y ninguna si está repartido o es del dominio de la cuenta',
  string_agg(e.message_id || '=' || coalesce(s.folder_id, '-') || '/' || coalesce(s.via, '-'), ' ' ORDER BY e.message_id)
    = 'AAMkIdx1=FFacturas/remitente AAMkIdx2=FFacturas/dominio AAMkIdx3=-/-',
  string_agg(e.message_id || '=' || coalesce(s.folder_id, '-') || '/' || coalesce(s.via, '-'), ' ' ORDER BY e.message_id)
  FROM mail.emails e JOIN mail.outlook_email_suggestions s ON s.email_id = e.id WHERE e.account = ${lit(CTA)};
INSERT INTO chk (nombre, ok, detalle) SELECT 'la categoría de la carpeta sustituye a «Sin clasificar»',
  mail.outlook_categorias_quiere(e.id, ARRAY['10 ARCHIVO Y CONTROL/Sin clasificar']) = ARRAY['06 COMPRAS Y SERVICIOS/Facturas'], NULL
  FROM mail.emails e WHERE e.message_id = 'AAMkIdx1';
INSERT INTO chk (nombre, ok, detalle) SELECT 'y se añade a lo que ya diga la taxonomía; sin taxonomía, nada',
  mail.outlook_categorias_quiere(e.id, ARRAY['01 ACCIÓN/Requiere revisión']) = ARRAY['01 ACCIÓN/Requiere revisión', '06 COMPRAS Y SERVICIOS/Facturas']
  AND mail.outlook_categorias_quiere(e.id, NULL) IS NULL, NULL
  FROM mail.emails e WHERE e.message_id = 'AAMkIdx1';
UPDATE mail.outlook_folder_categories SET activa = false, origen = 'usuario' WHERE account = ${lit(CTA)} AND folder_id = 'FFacturas';
INSERT INTO chk (nombre, ok, detalle) SELECT 'con la categoría de la carpeta desactivada no se añade nada',
  mail.outlook_categorias_quiere(e.id, ARRAY['10 ARCHIVO Y CONTROL/Sin clasificar']) = ARRAY['10 ARCHIVO Y CONTROL/Sin clasificar'], NULL
  FROM mail.emails e WHERE e.message_id = 'AAMkIdx1';
UPDATE mail.outlook_folder_categories SET activa = true WHERE account = ${lit(CTA)} AND folder_id = 'FFacturas';
INSERT INTO chk (nombre, ok, detalle) SELECT 'outlook_category_plan funciona con la carpeta sugerida', count(*) >= 0, count(*)::text
  FROM mail.outlook_category_plan(${lit(CTA)});

-- Propuestas de reglas.
SELECT mail.outlook_reglas_proponer(${lit(CTA)}) IS NOT NULL AS x \\gset
INSERT INTO chk (nombre, ok, detalle) SELECT 'propuestas: 4 por remitente y 2 por dominio, con el conflicto marcado',
  count(*) FILTER (WHERE tipo = 'remitente') = 4 AND count(*) FILTER (WHERE tipo = 'dominio') = 2
  AND (SELECT conflicto FROM mail.outlook_rule_proposals WHERE account = ${lit(CTA)} AND valor = 'repartido@example.test')
  AND count(*) FILTER (WHERE conflicto) = 1,
  string_agg(tipo || ':' || n || '/' || total || CASE WHEN conflicto THEN '!' ELSE '' END, ' ' ORDER BY tipo, n)
  FROM mail.outlook_rule_proposals WHERE account = ${lit(CTA)};
INSERT INTO chk (nombre, ok, detalle) SELECT 'ninguna propuesta de webmail ni del dominio de la cuenta',
  NOT EXISTS (SELECT 1 FROM mail.outlook_rule_proposals WHERE account = ${lit(CTA)} AND tipo = 'dominio' AND valor = 'example.test'), NULL;
INSERT INTO chk (nombre, ok, detalle) SELECT 'ninguna regla aprobada sin el usuario', count(*) = 0, count(*)::text FROM mail.outlook_rule_requests;

-- Refresco incremental: solo lo nuevo de cada carpeta, sin borrar lo ya contado.
UPDATE mail.mail_folders SET indexed_at = now() - interval '21 hours' WHERE account = ${lit(CTA)} AND indexable;
UPDATE mail.mail_folder_scans SET finished_at = now() - interval '7 hours' WHERE account = ${lit(CTA)};
SET LOCAL ROLE ${app};
SELECT ${paso} IS NOT NULL AS x \\gset
SELECT ${guardar(conocidas)} IS NOT NULL AS x \\gset
SELECT ${paso} IS NOT NULL AS x \\gset
SELECT ${guardar(hijas)} IS NOT NULL AS x \\gset
CREATE TEMP TABLE p4 AS SELECT ${paso} AS p;
RESET ROLE;
INSERT INTO chk (nombre, ok, detalle) SELECT 'refresco diario: solo lo recibido después del índice ($filter receivedDateTime gt) y sin borrar lo contado',
  p->>'accion' = 'listar' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p->'urls') u WHERE u->>'url' !~ '\\$filter=receivedDateTime%20gt%202026-10-1')
  AND (SELECT sum(n) FROM mail.outlook_sender_folders WHERE account = ${lit(CTA)}) = 19
  AND (SELECT bool_and(modo = 'nuevos') FROM mail.mail_folder_queue WHERE account = ${lit(CTA)} AND kind = 'mensajes'),
  p::text FROM p4;

INSERT INTO chk (nombre, ok, detalle) SELECT 'panel.estado: el índice solo con números (5 remitentes, 19 correos, 3 carpetas)',
  (c->'carpetas'->'indice'->>'remitentes_unicos')::int = 5 AND (c->'carpetas'->'indice'->>'correos_indexados')::int = 19
  AND (c->'carpetas'->'indice'->>'carpetas_indexables')::int = 3 AND (c->'carpetas'->'indice'->>'correos_con_sugerencia')::int = 2,
  (c->'carpetas'->'indice')::text
  FROM jsonb_array_elements(panel.estado()->'cuentas') c WHERE c->>'proveedor' = 'outlook';
INSERT INTO chk (nombre, ok, detalle) SELECT 'mail_reader no ve el índice de remitentes ni las propuestas; sí la carpeta sugerida',
  NOT has_table_privilege(${lit(reader)}, 'mail.outlook_sender_folders', 'SELECT')
  AND NOT has_table_privilege(${lit(reader)}, 'mail.outlook_rule_proposals', 'SELECT')
  AND has_table_privilege(${lit(reader)}, 'mail.outlook_email_suggestions', 'SELECT')
  AND NOT has_table_privilege(${lit(app)}, 'mail.outlook_rule_requests', 'INSERT'), NULL;
SELECT (CASE WHEN ok THEN 'ok' ELSE 'FALLO' END) || '|' || nombre || '|' || coalesce(detalle, '') FROM chk ORDER BY n;
ROLLBACK;
`;
    const res = await db.sql(sql);
    ok(res.ok, 'la transacción de prueba se ejecuta entera', res.err);
    for (const linea of res.out.split('\n').filter((l) => /^(ok|FALLO)\|/.test(l))) {
      const [estado, nombre, detalle] = linea.split('|');
      ok(estado === 'ok', nombre, detalle);
    }
    ok(await db.valor('SELECT count(*) FROM mail.outlook_sender_folders;') === '0' && await db.valor('SELECT count(*) FROM mail.emails;') === '0',
      'ROLLBACK: no queda nada de la cuenta sintética');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
