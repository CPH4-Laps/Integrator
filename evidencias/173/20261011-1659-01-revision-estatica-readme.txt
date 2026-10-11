# Evidencia issue #173 paso 01
# Comando: CP-157-02 - PR #161 @ f2d2b47
# Fecha: 2026-10-11 16:59:33 -05:00
# Rama: HEAD  Commit: 732f5f6
# Secretos y correos fuera de example.* enmascarados.

PS> git merge --no-commit --no-ff origin/chore/157-readme-borrado-fake  (sobre origin/develop)
develop=aac4c09
Auto-merging README.md
Automatic merge went well; stopped before committing as requested
exit=0
 README.md                                          |  10 +++-
 evidencias/157/01-limpieza-90-92-copiable.txt      |  49 +++++++++++++++++
 .../20261011-1658-01-limpieza-90-92-tal-cual.png   | Bin 0 -> 73230 bytes
 .../20261011-1658-01-limpieza-90-92-tal-cual.txt   |  60 +++++++++++++++++++++
 4 files changed, 118 insertions(+), 1 deletion(-)

PS> README.md fusionado, sección «### Probar sin cuentas reales» (líneas 59-90)
  59: ### Probar sin cuentas reales
  60:
  61: Abre `90 Prueba sin cuentas` y pulsa *Execute workflow*. Inserta 4 correos de ejemplo (formatos Gmail y Graph) en las cuentas `demo.gmail@example.test`, `demo.outlook@example.test` y `demo.m365@example.test` (dominio reservado, RFC 2606), aplica las reglas y desactiva esas cuentas para que el ejecutor no las procese. Para borrar los datos de prueba:
  62:
  63: ```sql
  64: DELETE FROM mail.actions  WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
  65: DELETE FROM mail.emails   WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
  66: DELETE FROM mail.accounts WHERE address LIKE 'demo.%@example.test' OR address LIKE 'demo@%';
  67: ```
  68:
  69: `LIKE 'demo@%'` borra las filas de las cuentas demo antiguas (`demo@gmail.com`, `demo@outlook.com`, `demo@empresa.com`), que `90` creaba antes de pasar a `example.test`.
  70:
  71: Puedes ejecutar SQL con `docker compose exec postgres psql -U n8n -d n8n` o con cualquier cliente en `localhost:5433`.
  72:
  73: Para una batería más completa, `92 Cargar correos fake` carga 34 escenarios deterministas en las cuentas `fake.*@example.test`:
  74: - texto, facturas HTML con tablas, texto oculto, duplicado, boletines, M365 con regla de reenvío, prompt injection y cuerpo largo;
  75: - 23 con adjuntos: PDF con texto y escaneado, imágenes inline, píxel, logo repetido, iconos, recibo JPEG, ICS, DOCX, XLSX, ZIP, `MZ` disfrazado y 21 adjuntos.
  76:
  77: Esas cuentas se crean desactivadas, así que el ejecutor nunca toca sus acciones. El catálogo, la verdad esperada de cada escenario y el generador están en [`tests/fixtures/README.md`](tests/fixtures/README.md):
  78:
  79: ```powershell
  80: node scripts/fake-mail/generar.js       # regenera tests/fixtures/ y workflows/92 (misma semilla, mismos archivos)
  81: # Ejecuta "92 Cargar correos fake" en la UI y después:
  82: node scripts/fake-mail/verificar.js     # compara la bandeja con tests/fixtures/manifiesto.json
  83: ```
  84:
  85: Para borrar los datos de `92`:
  86:
  87: ```sql
  88: DELETE FROM mail.actions  WHERE account LIKE 'fake.%@example.test';
  89: DELETE FROM mail.emails   WHERE account LIKE 'fake.%@example.test';
  90: DELETE FROM mail.accounts WHERE address LIKE 'fake.%@example.test';

PS> git grep -nE "mismas tres sentencias|DELETE.*LIKE '%@example" -- README.md docs/ ; git grep -n "LIKE '%@example.test'"
(ninguna frase ambigua ni DELETE sin prefijo)
-- patrones sin prefijo restantes (deben ser solo SELECT de lectura):
docs/qa/estrategia-pruebas.md-62-SELECT account, count(*), array_agg(DISTINCT t)
docs/qa/estrategia-pruebas.md-63-  FROM mail.emails, unnest(tags) t
docs/qa/estrategia-pruebas.md:64: WHERE account LIKE '%@example.test'
--
docs/qa/estrategia-pruebas.md-67-SELECT action, status, count(*)
docs/qa/estrategia-pruebas.md-68-  FROM mail.actions
docs/qa/estrategia-pruebas.md:69: WHERE account LIKE '%@example.test'

PS> git diff --cached --name-only ; líneas añadidas con direcciones fuera de example.test o secretos
README.md
evidencias/157/01-limpieza-90-92-copiable.txt
evidencias/172/20261011-1658-01-limpieza-90-92-tal-cual.png
evidencias/172/20261011-1658-01-limpieza-90-92-tal-cual.txt
lineas añadidas (README + evidencias/157): 52
+  borra    demo@gmail.com
+  borra    demo@outlook.com
+  borra    demo@empresa.com
+  respeta  [correo-oculto]
+  respeta  [correo-oculto]
+  respeta  [correo-oculto]
+  respeta  alertas@banco.example.test
+  respeta  demo@gmail.com
+  respeta  demo@outlook.com
+  respeta  demo@empresa.com
+  respeta  [correo-oculto]
+  respeta  [correo-oculto]
+  respeta  [correo-oculto]
+  respeta  alertas@banco.example.test
-- esas direcciones ya estaban en develop:
demo@gmail.com: 1 coincidencias en README de develop
[correo-oculto]: 1 coincidencias en README de develop

PS> evidencias/157/01-limpieza-90-92-copiable.txt  vs README fusionado
EN README -> DELETE FROM mail.actions  WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
EN README -> DELETE FROM mail.emails   WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
EN README -> DELETE FROM mail.accounts WHERE address LIKE 'demo.%@example.test' OR address LIKE 'demo@%';
EN README -> DELETE FROM mail.actions  WHERE account LIKE 'fake.%@example.test';
EN README -> DELETE FROM mail.emails   WHERE account LIKE 'fake.%@example.test';
EN README -> DELETE FROM mail.accounts WHERE address LIKE 'fake.%@example.test';
