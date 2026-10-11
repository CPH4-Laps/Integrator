# Evidencia issue #153 paso 02
# Comando: CP-138-02 - PR #148 @ 8e98cd5
# Fecha: 2026-10-11 15:53:58 -05:00
# Rama: HEAD  Commit: c8acbfa
# Secretos y correos fuera de example.* enmascarados.

PS> # Paso adicional 8: limpieza documentada en README.md:63-67 (literal, dentro de BEGIN/COMMIT)
DELETE FROM mail.actions  WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
DELETE FROM mail.emails   WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
DELETE FROM mail.accounts WHERE address LIKE 'demo.%@example.test' OR address LIKE 'demo@%';
---
BEGIN
DELETE 8
DELETE 8
DELETE 6
COMMIT
exit=0

PS> # Conteos tras la limpieza
           grupo            | cuentas | correos | acciones | notificaciones
----------------------------+---------+---------+----------+----------------
 nuevas demo.%@example.test |       0 |       0 |        0 |              0
 antiguas demo@%            |       0 |       0 |        0 |              0
(2 rows)

PS> # Paso adicional 9: 90 desde cero tras la limpieza
Execution was successful:
exit=0

PS> # Conteos finales
           grupo            | cuentas | correos | acciones | notificaciones
----------------------------+---------+---------+----------+----------------
 nuevas demo.%@example.test |       3 |       4 |        4 |              3
 antiguas demo@%            |       0 |       0 |        0 |              0
(2 rows)
