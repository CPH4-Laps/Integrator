#!/usr/bin/env node
// Comprueba la migración 051 (#902) sin datos de correo: una base efímera del entorno compartido con init.sql y todas
// las migraciones de la rama, y todo lo demás dentro de una transacción que se deshace (ROLLBACK) con una cuenta
// outlook sintética (example.test). Sin correos: acciones sin correo o sobre un id de correo inexistente, carpetas e ids
// de Graph inventados. Nunca toca el stack real.
//   node tests/sql/probar-carpetas-051.js
'use strict';

const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

const CTA = 'cuenta.sintetica902@example.test';
const ID_LARGO = `AAMkAG${'Q'.repeat(140)}-_=`;
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

// Todo en una sola sesión: BEGIN ... ROLLBACK. Cada comprobación deja una fila en pg_temp.chk (nombre|valor).
const script = (app) => String.raw`
\set ON_ERROR_STOP 0
BEGIN;
CREATE TEMP TABLE chk (n serial, nombre text, valor text) ON COMMIT DROP;
GRANT ALL ON chk TO ${app};
GRANT USAGE ON SEQUENCE chk_n_seq TO ${app};
INSERT INTO mail.accounts (provider, address, kind) VALUES ('outlook', '${CTA}', 'personal');
-- El índice remitente→carpeta (053) lo prueba tests/sql/probar-indice-053.js; aquí, solo el inventario de 051.
UPDATE mail.accounts SET outlook_indice_remitentes = false WHERE provider = 'outlook' AND address = '${CTA}';
INSERT INTO mail.settings (key, value) VALUES ('rules_mode', 'activo') ON CONFLICT (key) DO UPDATE SET value = 'activo';
INSERT INTO chk (nombre, valor) SELECT 'ajustes_por_defecto', outlook_marcar_leido::text || '/' || outlook_importar_carpetas::text
  || '/' || coalesce(no_etiquetar_marcados::text, 'null') FROM mail.accounts WHERE address = '${CTA}';

-- Histórico de Outlook: ids de Graph largos (049 fallaba con invalid repetition count).
INSERT INTO mail.history_import (provider, account, state) VALUES ('outlook', '${CTA}', 'listando');
SELECT mail.history_listed(jsonb_build_object('provider', 'outlook', 'account', '${CTA}', 'ids',
       jsonb_build_array('${ID_LARGO}', repeat('B', 600)), 'next_page_token', NULL, 'lote', 20, 'reserva', 40,
       'acciones_por_correo', 3, 'q', 'inbox', 'por_pagina', 500)) IS NOT NULL AS x \gset
INSERT INTO chk (nombre, valor) SELECT 'historico_ids_graph', count(*)::text FROM mail.history_import_ids WHERE account = '${CTA}';

-- Tres mensajes sintéticos mínimos (sin asunto, remitente ni cuerpo) en la Bandeja de entrada: con bandera, anclado y
-- sin marcar.
INSERT INTO mail.emails (provider, account, message_id, received_at, raw) VALUES
  ('outlook', '${CTA}', 'SintBandera', now(), '{"parentFolderId": "FInbox", "flag": {"flagStatus": "flagged"}}'),
  ('outlook', '${CTA}', 'SintAnclado', now(), '{"parentFolderId": "FInbox", "flag": {"flagStatus": "notFlagged"}}'),
  ('outlook', '${CTA}', 'SintLibre', now(), '{"parentFolderId": "FInbox", "flag": {"flagStatus": "notFlagged"}}');
UPDATE mail.emails SET pinned = true WHERE account = '${CTA}' AND message_id = 'SintAnclado';
SELECT id AS libre FROM mail.emails WHERE account = '${CTA}' AND message_id = 'SintLibre' \gset
SELECT name AS tax FROM mail.gmail_managed_labels WHERE kind = 'taxonomia' AND name !~ '^01 ' ORDER BY orden LIMIT 1 \gset

-- Acciones que ni existen en mail.actions (mover, borrar, papelera, carpetas): las rechaza ya el CHECK de la tabla.
DO $$
DECLARE
    a text;
    n int := 0;
BEGIN
    FOREACH a IN ARRAY ARRAY['move', 'copy', 'delete', 'trash', 'create_folder', 'delete_folder', 'move_folder'] LOOP
        BEGIN
            INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
            VALUES ('outlook', '${CTA}', (SELECT id FROM mail.emails WHERE account = '${CTA}' AND message_id = 'SintLibre'), a, '{}', 'rule', 'boletines');
        EXCEPTION WHEN check_violation THEN
            n := n + 1;
        END;
    END LOOP;
    INSERT INTO chk (nombre, valor) VALUES ('acciones_inexistentes_rechazadas', n::text);
END $$;

-- Lista blanca: lo prohibido (el trigger vale para cualquier rol que inserte, también el superusuario).
INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES
  ('outlook', '${CTA}', :libre, 'archive', '{}', 'rule', 'boletines'),
  ('outlook', '${CTA}', :libre, 'forward', '{"to": ["otro@example.test"]}', 'rule', 'reenvio-ejemplo'),
  ('outlook', '${CTA}', :libre, 'draft_reply', '{"body": "x"}', 'manual', NULL),
  ('outlook', '${CTA}', NULL, 'draft_new', '{"to": ["otro@example.test"], "body": "x"}', 'manual', NULL),
  ('outlook', '${CTA}', :libre, 'mark_read', '{}', 'rule', 'boletines'),
  ('outlook', '${CTA}', NULL, 'create_filter', '{"labelName": "x"}', 'rule', 'mailhub-etiquetas'),
  ('outlook', '${CTA}', NULL, 'check_label', '{"name": "x", "labelId": "Label_1"}', 'rule', 'mailhub-etiquetas'),
  ('outlook', '${CTA}', NULL, 'delete_label', '{"name": "x", "labelId": "Label_1"}', 'rule', 'mailhub-etiquetas'),
  ('outlook', '${CTA}', NULL, 'list_ids', '{}', 'rule', 'mailhub-etiquetas'),
  ('outlook', '${CTA}', :libre, 'add_labels', '{"categories": ["Mia"]}', 'rule', 'boletines'),
  ('outlook', '${CTA}', :libre, 'add_labels', '{"labelNames": ["Otra del usuario"], "removeLabelNames": []}', 'rule', 'mailhub-etiquetas'),
  ('outlook', '${CTA}', NULL, 'create_label', '{"name": "Otra del usuario", "color": "preset1"}', 'rule', 'mailhub-etiquetas'),
  ('outlook', '${CTA}', :libre, 'check_marca', '{"x": 1}', 'rule', 'mailhub-etiquetas');
INSERT INTO chk (nombre, valor)
SELECT 'prohibidas_bloqueadas', count(*) FILTER (WHERE status = 'error' AND attempts = 99 AND last_error LIKE 'bloqueado%')
       || '/' || count(*) FROM mail.actions WHERE account = '${CTA}';
-- Lo permitido: categorías maestras administradas.
INSERT INTO mail.actions (provider, account, action, payload, source, rule) VALUES
  ('outlook', '${CTA}', 'sync_labels', jsonb_build_object('names', (SELECT jsonb_agg(name) FROM mail.gmail_managed_labels WHERE kind = 'taxonomia')), 'rule', 'mailhub-etiquetas'),
  ('outlook', '${CTA}', 'create_label', jsonb_build_object('name', :'tax', 'color', 'preset3'), 'rule', 'mailhub-etiquetas'),
  ('outlook', '${CTA}', 'patch_label', jsonb_build_object('labelId', 'abc-123', 'name', :'tax', 'color', 'preset3'), 'rule', 'mailhub-etiquetas');
INSERT INTO chk (nombre, valor) SELECT 'permitidas_en_cola', count(*)::text FROM mail.actions
 WHERE account = '${CTA}' AND status = 'pending' AND action IN ('sync_labels', 'create_label', 'patch_label');
SET LOCAL ROLE ${app};
-- Volver a poner en cola lo bloqueado no lo desbloquea.
UPDATE mail.actions SET status = 'pending', attempts = 0 WHERE account = '${CTA}' AND action IN ('archive', 'draft_reply', 'forward', 'mark_read');
INSERT INTO chk (nombre, valor) SELECT 'reencolar_no_desbloquea', count(*)::text FROM mail.actions
 WHERE account = '${CTA}' AND action IN ('archive', 'draft_reply', 'forward', 'mark_read') AND status = 'error' AND attempts = 99;
-- La reserva de 04 solo devuelve las permitidas.
INSERT INTO chk (nombre, valor) SELECT 'reservadas', string_agg(action, ',' ORDER BY action) FROM mail.claim_actions(20, '${CTA}');
-- Un «bloqueado:» que devuelva la lista blanca de 04 no se reintenta.
SELECT mail.finish_action(jsonb_build_object('id', (SELECT id FROM mail.actions WHERE account = '${CTA}' AND action = 'patch_label'),
       'ok', false, 'error', 'bloqueado: lista blanca de Graph (Outlook solo categorías): POST /messages/{id}/move'));
INSERT INTO chk (nombre, valor) SELECT 'bloqueado_04_sin_reintento', attempts::text FROM mail.actions WHERE account = '${CTA}' AND action = 'patch_label';
RESET ROLE;

-- Con outlook_marcar_leido activado (por defecto no), archivar sigue bloqueado y solo mark_read en la Bandeja pasa.
UPDATE mail.accounts SET outlook_marcar_leido = true WHERE address = '${CTA}';
INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES
  ('outlook', '${CTA}', :libre, 'archive', '{}', 'manual', NULL), ('outlook', '${CTA}', :libre, 'mark_read', '{}', 'manual', NULL);
INSERT INTO chk (nombre, valor) SELECT 'con_marcar_leido', string_agg(action || ':' || status, ',' ORDER BY action) FROM mail.actions
 WHERE account = '${CTA}' AND source = 'manual' AND action IN ('archive', 'mark_read');
UPDATE mail.accounts SET outlook_marcar_leido = false WHERE address = '${CTA}';
DELETE FROM mail.actions WHERE account = '${CTA}' AND source = 'manual' AND action = 'mark_read';

INSERT INTO chk (nombre, valor) SELECT 'marcado_correo_inexistente', mail.email_marcado(999999999)::text;
INSERT INTO chk (nombre, valor) SELECT 'motivo_check_marca_sin_correo', left(coalesce(mail.outlook_accion_motivo('${CTA}', 'check_marca', 'mailhub-etiquetas', '{}', NULL), 'NULL'), 9);

-- Marcados y anclados: las categorías solo se encolan para el que no está marcado; los otros se releen (check_marca).
INSERT INTO chk (nombre, valor) SELECT 'marcados', string_agg(message_id || ':' || coalesce(flag_status, '-') || ':' || folder_id || ':' || mail.email_marcado(id), ',' ORDER BY message_id)
  FROM mail.emails WHERE account = '${CTA}';
INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
SELECT 'outlook', '${CTA}', e.id, 'add_labels', jsonb_build_object('labelNames', jsonb_build_array(:'tax'), 'removeLabelNames', '[]'::jsonb), 'rule', 'mailhub-etiquetas'
  FROM mail.emails e WHERE e.account = '${CTA}';
INSERT INTO chk (nombre, valor) SELECT 'categorias_marcados', string_agg(e.message_id || ':' || a.status || ':' || left(coalesce(a.last_error, '-'), 8), ',' ORDER BY e.message_id)
  FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id WHERE a.account = '${CTA}' AND a.action = 'add_labels' AND a.payload->'labelNames' ? :'tax';
INSERT INTO chk (nombre, valor) SELECT 'plan_sin_marcados', count(*) FILTER (WHERE e.message_id IN ('SintBandera', 'SintAnclado'))::text
  FROM mail.outlook_category_plan('${CTA}') p JOIN mail.emails e ON e.id = p.email_id;
DELETE FROM mail.actions WHERE account = '${CTA}' AND action = 'add_labels' AND payload->'labelNames' ? :'tax';
SET LOCAL ROLE ${app};
INSERT INTO chk (nombre, valor) SELECT 'encolar_marcados', mail.outlook_encolar_categorias('${CTA}', 20)::text;
INSERT INTO chk (nombre, valor) SELECT 'relectura_marcados', string_agg(e.message_id, ',' ORDER BY e.message_id)
  FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id WHERE a.account = '${CTA}' AND a.action = 'check_marca' AND a.status = 'pending';
INSERT INTO chk (nombre, valor) SELECT 'categorias_tras_encolar', coalesce(string_agg(e.message_id, ',' ORDER BY e.message_id), '-')
  FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id WHERE a.account = '${CTA}' AND a.action = 'add_labels' AND a.status = 'pending' AND e.message_id IN ('SintBandera', 'SintAnclado');
-- 04 relee: el usuario quitó la bandera; el correo vuelve a ser elegible.
SELECT mail.finish_action(jsonb_build_object('id', a.id, 'ok', true, 'error', NULL,
       'result', jsonb_build_object('status', 200, 'marca', jsonb_build_object('flag', 'notFlagged', 'anclado', false))))
  FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id WHERE a.account = '${CTA}' AND a.action = 'check_marca' AND e.message_id = 'SintBandera' \gset
INSERT INTO chk (nombre, valor) SELECT 'desmarcado_elegible', flag_status || ':' || (NOT mail.email_marcado(id))::text || ':' || (marca_checked_at IS NOT NULL)::text
  FROM mail.emails WHERE account = '${CTA}' AND message_id = 'SintBandera';
-- 04 encuentra el correo marcado justo antes del PATCH: omitido, sin reintento ni error visible.
RESET ROLE;
INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule)
SELECT 'outlook', '${CTA}', e.id, 'add_labels', jsonb_build_object('labelNames', jsonb_build_array(:'tax'), 'removeLabelNames', '[]'::jsonb), 'rule', 'mailhub-etiquetas'
  FROM mail.emails e WHERE e.account = '${CTA}' AND e.message_id = 'SintBandera';
SET LOCAL ROLE ${app};
SELECT mail.finish_action(jsonb_build_object('id', a.id, 'ok', false,
       'error', 'omitido: correo marcado con bandera o anclado en Outlook (no se categoriza)',
       'result', jsonb_build_object('marca', jsonb_build_object('flag', 'flagged', 'anclado', false))))
  FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id
 WHERE a.account = '${CTA}' AND a.action = 'add_labels' AND e.message_id = 'SintBandera' AND a.status = 'pending' \gset
INSERT INTO chk (nombre, valor) SELECT 'omitido_antes_del_patch', a.status || ':' || a.attempts || ':' || mail.action_gone(a.last_error) || ':' || e.flag_status
  FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id
 WHERE a.account = '${CTA}' AND a.action = 'add_labels' AND e.message_id = 'SintBandera' AND a.payload->'labelNames' ? :'tax';
INSERT INTO chk (nombre, valor) SELECT 'gmail_label_applied_omitido', count(*)::text FROM mail.gmail_label_applied g JOIN mail.emails e ON e.id = g.email_id WHERE e.account = '${CTA}';
RESET ROLE;

-- Inventario de carpetas (solo lectura), con carpetas inventadas.
SET LOCAL ROLE ${app};
INSERT INTO chk (nombre, valor) SELECT 'paso_1', (p->>'accion') || ':' || jsonb_array_length(p->'urls')
  FROM mail.outlook_carpetas_paso(jsonb_build_object('account', '${CTA}')) p;
CREATE TEMP TABLE r AS
SELECT jsonb_agg(CASE q.kind
    WHEN 'conocida' THEN CASE q.ref WHEN 'inbox' THEN jsonb_build_object('url', q.url, 'status', 200, 'carpetas', jsonb_build_array(
                              jsonb_build_object('id', 'FInbox', 'nombre', 'Bandeja de entrada', 'padre', 'FRaiz', 'hijas', 0, 'total', 5, 'no_leidos', 1)))
                                    WHEN 'drafts' THEN jsonb_build_object('url', q.url, 'status', 200, 'carpetas', jsonb_build_array(
                              jsonb_build_object('id', 'FDrafts', 'nombre', 'Borradores', 'padre', 'FRaiz', 'hijas', 0, 'total', 1)))
                                    ELSE jsonb_build_object('url', q.url, 'status', 404) END
    ELSE jsonb_build_object('url', q.url, 'status', 200, 'carpetas', jsonb_build_array(
           jsonb_build_object('id', 'FInbox', 'nombre', 'Bandeja de entrada', 'padre', 'FRaiz', 'hijas', 0, 'total', 5),
           jsonb_build_object('id', 'FDrafts', 'nombre', 'Borradores', 'padre', 'FRaiz', 'hijas', 0, 'total', 1),
           jsonb_build_object('id', 'FCarpetaA', 'nombre', 'Carpeta A', 'padre', 'FRaiz', 'hijas', 1, 'total', 3))) END) AS res
  FROM mail.mail_folder_queue q WHERE q.account = '${CTA}';
SELECT mail.outlook_carpetas_guardar(jsonb_build_object('account', '${CTA}', 'resultados', (SELECT res FROM r))) IS NOT NULL AS x \gset
INSERT INTO chk (nombre, valor) SELECT 'paso_2', (p->>'accion') || ':' || jsonb_array_length(p->'urls') || ':' || (p->'urls'->0->>'url' LIKE '%/FCarpetaA/childFolders%')
  FROM mail.outlook_carpetas_paso(jsonb_build_object('account', '${CTA}')) p;
SELECT mail.outlook_carpetas_guardar(jsonb_build_object('account', '${CTA}', 'resultados', jsonb_build_array(jsonb_build_object(
       'url', (SELECT url FROM mail.mail_folder_queue WHERE account = '${CTA}' LIMIT 1), 'status', 200,
       'carpetas', jsonb_build_array(jsonb_build_object('id', 'FSubA1', 'nombre', 'Sub A1', 'padre', 'FCarpetaA', 'hijas', 0, 'total', 2)))))) IS NOT NULL AS x \gset
INSERT INTO chk (nombre, valor) SELECT 'paso_3', p->>'accion' FROM mail.outlook_carpetas_paso(jsonb_build_object('account', '${CTA}')) p;
INSERT INTO chk (nombre, valor) SELECT 'rutas', string_agg(path || ':' || coalesce(well_known, '-'), ',' ORDER BY path) FROM mail.mail_folders WHERE account = '${CTA}';
INSERT INTO chk (nombre, valor) SELECT 'estado_lectura', state FROM mail.mail_folder_scans WHERE account = '${CTA}';
RESET ROLE;

-- La cola solo admite GET de mailFolders.
DO $$
BEGIN
    INSERT INTO mail.mail_folder_queue (provider, account, url, kind) VALUES ('outlook', '${CTA}', 'https://graph.microsoft.com/v1.0/me/messages/x/move', 'carpetas');
    INSERT INTO chk (nombre, valor) VALUES ('cola_rechaza_otras_url', 'no');
EXCEPTION WHEN check_violation THEN
    INSERT INTO chk (nombre, valor) VALUES ('cola_rechaza_otras_url', 'si');
END $$;

-- Con outlook_importar_carpetas: los ids de las demás carpetas (no de la Bandeja de entrada ni de Borradores).
UPDATE mail.accounts SET outlook_importar_carpetas = true WHERE address = '${CTA}';
UPDATE mail.mail_folder_scans SET finished_at = now() - interval '7 hours' WHERE account = '${CTA}';
SET LOCAL ROLE ${app};
SELECT mail.outlook_carpetas_paso(jsonb_build_object('account', '${CTA}')) IS NOT NULL AS x \gset
SELECT mail.outlook_carpetas_guardar(jsonb_build_object('account', '${CTA}', 'resultados', (SELECT res FROM r))) IS NOT NULL AS x \gset
SELECT mail.outlook_carpetas_paso(jsonb_build_object('account', '${CTA}')) IS NOT NULL AS x \gset
SELECT mail.outlook_carpetas_guardar(jsonb_build_object('account', '${CTA}', 'resultados', jsonb_build_array(jsonb_build_object(
       'url', (SELECT url FROM mail.mail_folder_queue WHERE account = '${CTA}' LIMIT 1), 'status', 200,
       'carpetas', jsonb_build_array(jsonb_build_object('id', 'FSubA1', 'nombre', 'Sub A1', 'padre', 'FCarpetaA', 'hijas', 0, 'total', 2)))))) IS NOT NULL AS x \gset
INSERT INTO chk (nombre, valor) SELECT 'paso_mensajes', (p->>'accion') || ':' || coalesce((SELECT string_agg(split_part(split_part(u->>'url', '/mailFolders/', 2), '/', 1), ',' ORDER BY 1)
  FROM jsonb_array_elements(coalesce(p->'urls', '[]')) u), '') FROM mail.outlook_carpetas_paso(jsonb_build_object('account', '${CTA}')) p;
SELECT mail.outlook_carpetas_guardar(jsonb_build_object('account', '${CTA}', 'resultados', (SELECT coalesce(jsonb_agg(jsonb_build_object('url', q.url, 'status', 200,
       'ids', CASE WHEN q.ref = 'FCarpetaA' THEN jsonb_build_array('MsgA1', 'MsgA2') ELSE jsonb_build_array('MsgS1') END)), '[]')
       FROM mail.mail_folder_queue q WHERE q.account = '${CTA}'))) IS NOT NULL AS x \gset
INSERT INTO chk (nombre, valor) SELECT 'paso_obtener', (p->>'accion') || ':' || coalesce((SELECT string_agg(x, ',' ORDER BY x) FROM jsonb_array_elements_text(coalesce(p->'ids', '[]')) x), '')
  FROM mail.outlook_carpetas_paso(jsonb_build_object('account', '${CTA}')) p;
RESET ROLE;

-- Panel, invariantes y lector.
INSERT INTO chk (nombre, valor) SELECT 'panel_carpetas', c->'carpetas'->>'modo' || ':' || (c->'carpetas'->>'total') || ':' || (c->'carpetas'->>'acciones_bloqueadas')
  FROM jsonb_array_elements(panel.estado()->'cuentas') c WHERE c->>'proveedor' = 'outlook';
INSERT INTO chk (nombre, valor) SELECT 'invariante_bloqueadas', estado || ':' || valor FROM obs.invariantes() WHERE nombre = 'outlook_acciones_bloqueadas_7d';
INSERT INTO chk (nombre, valor) SELECT 'invariante_no_permitidas', estado FROM obs.invariantes() WHERE nombre = 'outlook_acciones_no_permitidas_hechas';
INSERT INTO chk (nombre, valor) SELECT 'encolar_049_ya_no_encola', mail.enqueue_outlook_categories('${CTA}', 20)->>'motivo';
INSERT INTO chk (nombre, valor) SELECT 'encolar_051', coalesce(mail.outlook_encolar_categorias('${CTA}', 20)->>'motivo', '?');
SELECT nombre || '|' || coalesce(valor, 'NULL') FROM chk ORDER BY n;
ROLLBACK;
`;

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('carpetas-051', { migraciones: 'todas' });
  try {
    const v = (sql, rol) => db.valor(sql, rol);
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '051-outlook-carpetas-intocables';") === '1', '051 aplicada con init.sql y 001-049');
    const app = db.roles.mail_app.usuario;
    const filas = Object.fromEntries((await v(script(app))).split('\n').map((l) => l.split('|')));
    const es = (k, esperado, texto) => ok(filas[k] === esperado, texto, `${k} = ${filas[k]}`);
    es('ajustes_por_defecto', 'false/false/null', 'ajustes por defecto: marcar leído e importar carpetas desactivados; no etiquetar marcados según el proveedor');
    es('historico_ids_graph', '1', 'history_listed guarda un id de Graph largo y descarta uno de 600 (sin invalid repetition count)');
    es('acciones_inexistentes_rechazadas', '7', 'mover, copiar, borrar, papelera y carpetas ni existen como acción (CHECK de mail.actions)');
    es('prohibidas_bloqueadas', '13/13', 'archivar, reenviar, borradores, marcar leído, filtros, etiquetas de Gmail y categorías no administradas: bloqueadas (error, attempts 99)');
    es('permitidas_en_cola', '3', 'sync_labels, create_label y patch_label de la taxonomía quedan en cola');
    es('reencolar_no_desbloquea', '4', 'volver a poner en cola lo bloqueado no lo desbloquea');
    es('reservadas', 'create_label,patch_label,sync_labels', 'claim_actions de la cuenta solo devuelve las de categorías');
    es('bloqueado_04_sin_reintento', '99', 'un «bloqueado:» de la lista blanca de 04 no se reintenta');
    es('con_marcar_leido', 'archive:error,mark_read:pending', 'solo con outlook_marcar_leido (desactivado por defecto) pasa mark_read; archivar sigue bloqueado');
    es('marcado_correo_inexistente', 'false', 'email_marcado de un correo que no existe');
    es('motivo_check_marca_sin_correo', 'bloqueado', 'check_marca sin correo: bloqueado');
    es('marcados', 'SintAnclado:notFlagged:FInbox:true,SintBandera:flagged:FInbox:true,SintLibre:notFlagged:FInbox:false',
      'la bandera y la carpeta salen del raw; anclado y con bandera son «marcados»');
    es('categorias_marcados', 'SintAnclado:error:omitido:,SintBandera:error:omitido:,SintLibre:pending:-',
      'no se encolan categorías para un correo con bandera ni para uno anclado (omitido), sí para el que no está marcado');
    es('plan_sin_marcados', '0', 'outlook_category_plan no incluye correos marcados ni anclados');
    es('relectura_marcados', 'SintAnclado,SintBandera', 'los marcados se releen (check_marca, GET)');
    es('categorias_tras_encolar', '-', 'outlook_encolar_categorias no encola categorías para los marcados');
    es('desmarcado_elegible', 'notFlagged:true:true', 'si el usuario quita la bandera, la relectura lo vuelve elegible');
    es('omitido_antes_del_patch', 'error:99:true:flagged', 'marcado justo antes del PATCH: omitido sin reintento, sin gastar tope y con la bandera guardada');
    es('gmail_label_applied_omitido', '0', 'lo omitido no se anota como categoría puesta');
    es('paso_1', 'listar:8', 'inventario: 7 carpetas conocidas y la raíz, solo GET');
    es('paso_2', 'listar:1:true', 'inventario: luego las subcarpetas de la que tiene hijas');
    es('paso_3', 'esperar', 'inventario terminado sin importar otras carpetas');
    es('rutas', 'Bandeja de entrada:inbox,Borradores:drafts,Carpeta A:-,Carpeta A/Sub A1:-', 'rutas con subcarpetas y carpetas conocidas');
    es('estado_lectura', 'terminado', 'lectura terminada');
    es('cola_rechaza_otras_url', 'si', 'la cola solo admite URL de mailFolders');
es('paso_mensajes', 'esperar:', 'aunque se active outlook_importar_carpetas, no se listan ni se copian correos de otras carpetas (decisión del 22-oct, 15:56)');
es('paso_obtener', 'esperar:', 'ni se pide ningún correo de otras carpetas');
    es('panel_carpetas', 'solo_lectura:4:15', 'panel.estado: «Carpetas: solo lectura», inventario y acciones bloqueadas');
    ok(/^FALLO:1[0-9]$/.test(filas.invariante_bloqueadas || ''), 'obs.invariantes avisa (FALLO) de las acciones bloqueadas', filas.invariante_bloqueadas);
    es('invariante_no_permitidas', 'OK', 'ninguna acción no permitida hecha');
    es('encolar_049_ya_no_encola', 'actualiza_el_00_de_outlook', 'un 00 de Outlook anterior a 051 ya no categoriza');
    ok(Boolean(filas.encolar_051) && filas.encolar_051 !== '?', 'outlook_encolar_categorias funciona', filas.encolar_051);
    ok(await v("SELECT count(*) FROM mail.accounts WHERE provider = 'outlook';") === '0', 'ROLLBACK: no queda nada de la cuenta sintética');
    ok(await v("SELECT has_table_privilege('mail_reader', 'mail.mail_folders', 'SELECT') AND NOT has_table_privilege('mail_reader', 'mail.mail_folders', 'INSERT') AND NOT has_table_privilege('mail_reader', 'mail.mail_folder_queue', 'SELECT');") === 't',
      'mail_reader solo lee el inventario');
    ok(await v("SELECT mail.action_gone('omitido: correo marcado con bandera o anclado (no se categoriza)');") === 't', 'omitido (marcado o anclado) no gasta freno ni tope');
    ok(await v("SELECT NOT mail.is_label_action('mailhub-etiquetas', 'patch_label') AND mail.is_label_action('mailhub-etiquetas', 'check_marca');") === 't',
      'check_marca cuenta como de etiquetas (no gasta el freno de 300)');
    ok(Number(await v('SELECT count(*) FROM obs.invariantes();')) > 10, 'obs.invariantes() sigue funcionando');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
