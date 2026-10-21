-- Deshace sql/migrations/028-etiquetas-gmail.sql (#769). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. ANTES importa un 00 sin el nodo «04 · Encolar etiquetas»: sin estas funciones, 04 falla cada minuto.
-- Las etiquetas mailhub/... que ya se pusieron en Gmail se quedan allí (bórralas a mano si quieres). Las acciones
-- sync_labels y create_label se borran de la cola; las add_labels de mailhub-etiquetas se quedan (son de un tipo que
-- ya existía).
BEGIN;
DELETE FROM mail.actions WHERE action IN ('sync_labels', 'create_label');
ALTER TABLE mail.actions DROP CONSTRAINT actions_action_check;
ALTER TABLE mail.actions ADD CONSTRAINT actions_action_check CHECK (action IN
    ('mark_read', 'archive', 'add_labels', 'forward', 'draft_reply', 'draft_new'));
ALTER TABLE mail.actions DROP CONSTRAINT actions_check;
ALTER TABLE mail.actions ADD CONSTRAINT actions_check CHECK (action = 'draft_new' OR email_id IS NOT NULL);
DROP INDEX mail.actions_mailhub_labels_idx;

CREATE OR REPLACE FUNCTION mail.finish_action(p jsonb)
RETURNS void
LANGUAGE sql AS $$
    UPDATE mail.actions
       SET status      = CASE WHEN (p->>'ok')::boolean THEN 'done' ELSE 'error' END,
           last_error  = CASE WHEN (p->>'ok')::boolean THEN NULL ELSE left(p->>'error', 2000) END,
           result      = p->'result',
           executed_at = CASE WHEN (p->>'ok')::boolean THEN now() ELSE executed_at END,
           updated_at  = now()
     WHERE id = (p->>'id')::bigint;

    UPDATE mail.emails e
       SET is_read = true, updated_at = now()
      FROM mail.actions a
     WHERE a.id = (p->>'id')::bigint AND (p->>'ok')::boolean
       AND a.action = 'mark_read' AND e.id = a.email_id;
$$;

DROP FUNCTION mail.enqueue_gmail_labels(int);
DROP FUNCTION mail.gmail_labels_missing(text);
DROP FUNCTION mail.gmail_label_tags();
DROP TABLE mail.gmail_labels;
DELETE FROM mail.schema_migrations WHERE version = '028-etiquetas-gmail';
COMMIT;
