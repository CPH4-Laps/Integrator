-- Deshace sql/migrations/046-sin-clasificar-promos.sql (#871). No lo aplica migrate.ps1: se ejecuta a mano, como
-- superusuario. Después vuelve a aplicar, con psql -f y en este orden (son idempotentes), las definiciones anteriores:
-- 030-correos-interesantes.sql, 033-guia-estudio.sql, 035-taxonomia-gmail.sql, 036-taxonomia-sin-esperar.sql,
-- 041-observabilidad-grafana.sql y 044-hora-error-historico.sql. Vuelve a dejar en workflows/ y prompts/ las versiones
-- tax-v1, int-v2 y est-v2 (git revert del PR) y redespliega el 00 principal.
-- Las etiquetas ia:curso-gratis e ia:herramienta-gratis quitadas por la 046 vuelven desde result->'tags_antes_promo';
-- las reglas por remitente y las señales se borran (los dominios no quedan en ninguna parte).
BEGIN;
UPDATE mail.interest_results ir
   SET tags = ARRAY(SELECT jsonb_array_elements_text(ir.result->'tags_antes_promo')),
       result = ir.result - 'tags_antes_promo' - 'promo_disfrazada', updated_at = now()
 WHERE ir.result ? 'tags_antes_promo';
UPDATE mail.emails e
   SET tags = ARRAY(SELECT DISTINCT t FROM unnest(coalesce(e.tags, '{}') || ir.tags) t), updated_at = now()
  FROM mail.interest_results ir
 WHERE ir.email_id = e.id AND ir.tags && ARRAY['ia:curso-gratis', 'ia:herramienta-gratis']
   AND NOT coalesce(e.tags, '{}') @> ARRAY(SELECT t FROM unnest(ir.tags) t WHERE t IN ('ia:curso-gratis', 'ia:herramienta-gratis'));
DROP TRIGGER IF EXISTS study_extractions_promo ON mail.study_extractions;
UPDATE mail.study_extractions
   SET costo = result->>'costo_modelo', result = result - 'costo_modelo' - 'promo_disfrazada'
 WHERE result ? 'costo_modelo' AND result->>'costo_modelo' IN ('gratis', 'desconocido');
DROP TRIGGER IF EXISTS emails_promo_insert ON mail.emails;
DROP TRIGGER IF EXISTS emails_promo_update ON mail.emails;
DROP FUNCTION IF EXISTS mail.study_promo_guard(), mail.emails_promo_cache(), mail.sender_rules_proponer(int, numeric, boolean),
    mail.sender_rules_aplicar(bigint[], text), mail.sender_rules_resumen(), mail.sender_promo_refresh(int, text),
    mail.promo_recalcular(), mail.promo_corregir() CASCADE;
UPDATE mail.gmail_managed_labels SET auto = false WHERE name = '10 ARCHIVO Y CONTROL/Referencia futura';
DELETE FROM mail.settings WHERE key IN ('reglas_remitente_min', 'reglas_remitente_proporcion', 'promo_remitente_min',
                                        'promo_remitente_proporcion');
-- Las funciones que usan estas tablas (taxonomy_det, taxonomy_labels...) se sustituyen al volver a aplicar 035 y 036.
DELETE FROM mail.sender_rules;
DELETE FROM mail.email_promo;
DELETE FROM mail.schema_migrations WHERE version = '046-sin-clasificar-promos';
COMMIT;
-- Tras volver a aplicar 030, 033, 035, 036, 041 y 044, ya se pueden borrar las tablas y funciones nuevas:
--   DROP TABLE mail.sender_rules, mail.email_promo, mail.promo_patterns CASCADE;
--   DROP FUNCTION mail.email_is_promo(mail.emails), mail.email_promo_senales(mail.emails), mail.promo_senales(text, text),
--       mail.promo_norm(text), mail.sender_rule_label(mail.emails), mail.sender_rule_match(text, text),
--       mail.email_is_apple_note(mail.emails), mail.webmail_domain(text), mail.ajuste_num(text, numeric),
--       mail.taxonomy_rerun(mail.taxonomy_results), mail.interest_version(), mail.promo_patterns_check(),
--       mail.sender_rules_check();
