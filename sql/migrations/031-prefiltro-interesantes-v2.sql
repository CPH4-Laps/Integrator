-- 031: prefiltro más estricto para los correos interesantes (#774, int-v2). La aplica scripts/migrate.ps1 como
-- superusuario, en una transacción y una sola vez; volver a ejecutarla no cambia nada.
--   * Con int-v1 pasaban el prefiltro dos de cada tres correos (palabras sueltas como free, curso, taller, license,
--     credits, recording): demasiados para Ollama a unos 17 s por correo. Ahora hace falta una señal de gratuidad, de
--     beca o de evento en línea, o «free» junto a lo que interesa (curso, plan, créditos, licencia, herramienta...).
--   * Los correos ya marcados sin_candidato con int-v1 se vuelven a mirar con int-v2 (lo hace claim_interest al cambiar
--     de versión: es barato, solo el prefiltro).

\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION mail.interest_prefilter(p_subject text, p_body text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT (coalesce(p_subject, '') || ' ' || left(coalesce(p_body, ''), 20000)) ~*
        ('(gratis|gratuit[oa]s?|sin costo|sin coste|sin cargo|becas?|becad[oa]s?|scholarships?|fellowships?'
         '|webinars?|seminarios? web|masterclass|master class|bootcamp|livestream|live session|en vivo y en directo'
         '|evento virtual|virtual event|on-demand|grabaci[oó]n (disponible|del (webinar|evento|taller))|watch the recording'
         '|free (online )?(course|courses|training|class|classes|certification|certificate|webinar|workshop|event|tier|plan'
         '|credits?|licen[cs]e|access|trial|tool|tools|account|for students|for education)'
         '|cursos? (online|virtual|en l[ií]nea)|cr[eé]ditos (de|en) (la )?nube|cloud credits|licencias? educativ)');
$$;
