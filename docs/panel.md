# Panel local de mailhub (#811)

Panel en el navegador para vigilar y operar mailhub sin terminal. Arranque y uso: README, «Panel local en el navegador».

## Piezas

| Pieza | Qué es |
| --- | --- |
| `panel/src/` | Frontend React 19 + TypeScript, empaquetado con Vite. Sin CDN, sin fuentes ni scripts externos |
| `panel/server/` | Servidor `node:http` (sin framework) que sirve el build y la API JSON; única dependencia de ejecución: `pg` |
| `panel/Dockerfile` | `node:24.22.1-alpine` fijada por digest; `npm ci --ignore-scripts` con `package-lock.json`; corre como `node` |
| Servicio `panel` | Perfil `panel` de `docker-compose.yml`, `127.0.0.1:${PANEL_HOST_PORT:-5680}`, `read_only`, `cap_drop: [ALL]`, `no-new-privileges`, 256 MiB, 64 procesos |
| Migraciones 037 y 038 | Rol `mail_panel`, esquema `panel`, tabla `panel.auditoria` y las funciones de abajo (038: `panel.concurrencia()`) |
| `scripts/panel.ps1` | `-Preparar` (claves en `.env` y clave del rol), `-Arrancar`, `-Abrir`, `-Parar` |

Redes: `default` (postgres y n8n) y, solo para comprobar que responden, `ollama_net`, `ai_net` (Tika) y `av_net` (clamav-rest), que siguen siendo internas. El panel no ve Docker: el estado de los servicios es una petición `GET` a `n8n/healthz/readiness`, `ollama/api/version` y `/api/ps`, `tika/version` y `clamav-rest/api/v1/version`, con 2,5 s de tiempo máximo.

## Base de datos

`mail_panel` no tiene permiso sobre ninguna tabla ni hereda de `mail_reader` (que puede encolar borradores) ni de `mail_app`: solo `EXECUTE` sobre estas funciones, todas `SECURITY DEFINER` con `search_path` fijo y sin SQL dinámico.

| Función | Qué hace |
| --- | --- |
| `panel.estado()` | Cuentas (`#id`, proveedor, dirección enmascarada), histórico, etiquetas (pendientes, hechas, con error), tope de etiquetas y freno de 24 h, IA local, lote 13, n8n (publicados, errores y colgadas), errores técnicos redactados (sin direcciones ni identificadores largos), modo de reglas y las últimas 15 filas de auditoría. Tarda unos segundos: el servidor la guarda 60 s para todas las pestañas (se renueva al instante tras un cambio hecho desde el panel), nunca lanza dos a la vez y la pestaña oculta no refresca. Desde la migración 061 (#970) no calcula «por encolar» ni «por quitar» |
| `panel.etiquetas_plan(cuenta)` | Migración 061 (#970). «Por encolar» y «Por quitar» de una cuenta Gmail u Outlook (`mail.label_plan`, que evalúa la taxonomía de todos sus correos: segundos por cuenta). Solo `#id` y números; `NULL` si la cuenta no existe. El servidor la llama cuenta a cuenta, en segundo plano, como mucho una pasada cada 10 min, y mezcla el último resultado en `/api/estado` sin esperarlo: hasta que termina la primera pasada (o si falla), la tarjeta muestra «—». Deshacer: `sql/deshacer/061-panel-estado-sin-plan.sql` |
| `panel.etiquetas()` | Correos por etiqueta y por categoría 01–10 de cada cuenta Gmail, con los colores de `mail.gmail_managed_labels` (la subetiqueta sin color toma el de su categoría) |
| `panel.buscar_correos(p)` | Buscador: `cuenta`, `etiqueta` (con sus subetiquetas), `desde`/`hasta` (`AAAA-MM-DD`), `q` (texto completo, asunto o remitente), 25 por página |
| `panel.correo(id)` | Detalle de un correo: cabeceras, texto (hasta 200 000 caracteres), etiquetas y adjuntos (nombre, tipo, tamaño y estado; nunca el binario). Desde la migración 065 (#981), además: si ya no está en el buzón y por qué (`gmail_barrido`, `gmail_404`, `outlook_404`, `no_encontrado`), el estado del cuerpo (`completo`, `cortado` sin recuperar o `sin_texto` también en el buzón), los temas del informe por temas con la corrección del usuario y, por adjunto, su `id` y si se puede descargar |
| `panel.adjunto(correo, adjunto)` | Migración 065. Nombre, tipo, tamaño y ruta del binario de un adjunto **descargable** de ese correo: veredicto limpio del antivirus (`clean`, `extracting` o `extracted` con `av_scanned_at`), binario guardado y no vaciado por la retención. `NULL` en cualquier otro caso (infectado, bloqueado, sin analizar, sin binario u otro correo) |
| `panel.ids_por_mensaje(p)` | Migración 065. Ids internos de una lista de hasta 5000 ids del proveedor (`[{p: 'gmail'|'outlook', m}]`), con la cuenta para elegir el correcto si dos cuentas comparten id. La usa el servidor para reescribir los enlaces de los informes antiguos. Deshacer: `sql/deshacer/065-visor-correo-local.sql` |
| `panel.reglas_cambiar(modo, ip, navegador)` | `pausado` o `activo`, igual que `reglas-modo.ps1 -Pausar` y `-Activar` (si ya estaban activas no cambia nada) |
| `panel.papelera_cambiar(cuenta, activar, ip, navegador)` | `mail.accounts.gmail_trash_candidates`, igual que `candidato-papelera.ps1` |
| `panel.historico_reintentar(cuenta, ip, navegador)` | `errors_in_row = 0` y `retry_after = NULL` en `mail.history_import`, con el mismo bloqueo que `mail.history_step`. No toca el cursor, los ids ni el freno |

| `panel.contador()` | Migración 056 (#955). Solo números para la tarjeta «Correos guardados», arriba de la pestaña Estado: total de correos en `mail.emails` (todas las cuentas), correos por cuenta (`#id` y proveedor; la dirección enmascarada la pone el panel con la de `panel.estado()`), correos de cuentas ya no configuradas, ingeridos en 24 h (`ingested_at`), histórico pendiente total (ids `pendiente` o `pedido`) y borrados en Gmail conservados en local. `count(*)` y `GROUP BY`: milisegundos, dentro de la misma caché de 60 s. Deshacer: `sql/deshacer/056-panel-contador.sql` |
| `panel.antivirus()` | Migración 064 (#980). Solo números para la tarjeta «Antivirus de adjuntos» de la pestaña Estado: adjuntos por resultado (limpio con veredicto, con virus `infected`, bloqueado `blocked`, no analizable `unscannable`, sin analizar `pending`/`scanning`, en error con menos de 3 intentos, reintentos agotados y omitidos sin análisis), en total, de las últimas 24 h (por `created_at`) y por cuenta (`#id` y proveedor); motivos de bloqueo como códigos (`blocked_type`, `too_large`...; uno desconocido sale como `otro`); cuántos quedan fuera de la copia diaria (`infected`, `blocked` y `unscannable` con binario, que `copia-diaria.ps1` no copia) y la disponibilidad del antivirus (`mail.av_service`). Nunca nombres de archivo, firmas, asuntos ni direcciones. Un recorrido de `mail.attachments`, dentro de la misma caché de 60 s; si falla, el resto del estado se sigue viendo. Deshacer: `sql/deshacer/064-panel-antivirus-totales.sql` |
| `panel.totales()` | Migración 064 (#980). Tarjeta «Totales de todos los tiempos» de la pestaña Estado, las columnas de clasificados de «IA local» y la línea de totales de cada cuenta: cada métrica con su total de todos los tiempos y el de las últimas 24 h (correos guardados, borrados en el buzón conservados en local, etiquetas o categorías puestas, correos con etiqueta, acciones de las reglas creadas y hechas, acciones con error, IA 16 y tramo 17 clasificados y con error, trozos con embedding de 12, adjuntos con texto de 13, analizados y con virus), en total y por cuenta (`#id` y proveedor). «Todos los tiempos» es lo que hay en la base local. Recorre tablas enteras, así que el servidor la llama en segundo plano, como mucho una vez cada 5 min, y `/api/estado` lleva el último resultado sin esperarlo (`null` hasta el primero). Solo números |
| `panel.concurrencia()` | Migración 038 (#818). Solo agregados para «Concurrencia y carga»: por workflow publicado (cuenta como `#id`) y por disparador, ejecuciones en curso, en la última hora, solapes, duración media y p95, con error y concurrencia máxima; consumidores de Ollama, reservados, reintentos y errores de IA en 1 h; reservas dobles; y el semáforo con sus motivos. Lee las tablas de n8n: del texto de cada ejecución solo busca los nombres de los nodos disparadores de su workflow (los primeros 8000 caracteres) y no devuelve nada más. ~0,1 s |

Las tres de control dejan una fila en `panel.auditoria` (cuándo, acción, cuenta, antes, después, si cambió algo, IP y navegador), también cuando no cambian nada. Deshacer: `sql/deshacer/037-panel.sql` y `sql/deshacer/038-concurrencia-carga.sql`.

## Visor local del correo (#981)

Los informes, las guías, el análisis por remitente y la pestaña Clasificación enlazan la **copia guardada en mailhub**, nunca el correo en Gmail u Outlook (que el usuario puede borrar del buzón): `http://127.0.0.1:5680/correo/<id>`, con el id interno de `mail.emails`. La pestaña Correos usa el mismo detalle y lo abre en otra pestaña con «Abrir en otra pestaña».

- **Qué muestra.** Asunto, remitente, destinatarios, fecha, cuenta, categoría (etiquetas 01–10), tema del informe por temas, etiquetas, adjuntos y el texto guardado, siempre como texto (React, nunca HTML: no se carga ninguna imagen ni recurso remoto que avise al remitente). Avisos: «ya no está en el buzón: copia local» (barrido o 404 de Gmail, 404 de Outlook o cuerpo no encontrado al recuperarlo), texto incompleto (cortado y ya sin recuperar, #904) y sin texto también en el buzón (#974).
- **Adjuntos.** Solo los limpios con binario (`panel.adjunto`) se descargan, solo en local: `GET /api/correos/<id>/adjuntos/<adjunto>` con la clave, como `application/octet-stream` y `Content-Disposition: attachment` (el navegador nunca lo abre). El servicio monta el volumen `mail_files` en `/adjuntos` en solo lectura. Infectados, bloqueados, sin analizar o vaciados por la retención aparecen en la lista sin descarga.
- **Clave en la pestaña nueva.** La clave vive en `sessionStorage` de cada pestaña. En local, la pestaña que abre un enlace `/correo/<id>` se la pide a otra pestaña abierta del panel por `BroadcastChannel` (mismo origen; los informes y su visor tienen origen opaco y no pueden pedirla); si no hay ninguna, pide la clave como siempre. En remoto nunca se comparte.
- **Acceso remoto.** Con `PANEL_REMOTO_CORREOS=false` el visor solo dice «Disponible solo en local», sin pedir ningún dato (la API responde 403); con `true`, el detalle va cifrado como la pestaña Correos. Los adjuntos no se descargan en remoto.
- **Informes ya generados.** Al servir un `.html`, `.md` o `.xlsx` (local o remoto, cifrado), el servidor cambia cada enlace de Gmail (`mail.google.com/...#all/<id>`, con o sin `authuser`) u Outlook (`webLink` con `ItemID` o `.../id/<id>`) por el visor: relativo (`/correo/<id>`) si se ve en el panel y absoluto (`http://127.0.0.1:<puerto>/correo/<id>`) en las descargas y en los Excel. Los que no tienen copia local van a `/correo/sin-copia`, que lo explica; si la base no responde, a `/correo/sin-copia?error=1`. Nunca queda un enlace al proveedor. Para los archivos abiertos con doble clic, reescríbelos en disco (copia antes la carpeta):

```powershell
Copy-Item -Recurse C:\Code\Davi\informes-mailhub C:\Code\Davi\informes-mailhub-copia-<fecha>
docker compose --profile panel run --rm --no-deps -v C:\Code\Davi\informes-mailhub:/informes-rw panel node dist/server/reescribir-informes.js /informes-rw            # cuenta
docker compose --profile panel run --rm --no-deps -v C:\Code\Davi\informes-mailhub:/informes-rw panel node dist/server/reescribir-informes.js /informes-rw --escribir # escribe
```

  Solo imprime nombres de archivo y números, conserva la fecha de cada archivo (la pestaña Informes ordena por fecha) y escribe cada uno aparte antes de renombrarlo encima. Los generadores (`guia-estudio.js`, `informe-temas.js`, `analizar-remitente.js` y la guía Python) ya escriben el enlace al visor; `MAILHUB_PANEL_URL` cambia el panel por defecto (`http://127.0.0.1:5680`).

## Concurrencia y carga (#818)

Sección de la pestaña Sistema (en Estado hasta #980), con los datos de `panel.concurrencia()` (se refresca con el resto del estado, cada 20 s). Cada 00 es un solo workflow con varios disparadores, y n8n abre una ejecución por cada vez que salta uno: ver dos ejecuciones «Running» del mismo 00 es **normal** si son de disparadores distintos (por ejemplo, la cola de acciones de cada minuto y la taxonomía de cada 2 min), porque cada tramo reserva su propio trabajo (`claim_*`, leases). Es **sobrecarga** cuando un disparador arranca mientras su ejecución anterior sigue (solape), cuando dos consumidores mandan trabajo a Ollama a la vez (un solo modelo cargado y una petición a la vez: la cola se alarga y las peticiones esperan) o cuando un mismo correo está reservado dos veces.

| Dato | Cómo leerlo |
| --- | --- |
| Semáforo | El color y, debajo, los motivos. Umbrales en la tabla siguiente |
| Ejecuciones de n8n | En curso ahora, ejecuciones de la última hora, solapes (1 h) y el máximo de ejecuciones a la vez (1 h); y por cuenta y disparador: en curso (y desde cuándo), ejecuciones (1 h), solapes, duración media y p95, con error y la última |
| Ollama | Consumidores a la vez (17 taxonomía, 16 intereses, 13 lote con OCR, visión y embeddings) según sus leases, lo reservado por los que trabajan (lo que espera en la cola de Ollama), reintentos y errores de 16 y 17 en 1 h (un HTTP 500 de Ollama acaba como error y se reintenta) y correos hechos en 1 h |
| Reservas dobles | Acciones iguales del mismo correo en curso a la vez (alerta roja), reservas de IA en curso hace más de 15 min y de adjuntos hace más de 30 min (caducadas: otra ejecución podría repetir ese trabajo) y correos en 16 y 17 a la vez (tramos distintos: no es duplicado, pero suma carga) |

| Color | Cuándo |
| --- | --- |
| Rojo | Un mismo correo con dos acciones iguales en curso a la vez, 3 o más solapes del mismo disparador en 1 h, 10 o más reintentos o errores de IA en 1 h, o una ejecución en curso hace más de 30 min |
| Ámbar | 1 o 2 solapes en 1 h, dos consumidores de Ollama a la vez, de 3 a 9 reintentos o errores de IA en 1 h, una reserva caducada o una ejecución en curso hace más de 15 min |
| Verde | Nada de lo anterior |

Requiere que n8n guarde las ejecuciones correctas (#817, `EXECUTIONS_DATA_SAVE_ON_SUCCESS=all`): con `none` solo verías las fallidas y las que están en curso. Desde #818, 16 y 17 toman su lease con `mail.try_lease_exclusivo` (038) y nunca mandan sus lotes a Ollama a la vez; 13 sigue teniendo prioridad.

## Seguridad

- **Solo local.** Publicado en `127.0.0.1`. El servidor rechaza (403) cualquier `Host` que no sea `127.0.0.1:<puerto>`, `localhost:<puerto>` o un host exacto de `PANEL_ALLOWED_HOSTS` (DNS rebinding), un reenvío (`X-Forwarded-*`) desde un host fuera de esa lista, un `Origin` ajeno y un `Sec-Fetch-Site` que no sea `same-origin` o `none` (CSRF). Ninguna respuesta lleva cabeceras CORS.
- **Acceso remoto.** Solo por un canal privado (Dev Tunnel privado o Tailscale `serve`), con direcciones enmascaradas, Correos oculto (403) salvo `PANEL_REMOTO_CORREOS=true` e Informes oculto salvo `PANEL_REMOTO_INFORMES=true` (solo `.html`, `.md`, `.xlsx` y `flashcards-*.csv`, auditados). En remoto la clave no viaja: las peticiones van firmadas con HMAC y las respuestas cifradas con AES-256-GCM (claves derivadas de `PANEL_TOKEN` con HKDF, #915); `.\scripts\panel.ps1 -RotarClave` la cambia: [acceso-remoto.md](acceso-remoto.md).
- **Clave.** Todas las rutas `/api/*` exigen la cabecera `X-Panel-Token` con `PANEL_TOKEN` (comparación en tiempo constante); nunca cookie, así que otra web no puede enviarla. 20 intentos fallidos en un minuto bloquean la API hasta el minuto siguiente. El navegador guarda la clave en `sessionStorage` (se borra al cerrar la pestaña); `panel.ps1 -Abrir` la pasa en el fragmento `#clave=`, que no llega al servidor, y el panel la quita de la barra de direcciones.
- **Controles.** Solo `POST` con `Content-Type: application/json`, `Origin` obligatorio, cuerpo de 4 KB como mucho y 30 cambios por minuto. Activar las reglas exige `"confirmacion": "ACTIVAR"` también en el servidor. Un `GET` a un control responde 405.
- **Cabeceras.** CSP `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'...`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy` y `-Resource-Policy: same-origin`, `Cache-Control: no-store` en la API.
- **Contenido del correo.** Solo lo devuelven `/api/correos` y `/api/correos/<id>` y React lo pinta como texto (ningún `innerHTML`). El registro del servidor no guarda la query (puede llevar texto de búsqueda) ni las rutas de los informes.
- **Informes.** `/informes/<ruta>` sirve solo extensiones de una lista (`html`, `md`, `txt`, `log`, `json`, `pdf`, `csv`, `xml`, `xlsx`), resuelve la ruta dentro de la carpeta montada (sin `..`, sin enlaces simbólicos, dos niveles) y responde 404 a todo lo demás. Van con `Content-Security-Policy: sandbox allow-scripts ...; default-src 'none'`: los HTML se abren en un origen opaco, sin acceso al panel, a su clave ni a la red. `csv`, `xml` y `xlsx` se descargan.

## API

| Método y ruta | Respuesta |
| --- | --- |
| `GET /healthz` | `{"ok":true}` (sin clave; lo usa el healthcheck) |
| `GET /api/estado` | `panel.estado()`, `servicios`, `concurrencia` (`panel.concurrencia()`, o `{"error": ...}` si falla o falta la 038) y `contador` (`panel.contador()`, o `{"error": ...}` si falla o falta la 056) |
| `GET /api/etiquetas` | `panel.etiquetas()` (1 min en caché) |
| `GET /api/correos?q=&cuenta=&etiqueta=&desde=&hasta=&pagina=` | `panel.buscar_correos` |
| `GET /api/correos/<id>` | `panel.correo` (404 si no existe) |
| `GET /api/correos/<id>/adjuntos/<adjunto>` | Binario de un adjunto limpio (`panel.adjunto`), solo en local; 404 si no es descargable o el binario ya no está |
| `GET /correo/<id>`, `GET /correo/sin-copia` | El `index.html` del panel (sin datos): el visor pide el correo a la API |
| `GET /api/informes` | Lista de la carpeta de informes |
| `POST /api/reglas` | `{"modo":"pausado"}` o `{"modo":"activo","confirmacion":"ACTIVAR"}` |
| `POST /api/cuentas/<id>/papelera` | `{"activar":true}` o `false` |
| `POST /api/cuentas/<id>/historico/reintentar` | `{}` |

Errores: `{"error": "..."}` con 400 (valor no válido), 401 (clave), 403 (Host u Origin, o correos e informes en remoto), 404, 405, 413, 415, 429, 503 (base no disponible) o 504 (la base tardó más de 60 s, `statement_timeout` del rol; 30 s antes de la migración 061). Si la pestaña Estado dice «Postgres: La base de datos tardo demasiado», es este límite y no una caída de Postgres.

## Construir y comprobar

```powershell
cd panel
docker build -t mailhub-panel:0.1.0 .   # npm ci, typecheck (tsc del frontend y del servidor) y build de Vite
```

El host no necesita Node 24: todo se compila en la imagen. Para actualizar dependencias, regenera `package-lock.json` dentro de un `node:24-alpine` (`npm install --package-lock-only --ignore-scripts`) y revisa el diff.

## Segunda fase (fuera del MVP)

Simulacro de reglas desde el panel, gráficas históricas de las colas, notificaciones del navegador, edición de reglas, estado real de los contenedores y consumo de GPU (necesitarían acceso a Docker, que el panel no tiene a propósito).
