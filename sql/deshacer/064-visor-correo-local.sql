-- Deshace sql/migrations/064-visor-correo-local.sql (#981). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Vuelve la panel.correo() de 037; el visor /correo/<id> del panel sigue abriendo, pero sin el aviso de
-- borrado en Outlook, sin el estado del cuerpo, sin temas ni descarga de adjuntos, y los informes antiguos ya no se
-- reescriben al servirlos (los enlaces de Gmail llevan a la página «sin copia local»).
\set ON_ERROR_STOP on
BEGIN;
DROP FUNCTION IF EXISTS panel.ids_por_mensaje(jsonb);
DROP FUNCTION IF EXISTS panel.adjunto(bigint, bigint);
CREATE OR REPLACE FUNCTION panel.correo(p_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
               'id', e.id, 'cuenta_id', a.id, 'cuenta', e.account, 'proveedor', e.provider, 'recibido', e.received_at,
               'de_nombre', e.from_name, 'de', e.from_addr, 'para', to_jsonb(e.to_addrs), 'cc', to_jsonb(e.cc_addrs),
               'asunto', e.subject, 'cuerpo', left(coalesce(e.body_text, e.snippet, ''), 200000),
               'cuerpo_cortado', length(coalesce(e.body_text, e.snippet, '')) > 200000,
               'adjuntos', e.has_attachments, 'leido', e.is_read, 'etiquetas_locales', to_jsonb(e.tags),
               'borrado_en_gmail', EXISTS (SELECT 1 FROM mail.gmail_deleted d WHERE d.email_id = e.id),
               'etiquetas', coalesce((SELECT jsonb_agg(g.name ORDER BY g.name) FROM mail.gmail_label_applied g
                                       WHERE g.email_id = e.id), '[]'::jsonb),
               'archivos', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                                'nombre', x.filename, 'tipo', coalesce(x.detected_mime, x.declared_mime),
                                                'bytes', x.size_bytes, 'estado', x.status, 'en_linea', x.is_inline)
                                            ORDER BY x.part_index)
                                       FROM mail.attachments x WHERE x.email_id = e.id), '[]'::jsonb))
      FROM mail.emails e
      JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
     WHERE e.id = p_id;
$$;
DROP FUNCTION IF EXISTS panel.adjunto_descargable(mail.attachments);
DELETE FROM mail.schema_migrations WHERE version = '064-visor-correo-local';
COMMIT;
