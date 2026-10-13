# Evidencia issue #366 paso 06
# Comando: Revision estatica de la migracion 012, numeracion y README (PR #409 + develop 2d0e537)
# Fecha: 2026-10-12 21:24:56 -05:00
# Rama: qa/339-366-evidencias  Commit: 2d0e537
# Secretos y correos fuera de example.* enmascarados.

QA #366 / PR #409 - revision estatica de la migracion 012 y de la documentacion
Arbol: fusion local de 7d72975f3962fc7f2ade7506a550d05b4cff496e (PR) con origin/develop 2d0e537e3db7eb81e4cb9ced44508ee9f6b59d75 -> 320558567313806618aa49a2d784939096b3e890

## Migraciones en origin/develop
sql/migrations/001-adjuntos.sql
sql/migrations/002-extracciones.sql
sql/migrations/004-antivirus-reenvios.sql
sql/migrations/005-modo-estricto-reenvios.sql
sql/migrations/006-extraccion-tika.sql
sql/migrations/010-aviso-reenvios-retenidos.sql

## Migraciones del arbol fusionado
001-adjuntos.sql
002-extracciones.sql
004-antivirus-reenvios.sql
005-modo-estricto-reenvios.sql
006-extraccion-tika.sql
010-aviso-reenvios-retenidos.sql
012-lector-batch-runs.sql

## Migraciones 007-019 en ramas remotas
origin/chore/367-importar-workflow    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/chore/396-fase-b-sql-n8n    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/chore/83-84-evidencias-qa    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/develop    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/feat/127-inline-outlook-sin-hasattachments    sql/migrations/007-escanear-inline-filtradas.sql
origin/feat/127-inline-outlook-sin-hasattachments    sql/migrations/008-inline-outlook-sin-obtener.sql
origin/feat/291-escanear-inline-filtradas    sql/migrations/007-escanear-inline-filtradas.sql
origin/feat/291-escanear-inline-filtradas    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/feat/335-aviso-reenvios-retenidos    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/feat/68-retencion-adjuntos    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/feat/68-retencion-adjuntos    sql/migrations/011-retencion-adjuntos.sql
origin/feat/75-ocr-glm-ocr    sql/migrations/012-ocr-glm.sql
origin/feat/91-entidades-menciones    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/feat/91-entidades-menciones    sql/migrations/013-grafo-entidades.sql
origin/feat/92-consultas-entidad-mcp    sql/migrations/010-aviso-reenvios-retenidos.sql
origin/feat/92-consultas-entidad-mcp    sql/migrations/013-grafo-entidades.sql
origin/feat/92-consultas-entidad-mcp    sql/migrations/015-consultas-entidad.sql
origin/fix/333-m365-sin-reenvio    sql/migrations/009-politica-m365.sql
origin/fix/366-lector-batch-runs    sql/migrations/012-lector-batch-runs.sql
origin/qa/396-evidencias    sql/migrations/010-aviso-reenvios-retenidos.sql

## sql/migrations/012-lector-batch-runs.sql
-- 012: mail_reader puede leer mail.batch_runs (bug #366), para consultar last_started, last_finished y last_stats
-- del orquestador 13 con el rol de solo lectura. La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez. Necesita la 001 (mail.batch_runs).
-- mail.batch_runs no contiene datos personales: solo el nombre del lote, el lease, las fechas y contadores por fase.
-- Solo SELECT: mail_reader no puede insertar, modificar ni borrar filas. GRANT es idempotente: aplicarla otra vez
-- deja los mismos permisos.

\set ON_ERROR_STOP on

GRANT SELECT ON mail.batch_runs TO mail_reader;

## GRANT y REVOKE en sql/init.sql y sql/migrations
sql/init.sql:14:REVOKE ALL ON SCHEMA mail FROM PUBLIC;
sql/init.sql:15:GRANT USAGE ON SCHEMA mail TO mail_app, mail_reader;
sql/init.sql:350:REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA mail FROM PUBLIC;
sql/init.sql:352:GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA mail TO mail_app;
sql/init.sql:353:GRANT USAGE ON ALL SEQUENCES IN SCHEMA mail TO mail_app;
sql/init.sql:354:GRANT EXECUTE ON FUNCTION
sql/init.sql:362:GRANT SELECT ON mail.accounts, mail.emails, mail.notifications, mail.actions, mail.digests TO mail_reader;
sql/init.sql:363:GRANT EXECUTE ON FUNCTION
sql/migrations\004-antivirus-reenvios.sql:253:REVOKE EXECUTE ON FUNCTION
sql/migrations\004-antivirus-reenvios.sql:257:GRANT EXECUTE ON FUNCTION
sql/migrations\004-antivirus-reenvios.sql:261:GRANT SELECT, UPDATE ON mail.av_service TO mail_app;
sql/migrations\001-adjuntos.sql:248:REVOKE EXECUTE ON FUNCTION
sql/migrations\001-adjuntos.sql:253:GRANT SELECT, INSERT, UPDATE ON mail.attachments, mail.batch_runs TO mail_app;
sql/migrations\001-adjuntos.sql:254:GRANT USAGE ON SEQUENCE mail.attachments_id_seq TO mail_app;
sql/migrations\001-adjuntos.sql:255:GRANT EXECUTE ON FUNCTION
sql/migrations\001-adjuntos.sql:261:GRANT SELECT (id, email_id, filename, detected_mime, size_bytes, is_inline, status, status_reason,
sql/migrations\006-extraccion-tika.sql:108:REVOKE EXECUTE ON FUNCTION
sql/migrations\006-extraccion-tika.sql:112:GRANT EXECUTE ON FUNCTION
sql/migrations\002-extracciones.sql:93:REVOKE EXECUTE ON FUNCTION mail.apply_ai_result(jsonb) FROM PUBLIC;
sql/migrations\002-extracciones.sql:94:GRANT EXECUTE ON FUNCTION mail.apply_ai_result(jsonb) TO mail_app;
sql/migrations\002-extracciones.sql:95:GRANT SELECT, INSERT ON mail.extractions TO mail_app;
sql/migrations\002-extracciones.sql:96:GRANT USAGE ON SEQUENCE mail.extractions_id_seq TO mail_app;
sql/migrations\002-extracciones.sql:98:GRANT SELECT (id, email_id, categoria, prioridad, requiere_accion, resumen, data, model, prompt_version, input_sha256,
sql/migrations\002-extracciones.sql:100:GRANT SELECT ON mail.v_montos TO mail_reader;
sql/migrations\005-modo-estricto-reenvios.sql:180:REVOKE EXECUTE ON FUNCTION mail.attachments_incomplete(bigint) FROM PUBLIC;
sql/migrations\005-modo-estricto-reenvios.sql:181:GRANT EXECUTE ON FUNCTION mail.attachments_incomplete(bigint) TO mail_app;
sql/migrations\005-modo-estricto-reenvios.sql:182:GRANT SELECT ON mail.settings TO mail_app;
sql/migrations\005-modo-estricto-reenvios.sql:183:GRANT SELECT, INSERT, UPDATE ON mail.attachment_parts TO mail_app;
sql/migrations\012-lector-batch-runs.sql:10:GRANT SELECT ON mail.batch_runs TO mail_reader;
sql/migrations\010-aviso-reenvios-retenidos.sql:85:REVOKE EXECUTE ON FUNCTION mail.alert_held_forwards(int, int, int) FROM PUBLIC;
sql/migrations\010-aviso-reenvios-retenidos.sql:86:GRANT EXECUTE ON FUNCTION mail.alert_held_forwards(int, int, int) TO mail_app;
sql/migrations\010-aviso-reenvios-retenidos.sql:87:GRANT SELECT, INSERT, UPDATE ON mail.held_forward_alerts TO mail_app;

## README.md: tabla de permisos y consulta de last_stats
189: Permisos de los dos roles sobre el esquema `mail` (`sql/init.sql` y `sql/migrations/`). Ninguno puede borrar filas y `PUBLIC` no tiene ninguno:
190: 
191: | Objeto | `mail_app` (workflows de n8n) | `mail_reader` (MCP, chat, consultas de solo lectura) |
192: | --- | --- | --- |
193: | `accounts`, `emails`, `notifications`, `actions`, `digests` | `SELECT`, `INSERT`, `UPDATE` | `SELECT` |
194: | `attachments` | `SELECT`, `INSERT`, `UPDATE` | `SELECT` solo de metadatos: sin `storage_path`, `sha256` ni `extracted_text` |
195: | `extractions` / `v_montos` | `SELECT`, `INSERT` / — | `SELECT` sin `raw_output` / `SELECT` |
196: | `batch_runs` (lease y `last_stats` del orquestador 13) | `SELECT`, `INSERT`, `UPDATE` | `SELECT` (desde la migración 012; no tiene datos personales) |
197: | `av_service`, `settings`, `attachment_parts` | `SELECT` y `UPDATE` / `SELECT` / `SELECT`, `INSERT`, `UPDATE` | — |
198: | Funciones | las de ingesta, reglas, acciones, adjuntos, antivirus y extracción (por ejemplo, `try_lease`) | `search_emails`, `get_email`, `list_accounts` y `request_draft` |
271:   Lo pendiente queda para el siguiente lote. Al terminar escribe en `mail.batch_runs` `last_finished` y `last_stats` (por fase: rondas, adjuntos pedidos, motivo de parada, pendientes y, en 09, los veredictos del lote) y suelta el lease. Para verlo con el rol de solo lectura `mail_reader`, que puede leer `mail.batch_runs` desde la migración 012 (solo `SELECT`; la tabla no tiene datos personales): `docker compose exec -T postgres psql -U mail_reader -d n8n -c "SELECT last_started, last_finished, last_stats FROM mail.batch_runs WHERE name = 'orquestador_lotes';"`. Publicarlo activa el schedule. Si el perfil `av` no estuviera levantado, 09 anotaría el antivirus caído en cada lote y avisaría cada hora. Por eso `bootstrap.ps1` llama a `scripts\publicar-orquestador.ps1`, que antes de publicar pregunta a `clamav-rest` desde n8n:
272:   - Si `clamav-rest` responde, publica 13.
273:   - Si `clamav-rest` está arrancando, reintenta hasta 60 s.
274:   - Si no responde, deja 13 **sin publicar** con un aviso y bootstrap sigue. Nunca lo despublica.
275: 
276:   Con el perfil `av` ya levantado, ejecuta `.\scripts\publicar-orquestador.ps1` y después `docker compose restart n8n`.

## node scripts/validate-workflows.js
ok    90-prueba-sin-cuentas.json (mhPruebaSinCta90, 4 nodos)
ok    91-prueba-adjuntos.json (mhPruebaAdjunt91, 12 nodos)
ok    92-cargar-correos-fake.json (mhCargaFake00092, 7 nodos)
ok    sin la firma EICAR en 873 archivos del repo
