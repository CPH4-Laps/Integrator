-- 036: el correo antiguo no espera a la IA para cambiar de etiquetas en Gmail (#796). La aplica scripts/migrate.ps1
-- como superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--
--   * En la 035, mail.taxonomy_labels devolvía NULL (no tocar) mientras el tramo 17 no hubiera terminado con un correo
--     candidato. Con ~18 s por correo en la IA local, el buzón ya importado tardaba horas en perder sus mailhub/*.
--   * Ahora solo espera el correo de menos de 6 h (el nuevo recibe un solo messages.modify). El antiguo recibe ya lo
--     determinista y pierde las mailhub/* en esa llamada; si luego la IA añade contexto o «Pendiente de respuesta», 04
--     lo añade (y quita «Sin clasificar») en otra, dentro del tope de etiquetas.
--   * Todo lo demás de la 035 sigue igual.

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.taxonomy_labels(e mail.emails) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r       text[];
    x       mail.taxonomy_results%ROWTYPE;
    v_hay   boolean;
    v_final boolean;
BEGIN
    IF coalesce('STARRED' = ANY (e.labels), false) OR coalesce(e.raw->'flag'->>'flagStatus', '') = 'flagged' THEN
        RETURN '{}';
    END IF;
    SELECT * INTO x FROM mail.taxonomy_results WHERE email_id = e.id;
    v_hay := FOUND;
    v_final := v_hay AND x.prompt_version = mail.taxonomy_version()
               AND (x.status IN ('sin_candidato', 'clasificado') OR (x.status = 'error' AND x.attempts >= 3));
    IF NOT v_final AND e.ingested_at >= now() - interval '6 hours' AND mail.taxonomy_candidate(e) THEN
        RETURN NULL;
    END IF;
    r := mail.taxonomy_det(e);
    IF v_hay AND x.status = 'clasificado' THEN
        r := r || ARRAY(SELECT l FROM unnest(x.labels) l
                         WHERE l !~ '^01 ' AND l IN (SELECT m.name FROM mail.gmail_managed_labels m WHERE m.kind = 'taxonomia' AND m.auto));
        IF x.pending_reply THEN
            r := r || '01 ACCIÓN/Pendiente de respuesta'::text;
        END IF;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM unnest(r) y WHERE y !~ '^01 ') THEN
        -- Sin clasificar solo cuando 16 ya terminó con el correo (o lleva más de 6 h): así no se pone y se quita.
        IF e.ingested_at >= now() - interval '6 hours'
           AND NOT EXISTS (SELECT 1 FROM mail.interest_results i WHERE i.email_id = e.id
                              AND (i.status IN ('sin_candidato', 'clasificado') OR (i.status = 'error' AND i.attempts >= 3))) THEN
            RETURN NULL;
        END IF;
        r := r || '10 ARCHIVO Y CONTROL/Sin clasificar'::text;
    END IF;
    RETURN ARRAY(SELECT DISTINCT y FROM unnest(r) y ORDER BY y);
END;
$$;
