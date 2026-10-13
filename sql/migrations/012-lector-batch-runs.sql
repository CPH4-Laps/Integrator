-- 012: mail_reader puede leer mail.batch_runs (bug #366), para consultar last_started, last_finished y last_stats
-- del orquestador 13 con el rol de solo lectura. La aplica scripts/migrate.ps1 como superusuario, en una
-- transacción y una sola vez. Necesita la 001 (mail.batch_runs).
-- mail.batch_runs no contiene datos personales: solo el nombre del lote, el lease, las fechas y contadores por fase.
-- Solo SELECT: mail_reader no puede insertar, modificar ni borrar filas. GRANT es idempotente: aplicarla otra vez
-- deja los mismos permisos.

\set ON_ERROR_STOP on

GRANT SELECT ON mail.batch_runs TO mail_reader;
