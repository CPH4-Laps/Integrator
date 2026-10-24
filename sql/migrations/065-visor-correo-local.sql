-- 065: visor local del correo en el panel (#981, petición del usuario del 24-oct, 14:05: los informes y la
-- clasificación no deben llevar a Gmail ni a Outlook, porque muchos correos se van a borrar del buzón). La aplica
-- scripts/migrate.ps1 como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada. Solo
-- funciones del esquema panel: no cambia etiquetas, categorías, temas, workflows, topes, freno ni reglas.
--
--   * panel.correo(id): la de 037 con lo que necesita el visor /correo/<id>: si ya no está en el buzón (barrido o 404
--     de Gmail, 404 de Outlook o recuperación del cuerpo sin encontrarlo) y por qué, el estado del cuerpo (completo,
--     cortado sin recuperar o sin texto también en el buzón), los temas del informe por temas y, por adjunto, su id y
--     si se puede descargar (veredicto limpio del antivirus y binario guardado).
--   * panel.adjunto(correo, adjunto): nombre, tipo, tamaño y ruta del binario de un adjunto descargable de ese correo;
--     NULL en cualquier otro caso (otro correo, sin veredicto limpio, infectado, bloqueado o sin binario).
--   * panel.ids_por_mensaje(p): los ids internos de una lista de ids del proveedor (los enlaces de Gmail y Outlook de
--     los informes antiguos), con la cuenta para elegir el correcto si dos cuentas comparten id. Como mucho 5000.
--   Solo EXECUTE para mail_panel.

\set ON_ERROR_STOP on

-- Limpio para el antivirus (o extraído después) y con binario: lo único que el visor deja descargar.
CREATE OR REPLACE FUNCTION panel.adjunto_descargable(x mail.attachments) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT x.status IN ('clean', 'extracting', 'extracted') AND x.av_scanned_at IS NOT NULL
       AND x.storage_path IS NOT NULL AND x.binary_purged_at IS NULL AND x.size_bytes > 0;
$$;

CREATE OR REPLACE FUNCTION panel.correo(p_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object(
               'id', e.id, 'cuenta_id', a.id, 'cuenta', e.account, 'proveedor', e.provider, 'recibido', e.received_at,
               'de_nombre', e.from_name, 'de', e.from_addr, 'para', to_jsonb(e.to_addrs), 'cc', to_jsonb(e.cc_addrs),
               'asunto', e.subject, 'cuerpo', left(coalesce(e.body_text, e.snippet, ''), 200000),
               'cuerpo_cortado', length(coalesce(e.body_text, e.snippet, '')) > 200000,
               'cuerpo_estado', CASE
                   WHEN r.motivo = 'tope' AND r.status IN ('no_encontrado', 'fallido', 'error') THEN 'cortado'
                   WHEN NOT coalesce(mail.has_visible_text(coalesce(e.body_text, e.snippet)), false) THEN 'sin_texto'
                   ELSE 'completo' END,
               'adjuntos', e.has_attachments, 'leido', e.is_read, 'etiquetas_locales', to_jsonb(e.tags),
               'borrado_en_gmail', d.email_id IS NOT NULL AND e.provider = 'gmail',
               'borrado_en_buzon', b.motivo IS NOT NULL,
               'borrado_motivo', b.motivo,
               'borrado_desde', b.desde,
               'etiquetas', coalesce((SELECT jsonb_agg(g.name ORDER BY g.name) FROM mail.gmail_label_applied g
                                       WHERE g.email_id = e.id), '[]'::jsonb),
               'temas', coalesce((SELECT jsonb_agg(jsonb_build_object('tema', x.tema_id, 'nombre', coalesce(t.nombre, x.tema_id))
                                                   ORDER BY x.posicion)
                                    FROM mail.tema_asignaciones x LEFT JOIN mail.tema_catalogo t ON t.tema_id = x.tema_id
                                   WHERE x.email_id = e.id), '[]'::jsonb),
               'tema_corregido', (SELECT coalesce(t.nombre, c.tema_correcto) FROM mail.tema_correcciones c
                                    LEFT JOIN mail.tema_catalogo t ON t.tema_id = c.tema_correcto WHERE c.email_id = e.id),
               'archivos', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                                'id', x.id, 'nombre', x.filename, 'tipo', coalesce(x.detected_mime, x.declared_mime),
                                                'bytes', x.size_bytes, 'estado', x.status, 'en_linea', x.is_inline,
                                                'descargable', panel.adjunto_descargable(x))
                                            ORDER BY x.part_index)
                                       FROM mail.attachments x WHERE x.email_id = e.id), '[]'::jsonb))
      FROM mail.emails e
      JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account
      LEFT JOIN mail.gmail_deleted d ON d.email_id = e.id
      LEFT JOIN mail.body_recovery r ON r.email_id = e.id
      LEFT JOIN LATERAL (
          SELECT m.motivo, m.desde FROM (
              -- mail.gmail_deleted también guarda los 404 de Outlook (049).
              SELECT CASE WHEN d.origen = 'barrido' THEN 'gmail_barrido' WHEN e.provider = 'outlook' THEN 'outlook_404' ELSE 'gmail_404' END AS motivo,
                     d.detected_at AS desde, 1 AS o
               WHERE d.email_id IS NOT NULL
              UNION ALL
              SELECT 'outlook_404', min(x.updated_at), 2 FROM mail.actions x
               WHERE x.email_id = e.id AND e.provider = 'outlook' AND x.last_error LIKE 'no está en Outlook%'
              HAVING count(*) > 0
              UNION ALL
              SELECT 'no_encontrado', r.updated_at, 3 WHERE r.status = 'no_encontrado'
          ) m ORDER BY m.o LIMIT 1) b ON true
     WHERE e.id = p_id;
$$;

CREATE OR REPLACE FUNCTION panel.adjunto(p_email bigint, p_adjunto bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT jsonb_build_object('nombre', x.filename, 'tipo', coalesce(x.detected_mime, x.declared_mime), 'bytes', x.size_bytes,
                              'ruta', x.storage_path, 'sha256', x.sha256)
      FROM mail.attachments x
     WHERE x.id = p_adjunto AND x.email_id = p_email AND panel.adjunto_descargable(x);
$$;

-- p: [{p: 'gmail' | 'outlook', m: id del proveedor}, ...]. Devuelve [{p, m, cuenta, id}] de los que hay copia local.
-- Sin enable_nestloop: el índice único empieza por (provider, account) y, sin la cuenta, cada id recorría todos los de
-- su proveedor (1500 ids, 1 s); con hash join, 5000 ids en menos de 0,1 s.
CREATE OR REPLACE FUNCTION panel.ids_por_mensaje(p jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET enable_nestloop = off AS $$
DECLARE
    v jsonb;
BEGIN
    IF p IS NULL OR jsonb_typeof(p) <> 'array' THEN RAISE EXCEPTION 'panel: se espera una lista' USING ERRCODE = '22023'; END IF;
    IF jsonb_array_length(p) > 5000 THEN RAISE EXCEPTION 'panel: demasiados ids' USING ERRCODE = '22023'; END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object('p', e.provider, 'm', e.message_id, 'cuenta', e.account, 'id', e.id)), '[]'::jsonb)
      INTO v
      FROM (SELECT DISTINCT q.p, q.m FROM jsonb_to_recordset(p) AS q(p text, m text)
             WHERE q.p IN ('gmail', 'outlook') AND length(q.m) BETWEEN 1 AND 512) q
      JOIN mail.emails e ON e.provider = q.p AND e.message_id = q.m;
    RETURN v;
END;
$$;

REVOKE ALL ON FUNCTION panel.adjunto_descargable(mail.attachments), panel.adjunto(bigint, bigint), panel.ids_por_mensaje(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION panel.adjunto(bigint, bigint), panel.ids_por_mensaje(jsonb) TO mail_panel;
