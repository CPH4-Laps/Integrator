# SAST local con Semgrep (#668)

Análisis estático de seguridad de mailhub con [Semgrep](https://semgrep.dev) OSS. **Nada sale del equipo** (ni del runner de GitHub): ni código, ni resultados, ni métricas. Cubre el SAST que no hace Snyk: Snyk Code sube el código a su nube y está prohibido en este proyecto (#657).

## Qué garantiza que nada sale

| Medida | Dónde |
| --- | --- |
| El análisis corre en un contenedor con `--network none`: solo tiene la interfaz `lo`. Si Semgrep intentara conectarse a algo, fallaría. El CI lo comprueba en cada ejecución (`ls /sys/class/net` debe dar solo `lo`) | `scripts/semgrep.ps1`, `.github/workflows/semgrep.yml` |
| Imagen oficial `semgrep/semgrep:1.179.0` fijada por digest (`sha256:93963d92…`); la única descarga es esa imagen, antes del análisis | los dos anteriores |
| `--metrics=off`, `--disable-version-check`, `--oss-only`, `SEMGREP_SEND_METRICS=off` y `SEMGREP_ENABLE_VERSION_CHECK=0` | `.semgrep/analizar.sh` |
| Solo reglas locales de `.semgrep/`, combinadas dentro del contenedor. Nunca `--config auto`, `p/...` ni `r/...` del registro; el CI falla si `analizar.sh` usa otra configuración | `.semgrep/combinar.py`, paso «Guardia de configuración» del CI |
| Sin `semgrep login`, sin `semgrep ci`, sin AppSec Platform y sin `SEMGREP_APP_TOKEN` | todo el repo |
| Sin subida del SARIF ni de los JSON a ningún servicio; los resultados quedan en `.semgrep-tmp/salida` (ignorada por git) o en el resumen del job | `scripts/semgrep-informe.js` |
| El repo se monta en solo lectura; en local `backups/` y `.cursor/` se tapan con un `tmpfs` vacío y cada `.env*` (salvo `.env.example`) con un archivo vacío. Dentro solo se copian las carpetas que se analizan | `scripts/semgrep.ps1`, `.semgrep/analizar.sh` |
| `--cap-drop ALL` y `no-new-privileges` | los dos scripts |

Sin red, `semgrep --version` sin `--disable-version-check` se queda colgado esperando la comprobación de versión: por eso va siempre ese flag.

## Ejecutarlo en local

Requisitos: Docker Desktop y Node (los mismos del resto de scripts). Semgrep no se instala en Windows.

```powershell
.\scripts\semgrep.ps1          # analiza el repo; sale con 1 si hay algún ERROR
.\scripts\semgrep.ps1 -Probar  # prueba las reglas propias contra .semgrep/pruebas
```

Tarda entre uno y dos minutos. Imprime el resumen por severidad y deja en `.semgrep-tmp\salida` `semgrep.json`, `semgrep-tests.json`, `semgrep.sarif` y `hallazgos.md`. La consola y `hallazgos.md` nunca muestran líneas de código, solo archivo, línea, regla y mensaje. Los hallazgos en nodos de n8n salen como `workflows/<archivo>.json › nodo «X» › línea N del código`.

## En CI

`.github/workflows/semgrep.yml` corre en cada PR hacia `develop` (y a mano con *Run workflow*): comprueba la configuración, descarga la imagen por digest, verifica que el contenedor no tiene red, extrae los nodos, analiza sin red y publica el resumen en el job, con anotaciones en el PR. Solo pide `contents: read` y el checkout no guarda credenciales.

| Severidad de la regla | Equivale a | Efecto |
| --- | --- | --- |
| `ERROR` | alta o crítica | el job falla y bloquea el PR |
| `WARNING` | media | aviso en el resumen y anotación, no bloquea |
| `INFO` | baja | solo informa |

### Code Scanning de GitHub (pendiente de decisión)

El job **no** sube el SARIF a Code Scanning. Activarlo es opcional: el código ya está en GitHub, pero los resultados quedarían guardados en la pestaña *Security* del repo. Para activarlo haría falta añadir `security-events: write` a los permisos del job y un paso con `github/codeql-action/upload-sarif` fijado por SHA que suba `.semgrep-tmp/salida/semgrep.sarif`. Mientras no se decida, el resumen del job es el único sitio donde quedan.

## Qué se analiza

- `scripts/`, `workflows/`, `prompts/`, `sql/`, `docker/`, `config/`, `.github/`, `docs/`, los `docker-compose*.yml`, `README.md` y `.env.example`, con todas las reglas.
- El JavaScript de cada nodo Code de `workflows/**/*.json` (también `workflows/pendientes/`) y las consultas de los nodos Postgres que llevan expresiones `{{ }}`, extraídos por `scripts/semgrep-extraer-nodos.js` a `.semgrep-tmp/nodos` con un `mapa.json` (workflow, nodo, id). El código va envuelto en una función en la misma línea 1, así que la línea del hallazgo es la del código del nodo.
- `tests/`, el arnés local con datos fake, solo con las reglas de secretos: el resto daba cientos de avisos sin valor (SQL de prueba concatenado a propósito).
- Fuera: `.env`, `backups/`, `.cursor/`, `evidencias/`, `node_modules/`, `tests/fixtures/generados/` y `.semgrep/` (ver `.semgrepignore`).
- PowerShell: Semgrep no tiene analizador de PowerShell; las reglas de `.ps1` son de texto (modo `generic`).

## Reglas

En total 112: 99 públicas y 13 propias. `tests/` pasa 41 (38 públicas de secretos y 3 propias).

### Públicas (`.semgrep/publicas/`)

Descargadas **una vez** el 2026-10-13 del registro de Semgrep y filtradas sin red por `.semgrep/publicas/filtrar.py`, que quita lo que no aplica a este stack (Express, React, AWS, Terraform, ORM, etc.) y algunas reglas que solo daban ruido (motivo en el script). Licencia: Semgrep Rules License v1.0, uso interno. No se editan a mano.

| Archivo | Origen | Reglas |
| --- | --- | --- |
| `javascript-lang-security.yml` | `r/javascript.lang.security` | 22 de 30 |
| `javascript.yml` | `p/javascript` | 10 de 74 |
| `secrets.yml` | `p/secrets` | 38 de 52 |
| `command-injection.yml` | `p/command-injection` | 2 de 31 |
| `insecure-transport.yml` | `p/insecure-transport` | 7 de 53 |
| `dockerfile.yml` | `p/dockerfile` | 7 de 7 |
| `docker-compose.yml` | `p/docker-compose` | 6 de 6 |
| `bash.yml` | `r/bash` | 7 de 7 |

`p/nodejs` y `p/sql-injection` se descargaron pero no aportan nada que no esté arriba (sus reglas de Node son de Express, Sequelize o MySQL). `p/bash` y `p/powershell` no existen.

### Propias (`.semgrep/mailhub/`)

| Regla | Sev | Qué busca |
| --- | --- | --- |
| `mailhub.sql-concatenado` | ERROR | SQL armado con `+` o con `${}` de una variable en nodos Code o scripts (hay que usar `$1` y *Query Parameters*) |
| `mailhub.sql-expresion-en-consulta-n8n` | ERROR | Consultas de nodos Postgres con expresiones `{{ }}` dentro del SQL |
| `mailhub.eval-datos-externos` | ERROR | `eval`, `new Function`, `vm.*` o `setTimeout` con texto que viene de `$json`, `$input`, `$(...)`, `items`, `process.argv`, `stdin` o `fetch` |
| `mailhub.child-process-datos-externos` | ERROR | `child_process` (`exec`, `execSync`, `spawn` con `shell: true`, comando variable) con datos externos |
| `mailhub.credencial-en-codigo` | ERROR | Contraseñas, tokens, claves de API o de cifrado escritas en el código (no cuenta valores fake, de ejemplo o expresiones) |
| `mailhub.credencial-en-cabecera-n8n` | ERROR | Cabeceras `Authorization`, `x-api-key`… con valor fijo en nodos HTTP de n8n |
| `mailhub.credencial-en-powershell` | ERROR | Secretos escritos en scripts `.ps1` |
| `mailhub.tls-sin-verificar-js` | ERROR | `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED`, `checkServerIdentity` vacío |
| `mailhub.tls-sin-verificar-n8n` | ERROR | `allowUnauthorizedCerts` o `ignoreSSLIssues` activados en nodos de n8n |
| `mailhub.tls-sin-verificar-scripts` | ERROR | `-SkipCertificateCheck`, `ServerCertificateValidationCallback`, `curl -k`, `wget --no-check-certificate` |
| `mailhub.ps-descarga-y-ejecuta` | ERROR | Descargar y ejecutar (`DownloadString`, `iwr`/`irm` a `iex`) |
| `mailhub.ps-invoke-expression` | WARNING | `Invoke-Expression`, `iex`, `[scriptblock]::Create` |
| `mailhub.prompt-correo-sin-envoltura` | WARNING | Campos del correo (asunto, remitente, cuerpo, snippet, texto extraído) interpolados en el texto de un prompt sin la envoltura de datos no confiables |

Semgrep OSS no sigue el flujo de datos a través de *callbacks* (`.map`), por eso la regla de prompts es de patrón y no de *taint*.

## Falsos positivos

- En un archivo del repo: comentario en la misma línea con la regla y el motivo, por ejemplo `// nosemgrep: mailhub.sql-concatenado -- <por qué no es un riesgo>` (en `.ps1`, con `#`). Nunca `nosemgrep` sin regla ni motivo.
- En un nodo de n8n (no se puede comentar sin cambiar el workflow): una entrada en `.semgrep/excepciones.json` con regla, workflow, nodo, motivo y revisión. El informe las aplica, las lista con su motivo y avisa de las que ya no se usan.
- En un archivo que un generador copia tal cual dentro de un workflow (como `prompts/ext-v2/entrada.js` en el 11): una entrada con `archivo` y `linea` en vez de workflow y nodo, para no desincronizar el workflow generado. Si la línea cambia, el aviso vuelve a salir y hay que revisarlo otra vez.
- Si una regla propia da ruido, se ajusta la regla y se añade el caso a `.semgrep/pruebas/`.

## Probar y cambiar reglas

- Cada regla propia tiene casos en `.semgrep/pruebas/` anotados con `// ruleid: <regla>` (debe avisar en la línea siguiente) y `// ok: <regla>` (no debe avisar). `.\scripts\semgrep.ps1 -Probar` los comprueba sin red; falla si falta o sobra algún aviso.
- `semgrep --test` no sirve aquí: empareja reglas y pruebas por nombre de archivo y Semgrep antepone la carpeta al id de las reglas. Por eso `combinar.py` junta todo en un único archivo y `probar-reglas.py` hace la comprobación.
- Actualizar las públicas: descargar a mano, **fuera del repo y una sola vez**, `https://semgrep.dev/c/<paquete>` de cada paquete de la tabla a una carpeta, y filtrarlas sin red:

  ```powershell
  docker run --rm --network none -v <descargas>:/packs:ro -v ${PWD}/.semgrep/publicas:/salida `
    --entrypoint python3 <imagen fijada> /salida/filtrar.py <AAAA-MM-DD>
  ```

  Después `.\scripts\semgrep.ps1 -Probar`, `.\scripts\semgrep.ps1` y revisar los hallazgos nuevos.
- Actualizar Semgrep: `docker buildx imagetools inspect semgrep/semgrep:<versión>` (línea `Digest`, la del índice) y cambiar la imagen en `scripts/semgrep.ps1`, `.github/workflows/semgrep.yml` y en este documento.

## Primer análisis (develop, 2026-10-13)

0 ERROR, 4 WARNING. Detalle y clasificación en `evidencias/668/`.

- **WARNING real (medio):** `06` y `07`, nodo «Preparar prompt», meten remitente, asunto y snippet de cada correo en el prompt del resumen sin la envoltura de datos no confiables; solo colapsan espacios. Mitigado en parte: el prompt pide ignorar instrucciones del correo, el nodo no tiene herramientas y la salida va a `mail.digests`. Relacionado con los hallazgos 6 y 8 de #337.
- **Falsos positivos descartados:** 11 en `.semgrep/excepciones.json` (expresión `RUTA` de 09, 10 y 14 sin retroceso exponencial; `RegExp` con constantes en 02 y 04; `RegExp` con el texto oculto escapado en `prompts/ext-v2/entrada.js` y su copia en 11; `Object.assign` interno en 13) y 6 en scripts con `nosemgrep` y motivo (`scripts/fake-mail/generar.js`, `scripts/fake-mail/verificar-evaluacion.js` y `scripts/qa/evidencia.ps1`).
- **Partes sin analizar** (límites del analizador, no hallazgos): una línea del nodo «Detectar texto oculto» de 02 (expresión regular con referencia `\1`), `docker/postgres/Dockerfile:11`, `.github/ISSUE_TEMPLATE/caso-de-prueba.yml` y `tests/eval-ocr/evaluar.js:493` (este solo pasa las reglas de secretos).
