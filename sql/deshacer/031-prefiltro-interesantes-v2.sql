-- Deshace sql/migrations/031-prefiltro-interesantes-v2.sql (#774): vuelve el prefiltro de la 030. No lo aplica
-- migrate.ps1: se ejecuta a mano, como superusuario, junto con un 16/00 con prompt int-v1.
BEGIN;
CREATE OR REPLACE FUNCTION mail.interest_prefilter(p_subject text, p_body text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT (coalesce(p_subject, '') || ' ' || left(coalesce(p_body, ''), 20000)) ~*
        ('(gratis|gratuit[oa]s?|sin costo|sin coste|free|no cost|beca|becas|becad[oa]|scholarship|fellowship|grant'
         '|webinar|webinars|seminario web|en vivo|live session|livestream|masterclass|master class|workshop|taller'
         '|curso|cursos|course|courses|bootcamp|certificaci[oó]n|certification|certificado|diplomado'
         '|cr[eé]ditos|credits|licencia|license|trial|prueba gratuita|plan gratuito|free tier|evento virtual'
         '|virtual event|conferencia|summit|on-demand|on demand|grabaci[oó]n|recording|replay)');
$$;
DELETE FROM mail.schema_migrations WHERE version = '031-prefiltro-interesantes-v2';
COMMIT;
