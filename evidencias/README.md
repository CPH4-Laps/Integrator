# Evidencias de QA

Capturas y salidas de comandos que demuestran el resultado de cada caso de prueba o criterio de aceptación. Se versionan aquí porque la API de GitHub no permite subir imágenes a comentarios (D27); el comentario del issue enlaza el archivo del repo.

Guía general: `docs/qa/estrategia-pruebas.md` (sección 9).

## Estructura y nombres

```text
evidencias/
  <nº-issue>/
    <AAAAMMDD-HHMM>-<NN>-<descripcion>.png
    <AAAAMMDD-HHMM>-<NN>-<descripcion>.txt
```

- `<nº-issue>`: número del issue al que pertenece la evidencia (el caso de prueba o, si no hay caso, la historia).
- `<AAAAMMDD-HHMM>`: fecha y hora local de la captura (ordena las ejecuciones y distingue reejecuciones).
- `<NN>`: número de **paso** del caso, con dos dígitos (`01`, `02`…).
- `<descripcion>`: minúsculas, sin acentos, palabras separadas por guiones (`volumen-montado`, `ollama-ps-100-gpu`).

Ejemplo: `evidencias/31/20261012-0930-01-volumen-montado.png`.

## Formato

- **PNG** para capturas (≤ 500 KB por archivo; recorta a la zona relevante).
- **TXT** (UTF-8 sin BOM) para salidas de consola completas o largas. El PNG es la evidencia visual; el `.txt` permite buscar y comparar. No guardes la salida con `> archivo` ni la captures en una variable en PowerShell 5.1: queda en UTF-16 o con los acentos rotos (`├│` en vez de `ó`). Usa `scripts/qa/evidencia.ps1` o `Start-Process -RedirectStandardOutput`. `node scripts/validate-workflows.js` lo comprueba.
- Nada de ZIP, binarios de fixtures ni muestras de malware. **El EICAR nunca se guarda aquí** (ni en ningún disco de Windows).

## Cómo generarlas: `scripts/qa/evidencia.ps1`

El script ejecuta un comando (o recibe su salida) y genera un PNG legible con un encabezado: comando, fecha, rama y commit, y código de salida. Usa Microsoft Edge en modo *headless*; no necesita dependencias adicionales.

```powershell
# Ejecutar un comando y capturarlo (paso 1 del issue 31), guardando también el .txt
.\scripts\qa\evidencia.ps1 -Issue 31 -Paso 1 -Descripcion "volumen-montado" `
  -Comando "docker compose exec -T n8n ls -ld /home/node/.n8n-files" -GuardarTxt

# Pasar una salida ya obtenida por la tubería
docker compose exec -T ollama ollama ps | .\scripts\qa\evidencia.ps1 -Issue 23 -Paso 2 `
  -Descripcion "ollama-ps-100-gpu" -Titulo "docker compose exec ollama ollama ps"

# Tema claro y ancho mayor para tablas anchas
.\scripts\qa\evidencia.ps1 -Issue 4 -Paso 1 -Descripcion "validate-workflows" `
  -Comando "node scripts/validate-workflows.js" -Tema claro -Ancho 1400
```

El script devuelve la ruta del PNG y el enlace listo para pegar con la rama actual. Sustitúyela por un SHA para que el enlace sea inmutable: el del commit de la evidencia mientras el PR está abierto y, en lo que se escriba después del merge (cierre del issue, notas de promoción), el del **squash en `develop`**. Las ramas de PR se reescriben y sus commits desaparecen de la historia, como pasó con los citados en `evidencias/4/`.

Si la salida no cabe en una captura (más de unas 750 líneas, 16000 px), el script lo avisa: el PNG queda cortado y la salida completa está en el `.txt` de `-GuardarTxt`. Cada ejecución usa su propio perfil temporal de Edge, así que se pueden lanzar varias a la vez. `-Comando` **ejecuta** el texto que recibe: nunca lo construyas con asuntos, cuerpos de correo ni salidas de modelos; pásalos por la tubería o con `-Archivo`.

## Qué capturar

- El **comando exacto** y su **salida completa** relevante (el script lo hace por ti).
- El **commit evaluado** (rama y SHA corto en el encabezado).
- Para la UI de n8n: la ejecución con el resultado de cada nodo relevante, sin abrir credenciales.
- Para SQL: la consulta y su resultado con `mail_reader`.
- Para fallos: la salida de error y, si aplica, `docker compose logs --tail 50 <servicio>` **filtrado** sin cuerpos de correos.

## Privacidad (obligatorio)

- **Solo datos fake**: cuentas `fake.*@example.test` o `demo.*@example.test`, nombres y empresas inventados.
- **Nunca**: `.env`, tokens, API keys (`AIza…`, `sk-…`), `client_secret`, claves privadas (`-----BEGIN…`), la `N8N_ENCRYPTION_KEY`, cabeceras `Authorization`, la pestaña de credenciales de n8n, direcciones o contenido de buzones reales.
- `evidencia.ps1` **enmascara automáticamente** esos patrones (lista completa en `docs/qa/estrategia-pruebas.md`, sección 10), también `PGPASSWORD`, las contraseñas dentro de URIs y `Authorization` con cualquier esquema, y cualquier dirección de correo que no sea de `example.test`, `example.com`, `example.org` o `example.net`, salvo las cuentas heredadas `demo@gmail.com` y `demo@outlook.com`. Aparecen como `[SECRETO-OCULTO]` o `[correo-oculto]`. Es una red de seguridad, no una garantía: **revisa cada imagen antes de commitearla**.
- Capturas manuales (pantalla de n8n, navegador): recorta con la Herramienta Recortes de Windows a la zona útil y tapa con un rectángulo opaco (no con desenfoque) cualquier dato sensible antes de guardar.
- Una evidencia con un dato real o un secreto **se rechaza en la revisión del PR** y debe eliminarse del historial antes de fusionar; si era un secreto, se rota.

## Cómo enlazar en el issue

Enlace al archivo en el repo con `?raw=true` para que la imagen se muestre en el comentario:

```text
https://github.com/CPH4-Laps/Integrator/blob/<rama-o-sha>/evidencias/<N>/<archivo>.png?raw=true
```

Ejemplo de comentario de evidencia:

```markdown
✅ **Criterio 1 — CUMPLE** (CP-31-01, paso 1)

Comando: `docker compose exec -T n8n ls -ld /home/node/.n8n-files`
Resultado: `drwxr-xr-x 2 node node 4096 ... /home/node/.n8n-files`
Commit evaluado: `abc1234` (rama `feat/31-volumen-binarios`)

![CP-31-01 paso 1](https://github.com/CPH4-Laps/Integrator/blob/abc1234/evidencias/31/20261012-0930-01-volumen-montado.png?raw=true)
Salida completa: [20261012-0930-01-volumen-montado.txt](https://github.com/CPH4-Laps/Integrator/blob/abc1234/evidencias/31/20261012-0930-01-volumen-montado.txt)
```

Pasos: genera la evidencia → `git add evidencias/<N>/` → commit `test(qa): evidencia CP-<HU>-<nn> paso <NN> (#<N>)` → `git push` → marca la casilla del criterio en el issue → publica el comentario.
