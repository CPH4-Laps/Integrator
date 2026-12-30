-- Reglas deterministas de la revisión Gemini (29-dic-2026) ANTES del modelo.
-- No es la migración 068: el usuario pidió no crear ni aplicar 068. Se aplica en el stack vivo
-- como funciones y una tabla de revisión; el repo la guarda para el PR.
-- No borra correo. No toca carpetas de Outlook. No cambia mail.sender_topic_rules.

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS mail.taxonomy_revision (
    email_id   bigint PRIMARY KEY REFERENCES mail.emails (id) ON DELETE CASCADE,
    labels     text[] NOT NULL,
    origen     text NOT NULL CHECK (origen IN ('gemini-incorrecta', 'gemini-sobra', 'regla-det', 'ollama', 'determinista-claro')),
    applied_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON mail.taxonomy_revision FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON mail.taxonomy_revision TO mail_app;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_reader') THEN
        REVOKE ALL ON mail.taxonomy_revision FROM mail_reader;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION mail.taxonomy_norm(p text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT lower(translate(coalesce(p, ''),
        'ÁÉÍÓÚÜÑáéíóúüñÄËÏÖÜäëïöü',
        'AEIOUUNaeiouunaeiouaeiou'));
$$;

CREATE OR REPLACE FUNCTION mail.taxonomy_reglas_aplicar(e mail.emails, p_labels text[]) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r        text[] := coalesce(p_labels, '{}');
    s        text := mail.taxonomy_norm(e.subject);
    cuerpo   text := mail.taxonomy_norm(left(coalesce(e.body_text, e.snippet, ''), 1500));
    de       text := mail.taxonomy_norm(coalesce(e.from_name, '') || ' ' || coalesce(e.from_addr, ''));
    d        text := mail.email_domain(e.from_addr);
    txt      text := s || ' ' || cuerpo;
    papelera boolean := coalesce((SELECT a.gmail_trash_candidates FROM mail.accounts a
                                   WHERE a.provider = e.provider AND a.address = e.account), true);
    v_reserva_real boolean;
    v_alerta_real  boolean;
    v_vende        boolean;
    v_ctx          boolean;
BEGIN
    IF mail.email_is_apple_note(e) THEN
        RETURN r;
    END IF;

    v_reserva_real := txt ~ '(reserva confirmada|booking confirm|check-?in|localizador|codigo de reserva|itinerario|tu vuelo| boarding)';
    v_alerta_real := txt ~ '(alerta de seguridad|security alert|nuevo inicio de sesion|new sign-?in|intento de (inicio|acceso)|password (changed|reset)|contrasena (cambiada|restablec)|otp|codigo de verificacion|transaccion|compra por|retiro|fraude|unusual activity)';
    v_vende := txt ~ '([1-9][0-9]? ?% ?(de )?(descuento|dcto|off)|descuento|dcto|\moff\M|cupon|coupon|precio|comprar|compra ahora|tarifa|desde \$|rebaja)';

    -- 1. Citas dentalsoft / odontologicas / medicas confirmadas -> Reservas
    IF d ~ 'dentalsoft' OR de ~ 'dentalsoft'
       OR txt ~ '(dentalsoft|odontolog|cita (odont|dental|medic)|consulta odont|confirmacion de (tu |su )?cita|recordatorio de (tu |su )?cita|cita confirmada)' THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '02 TRABAJO/Empleo actual', '02 TRABAJO/Clientes y proveedores',
            '08 INFORMACIÓN Y SUSCRIPCIONES/Noticias',
            '10 ARCHIVO Y CONTROL/Notificaciones automáticas',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '06 COMPRAS Y SERVICIOS/Reservas'::text;
    END IF;

    -- 2. Pruebas tecnicas de seleccion -> Carrera profesional
    IF txt ~ '(prueba tecnica|prueba de seleccion|technical (test|assessment|challenge)|coding challenge|hackerrank|codility|evaluacion tecnica|smart talent)' THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '02 TRABAJO/Proyectos', '02 TRABAJO/Empleo actual',
            '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '02 TRABAJO/Carrera profesional'::text;
    END IF;

    -- 3. Publicidad de aerolineas -> Marketing; reserva confirmada / check-in / localizador sigue en Reservas
    IF (d ~ '(avianca|latam|wingo|jetsmart|vivaair|satena|aerolinea)' OR de ~ '(avianca|latam airlines|wingo)')
       AND v_vende AND NOT v_reserva_real THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '06 COMPRAS Y SERVICIOS/Reservas', '04 PERSONAL/Eventos y viajes',
            '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'::text;
        IF papelera THEN
            r := r || '10 ARCHIVO Y CONTROL/Candidato a papelera'::text;
        END IF;
    END IF;
    IF (d ~ '(avianca|latam|wingo|jetsmart)' OR de ~ '(avianca|latam)') AND v_reserva_real THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones',
            '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || ARRAY['06 COMPRAS Y SERVICIOS/Reservas', '04 PERSONAL/Eventos y viajes'];
    END IF;

    -- 4. Ofertas de credito Midatacredito/DataCredito y promos de tarjeta sin alerta real -> Marketing
    IF (de ~ '(midatacredito|datacredito|midatacrédito)' OR d ~ '(midatacredito|datacredito)'
        OR (txt ~ '(opciones de credito|preaprob|tarjeta de credito|credito que necesitas)' AND txt ~ '(nequi|visa|mastercard|bancolombia|davivienda|caja social|daviplata)'))
       AND NOT v_alerta_real THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '01 ACCIÓN/Requiere revisión',
            '07 CUENTAS Y SEGURIDAD/Alertas de seguridad',
            '05 FINANZAS/Bancos',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'::text;
    END IF;

    -- 5. Notas propias en ingles tipo robots -> Referencia futura
    IF txt ~ 'thousands of robots' THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '04 PERSONAL/Familia', '08 INFORMACIÓN Y SUSCRIPCIONES/Noticias',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '10 ARCHIVO Y CONTROL/Referencia futura'::text;
    END IF;

    -- 6. Boletines NASA hq-newsletter -> Boletines, quitar Entidades publicas
    IF de ~ 'hq-newsletter' OR (d ~ 'nasa\.gov' AND txt ~ '(newsletter|boletin|hq-newsletter)') THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> '09 TRÁMITES Y DOCUMENTOS/Entidades públicas');
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines'::text;
    END IF;

    -- 8. Boletines editoriales (Medium, PyImageSearch, Bitnami) no son Marketing si no venden
    IF (d ~ '(^|\.)medium\.|(^|\.)pyimagesearch\.|(^|\.)bitnami\.' OR de ~ '(medium daily|pyimagesearch|bitnami)')
       AND NOT v_vende THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones',
            '10 ARCHIVO Y CONTROL/Notificaciones automáticas',
            '10 ARCHIVO Y CONTROL/Candidato a papelera',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines'::text;
    END IF;

    -- 9. No anadir Boletines a comprobantes, OTP, reset de contrasena, compras
    IF r && ARRAY['05 FINANZAS/Pagos', '06 COMPRAS Y SERVICIOS/Facturas', '06 COMPRAS Y SERVICIOS/Pedidos y envíos',
                  '06 COMPRAS Y SERVICIOS/Reservas', '07 CUENTAS Y SEGURIDAD/Recuperación de cuentas']
       OR txt ~ '(comprobante de pago|codigo de verificacion|verification code|\motp\M|restablec\w* (tu |su )?contrasena|reset (your )?password|password reset)' THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines');
    END IF;

    -- 10. Pagos aprobados y tiquetes no se quedan solo en Notificaciones automaticas
    IF txt ~ '(pago (aprobado|exitoso|recibido)|payment (approved|successful|received)|transaccion aprobada)' THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '10 ARCHIVO Y CONTROL/Notificaciones automáticas',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '05 FINANZAS/Pagos'::text;
    END IF;
    IF txt ~ '(tiquete|e-?ticket|boarding pass|tarjeta de embarque)' AND v_reserva_real THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '10 ARCHIVO Y CONTROL/Notificaciones automáticas',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '06 COMPRAS Y SERVICIOS/Reservas'::text;
    END IF;

    -- 11. WEF no es Familia
    IF d ~ 'weforum\.org' OR de ~ 'world economic forum' THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> '04 PERSONAL/Familia');
        IF NOT EXISTS (SELECT 1 FROM unnest(r) x WHERE x !~ '^01 ' AND x <> '10 ARCHIVO Y CONTROL/Candidato a papelera') THEN
            r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars'::text;
        END IF;
    END IF;

    -- 12. Descuentos SURA no son Seguros
    IF (d ~ 'sura' OR de ~ '\msura\M') AND v_vende THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '05 FINANZAS/Seguros', '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'::text;
    END IF;

    -- 13. Sin clasificar con senal clara: vacantes, newsletters, entregas
    v_ctx := EXISTS (SELECT 1 FROM unnest(r) x
                      WHERE x !~ '^01 '
                        AND x <> ALL (ARRAY['10 ARCHIVO Y CONTROL/Sin clasificar',
                                            '10 ARCHIVO Y CONTROL/Candidato a papelera',
                                            '10 ARCHIVO Y CONTROL/Notificaciones automáticas']));
    IF NOT v_ctx THEN
        IF txt ~ '(vacante|estamos buscando|job alert|alerta de empleo|nueva oferta de empleo|postulacion|career opportunity)' THEN
            r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
                '10 ARCHIVO Y CONTROL/Sin clasificar', '10 ARCHIVO Y CONTROL/Notificaciones automáticas']));
            r := r || '02 TRABAJO/Carrera profesional'::text;
        ELSIF txt ~ '(newsletter|boletin|digest|substack)' AND NOT v_vende THEN
            r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
                '10 ARCHIVO Y CONTROL/Sin clasificar', '10 ARCHIVO Y CONTROL/Notificaciones automáticas']));
            r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines'::text;
        ELSIF txt ~ '(tu pedido|en camino|envio en camino|entregado|delivered|out for delivery|rappi|domicilio en camino)' THEN
            r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
                '10 ARCHIVO Y CONTROL/Sin clasificar', '10 ARCHIVO Y CONTROL/Notificaciones automáticas']));
            r := r || '06 COMPRAS Y SERVICIOS/Pedidos y envíos'::text;
        END IF;
    END IF;

    -- Quitar Sin clasificar si ya hay contexto
    IF EXISTS (SELECT 1 FROM unnest(r) x WHERE x !~ '^01 ' AND x <> '10 ARCHIVO Y CONTROL/Sin clasificar') THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> '10 ARCHIVO Y CONTROL/Sin clasificar');
    END IF;

    RETURN ARRAY(SELECT DISTINCT x FROM unnest(r) x ORDER BY x);
END;
$$;

-- Esther / vg-esther / videncia: taxonomia Marketing + papelera. NO se toca sender_topic_rules (tema magia).
CREATE OR REPLACE FUNCTION mail.taxonomy_esther(e mail.emails) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT mail.taxonomy_norm(coalesce(e.from_addr, '') || ' ' || coalesce(e.from_name, ''))
           ~ '(vg-esther|videncia|\mesther\M)';
$$;

CREATE OR REPLACE FUNCTION mail.taxonomy_labels_base(e mail.emails) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r       text[];
    x       mail.taxonomy_results%ROWTYPE;
    v_hay   boolean;
    v_final boolean;
    v_edu   text[] := ARRAY['03 EDUCACIÓN/Cursos', '03 EDUCACIÓN/Cursos gratis', '08 INFORMACIÓN Y SUSCRIPCIONES/Webinars',
                            '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente'];
BEGIN
    IF coalesce('STARRED' = ANY (e.labels), false) OR coalesce(e.raw->'flag'->>'flagStatus', '') = 'flagged' THEN
        RETURN '{}';
    END IF;
    SELECT * INTO x FROM mail.taxonomy_results WHERE email_id = e.id;
    v_hay := FOUND;
    v_final := v_hay AND (x.prompt_version = mail.taxonomy_version() OR NOT mail.taxonomy_rerun(x))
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
    IF r && v_edu AND NOT coalesce(e.tags && ARRAY['factura', 'banco', 'banco-posible', 'sospechoso-banco', 'seguridad'], false)
       AND NOT r && ARRAY['05 FINANZAS/Pagos', '06 COMPRAS Y SERVICIOS/Facturas', '06 COMPRAS Y SERVICIOS/Pedidos y envíos']
       AND mail.email_is_promo(e) THEN
        r := ARRAY(SELECT y FROM unnest(r) y WHERE y <> ALL (v_edu)) || '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'::text;
        IF coalesce((SELECT a.gmail_trash_candidates FROM mail.accounts a WHERE a.provider = e.provider AND a.address = e.account), true) THEN
            r := r || '10 ARCHIVO Y CONTROL/Candidato a papelera'::text;
        END IF;
    END IF;
    -- Reglas de la revision Gemini, antes de caer en Sin clasificar y antes del modelo.
    r := mail.taxonomy_reglas_aplicar(e, r);
    IF NOT EXISTS (SELECT 1 FROM unnest(r) y WHERE y !~ '^01 ') THEN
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

CREATE OR REPLACE FUNCTION mail.taxonomy_labels(e mail.emails) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_rev   text[];
    v_label text := (mail.sender_topic_rule(e)).label;
    r       text[];
    papelera boolean := coalesce((SELECT a.gmail_trash_candidates FROM mail.accounts a
                                   WHERE a.provider = e.provider AND a.address = e.account), true);
BEGIN
    IF coalesce('STARRED' = ANY (e.labels), false) OR coalesce(e.raw->'flag'->>'flagStatus', '') = 'flagged' THEN
        RETURN '{}';
    END IF;
    SELECT labels INTO v_rev FROM mail.taxonomy_revision WHERE email_id = e.id;
    IF FOUND THEN
        RETURN ARRAY(SELECT DISTINCT x FROM unnest(v_rev) x ORDER BY x);
    END IF;
    IF v_label IS NULL THEN
        r := mail.taxonomy_labels_base(e);
    ELSE
        r := coalesce(mail.taxonomy_labels_base(e), '{}') || v_label;
        r := ARRAY(SELECT DISTINCT x FROM unnest(r) x WHERE x <> ALL (mail.sender_topic_quitar()) ORDER BY x);
    END IF;
    -- Taxonomia Esther segun la revision Gemini. La regla de tema magia NO se modifica.
    IF r IS NOT NULL AND mail.taxonomy_esther(e) THEN
        r := ARRAY(SELECT x FROM unnest(r) x WHERE x <> ALL (ARRAY[
            '08 INFORMACIÓN Y SUSCRIPCIONES/Lectura pendiente',
            '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines',
            '10 ARCHIVO Y CONTROL/Sin clasificar']));
        r := r || '08 INFORMACIÓN Y SUSCRIPCIONES/Marketing y promociones'::text;
        IF papelera THEN
            r := r || '10 ARCHIVO Y CONTROL/Candidato a papelera'::text;
        END IF;
        r := ARRAY(SELECT DISTINCT x FROM unnest(r) x ORDER BY x);
    END IF;
    RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION mail.taxonomy_norm(text), mail.taxonomy_reglas_aplicar(mail.emails, text[]),
    mail.taxonomy_esther(mail.emails), mail.taxonomy_labels_base(mail.emails), mail.taxonomy_labels(mail.emails) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'mail_app') THEN
        GRANT EXECUTE ON FUNCTION mail.taxonomy_norm(text), mail.taxonomy_reglas_aplicar(mail.emails, text[]),
            mail.taxonomy_esther(mail.emails), mail.taxonomy_labels_base(mail.emails), mail.taxonomy_labels(mail.emails) TO mail_app;
    END IF;
END $$;
