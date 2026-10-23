-- Deshace sql/migrations/058-reglas-remitente-tema.sql (#960). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. mail.taxonomy_labels vuelve a ser la de 047 (las etiquetas de los correos con regla vuelven a las de
-- antes por el camino de siempre), se quitan las asignaciones de tema por regla y se borran las reglas (con sus
-- direcciones). Los correos que la regla pasó a pendientes en la guía se quedan como estén (extraídos o pendientes).
BEGIN;
DROP TRIGGER IF EXISTS emails_sender_topic ON mail.emails;
DROP FUNCTION IF EXISTS mail.emails_sender_topic();
DO $$
BEGIN
    IF to_regprocedure('mail.taxonomy_labels_base(mail.emails)') IS NOT NULL THEN
        DROP FUNCTION IF EXISTS mail.taxonomy_labels(mail.emails);
        ALTER FUNCTION mail.taxonomy_labels_base(mail.emails) RENAME TO taxonomy_labels;
    END IF;
END $$;
REVOKE ALL ON FUNCTION mail.taxonomy_labels(mail.emails) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mail.taxonomy_labels(mail.emails) TO mail_app;
DELETE FROM mail.tema_asignaciones WHERE metodo = 'regla_remitente';
DROP FUNCTION IF EXISTS mail.sender_topic_estudio(text);
DROP FUNCTION IF EXISTS mail.sender_topic_aplicar(bigint);
DROP FUNCTION IF EXISTS mail.sender_topic_correos();
DROP FUNCTION IF EXISTS mail.sender_topic_rule(mail.emails);
DROP TABLE IF EXISTS mail.sender_topic_rules;
DROP FUNCTION IF EXISTS mail.sender_topic_rules_check();
DROP FUNCTION IF EXISTS mail.sender_topic_quitar();
DELETE FROM mail.schema_migrations WHERE version = '058-reglas-remitente-tema';
COMMIT;
