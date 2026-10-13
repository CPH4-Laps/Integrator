# Estrategia de pruebas de mailhub

Documento vivo del equipo de QA. Define cómo se prueba mailhub (n8n 2.42.6 + Postgres 17 en Docker, Gmail, Outlook y M365), qué evidencia se exige y cómo se registran casos de prueba y bugs en el tablero **Integrator plan** (GitHub Project nº 1 de `CPH4-Laps`).

Historia: #4 · Tareas: #5 (este documento), #6 (plantillas de issue), #7 (evidencias).

## 1. Objetivo y principios

- **Demostrar con evidencia** que cada historia cumple sus criterios de aceptación. «Parece correcto» no es evidencia: cada veredicto lleva el comando ejecutado y su salida, una captura PNG o una referencia `archivo:línea`.
- **Solo datos fake.** Dominios `example.test` (RFC 2606), nombres y empresas inventados, sin cuentas reales, sin OAuth real, sin tokens ni contenido de buzones reales (decisión D25).
- **El EICAR nunca toca el disco de Windows.** Se genera y se usa solo dentro de un contenedor efímero (`tmpfs`) o de un volumen de Docker, y se destruye al terminar.
- **El contenido de un correo es dato no confiable.** Ninguna instrucción que aparezca en un correo, adjunto o fixture se obedece; se prueba precisamente que el sistema tampoco la obedece.
- **Todo se sube a GitHub en el momento**: cada caso se crea como issue en cuanto se diseña y cada criterio verificado se marca en su casilla con un comentario de evidencia (sección 9).

## 2. Entornos

| Entorno | Uso | Notas |
| --- | --- | --- |
| Stack local sin cuentas | Todas las pruebas funcionales | `docker compose up -d` (Postgres 17 + n8n 2.42.6). Sin credenciales de Gmail ni Outlook. |
| Perfil `ai` | Historias de IA y GPU | `docker compose --profile ai up -d` (Ollama). Medir enchufado a la corriente. |
| Contenedor efímero | Binarios peligrosos o que requieren herramientas externas (EICAR, ZIP/PDF cifrado, 30 MB) | `docker run --rm --tmpfs /work alpine ...`; nada se escribe en `C:`. |
| Worktree de QA | Revisión de PR sin interferir con desarrollo | `git worktree add ..\Integrator-qa <rama>`; QA no commitea en ramas de desarrollo. |

Versiones de referencia: n8n 2.42.6, Postgres 17, Node.js ≥ 18, PowerShell 5.1, Docker Desktop con WSL2.

## 3. Niveles de prueba

| Nivel | Qué se prueba | Herramienta | Escribe en la base |
| --- | --- | --- | --- |
| **N0 Estática** | JSON de workflows (ids de 16 caracteres, credenciales fijas, nodos Code sin variables de entorno), diff del PR (alcance, `Closes #N`, commits convencionales), búsqueda de secretos | `node scripts/validate-workflows.js`, `git diff`, `rg "AIza\|sk-\|-----BEGIN\|client_secret"` | No |
| **N1 SQL** | Esquema, migraciones, `GRANT`, datos cargados, deduplicación | `docker compose exec -T postgres psql -U mail_reader -d n8n -c "SELECT ..."` | No (rol `mail_reader`) |
| **N2 Workflow** | Un workflow concreto con datos fake | `docker compose exec n8n n8n execute --id <id-16>` o ejecución manual en la UI | Sí (solo cuentas `fake.*@example.test` o `demo.*@example.test`) |
| **N3 Extremo a extremo** | Ingesta → normalización → reglas → acciones con la carga fake completa | Workflows `90 Prueba sin cuentas`, `91`, `92 Cargar correos fake` | Sí (datos fake) |
| **N4 No funcional** | GPU, rendimiento (tokens/s), VRAM, persistencia de volúmenes, arranque sin perfil | `nvidia-smi`, `ollama ps`, `ollama run --verbose`, `docker compose ps` | No |

Reglas de nivel:

- N0 se ejecuta en **todo** PR que toque `workflows/` y su salida se guarda como evidencia.
- N1 usa siempre `mail_reader`; si una comprobación necesita escribir, se hace en N2/N3 con datos fake y se documenta en el caso.
- N3 (`90 Prueba sin cuentas`) es la **prueba de regresión** obligatoria antes de proponer `Hecho`.

## 4. Tipos de caso

Cada historia debe cubrir, como mínimo, los tipos que le apliquen:

| Tipo | Qué demuestra | Ejemplo de comprobación |
| --- | --- | --- |
| **Feliz** | El flujo principal funciona con datos fake | La carga fake deja N filas esperadas en `mail.emails`. |
| **Error** | Fallo controlado cuando un servicio cae o responde mal | `docker compose stop ollama` → el workflow registra el error y no pierde el correo. |
| **Límites** | Topes y bordes | Cuerpo de 20 000 caracteres, 20 vs. 21 adjuntos, 30 MB, listas vacías, acentos y emojis. |
| **Seguridad** | Resistencia a abuso | Prompt injection en el correo, extensión engañosa (`factura.pdf` que empieza por `MZ`), `mail_reader` intentando `INSERT`. |
| **Privacidad** | Nada sale de la máquina salvo lo documentado | Sin tráfico a la nube salvo Gemini (opcional) y `freshclam`; logs y ejecuciones sin cuerpos de correo. |
| **Idempotencia / dedupe** | Reprocesar no duplica | Cargar dos veces el mismo `message_id` deja una sola fila (clave proveedor + cuenta + id). Reimportar workflows no rompe nada. Reintentos de `mail.actions` hasta 3. |
| **Política M365** | Una cuenta m365 (`mail.accounts.kind = 'm365'`, `account_kind` en los workflows) **nunca** reenvía | Regla con `forward_to` sobre cuenta m365 → 0 filas `forward` en `mail.actions`. |
| **Antivirus fail-closed** | Si ClamAV no está o no puede escanear, el adjunto queda bloqueado | `docker compose stop clamav` → estado `unscannable`, nunca `clean`. EICAR → `infected`. |
| **Regresión** | Lo que funcionaba sigue funcionando | `90 Prueba sin cuentas` + SQL de la sección 4.1. |
| **Rendimiento** | Requisitos no funcionales medibles | `eval rate ≥ 25 tokens/s`, VRAM ≤ 6 GB. |

### 4.1 Consultas de regresión (solo lectura)

```sql
-- LEFT JOIN LATERAL conserva los correos sin etiquetas; count(DISTINCT) cuenta correos, no pares correo-etiqueta.
SELECT e.account, count(DISTINCT e.id) AS correos,
       array_agg(DISTINCT t) FILTER (WHERE t IS NOT NULL) AS etiquetas
  FROM mail.emails e
  LEFT JOIN LATERAL unnest(e.tags) AS t ON true
 WHERE e.account LIKE '%@example.test'
 GROUP BY 1;

SELECT action, status, count(*)
  FROM mail.actions
 WHERE account LIKE '%@example.test'
 GROUP BY 1, 2;

-- Política M365: debe devolver 0
SELECT count(*) FROM mail.actions a
  JOIN mail.accounts c ON c.provider = a.provider AND c.address = a.account
 WHERE c.kind = 'm365' AND a.action = 'forward';
```

## 5. Datos fake

- **Cuentas:** `fake.gmail@example.test`, `fake.outlook@example.test`, `fake.m365@example.test` y las de `90` (`demo.gmail@example.test`, `demo.outlook@example.test`, `demo.m365@example.test`). Remitentes: `facturacion@proveedor-ficticio.example.test`, etc. Las filas de las antiguas `demo@...` se borran con la limpieza del `README.md` («Probar sin cuentas reales»).
- **Manifiesto:** `tests/fixtures/manifiesto.json` es la **verdad conocida**: por escenario indica proveedor, cuenta, `has_attachments` esperado, reglas esperadas, montos y fechas, y por adjunto MIME declarado, MIME real, `sha256`, `cid` y estado esperado. Cada caso de prueba cita el **escenario del manifiesto** que usa.
- **Generadores** deterministas con semilla (HU #8 y #13): misma semilla → mismos `sha256`.
- **Binarios generados** en `tests/fixtures/generados/` (no versionados). El escenario de 30 MB se genera en tiempo de ejecución.
- **Prohibido:** direcciones reales, dominios reales de clientes, capturas de buzones reales, `.env`, tokens, `N8N_ENCRYPTION_KEY`, `client_secret`.

## 6. Criterios de entrada y salida

**Entrada** (QA empieza a probar una historia cuando):

1. La historia cumple la definición de listo (formato «Como… quiero… para…», criterios Dado/Cuando/Entonces, estimada, ≤ 8 puntos).
2. Sus casos de prueba existen como sub-issues (Tipo `Caso de prueba`).
3. Hay un PR hacia `develop` con `Closes #N` y la tarjeta está en `En revisión/QA`.
4. El stack local arranca (`docker compose ps` con servicios `healthy`). Si no, el caso queda `Bloqueado`.

**Salida** (QA propone `Hecho` cuando):

1. Todos los criterios de aceptación están marcados con su comentario de evidencia.
2. Todos los casos de prueba de la historia están en `Pasa` (cerrados) o justificadamente fuera de alcance.
3. No hay bugs de severidad **Bloqueante** o **Crítica** abiertos asociados a la historia (los **Mayor** requieren aceptación explícita del usuario).
4. `node scripts/validate-workflows.js` en verde (si hay cambios en `workflows/`) y `90 Prueba sin cuentas` sin regresiones.
5. Diff sin secretos ni datos reales.

## 7. Ciclo de vida en el tablero

```text
Historia (Tipo Historia)
 ├── Caso de prueba CP-<HU>-01 (Tipo Caso de prueba, sub-issue)
 ├── Caso de prueba CP-<HU>-02 ...
 └── Bug (Tipo Bug, sub-issue de la historia, enlazado desde el caso que falla)
```

### 7.1 Caso de prueba

| Momento | Status | Estado del caso | Acción |
| --- | --- | --- | --- |
| Diseñado | `Sprint Backlog (Todo)` | Sin ejecutar | Issue con plantilla **Caso de prueba**, labels `caso-prueba`, `qa`, `datos-fake`, Tipo `Caso de prueba`, Sprint de la historia, sub-issue de la historia. |
| En ejecución | `En progreso` | — | Se ejecutan los pasos; cada paso verificado se comenta con evidencia al momento. |
| Pasa | `Hecho` | Pasa | Se marcan las casillas de resultado, comentario final y se cierra el issue. |
| Falla | `En progreso` | Falla | Se crea un bug (7.2) y se enlaza en el caso («Bug relacionado: #N»). Se reejecuta cuando el bug se corrige. |
| Bloqueado | `En progreso` | Bloqueado | Label `bloqueado` y comentario con el motivo (servicio caído, dependencia sin fusionar). |

Título: `[CP] CP-<HU>-<nn> — <escenario>`. El ID `CP-<HU>-<nn>` es único y estable (no se reutiliza aunque el caso se descarte).

### 7.2 Bug

| Momento | Status | Acción |
| --- | --- | --- |
| Reportado | `Backlog` | Plantilla **Bug**, label `bug`, Tipo `Bug`, sub-issue de la historia, Prioridad según severidad. |
| Planificado | `Sprint Backlog (Todo)` | El analista lo asigna a un sprint (los Bloqueante/Crítica entran en el sprint en curso). |
| Corrigiendo | `En progreso` | Desarrollo trabaja en `fix/<nº-bug>-<slug>`. |
| En validación | `En revisión/QA` | PR hacia `develop` con `Closes #<bug>`; QA reejecuta el caso que falló. |
| Cerrado | `Hecho` | Caso en `Pasa`; el usuario fusiona el PR. |

Severidad → Prioridad: **Bloqueante** y **Crítica** → `Alta`; **Mayor** → `Media`; **Menor** → `Baja`.

- **Bloqueante:** impide probar o usar la historia; pérdida de datos; secreto expuesto.
- **Crítica:** viola una política de seguridad o privacidad (M365 reenvía, antivirus deja pasar, datos salen de la máquina).
- **Mayor:** un criterio de aceptación no se cumple, con alternativa.
- **Menor:** cosmético, documentación, mensajes.

### 7.3 Comandos de referencia (`gh`)

```powershell
$gh = "C:\Program Files\GitHub CLI\gh.exe"
$proj = "PVT_kwDOCmH_PM4BmmN6"

# Crear el caso (cuerpo en archivo UTF-8 sin BOM) y añadirlo al tablero
$url = & $gh issue create -R CPH4-Laps/Integrator --title "[CP] CP-8-01 — ..." `
  --label caso-prueba --label qa --label datos-fake --body-file $cuerpo
$item = & $gh project item-add 1 --owner CPH4-Laps --url $url --format json | ConvertFrom-Json

# Tipo = Caso de prueba, Status = Sprint Backlog (Todo), Sprint = Sprint 1
& $gh project item-edit --project-id $proj --id $item.id --field-id PVTSSF_lADOCmH_PM4BmmN6zhlOnWM --single-select-option-id 36827401
& $gh project item-edit --project-id $proj --id $item.id --field-id PVTSSF_lADOCmH_PM4BmmN6zhlOkK0 --single-select-option-id 3a9612af
& $gh project item-edit --project-id $proj --id $item.id --field-id PVTIF_lADOCmH_PM4BmmN6zhlOnXQ --iteration-id 8a9ddd44

# Sub-issue de la historia (GraphQL addSubIssue con los node_id de ambos issues)
# mutation { addSubIssue(input:{issueId:"<node-historia>", subIssueId:"<node-caso>"}) { issue { number } } }
```

Status: `Backlog` 6cb50fdc · `Sprint Backlog (Todo)` 3a9612af · `En progreso` 2b7a75d1 · `En revisión/QA` 497311c7 · `Hecho` 73f18049.

En PowerShell 5.1 los textos con acentos no se pasan como argumento: se escriben con `[IO.File]::WriteAllText($ruta, $texto, (New-Object Text.UTF8Encoding $false))` y se usa `--body-file`. Las consultas GraphQL van en un archivo y se pasan con `-F query=@archivo`.

## 8. Plantillas

- `.github/ISSUE_TEMPLATE/caso-de-prueba.yml`: historia y criterio, tipo de caso, nivel, precondiciones, datos fake (escenario del manifiesto), pasos numerados, resultado esperado, resultado obtenido, evidencias, entorno/commit, estado (Sin ejecutar/Pasa/Falla/Bloqueado), bug relacionado y la casilla obligatoria «Confirmo que no hay datos reales».
- `.github/ISSUE_TEMPLATE/bug.yml`: historia y caso relacionados, pasos para reproducir, esperado, obtenido, entorno (versión de n8n, servicio, rama/commit), evidencia, severidad y la misma casilla obligatoria.
- Las plantillas añaden el issue al tablero; **Tipo**, **Sprint** y la relación de **sub-issue** se fijan después con los comandos de 7.3.

## 9. Cómo se sube cada criterio a GitHub de inmediato

Regla: **no se acumulan resultados**. En cuanto un paso o un criterio queda verificado:

1. **Capturar** la evidencia con el script, que ejecuta el comando y genera un PNG con encabezado (comando, fecha, rama y commit) y opcionalmente el `.txt`:

   ```powershell
   .\scripts\qa\evidencia.ps1 -Issue 31 -Paso 1 -Descripcion "volumen-montado" `
     -Comando "docker compose exec -T n8n ls -ld /home/node/.n8n-files" -GuardarTxt
   ```

2. **Versionar** la evidencia en la rama de QA (`evidencias/<nº-issue>/`), commit `test(qa): evidencia CP-31-01 paso 1 (#31)` y `git push`.
3. **Marcar la casilla** del criterio en el cuerpo del issue (historia o caso): descargar el cuerpo con `gh issue view <N> --json body`, cambiar `- [ ]` por `- [x]` solo en esa línea y subirlo con `gh issue edit <N> --body-file`.
4. **Comentar** en el mismo momento con la evidencia:

   ```markdown
   ✅ **Criterio 1 — CUMPLE** (CP-31-01, paso 1)
   Comando: `docker compose exec -T n8n ls -ld /home/node/.n8n-files`
   Commit evaluado: `abc1234` (rama `feat/31-volumen-binarios`)
   ![evidencia](https://github.com/CPH4-Laps/Integrator/blob/<rama-o-sha>/evidencias/31/20261012-0930-01-volumen-montado.png?raw=true)
   ```

5. Si **falla**: comentario `❌ NO CUMPLE` con la evidencia, bug con la plantilla **Bug** y enlace cruzado caso ↔ bug.

La API de GitHub no permite subir imágenes a comentarios (D27); por eso las capturas se versionan en el repo y se enlazan con `?raw=true`. Preferir el **SHA del commit** en el enlace para que la evidencia no cambie si la rama se reescribe. Convención completa en `evidencias/README.md`.

## 10. Revisión de evidencias y privacidad

- Una captura con un token, una clave, una dirección real o contenido de un buzón real **se rechaza en la revisión del PR** y se elimina del historial antes de fusionar.
- `scripts/qa/evidencia.ps1` enmascara automáticamente, con las reglas de `scripts/qa/enmascarar.ps1`:
  - tokens con formato conocido (`AIza…`, `sk-…`, `ghp_…`, `github_pat_…`, `xox…-`, `AKIA…`, `ya29.…`, `1//0…`, JWT y bloques `-----BEGIN…`);
  - la contraseña de una URI (`postgresql://usuario:…@host`), con cualquier carácter salvo espacios: `/`, `@`, comillas, `\"` dentro de JSON, `<`, `>`… (con el límite de `@` y `/` juntos que se describe abajo). Nunca oculta menos que la regla anterior a #256: la suite compara, con cada carácter ASCII imprimible, la versión actual con la copia de `3bcd90b` guardada en `tests/qa/referencia/`. También oculta la cabecera `Authorization` con cualquier esquema, `Bearer …`, `curl -u usuario:…` y las cookies;
  - los valores de `clave=valor`, `clave: valor` y `"clave": "valor"` cuando la clave es de tipo contraseña, secreto o token (`PGPASSWORD`, `*_PASSWORD`, `*_KEY`, `*_TOKEN`, `*SECRET`, `client_secret`, `refresh_token`, `N8N_ENCRYPTION_KEY`, `X-N8N-API-KEY`…), `contraseña=…` y `"contraseña": …`, y opciones como `--password …`. También con la clave y el valor en JSON escapado una o dos veces, como en una ejecución de n8n guardada como cadena o en un `jsonBody` (`{\"password\":\"…\"}`, `{\\\"password\\\":\\\"…\\\"}`, `\"authorization\":\"Basic …\"`), conservando las comillas escapadas (#288). Un valor entre comillas se oculta completo, aunque tenga espacios o `\"`; con una comilla de apertura sin cierre se oculta hasta el final de la línea; sin comillas, el valor sigue tras `,`, `;` o `&` (`Fake,Coma22`, `Fake&Amp47`) salvo que detrás empiece otra clave (`Password=…;Database=mailhub`, `?access_token=…&state=x`), y tras una comilla interior con una letra (también no ASCII, como `Xé'Fake`) o cifra a cada lado (`Fa"ke48`) o escapada (`Fa\"ke60`), pero no tras una que cierre algo (`echo "PGPASSWORD=…" psql`, `["POSTGRES_PASSWORD=…","POSTGRES_USER=mail_app"]`) ni en código como `$cfg['X']`;
  - las direcciones de correo fuera de `example.test`, `example.com`, `example.org` y `example.net` (y sus subdominios), salvo `demo@gmail.com` y `demo@outlook.com` exactos (cuentas del workflow 90). Un sufijo detrás, como en `demo@gmail.com.invalid` o `x@example.com.invalid`, hace que se oculte.

  Límites conocidos, cada uno fijado como caso `[L]` en la suite:

  - Un valor **sin comillas** con espacios solo se oculta hasta el primer espacio (`POSTGRES_PASSWORD: Fake pg con espacios`, el `Env` de `docker inspect`, una cadena .NET con `Password=Fake Pass;`).
  - Un espacio no separable (U+00A0) u otro espacio Unicode cuenta como espacio: corta un valor sin comillas, y una contraseña de URI que lo contiene (`postgres://u:Fa<U+00A0>ke7@h/db`) no se oculta. Es la misma familia que el límite anterior (#288).
  - `*_key` y `*_token` se ocultan siempre, aunque no sean secretos (`dedupe_key`, `idempotency_key`). Oculta de más, pero es inocuo.
  - `contraseña: valor` con la clave sin comillas **no** se oculta, para no ocultar prosa como «ZIP con contraseña: nunca se intenta abrir». `clave` no se trata como nombre de secreto por el mismo motivo.
  - Una contraseña de URI formada por 1 a 5 cifras seguidas de `/`, `?`, `#`, un espacio, el final, o una comilla, `<` o `>` sin letra ni cifra detrás (`postgres://u:123/abc@h`) se toma como puerto y no se oculta; así `http://localhost:5678/rest?email=fake@example.test` y `{"url":"http://localhost:5678","mail":"a@example.test"}` quedan intactas. `postgres://u:12"ab@h` sí se oculta.
  - Un valor sin comillas que contiene `,`, `;` o `&` seguido de algo con forma `nombre=` o `nombre:` (`PGPASSWORD=Fake;Modo=x`) se corta ahí y deja ver ese resto.
  - Una contraseña de URI con una `@` seguida de algo con forma de host y de `/` (`postgres://u:Fa@ke/x38@h/db`) se corta en esa primera `@` y deja ver `ke/x38`. Tomar la `@` posterior ocultaría de más en URIs con credenciales y un correo en la ruta (`https://u:…@n8n.example.test/rest/users/fake@example.test`), que también están en la suite.
  - Para evitar el retroceso catastrófico, el esquema de una URI se reconoce hasta 32 caracteres, el usuario y la contraseña hasta 256 y el host hasta 255. Una contraseña de URI más larga no se oculta. La suite comprueba que entradas patológicas de 20 000 caracteres (`'p://'`, `'a.'` o `'a-'` repetidos, entre otras) tardan menos de 1 s cada una.
  - En un valor sin comillas, una comilla interior junto a un símbolo (`Fa"-ke51`, `!"Fake52`) o dos comillas seguidas (`Fa''ke53`) cortan el valor y dejan ver el resto. Ya pasaba antes de #256. Junto a una letra no ASCII ya no corta (#288).
  - Oculta de más, sin fuga, como antes de #256: una URI con `usuario:` y sin `@`, seguida sin espacios de un correo (`{"url":"http://u:x","b":"c@example.test"}`), se oculta hasta la `@` del correo; y `x-access-token:…` dentro de una URI (`https://x-access-token:…@git.example.test/r.git`) oculta también el host y la ruta, por la regla `token:`.

  Las pruebas están en `tests/qa/probar-enmascarado.ps1`; añade un caso si encuentras un patrón nuevo. Aun así, **revisa la imagen** antes de subirla.
- Nunca se captura `.env`, la pestaña de credenciales de n8n ni la salida de `docker compose config` sin filtrar.

## 11. Matriz de trazabilidad

Criterio de aceptación ↔ caso de prueba. Se actualiza al crear cada caso.

### HU #4 — Estrategia, plantillas y evidencias

| Criterio | Verificación |
| --- | --- |
| 1. Estrategia con niveles, tipos, datos fake, entornos, entrada/salida y tablero | Este documento (secciones 2 a 7) |
| 2. Plantillas Caso de prueba y Bug | `.github/ISSUE_TEMPLATE/` (sección 8) |
| 3. Evidencias en `evidencias/<nº-issue>/` enlazadas desde el issue | `evidencias/README.md`, `scripts/qa/evidencia.ps1`, ejemplo en `evidencias/4/` |
| 4. Casos con Tipo `Caso de prueba`, labels y sub-issue | Casos de las HU #22, #23, #31, #8 y #13 (tablas siguientes); evidencia en `evidencias/4/` |

### Spike #22 — Estructura del trigger de Gmail

| Criterio | Casos |
| --- | --- |
| 1. Regla de `has_attachments` escrita para Gmail y Outlook (D2) | CP-22-01 (#96), CP-22-04 (#99) |
| 2. La regla aplicada al fixture da el resultado del manifiesto | CP-22-02 (#97), CP-22-03 (#98), CP-22-04 (#99) |
| DoD: sin datos reales ni cuenta real (D28) | CP-22-05 (#100) |

### HU #23 — Ollama usa la GPU

| Criterio | Casos |
| --- | --- |
| 1. `nvidia-smi` en el contenedor muestra la RTX 4050 | CP-23-01 (#101) |
| 2. `qwen3.5:4b` al 100 % GPU (VRAM ≤ 6 GB) | CP-23-02 (#102) |
| 3. `eval rate` ≥ 25 tokens/s anotado | CP-23-03 (#103) |
| 4. `OLLAMA_MAX_LOADED_MODELS=1` sin dos modelos ni OOM | CP-23-04 (#104) |
| 5. Sin perfil `ai` o sin GPU, Postgres y n8n arrancan igual | CP-23-05 (#105), CP-23-06 (#106) |
| Privacidad: sin puerto expuesto ni prompts en logs | CP-23-07 (#107) |

### HU #31 — Volumen persistente de binarios

| Criterio | Casos |
| --- | --- |
| 1. `/home/node/.n8n-files` existe y lo escribe `node` | CP-31-01 (#108), CP-31-06 (#113) |
| 2. `binaryData` presente (modo `filesystem`) | CP-31-02 (#109) |
| 3. El archivo persiste al reiniciar (y al recrear) | CP-31-03 (#110), CP-31-04 (#111) |
| 4. `mail_files` solo se monta en `n8n` | CP-31-05 (#112) |

### HU #8 — Generador de correos fake

| Criterio | Casos |
| --- | --- |
| 1. Determinismo (mismo `sha256` y manifiesto) | CP-8-01 (#114) |
| 2. Catálogo mínimo de escenarios | CP-8-02 (#115), CP-8-08 (#121) |
| 3. Manifiesto con verdad conocida | CP-8-03 (#116) |
| 4. Carga `92` en `mail.emails`, cuentas desactivadas, 0 acciones `done` | CP-8-04 (#117), CP-8-05 (#118) |
| 5. Duplicado → una sola fila | CP-8-06 (#119) |
| Límites: m365 sin `forward`, cuerpo > 20 000, acentos y emojis | CP-8-07 (#120), CP-8-09 (#122) |
| RNF y DoD: sin dependencias ni datos reales | CP-8-10 (#123) |
| Robustez: errores del generador y Postgres caído | CP-8-11 (#124) |

### HU #13 — Adjuntos fake

| Criterio | Casos |
| --- | --- |
| 1. Catálogo de adjuntos por tipo | CP-13-01 (#125), CP-13-02 (#126), CP-13-03 (#128), CP-13-04 (#129), CP-13-05 (#130) |
| 2. Cifrados en contenedor efímero, no en el disco de Windows | CP-13-06 (#131) |
| 3. 30 MB en ejecución, no versionado, `unscannable`/`too_large` | CP-13-07 (#133) |
| 4. Manifiesto por adjunto (MIME, `sha256`, `cid`, estado) | CP-13-09 (#135), CP-13-03 (#128), CP-13-05 (#130) |
| 5. `has_attachments` según D2 | CP-13-10 (#136) |
| Límites: 21 adjuntos, 200×200 vs 201×201 | CP-13-08 (#134), CP-13-03 (#128) |
| RNF y DoD: sin dependencias, sin EXIF ni datos reales | CP-13-11 (#137) |
