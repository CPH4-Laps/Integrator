# Registro de cambios

Todos los cambios relevantes de mailhub se anotan en este archivo.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el proyecto usa [versionado semántico](https://semver.org/lang/es/). Cada versión es un despliegue en el stack real (proyecto compose `mailhub`): una etiqueta anotada `vX.Y.Z` sobre el commit de `develop` desplegado, con fecha de la hora del despliegue y su [release en GitHub](https://github.com/CPH4-Laps/Integrator/releases). Las promociones de `develop` a `stg` no tienen versión. Criterio y procedimiento: [docs/flujo-de-ramas.md](docs/flujo-de-ramas.md#versionado). La última versión desplegada está en [`VERSION`](VERSION).

Cada versión indica la ventana de despliegue, lo aplicado en el stack (migraciones, workflows importados o publicados, contenedores), la copia de seguridad previa y los issues resueltos en el código desplegado desde la versión anterior (los PR `Closes #N` fusionados entre las dos etiquetas). Hasta `v0.10.0` hubo despliegues que aplicaron una migración o importaron un workflow desde la rama de su PR minutos antes de fusionarse; su etiqueta va sobre el merge en `develop`, que es el primer commit de `develop` con ese cambio. Las migraciones 014 y 020 llegaron después de la 023 y se aplicaron en `v0.15.0`; la 024 no existe todavía (reservada para #669).

## [Sin publicar]

Lo fusionado en `develop` después de `v0.15.0` y aún no desplegado en el stack real.

### Issues resueltos

- [#988](https://github.com/CPH4-Laps/Integrator/issues/988) la retención de binarios de adjuntos (011 y 022, rama 14 de las 03:00 del 00) iba a vaciar los binarios de los `unscannable` a los 7 días del alta (los primeros, el 28-30-oct) y los de los `extracted` y `skipped` a los 30 (hacia el 20-22-nov), y el usuario borra correos de sus buzones. Migración 066: `mail.settings.attachments_binary_retention` (`indefinida` por defecto o `plazos`, solo el superusuario) y `mail.expired_attachment_files` solo devuelve archivos con `plazos`; sin cambiar workflows. Deshacer: `sql\deshacer\066-retencion-binarios-indefinida.sql`. Invariante `adjuntos_binarios_vaciados_retencion`. `scripts\copia-diaria.ps1` guarda los `unscannable` tal cual en `-diaria-cuarentena.tar` (antes quedaban fuera de la copia) y `scripts\restaurar.ps1 -ConAdjuntos` los devuelve solo dentro del contenedor n8n. Ningún binario se había vaciado por la retención.
- [#981](https://github.com/CPH4-Laps/Integrator/issues/981) los informes, las guías y la clasificación abren la copia guardada en mailhub, no Gmail ni Outlook (petición del usuario del 24-oct, 14:05: «muchos no van a existir ya»). Visor del panel `http://127.0.0.1:5680/correo/<id>` (id interno): cabeceras, categoría, tema, etiquetas, texto como texto y adjuntos, con avisos de borrado en el buzón (barrido o 404 de Gmail, 404 de Outlook), cuerpo cortado sin recuperar (#904) y sin texto también en el buzón (#974); descarga solo de los adjuntos limpios con binario, solo en local (el servicio monta `mail_files` en solo lectura). La pestaña nueva toma la clave de otra pestaña del panel abierta (`BroadcastChannel`, solo en local). En remoto, con `PANEL_REMOTO_CORREOS=false`, «Disponible solo en local». Los generadores (`guia-estudio.js`, `informe-temas.js`, `analizar-remitente.js` y la guía Python) escriben el enlace al visor (`MAILHUB_PANEL_URL`); el panel reescribe los enlaces de Gmail y Outlook de los informes ya generados (HTML, Markdown y Excel) al servirlos, y `dist/server/reescribir-informes.js` los reescribe en disco. Migración 065 (`panel.correo` ampliada, `panel.adjunto`, `panel.ids_por_mensaje`; deshacer en `sql/deshacer/065-visor-correo-local.sql`). Prueba: `tests/sql/probar-visor-065.js` (42 comprobaciones). Despliegue: copia, migración 065 y reconstruir solo el panel
- [#976](https://github.com/CPH4-Laps/Integrator/issues/976) clasificador clásico entrenable y guía por párrafos en Python, en sombra (petición del usuario del 24-oct: «usa python, y que se pueda alimentar entrenar»; sustituye al prototipo Node de [#972](https://github.com/CPH4-Laps/Integrator/issues/972), PR [#973](https://github.com/CPH4-Laps/Integrator/pull/973) cerrado sin fusionar). Contenedor `ml` (perfil `ml`, `python:3.12-slim`, dependencias fijadas por hash, sin puertos, `docker compose run --rm`) y `scripts\ml.ps1`. Migración 063: rol `mail_ml` (lee solo las columnas necesarias, escribe solo en sus tablas), `mail.ml_modelos` (versiones con métricas y sha256 del artefacto), `mail.ml_predicciones` (sombra), `mail.ml_correcciones` (categoría 01-10, educativo o tema, desde el panel o un CSV) y `panel.ml_clasificacion` / `panel.ml_corregir`. Regresión logística SGD con `partial_fit` + kNN sobre los embeddings ya guardados, con calibración y umbral de confianza; etiquetas con prioridad usuario > regla por remitente > LLM. Panel: Clasificación → «Categoría y educativo» (solo local). Guía: `scripts\guia-clasica.ps1`, mismo pipeline en Python con redacción cooperativa en `qwen3.5:4b`. No cambia etiquetas, categorías, temas, workflows, topes, freno ni reglas.
- [#974](https://github.com/CPH4-Laps/Integrator/issues/974) correos guardados sin cuerpo: muchos boletines mandan un `text/plain` vacío junto al `text/html` con todo el contenido; mailparser da `text = "\n"` y `Normalizar` (02 y los tres 00) se quedaba con ese texto porque `??` solo cambia `null`. Ahora un texto sin nada visible (vacío, espacios o relleno invisible como U+034F) cede al HTML y, en Outlook, al `bodyPreview`. Había 193 correos de Gmail (141 del remitente de la regla de magia de #960) y 42 de Outlook sin texto visible, todos del histórico. Migración 062: `mail.body_recovery.motivo` (`tope` o `sin_texto`), `mail.body_recovery_mark_sin_texto()` y `mail.body_recovery_finish`, que para los sin texto solo guarda un texto con algo visible y rellena el extracto vacío; `scripts\recuperar-cuerpos.ps1 -Id <00>` los vuelve a pedir a Gmail (solo lectura) y 12 hace sus trozos. Los que siguen sin texto en Gmail quedan `sin_cambio` y el correo local no cambia. Deshacer: `sql\deshacer\062-cuerpos-sin-texto.sql`. Despliegue: copia, migración 062 y `actualizar-00.ps1 -ViaApi` de los 00.
- [#966](https://github.com/CPH4-Laps/Integrator/issues/966) el histórico de Outlook no terminaba nunca (petición del usuario del 23-oct, 15:41: «Outlook dejó de procesar»).
  - Causa 1: con `downloadAttachments`, el nodo Microsoft Outlook pide el `$value` de todos los adjuntos y Graph responde 405 al de un enlace de OneDrive o SharePoint (`referenceAttachment`): ese correo nunca se importaba y, en el trigger, el poll se habría quedado sin avanzar.
  - Causa 2: un id que Graph ya no tiene (404, borrado o movido de carpeta) se reintentaba cada 6 h sin fin, porque Outlook no tiene el barrido que lo cierra en Gmail; el histórico seguía en `importando / reintento_ids` y sin la reconciliación de 6 h.
  - Arreglo en el 00 de Outlook (`scripts/generar-workflow-00.js`): el trigger y `Histórico · Obtener mensaje` traen el correo sin adjuntos; con adjuntos, `Adjuntos · Obtener con el nodo` los baja como antes y, si falla, `Adjuntos · Por Graph` lo manda al camino de #127 (`Inline · Graph`, ahora con 3 reintentos), que baja uno a uno los de archivo y anuncia los demás sin binario (08 los registra `unscannable`). `Inline · Graph: lista de adjuntos` pedía `contentId` en el `$select` de la colección y Graph respondía 400 a cualquier correo (comprobado con GET de solo lectura): ahora `microsoft.graph.fileAttachment/contentId`. Solo GET de lectura.
  - Migración 059: `mail.history_failed` admite `borrados` (ids de Outlook con 404); pasan a `borrado` y, si solo hay de esos, no cuenta como fallo ni deja la ejecución en error. Gmail no cambia.
  - Despliegue: copia, migración 059 y `scripts\actualizar-00.ps1 -Id mhOutlookCta0001 -ViaApi`.
- [#960](https://github.com/CPH4-Laps/Integrator/issues/960) regla persistente remitente → tema de estudio y categoría de aprendizaje (petición del usuario del 23-oct: el correo de un remitente es de «magia» y su contenido sirve para aprender). Migración 058: `mail.sender_topic_rules` (dirección o dominio, todas las cuentas o una; los datos solo en la base, sin acceso para `mail_reader`); `mail.taxonomy_labels` pasa a ser un envoltorio de la de 047 (ahora `mail.taxonomy_labels_base`) que, con regla, pone la etiqueta de la regla y quita Marketing y promociones, Candidato a papelera, Boletines, Notificaciones automáticas y Sin clasificar, y sin regla da lo mismo que antes; `mail.sender_topic_aplicar()` y un disparador dejan el tema en `mail.tema_asignaciones` (método `regla_remitente`; una corrección del panel manda); `mail.sender_topic_estudio()` pasa a pendientes de la guía los descartados con regla. `scripts\reglas-tema-remitente.ps1` (crear, listar, pausar, activar, aplicar; solo id, hash corto y conteos). `guia-estudio.js` los extrae primero y los agrupa en el tema; `temas-asignacion.js` (v3 y v2) respeta la regla sin llamar al modelo. Una migración posterior que cambie la taxonomía debe redefinir `mail.taxonomy_labels_base`. Despliegue: copia y migración 058; el panel muestra el método con su texto tras reconstruirlo (opcional)
- [#965](https://github.com/CPH4-Laps/Integrator/issues/965) con tax-v3, «Marketing y promociones» hacía de comodín para el correo de marca o masivo (también junto a Pagos, Empleo actual o Carrera). Prompt `tax-v4`: «NO:» y «Señales:» en las 29 etiquetas de la IA (el generador falla si falta alguno), Marketing definido como «el fin principal es que compres o contrates algo», desempate 9 «Marketing solo si vende» y, en Outlook, «Lista de correo: desconocida» en vez de «no». «Validar» quita Marketing junto a Pagos, Facturas, Pedidos, Reservas, Suscripciones o Trabajo, y sin una señal de venta (fuerte o de urgencia de `mail.promo_patterns`, o Promociones de Gmail) lo pasa a Boletines o a Notificaciones automáticas. Migración 060: `taxonomy_version` tax-v4, el proveedor en las señales de `claim_taxonomy` y lo clasificado con tax-v3 se repite solo, para que 04 quite el Marketing erróneo por el camino de siempre
- [#958](https://github.com/CPH4-Laps/Integrator/issues/958) la IA local recibe la taxonomía 01–10 completa con definiciones ampliadas (petición del usuario del 23-oct). Prompt `tax-v3` del tramo 17 generado desde una sola fuente, `prompts/tax-v3/taxonomia.json`: 10 categorías y 44 subcategorías con los nombres de `mail.gmail_managed_labels` (el generador y `validate-workflows.js` fallan si no coinciden con la migración 035); las 29 que puede proponer la IA con definición, qué entra, qué no (y adónde va) y señales, y 8 desempates (promoción frente a beca, curso frente a webinar, notificación frente a archivo, pago, factura o suscripción...). Nuevas para la IA: 06 Facturas, 08 Boletines, Redes sociales, Marketing y promociones, Webinars y 10 Notificaciones automáticas. Validación: la educación que vende pasa a Marketing y promociones y Notificaciones automáticas solo sin otro contexto; cuerpo acotado en tokens por intento. El prompt de sistema ocupa 3838 tokens: 16 y 17 pasan a `num_ctx` 8192 (el mismo, para que Ollama no recargue el modelo, 15–20 s medidos). Migración 057: `taxonomy_version` tax-v3, el intento en `claim_taxonomy` y sin reclasificar lo ya clasificado salvo con el ajuste `taxonomia_reclasificar` (`no`, `vacios` o `todos`; `mail.taxonomy_reclasificar_estimar()`). Evaluación con 120 correos reales ya guardados, solo agregados (`scripts/evaluar-taxonomia.js`, [evidencias/958](evidencias/958/)): IA sin contexto 78,3 % → 24,2 %, «Sin clasificar» final 20,8 % → 2,5 %, sin contexto 02–09 69,2 % → 25 %, 0 errores HTTP, JSON o `length`, 5,4 s por correo de media
- [#955](https://github.com/CPH4-Laps/Integrator/issues/955) contador total de correos en el panel (petición del usuario del 23-oct, 13:21). Tarjeta «Correos guardados» arriba de la pestaña Estado: total de correos en local (todas las cuentas) en cifra grande, una línea por cuenta (Gmail u Outlook, `#id` y dirección enmascarada) y, como datos secundarios, ingeridos en 24 h, histórico pendiente total y borrados en Gmail conservados en local. Migración 056: `panel.contador()`, `SECURITY DEFINER`, solo números, ejecutable solo por `mail_panel`; el servidor la llama dentro de la caché de 60 s de `/api/estado` y, si falla, el resto de Estado se sigue viendo. En remoto se ve igual (solo números, respuesta cifrada). Despliegue: copia, migración 056 y panel con `docker compose --profile panel up -d --build --no-deps panel`
- [#935](https://github.com/CPH4-Laps/Integrator/issues/935) la copia diaria de las 02:30 no corrió el 23-oct porque el equipo estaba suspendido. `scripts\programar-copia-diaria.ps1` crea la tarea con `WakeToRun` (despierta el equipo; necesita los temporizadores de reactivación de Windows) además de `StartWhenAvailable`. Ya aplicado en el equipo con `Set-ScheduledTask` sobre la tarea existente, sin cambiar hora ni comando. Sin despliegue
- [#926](https://github.com/CPH4-Laps/Integrator/issues/926) `verificar-invariantes.ps1` fallaba siempre en el stack real por el `statement_timeout` de 25 s de `sql/invariantes.sql` (la consulta principal ya tarda ~29 s con 4 cuentas Gmail; 10,6 s son `etiquetas_por_encolar`): el límite pasa a 55 s, por debajo de los 60 s de `idle_in_transaction_session_timeout`. Sin despliegue: solo SQL de lectura que ejecuta el script
- [#925](https://github.com/CPH4-Laps/Integrator/issues/925) el informe por temas clasificaba mal (petición del usuario del 22-oct, 20:55). Diagnóstico solo con métricas agregadas de 400 recursos: el 50 % quedaba en 2 o 3 temas, el 98 % de los temas principales los decidía una regex (191 sin confirmar por similitud), el modelo solo decidía 7, la mediana del margen entre el 1.º y el 2.º tema era 0,051, los temas no técnicos daban cosenos ≈ 0,40 aunque el término fuera correcto, y había términos genéricos (`IA`, `API`, `Python`, `Azure`, `prompt` en IA y en Notion).
  - `tema-asig-v3` (`prompts/tema-asig-v3/`, código en `scripts/temas-asignacion.js`) en dos pasos: candidatos por embeddings (top-3, con el vector de cada tema mezclado con el centroide de los recursos inequívocos y de las correcciones) más los temas con término sin término negativo y los de correcciones parecidas; sin modelo solo un único tema con término dentro del top-3 o similitud ≥ 0,60 con margen ≥ 0,05. El resto lo verifica `qwen3.5:4b` (sin herramientas, `enum` de candidatos) con una `evidence_quote` literal comprobada de forma determinista; segundo tema solo con cita propia y término o similitud casi igual; sin evidencia, «Otros». Cada tema de la taxonomía dice qué es, qué NO es y lleva términos negativos. `-VersionAsig tema-asig-v2` conserva la anterior.
  - Antes → después: margen medio 0,077 → 0,117 (mediana 0,051 → 0,077), multi-tema 50,3 % → 18,3 %, «Otros» 7,8 % → 6,8 %, acuerdo del tema principal con est-v4 84,8 % → 87,4 %, decididos por el modelo con cita 7 → 172 ([evidencias/925](evidencias/925/metricas-antes-despues.txt)).
  - `-Metricas`: solo números en `metricas-temas-<versión>-<fecha>.json` (margen, «Otros», multi-tema, modelo, centroides parecidos, acuerdo con est-v4, por cuenta y precisión por tema contra las correcciones, sin usar la del propio recurso).
  - Panel, pestaña **Clasificación** (solo en local; en remoto 403 y oculta): marcar el tema correcto o confirmar el asignado, con diálogo de confirmación, token, Origin/Host y auditoría (`tema_corregir`, `tema_confirmar`, `tema_quitar`). Migración 054: `mail.tema_catalogo`, `mail.tema_asignaciones` (la escribe `informe-temas.ps1`) y `mail.tema_correcciones`, y `panel.clasificacion` / `panel.tema_corregir`. La corrección manda sobre su recurso y va como ejemplo (few-shot por similitud) a los parecidos.
  - Despliegue: copia y migración 054, panel con `docker compose --profile panel up -d --build --no-deps panel` y regenerar los informes por tema.
- [#929](https://github.com/CPH4-Laps/Integrator/issues/929) el 00 de Outlook perdía los correos con imágenes inline.
  - Causa: el generador (`scripts/generar-workflow-00.js`) conectaba las dos ramas de `Inline · Con la lista` e `Inline · Con las descargas` a la entrada 0 del Merge; en 01 la segunda va a la 1. El Merge salía vacío y esos correos, ~1 de cada 3 en el histórico, no se guardaban.
  - Efecto: el histórico esperaba por ellos (`lote_en_curso`) y bajaba a ~2 correos/min.
  - Arreglo: se conserva el índice de entrada de cada conexión y el generador falla si un Merge no recibe sus dos entradas.
  - Despliegue: `scripts\actualizar-00.ps1 -Id mhOutlookCta0001 -SinReiniciar` y devolver a la cola los ids del histórico de Outlook que esperaban.
- [#917](https://github.com/CPH4-Laps/Integrator/issues/917) la migración 051 redefinió `mail.is_label_action` desde la versión de 029 y perdió `patch_label`, `check_label`, `delete_label`, `create_filter` y `list_ids` de `mailhub-etiquetas`: el barrido y el mantenimiento de etiquetas y categorías gastaban el freno de 300 de reglas e histórico (en el stack real subió de 21 a 32 en una cuenta sin acciones nuevas) y dejaban de contar como de etiquetas en el panel, obs y las invariantes. Migración 052: la unión de 035 y 051 (con `check_marca`); la lista blanca de Outlook de 051 no cambia. Despliegue: copia y migración 052
- [#907](https://github.com/CPH4-Laps/Integrator/issues/907) los clientes de prueba del entorno compartido (`mailhub-pruebas-cliente-*`, `docker run` de la imagen de compose) heredan las etiquetas `project=mailhub` y `service=postgres` y se confundían con el Postgres real: `verificar-invariantes.ps1` salía con código 3 mientras hubiera pruebas y `guia-estudio.js` habría elegido el cliente más nuevo. Ambos (y `tests/qa/probar-invariantes.js`) filtran además por `com.docker.compose.oneoff=False`. Sin despliegue: solo scripts
- [#902](https://github.com/CPH4-Laps/Integrator/issues/902), fase 2: índice remitente→carpeta de Outlook (petición del usuario del 22-oct, 15:56: de las demás carpetas «no copia del correo, sino del REMITENTE y su UBICACIÓN»).
  - Migración 053: `mail.outlook_sender_folders` guarda solo agregados (remitente, dominio, carpeta, número de correos y primera y última fecha), sin ids, asuntos ni cuerpos.
  - El tramo `Carpetas` del 00 de Outlook los cuenta con GET de `messages?$select=from,sender,parentFolderId,receivedDateTime`. Recorre página a página por `@odata.nextLink`, es reanudable y espera el `Retry-After`. Lo rehace entero cada 7 días y suma solo lo nuevo cada 20 h. Indexa las carpetas propias (también las que cuelgan de la Bandeja de entrada); nunca la Bandeja de entrada, Borradores, Enviados, Eliminados, No deseado ni Salida, ni lo que cuelga de ellas.
  - Señal determinista: cada correo de la Bandeja de entrada guarda su carpeta sugerida (remitente con 3 correos o más y el 60 %; si no, su dominio con 5 o más, sin webmail ni el dominio de la cuenta). Si la carpeta tiene categoría, el correo la recibe en lugar de «Sin clasificar». La propuesta carpeta→categoría sale del nombre de la carpeta y se edita con `scripts\outlook-carpetas.ps1 -Carpeta ... -Categoria ...`.
  - `scripts\proponer-reglas-outlook.ps1` escribe un informe local (`C:\Code\Davi\informes-mailhub\reglas-outlook-<fecha>.html/.csv`, fuera de git) con las propuestas ordenadas por impacto y los conflictos marcados. `-Aplicar -Ids` las aprueba escribiendo APLICAR por cada lote (`-Mover` opcional). Ninguna regla se crea en Outlook desde el pipeline.
  - Panel: el índice con números.
  - Los nodos HTTP de Outlook van de uno en uno (#916, 429 «MailboxConcurrency»).
  - Despliegue: migración 053 y `scripts\actualizar-00.ps1 -Id mhOutlookCta0001 -SinReiniciar` (n8n recarga solo la versión publicada).
- [#915](https://github.com/CPH4-Laps/Integrator/issues/915) cifrado de aplicación en el acceso remoto del panel para que el relay de Dev Tunnels, que termina el TLS, no lea la clave ni los datos: en remoto `PANEL_TOKEN` se queda solo en la memoria de la pestaña y nunca viaja (una petición remota con `X-Panel-Token` responde 401); navegador (WebCrypto) y servidor (`node:crypto`) derivan de él con HKDF-SHA-256 una clave HMAC-SHA-256 y otra AES-256-GCM (sal e info versionadas `v1`). Cada petición lleva `X-Panel-Ts`, `X-Panel-Nonce` y `X-Panel-Firma` (HMAC de método, ruta con query, hora, nonce y SHA-256 del cuerpo), con ±60 s y nonce de un solo uso; los controles POST van cifrados y toda respuesta autenticada sale cifrada (IV de 96 bits por mensaje, AAD ligada a la petición), también la lista y los archivos de Informes, que se piden por `POST /api/informes/archivo` y se descifran en el navegador (HTML en `/visor-informe.html` con la CSP aislada de los informes; Excel y CSV descargados ya descifrados). Cabecera «Cifrado de extremo a extremo de aplicación: activo» y «Clave incorrecta o sesión caducada» si falla; la CSP del panel solo añade `frame-src 'self'`. En local nada cambia. Protege contra la lectura pasiva del relay, no contra un intermediario activo que cambie el JavaScript (la protección completa es Tailscale, #883): [docs/acceso-remoto.md](docs/acceso-remoto.md#cifrado-de-aplicación-en-remoto-915). `.\scripts\panel.ps1 -RotarClave` genera la clave nueva, la guarda en `.env` y la copia al portapapeles sin mostrarla; conviene rotarla porque hasta ahora viajó en claro hasta el relay. 8 pruebas con vectores sintéticos en cada `docker build` (`panel/test/cifrado.test.ts`) y humo `panel/test/humo-remoto.mjs`. Despliegue: reconstruir solo el panel (`docker compose --profile panel up -d --build --no-deps panel`)
- [#906](https://github.com/CPH4-Laps/Integrator/issues/906) Informes en el acceso remoto del panel, separado de Correos: `PANEL_REMOTO_INFORMES` (`false` por defecto) muestra la pestaña Informes y permite `/api/informes` y `/informes/...` en remoto, sin abrir Correos (`PANEL_REMOTO_CORREOS` sigue aparte y en `false`). En remoto solo se listan y sirven `.html`, `.md`, `.xlsx` y `flashcards-*.csv`; `reglas-remitente-*.csv` y cualquier otro CSV, `filtros-gmail-*.xml` y el resto de extensiones responden 403 (en local no cambia nada). En remoto los archivos viajan cifrados (#915) y `/informes/...` responde 403. Se mantienen solo lectura, path traversal bloqueado y la CSP aislada de los HTML; cada archivo pedido en remoto queda en el log del panel (`evento: informe-remoto`: hora, ruta y resultado, sin contenido). [docs/acceso-remoto.md](docs/acceso-remoto.md) explica la lista y la privacidad del relay de Dev Tunnels. Despliegue: `PANEL_REMOTO_INFORMES=true` en `.env` y reconstruir solo el panel (`docker compose --profile panel up -d --build --no-deps panel`)
- [#902](https://github.com/CPH4-Laps/Integrator/issues/902) carpetas de Outlook intocables (petición del usuario: «no quiero que toques nada de esas carpetas»): en Outlook mailhub solo lee y pone o quita sus categorías 01–10 en la Bandeja de entrada, con tres barreras independientes. Migración 051: el trigger `actions_outlook_lista_blanca` de `mail.actions` deja en `error` sin reintento (`attempts = 99`, «bloqueado: ...») toda acción de una cuenta outlook que no sea `sync_labels`/`create_label`/`patch_label` de la taxonomía o `add_labels` de `mailhub-etiquetas` sobre un correo de la Bandeja de entrada (mover, archivar, borrar, reenviar, responder, borradores, filtros...), también si se vuelve a poner en cola, con la invariante `outlook_acciones_bloqueadas_7d` (FALLO); `mark_read`, solo con el ajuste `outlook_marcar_leido` (desactivado). En el 00 de Outlook, `03` no encola nada y `04 · Lista blanca Graph` va justo antes de cada nodo HTTP: solo GET de lectura, PATCH de `categories`, POST/PATCH de `masterCategories` y, con el ajuste, PATCH `isRead`; `scripts/auditar-graph-outlook.js` (también en `validate-workflows.js`) lista cada URL y método de Graph y prueba 39 peticiones prohibidas. Inventario de solo lectura de las carpetas cada 6 h (`mail.mail_folders`, tramo `Carpetas`), carpeta de cada correo (`mail.emails.folder_id`, `mail.email_folders`); de las demás carpetas no se guarda copia de ningún correo (decisión del usuario del 22-oct, 15:56). Un correo movido no se sigue (404 sin reintento). Los correos con bandera o anclados no reciben ni pierden categorías (`no_etiquetar_marcados`, se releen cada 6 h con `check_marca`); `mail.enqueue_outlook_categories` de 049 deja de encolar y el 00 nuevo usa `mail.outlook_encolar_categorias`. Panel: «Carpetas: solo lectura», ajustes e inventario (en remoto, solo la inicial de cada nombre). Arregla además el histórico de Outlook de la 049, que fallaba en `mail.history_listed` (`invalid regular expression: invalid repetition count(s)`: Postgres no admite `{1,512}`). Despliegue: copia, migración 051, `scripts\actualizar-00.ps1 -Id mhOutlookCta0001 -SinReiniciar` y reconstruir solo el panel
- [#897](https://github.com/CPH4-Laps/Integrator/issues/897) el tramo 16 dejaba ~2 % de lo que miraba (10 correos en 24 h, 3 intentos cada uno) en error por `JSON no valido (length)` con solo 25–134 tokens de salida: no era el tope de respuesta sino la ventana `num_ctx` 4096 llena por la entrada (prompt de sistema y cuerpos con ~490 caracteres de relleno invisible de preencabezado o bloques largos de enlaces, casi un token por carácter), y los reintentos repetían la misma petición. Prompt `int-v4`: lo que ve el modelo va sin enlaces (`[enlace]`; los de grabación y principal siguen saliendo del cuerpo original) ni rellenos invisibles (U+034F, U+3164, NBSP...) y con el cuerpo recortado a 1500, 800 o 400 tokens estimados según el intento (estimación calibrada con los tokens de entrada reales de `int-v3`, solo agregados); `num_predict` 768 → 1024; el error técnico añade los tokens de entrada y el intento, y el resultado guarda el recorte. Migración 050: `mail.interest_version()` = `int-v4` y `mail.claim_interest` devuelve el intento; con la versión nueva, los correos en error de `int-v3` se reencolan solos con el intento a 1 y lo ya clasificado no se repite
- [#904](https://github.com/CPH4-Laps/Integrator/issues/904) `Normalizar` (02 y los tres 00) guarda hasta 200000 caracteres de cuerpo (antes 20000; la columna ya era `text` sin límite). Lo que va a los modelos sigue con su tope (16: 6000 caracteres y el presupuesto de tokens de `int-v4`; 17: 3000; guía: 5000; 12: como mucho 200 trozos por fuente y 500 por ejecución). `scripts\recuperar-cuerpos.ps1 -Id <00 de la cuenta>` recupera de Gmail, dentro de n8n y con la credencial de cada cuenta (`n8n execute` de un workflow de una sola vez, sin reiniciar nada), los correos guardados en el tope antiguo (988: 20000 unidades UTF-16, con emojis `length()` da menos), los convierte con el mismo `Normalizar` del 02 y guarda solo `body_text` si es más largo; borra entonces sus trozos de cuerpo para que 12 los rehaga. Un 404/410 queda `no_encontrado` y el correo local no cambia; los fallos pasajeros se reintentan con espera creciente. Migración 050: `mail.body_recovery`, `mail.body_recovery_mark`, `_claim`, `_finish` y `_resumen` (solo conteos). `scripts\actualizar-00.ps1 -ViaApi` redespliega un 00 con la API pública de n8n, sin reiniciar n8n (necesita una API key de n8n en un archivo fuera del repo)
- [#898](https://github.com/CPH4-Laps/Integrator/issues/898) guía de estudio e informe por temas con temas no técnicos: prompt `est-v4` (conserva lo extraído con `est-v3` y `est-v2`; esquema con `programa_con_titulo`) que cuenta como educativos magia y espiritualidad, psicología, transformación física, becas y estudios con título, prompts y Notion y desarrollo web, con la misma gratuidad estricta (una «beca del 70 %» o un reto gratis que vende sigue siendo «pago», también por la señal de #871), citas literales verificadas y una regla de inyección que ya no confunde «actúa como…» del lector con órdenes a la IA. Prefiltro ampliado `amplio-v1` (`prompts/est-v4/prefiltro-amplio.json`, sin Ollama salvo las semillas en caché): mira una sola vez los descartados «sin señal» con términos ES/EN por tema y similitud con semillas, rescata los que encajan (se extraen antes que el resto) y no reinicia nada de lo ya extraído; `-CalibrarAmplio` cuenta sin cambiar nada (sobre el buzón real rescataría 816 de 7 663 descartados). Taxonomía `tema-asig-v2` con pestañas propias para Magia (definición ampliada), Becas, ayudas y estudios con título (separa «beca real/gratuita», «sin confirmar» y «oferta de pago»), Transformación física, Psicología, Prompts y plantillas de Notion y Desarrollo web (incluido CodePen); la guía muestra las categorías de cada tema y `-MaxTemas` pasa a 18. Sin migración ni despliegue (solo scripts; la cadena de extracción usa su propio worktree)
- [#893](https://github.com/CPH4-Laps/Integrator/issues/893) cuentas Outlook.com y Microsoft 365 en el modelo «todo en uno», conectadas con un comando: `scripts\agregar-cuenta-outlook.ps1 -Credencial '<nombre>' [-Tipo personal|m365] [-WhatIf]` (pide la dirección sin mostrarla; sin `-Tipo`, `personal` solo para dominios de Outlook.com) importa y publica `mhOutlookCta000N` de la plantilla `workflows/00-mailhub-outlook-cuenta.json`, que genera `scripts/generar-workflow-00.js` con la fila Outlook de 01 (trigger de la Bandeja de entrada e imágenes inline por Graph), 02, 08, 03 (en Outlook las reglas no ponen categorías propias), su 04 por Graph y su histórico por Graph (ids de la Bandeja de entrada con `@odata.nextLink` como cursor, nodo Microsoft Outlook raw con adjuntos, `Retry-After`). La taxonomía 01–10 pasa a categorías de Outlook con color preset: `04 · Encolar categorías` (solo su cuenta) crea las que falten y encola por correo un GET de sus categorías y un PATCH que solo añade o quita categorías administradas (`04 · Combinar categorías`), dentro del tope de 3000/24 h de la cuenta. Ninguna cuenta Outlook reenvía (bloqueo en `04 · Construir petición`, además de D35 y la política m365 de 009); nunca borra ni mueve a Elementos eliminados. Migración 049: histórico con ids de Graph y `retry_after_s`, `gmail_managed_labels.outlook_color`, `mail.outlook_categories`, `mail.outlook_category_plan`, `mail.label_plan`, `mail.enqueue_outlook_categories`, `finish_action` con categorías maestras y 404 de Graph (no se reintenta ni gasta topes), y `panel.estado`, `obs.cuentas` y `obs.invariantes` con las cuentas outlook. `scripts\actualizar-00.ps1 -Id mhOutlookCta000N` las redespliega conservando cuenta, tipo, credencial y trigger. Permisos mínimos de Entra sin `Mail.Send` (docs/setup-oauth.md 2.1, 2.2 y 2.4). Despliegue: copia y migración 049; ningún workflow hasta que el usuario ejecute el script con su credencial
- [#889](https://github.com/CPH4-Laps/Integrator/issues/889) Postgres al 100 % de CPU de forma continua: el nodo «04 · Encolar etiquetas» de los tres 00 llamaba cada minuto a `mail.enqueue_gmail_labels`, cada llamada recorría todas las cuentas Gmail (~23 s) y las tres se encadenaban tras su advisory lock; dentro, `mail.gmail_label_plan` evaluaba `mail.taxonomy_labels` unas 3 veces por correo (CTE inlineado). Migración 048 (sin cambios en los workflows): CTE `MATERIALIZED` (plan de las 3 cuentas 18,9 s → 5,9 s, mismas filas), la pasada completa solo se repite si la anterior terminó hace al menos `mail.settings` `gmail_labels_min_interval_s` (45 s; `0` = siempre; fin en `mail.batch_runs` `encolar_etiquetas`), `mail.taxonomy_domain_in` por clave primaria, `mail.sender_rule_label` en plpgsql (14,0 s → 3,2 s en todo el correo, mismo resultado) y el pendiente de 17 de `obs.ia()` y `panel.estado()` contado solo en lo ingerido en 6 h, mismo número (`panel.estado()` 28,6 s → 12,2 s, `obs.cuentas()` 15,1 s → 7,8 s, `obs.ia()` 7,2 s → 3,0 s). El panel guarda `panel.estado()` 60 s en vez de 15 s. Despliegue: copia, migración 048 y reconstruir solo el panel
- [#885](https://github.com/CPH4-Laps/Integrator/issues/885) las copias de más de 2 GiB fallaban al final: `backup.ps1` y `restaurar.ps1` leían el final del volcado con `[Math]::Min(512, Length)`, que en PowerShell 5.1 elige la sobrecarga Int32 (ahora `Min([long]…)`; prueba `tests\qa\probar-copia-mas-de-2gib.ps1`). `backup.ps1` ya no guarda las filas del historial de ejecuciones de n8n (`execution_entity`, `execution_data`, `execution_metadata`, `execution_annotations`, `execution_annotation_tags`: esquema sí, filas no; al restaurar, n8n arranca sin ejecuciones), salvo con `-ConEjecuciones` o si otra tabla con filas apunta a una ejecución, y comprueba los `.dump` con `pg_restore -l` y leyéndolos enteros. La copia diaria pasa a `backups\mailhub-<fecha>-diaria.dump` (2,39 GB → 207 MB) y la copia previa de `restaurar.ps1`, a `.dump`. Sin despliegue: solo scripts (la tarea programada usa los del checkout principal)
- [#871](https://github.com/CPH4-Laps/Integrator/issues/871) los «Sin clasificar» reciben categoría y las promociones disfrazadas de «gratis» dejan de ser cursos o herramientas gratis. Diagnóstico (solo agregados): el 87 % de los «Sin clasificar» eran notas de Apple guardadas por IMAP en Gmail, que ahora van a `10 ARCHIVO Y CONTROL/Referencia futura` sin pasar por la IA; el resto, sobre todo avisos transaccionales de dominios con el resto de su correo ya clasificado. Migración 047: reglas por remitente como datos de la base (`mail.sender_rules`, propuestas desde agregados con al menos 5 correos clasificados y mayoría ≥ 60 %, nunca webmail ni el dominio de la cuenta; `scripts\reglas-remitente.ps1` propone, aplica, lista y exporta fuera de git sin imprimir dominios); señales de promoción disfrazada en `mail.promo_patterns` (descuento porcentual, precio o moneda, cupón, pago o membresía; urgencia solo en Promociones; remitentes promocionales automáticos) que cambian Cursos, Cursos gratis, Webinars y Lectura pendiente por Marketing y promociones, quitan `ia:curso-gratis`/`ia:herramienta-gratis` y pasan a «pago» la guía. Prompts `tax-v2` (17: señales del remitente, lista y categoría de Gmail fuera del correo, ejemplos inventados y citas tolerantes a mayúsculas, tildes y comillas, también del asunto o el remitente; solo repite lo que `tax-v1` dejó sin nada), `int-v3` (16) y `est-v3` (guía, conserva lo extraído con `est-v2`) con «gratuito» definido y la cita de gratuidad comprobada en código. `panel.estado()` y `obs.ia()` cuentan como pendiente de 16 el correo sin ninguna fila. Despliegue: copia, migración 047, `scripts\reglas-remitente.ps1 -RecalcularPromo`, `-Proponer` y `-Aplicar`, `scripts\actualizar-00.ps1 -Id mhGmailCompleto0` y `scripts\guia-estudio.ps1 -SoloGuia`
- [#876](https://github.com/CPH4-Laps/Integrator/issues/876) acceso remoto privado al panel ([docs/acceso-remoto.md](docs/acceso-remoto.md)): `PANEL_ALLOWED_HOSTS` (hosts exactos, sin comodines; `Host`, `X-Forwarded-Host` y `Origin` validados contra la lista) para un Dev Tunnel privado de VS Code o el nombre MagicDNS de Tailscale. En remoto (cabeceras `X-Forwarded-*` o `Host` no loopback), con `PANEL_REMOTO_CORREOS=false` por defecto, Correos e Informes se ocultan y su API responde 403, las direcciones de las cuentas salen enmascaradas, los controles siguen con clave y confirmación y la auditoría los marca como remotos; HSTS si llega por HTTPS. El frontend envía en remoto la cookie del túnel y `X-Tunnel-Skip-AntiPhishing-Page`, no sigue redirecciones y avisa de «sesión del túnel caducada» (la CSP sigue en `'self'`). Estado usable en un móvil de 360 px. Despliegue: reconstruir solo el panel (`docker compose --profile panel up -d --build --no-deps panel`). Tailscale `serve`, `scripts\acceso-remoto.ps1`, `root_url` de Grafana y avisos al móvil quedan documentados como siguiente paso
- [#866](https://github.com/CPH4-Laps/Integrator/issues/866) que no se pierda nada por un fallo transitorio (migración 045, sin cambios en los workflows): el histórico ya no omite ningún id (espera 2, 5, 15 y 60 min y luego 6 h; la cuenta no termina mientras le queden ids; solo pasa a `borrado` el que tras 3 intentos no sale en el barrido completo del buzón) y devuelve a pendiente los `omitido`; reconciliación del correo nuevo cada 6 h con el histórico terminado (`after:` desde la anterior menos 1 día), para lo que el disparador de Gmail se salta si n8n cae a mitad de lote o llegan más de 25 correos entre lecturas; `claim_actions` sigue reintentando `mark_read`, `archive` y `add_labels` de reglas con error transitorio (red, 401/429/5xx, timeouts, credencial) tras el tercer intento (15 min, 60 min y luego 6 h; `forward`, borradores y filtros no se repiten solos); los adjuntos en error transitorio o interno vuelven a `pending` (5 vueltas, `mail.attachment_retries`, desde el lease de 13); `obs.copias` y 8 invariantes nuevos en `sql/invariantes.sql` y `obs.invariantes()`. Copia diaria verificada de la base y de los adjuntos a las 02:30 de Bogotá que conserva las 2 últimas (`scripts\copia-diaria.ps1`, `scripts\programar-copia-diaria.ps1`), `backup.ps1` comprueba el final del volcado y `scripts\restaurar.ps1` restaura de forma guiada solo si se escribe `RESTAURAR`. Despliegue: migraciones 045 y 046 (corrige `copia_ultima_buena_h` sin ninguna copia) y `scripts\programar-copia-diaria.ps1`
- [#860](https://github.com/CPH4-Laps/Integrator/issues/860) guía de estudio e informe por temas por cuenta: `-Cuenta <id>` (uno o varios ids de `mail.accounts`) en `scripts\guia-estudio.ps1` (reserva solo pendientes de esas cuentas, con el mismo bloqueo 787034 que `mail.claim_study`; totales, estados, etiquetas y recursos de la guía filtrados) y en `scripts\informe-temas.ps1` (también la pestaña `Limpieza`); archivos con el id y nunca la dirección (`guia-estudio-c1485-<fecha>.html`, `flashcards-c1485-<fecha>.csv`, `informe-temas-c1485-<fecha>.xlsx`; varias cuentas, `-c9-1485-5634`, con el dedupe de recursos entre cuentas); `-SinGuia` para extraer en lotes pequeños que sueltan el candado de Ollama; el enlace «correo» abre el mensaje en su cuenta de Gmail (`authuser`); el relé de Ollama se reinicia si una petición no responde en el timeout + 30 s (con 16 y 17 mandando lotes de 8, una petición se quedó sin atender 14 min). Sin migración ni despliegue
- [#861](https://github.com/CPH4-Laps/Integrator/issues/861) la hora del último error del histórico salía en UTC dentro del texto («2026-10-22 11:25 The connection…» a las 06:25 de Bogotá): `mail.history_failed` le anteponía `to_char(now())` y la sesión de n8n en Postgres está en UTC. Migración 044: columna `mail.history_import.last_error_at` (`timestamptz`), `mail.history_failed` ya no mete la hora en `last_error` y los textos antiguos pasan su hora (UTC) a la columna; `panel.estado()` devuelve `historico.ultimo_error_en` y quita cualquier hora al principio del texto. El panel formatea todas las fechas en `America/Bogota` sea cual sea la zona del navegador y muestra «último el dd/mm/aaaa, h:mm a. m.»; `sql/conteos-colas.sql`, `sql/diagnostico-historico.sql` y los paneles de Grafana, también en hora de Bogotá. Sin cambios en n8n ni en sus schedules (ya en `America/Bogota`). Despliegue: copia, migración 044 y reconstruir el panel
- [#859](https://github.com/CPH4-Laps/Integrator/issues/859) la plantilla por cuenta Gmail ya no lleva `04 · Encolar etiquetas`: `mail.enqueue_gmail_labels()` recorre todas las cuentas en cada llamada y, con tres cuentas, tres llamadas por minuto de ~20 s se encolaban en el advisory lock 769028 (Postgres al 100 % y `verificar-invariantes.ps1` cortado por tiempo). La encola solo el `00` principal, cada minuto, para todas las cuentas; el generador falla si la plantilla la vuelve a llevar. Despliegue: `scripts\actualizar-00.ps1 -Id mhGmailCuenta002 -SinReiniciar` y `scripts\actualizar-00.ps1 -Id mhGmailCuenta003`
- [#853](https://github.com/CPH4-Laps/Integrator/issues/853) pendientes de la reauditoría de logs: `18 Registro de errores` ya no usa nodos Code (su única ejecución real falló en `Resumir error` con «Task request timed out», sin task runner disponible, y no guardó nada): `Resumir error` es un nodo Set con expresiones protegidas que sigue aunque falle, `Guardar error` guarda un registro mínimo si el resumen no llegó y reintenta 3 veces; migración 043: `mail.log_n8n_error` sanea y recorta cada campo, nunca falla (registro mínimo con `error_type` `resumen_fallido`) y no duplica un id de ejecución (índice único parcial); invariante `registro_errores_fallido_24h` (AVISO, también en `obs.invariantes()`). 16 y 17 guardan `n8n_execution_id` también en las filas `sin_candidato` y `en_curso` (`Reservar candidatos` con `mail.con_ejecucion`). Postgres con `log_line_prefix='%m [%p] %q%u@%d app=%a '`. Las líneas `slot` de Ollama se quedan: Ollama 0.40.3 lanza `llama-server` con `--log-verbosity 4` fijo y el argumento manda sobre `LLAMA_ARG_LOG_VERBOSITY`. Despliegue: migración 043, importar y publicar 18, `scripts\actualizar-00.ps1 -Id mhGmailCompleto0`, `ALTER SYSTEM SET log_line_prefix` y `pg_reload_conf()`
- [#852](https://github.com/CPH4-Laps/Integrator/issues/852) tope de etiquetas de Gmail temporal por cuenta: `mail.gmail_labels_cap_temp` (un ajuste por cuenta, de 0 a 20000, con `hasta` como mucho a 7 días; solo lo escribe el superusuario) y `mail.gmail_labels_daily_cap(cuenta)`, que vuelve sola al global (3000) al caducar. Lo usan `mail.enqueue_gmail_labels`, `panel.estado`, `obs.cuentas`, `obs.invariantes`, `sql/invariantes.sql` y `sql/conteos-colas.sql` (migración 042). Freno de 300, regla del 50 %, D35, modo estricto, M365 y pausa ante 429 sin cambios
- [#843](https://github.com/CPH4-Laps/Integrator/issues/843) observabilidad local como código (perfil `obs`, [docs/observabilidad.md](docs/observabilidad.md)): `loki` (monolítico, filesystem en `loki_data`, 14 días con compactor, sin puertos), `alloy` (logs de Docker solo de los contenedores del proyecto `mailhub`, desde su arranque, a través de `docker-socket-proxy` de solo lectura con una lista cerrada de rutas) y `grafana` (solo en `127.0.0.1:3001`, sin anónimo, registro, telemetría ni llamadas externas; claves como secrets de compose). Alloy redacta antes de enviar a Loki: sin las líneas `STATEMENT/DETAIL/CONTEXT` de Postgres, direcciones → `<email>`, tokens (Bearer, `ya29.`, `refresh_token`, `client_secret`, JWT) → `<token>`/`<redactado>`, cabeceras `Subject:/From:/To:` sin valor y 2 KiB por línea. Paneles «Logs mailhub» y «Salud mailhub» y 8 alertas aprovisionadas (fuga sin redactar > 0, Ollama 500 > 5 en 10 min, errores de n8n > 10 en 1 h, contenedor sin logs, ningún log en 15 min, adjuntos en error, invariantes en FALLO, ejecuciones de n8n con error). Migración 041: rol `mail_grafana` (sin tablas, sesiones de solo lectura) y funciones `obs.*` que solo devuelven números, también `obs.invariantes()`. `scripts\observabilidad.ps1 -Preparar | -Arrancar | -Abrir | -CopiarClave | -Comprobar | -Parar`. Despliegue: migración 041, `-Preparar` y `-Arrancar` (solo los cuatro servicios nuevos, `--no-deps`)
- [#832](https://github.com/CPH4-Laps/Integrator/issues/832) los fallos de ejecución quedan registrados sin datos de los ítems: workflow `18 Registro de errores` (`mhRegistroErr018`, Error Trigger) como `errorWorkflow` de los dos 00, que guarda en `mail.n8n_errors` el id de ejecución, el workflow, el modo, el nodo, el tipo y el mensaje redactado (migración 040, 30 días); n8n con `N8N_LOG_LEVEL=info`, `N8N_LOG_OUTPUT=console` y `N8N_LOG_FORMAT=text`
- [#833](https://github.com/CPH4-Laps/Integrator/issues/833) causa técnica de los errores de Ollama: «Validar» de 16 y 17 guarda en `last_error` el código HTTP, el mensaje de Ollama o de la conexión (sin direcciones, 200 caracteres), el modelo y los ms (los de Ollama o la espera desde el envío del lote), y rellena `duration_ms`; un trigger copia cada paso a `error` de `interest_results`, `taxonomy_results` y `study_extractions` (guía, que ahora manda también el modelo) a `mail.ai_errors` (migración 040, 30 días)
- [#834](https://github.com/CPH4-Laps/Integrator/issues/834) `n8n_execution_id` en `emails`, `actions`, `attachments`, `interest_results`, `taxonomy_results` y `batch_runs` (migración 040): `mail.con_ejecucion(p)` deja `$execution.id` en una variable local a la transacción y un trigger la copia a la fila; lo rellenan 02 (guardar y anunciar partes), 03 (guardar resultado), 16 y 17 (lease y resultado). Despliegue: migración 040 **antes** de importar los workflows
- [#829](https://github.com/CPH4-Laps/Integrator/issues/829) el log de Postgres ya no guarda datos de correo: `log_min_error_statement=panic` (ninguna sentencia, tampoco al fallar), `log_error_verbosity=terse` (sin `DETAIL`, `CONTEXT` ni `HINT`), `log_statement=none`, `log_min_duration_statement=-1`, `log_parameter_max_length=0` y `log_parameter_max_length_on_error=0` en la línea de órdenes de `postgres`; sin las líneas de checkpoints (`log_checkpoints=off`) y con `log_timezone` del stack. El log anterior se purga al recrear el contenedor (`logging_collector` está en `off`: no hay ficheros de log en el volumen)
- [#831](https://github.com/CPH4-Laps/Integrator/issues/831) rotación del log de Docker en todos los servicios con un `x-logging` común (`json-file`, `max-size` 10 MB, `max-file` 3), panel incluido; se aplica al recrear cada contenedor
- [#830](https://github.com/CPH4-Laps/Integrator/issues/830) `02 · Detectar texto oculto` ya no parte un emoji al recortar un fragmento de texto oculto (2000 caracteres) y sanea toda su salida (sustitutos UTF-16 sueltos por U+FFFD, sin `\u0000`) antes de `mail.upsert_email($1::jsonb)`: el jsonb rechazado hacía fallar la ejecución sin guardar el correo (y en el histórico, su lote de 20). El mismo recorte sin partir emojis en el texto de 10 (Tika, calendario, OCR, Tesseract y visión), en el nombre y el cid de las partes inline de Outlook (01) y en el texto del fallo del histórico (00); 16 y 17 sanean todo lo que guardan (citas del modelo y entrada)
- [#825](https://github.com/CPH4-Laps/Integrator/issues/825) `clamav-rest` con 512 MiB en vez de 256 MiB: guarda el archivo entero en memoria y lo copia, y con 256 MiB (unos 210 en reposo) hubo OOM y no le cabía un adjunto de 25 MiB; despliegue recreando solo ese servicio (`docker compose --profile av up -d --no-deps clamav-rest`)
- [#824](https://github.com/CPH4-Laps/Integrator/issues/824) / [#823](https://github.com/CPH4-Laps/Integrator/issues/823) la fase 09 del 00 ya no deja en `error/sin_binario` todos los adjuntos de los lotes de 2 o más: `Preparar lectura` y `Medir` fijan `pairedItem` (en el 00 tienen salida de error y n8n 2.x solo empareja por índice los nodos de una salida); falla cerrado igual que antes (un binario que falta o no cuadra sigue en `error`, nunca `clean`). Migración 039: devuelve a `pending` los adjuntos `error/sin_binario` para que 09 los vuelva a escanear (recalcula el motivo de filtro de las imágenes inline). Despliegue con `scripts\actualizar-00.ps1` y `scripts\migrate.ps1`
- [#822](https://github.com/CPH4-Laps/Integrator/issues/822) suite de invariantes de solo lectura de los asíncronos contra el stack real: `scripts\verificar-invariantes.ps1` (`sql\invariantes.sql` por stdin, sesión y transacción de solo lectura, solo números, `-Json`, salida 0/1/2 por OK/AVISO/FALLO y 3 si no se pudo ejecutar, unos 5 s) con 56 comprobaciones de reservas dobles, leases y reservas caducados, acciones atascadas, D35, M365, tope de etiquetas y freno, antivirus, huérfanos, duplicados, histórico, colas que no bajan entre dos ejecuciones (instantánea en `%TEMP%`) y disparadores de n8n parados; prueba `tests\qa\probar-invariantes.js [--stack]` sin datos fake ([docs/invariantes.md](docs/invariantes.md))
- [#818](https://github.com/CPH4-Laps/Integrator/issues/818) concurrencia y carga de los 00: sección «Concurrencia y carga» del panel (por cuenta y disparador, ejecuciones en curso, por hora, solapes, duración media y p95; consumidores de Ollama, cola, reintentos y errores de IA en 1 h; reservas dobles y semáforo verde/ámbar/rojo con umbrales en [docs/panel.md](docs/panel.md#concurrencia-y-carga-818)) con `panel.concurrencia()` (migración 038, solo agregados); 16 y 17 nunca van a la vez a Ollama (`mail.try_lease_exclusivo`); Ollama sin la caché de prompts en RAM de `llama-server` (`LLAMA_ARG_CACHE_RAM=0`), que llenaba el tope de 6 GiB del contenedor y hacía que el kernel matara el modelo cada ~15 min (22 caídas y 87 HTTP 500 en 6 h); tope de ejecuciones guardadas a 6000 (~1,8 GB con ~300 KB medidos de media por ejecución)
- [#817](https://github.com/CPH4-Laps/Integrator/issues/817) n8n guarda también las ejecuciones correctas (`EXECUTIONS_DATA_SAVE_ON_SUCCESS=all`, `SAVE_ON_ERROR=all`, manuales), 48 h y como mucho 10.000 (`EXECUTIONS_DATA_MAX_AGE=48`, `EXECUTIONS_DATA_PRUNE_MAX_COUNT=10000`, `EXECUTIONS_DATA_HARD_DELETE_BUFFER=1`), ~1,5 GB como máximo con el ritmo medido (~270 ejecuciones/h, ~150 KB cada una); contienen el contenido de los correos procesados, solo en la base local
- [#814](https://github.com/CPH4-Laps/Integrator/issues/814) el recorte del `snippet` (500) y del `body_text` (20000) en `Normalizar` ya no parte un emoji por la mitad: un sustituto UTF-16 suelto hacía fallar `mail.upsert_email($1::jsonb)` («invalid input syntax for type json»), bloqueaba el lote del histórico 15 min por intento y acababa omitiendo los correos sanos del lote; ahora `clip()` sustituye los sustitutos sueltos por U+FFFD, quita `\u0000` y no deja uno a medias al cortar (00, plantilla por cuenta y 02)
- [#811](https://github.com/CPH4-Laps/Integrator/issues/811) panel local en React en `http://127.0.0.1:5680` (servicio `panel`, perfil `panel`): estado por cuenta con direcciones enmascaradas, histórico, etiquetas, tope y freno de 24 h, IA local con tiempo estimado, lote 13, servicios, errores redactados y modo de reglas; conteos por etiqueta 01–10 con los colores de Gmail; pausar/activar reglas, candidato a papelera por cuenta y reintentar el histórico con confirmación y auditoría; informes de `informes-mailhub` (solo lectura) y buscador de correos. Rol `mail_panel` que solo ejecuta las funciones del esquema `panel` (migración 037), clave en la cabecera `X-Panel-Token`, comprobación de `Host` y `Origin`, CSP estricta; `scripts\panel.ps1 -Preparar | -Arrancar | -Abrir | -Parar` ([docs/panel.md](docs/panel.md))
- [#796](https://github.com/CPH4-Laps/Integrator/issues/796) taxonomía 01–10 del usuario en Gmail con colores (10 categorías y 01 ACCIÓN) en lugar de `mailhub/<etiqueta>`: lista de etiquetas administradas (`mail.gmail_managed_labels`), clasificación determinista `det-v1` y tramo 17 de IA local (`prompts/tax-v1`, citas literales) para el contexto y `01 ACCIÓN/Pendiente de respuesta`; un `messages.modify` por correo que pone lo nuevo y quita lo antiguo, y borrado de las `mailhub/*` vacías; nunca 01 Urgente, Hoy ni Esta semana; tope de 3000/24 h para todas las acciones de etiquetas administradas (migración 035, `scripts\actualizar-00.ps1`) Migración 036: el correo ya importado no espera a la IA local para cambiar de etiquetas (solo el de menos de 6 h).
- [#797](https://github.com/CPH4-Laps/Integrator/issues/797) N cuentas Gmail: plantilla por cuenta `workflows/00-mailhub-gmail-cuenta.json` (trigger, 02, 08, 03, 04 de su cuenta e histórico; lo común sigue en el 00), `mail.claim_actions(p_limit, p_account)` y `scripts\agregar-cuenta-gmail.ps1 -Credencial '<nombre>'` (pide la dirección sin mostrarla)
- [#798](https://github.com/CPH4-Laps/Integrator/issues/798) filtros nativos de Gmail con la taxonomía: `scripts\filtros-gmail.ps1 -Cuenta <id>` genera el `mailFilters.xml` (solo aplicar etiqueta) fuera de git, y `-ViaApi` los crea por la API si la credencial tiene el scope `gmail.settings.basic`
- [#795](https://github.com/CPH4-Laps/Integrator/issues/795) análisis local de los correos de un remitente frente a un objetivo: `scripts\analizar-remitente.ps1 -Remitente <dominio o dirección> [-Objetivo ...]` clasifica cada correo con `qwen3.5:4b` (`prompts/rem-v1`: tipo de contenido, porcentaje de contenido frente a venta, conceptos con cita literal, utilidad 0-5 y cómo aplicarlo) y sintetiza sobre el agregado (`prompts/rem-sint-v1`: veredicto por reglas explicado por el modelo y, si el objetivo trata de personajes, ficha de herramientas con perfiles, plantilla y ejercicios, con aviso de que estas tipologías no tienen validación científica); HTML con pestañas y `.xlsx` fuera de git, con un nombre que no identifica al remitente; caché por correo, objetivo, versión y modelo (migración 034, `mail.sender_analyses` y `mail.sender_syntheses`); no toca etiquetas, Gmail ni `mail.actions`
- [#792](https://github.com/CPH4-Laps/Integrator/issues/792) informe de estudio por temas: `scripts\informe-temas.ps1` genera un HTML autocontenido con una pestaña por tema (Magia, Visión por computador, Inteligencia artificial, Redes neuronales y los que salen de los datos), `Resumen`, `Otros` y `Limpieza` (conteos de `candidato-papelera` con algo que conservar), buscador, filtros y orden, y un `.xlsx` con una hoja por tema sin dependencias; reutiliza lo extraído por la guía de estudio y asigna temas por términos y similitud de embeddings (`prompts/tema-asig-v1`), con el modelo local solo para desempatar y todo en caché en `mail.study_topic_cache`
- [#787](https://github.com/CPH4-Laps/Integrator/issues/787) guía de estudio local a partir del correo: `scripts\guia-estudio.ps1` (prefiltro `pre-v1` por etiquetas, términos técnicos y similitud de embeddings; extracción con `qwen3.5:4b` y prompt `est-v1` con citas literales y enlaces elegidos de la lista del propio correo; temas con `qwen3-embedding:0.6b`, dedupe, síntesis y flashcards `est-tema-v1`; plan semanal con ofertas de pago aparte). Guía en Markdown, HTML y CSV de Anki fuera de git; migración 033 (`mail.study_extractions`, `mail.study_topic_cache`); no toca etiquetas, Gmail ni `mail.actions`; `est-v2` tras la primera ronda real (salida más corta: de 22-53 s a 11-15 s por correo, y un reintento con el cuerpo recortado cuando la entrada llena el contexto de 4096 tokens)
- [#784](https://github.com/CPH4-Laps/Integrator/issues/784) todo correo importado acaba con una etiqueta `mailhub/...` en Gmail: `boletines` también por `List-Unsubscribe`/`List-Id` y salida de reserva `sin-clasificar` en 03; `mailhub/sin-clasificar` espera al tramo 16 y se quita sola (solo esa) si luego otra regla o la IA clasifica el correo; reclasificación de lo ya guardado (migración 032, `mail.classify_untagged()`)
- [#774](https://github.com/CPH4-Laps/Integrator/issues/774) correos interesantes con la IA local (Ollama `qwen3.5:4b`, prompt `int-v1`): etiquetas `ia:curso-gratis`, `ia:herramienta-gratis`, `ia:webinar-proximo`, `ia:webinar-grabado` e `ia:webinar-vencido`, reflejadas en Gmail como `mailhub/...`; prefiltro por palabras clave, citas literales verificadas, fecha y enlaces de grabación deterministas; workflow 16 (tramo del 00), migraciones 030 y 031 e informe local `scripts\informe-interesantes.ps1`; `int-v2` (031) con prefiltro más estricto (232 de 887 candidatos en vez de 599), citas de 120 caracteres y `num_predict` 768 tras ver JSON truncados en la primera ronda
- [#773](https://github.com/CPH4-Laps/Integrator/issues/773) las etiquetas `mailhub/...` en Gmail tienen su propio tope (`gmail_labels_daily_cap`, 3000 en 24 h por cuenta) y no cuentan para el freno de 300 en 24 h ni para el ritmo del histórico; pausa de 10 min ante 429/5xx y reencolado de lo que falló por cuota (migración 029, `sql/conteos-colas.sql`)
- [#769](https://github.com/CPH4-Laps/Integrator/issues/769) las etiquetas de las reglas se reflejan en Gmail como `mailhub/<etiqueta>` (solo etiquetas, dentro del tope de 24 h del freno), también para lo ya clasificado y el histórico (migración 028, nodos `04 · Encolar etiquetas` y `04 · HTTP: Gmail (leer)`)
- [#765](https://github.com/CPH4-Laps/Integrator/issues/765) Comprobar cuenta del 00 rechaza tambien las plantillas del 01
- [#766](https://github.com/CPH4-Laps/Integrator/issues/766) `mail.upsert_email` rechaza dominios reservados y plantillas salvo `allow_reserved_accounts` en stacks de prueba (migracion 027)
- [#767](https://github.com/CPH4-Laps/Integrator/issues/767) `diagnostico.ps1`: FALLO si cuenta example/plantilla, AVISO si el mismo `message_id` esta en varias cuentas del proveedor, wrap por ancho de consola
- [#748](https://github.com/CPH4-Laps/Integrator/issues/748) workflows 01g y 04g para probar con una sola cuenta Gmail (PR [#749](https://github.com/CPH4-Laps/Integrator/pull/749)); los sustituye el 00 de #751, que los quita
- [#751](https://github.com/CPH4-Laps/Integrator/issues/751) workflow 00 todo en uno para una sola cuenta Gmail (PR [#752](https://github.com/CPH4-Laps/Integrator/pull/752))
- [#754](https://github.com/CPH4-Laps/Integrator/issues/754) `reglas-modo.ps1 -Informe` falla en PowerShell 5.1: `psql: option requires an argument: F` (PR [#756](https://github.com/CPH4-Laps/Integrator/pull/756))
- [#755](https://github.com/CPH4-Laps/Integrator/issues/755) 00 Mailhub Gmail completo: fallar si `_account` es de ejemplo (`@example.test`) y avisar si `04 · HTTP: Gmail` no tiene credencial; también `Comprobar cuenta` en 01 para sus filas de ejemplo y sección `n8n` en `diagnostico.ps1` (PR [#757](https://github.com/CPH4-Laps/Integrator/pull/757))
- [#759](https://github.com/CPH4-Laps/Integrator/issues/759) 00 Mailhub Gmail completo: importación del histórico por lotes de 20, reanudable, solo con las reglas activas y sin hacer saltar el freno (migración 026, sección `Historico` en `diagnostico.ps1`)
- [#762](https://github.com/CPH4-Laps/Integrator/issues/762) la credencial de Gmail con *Allowed HTTP Request Domains* sin dominios bloquea el histórico y `04 · HTTP: Gmail`: la guía y `setup-oauth.md` dicen qué dominio permitir y cómo reanudar el histórico

### PR sin issue enlazado

- [#741](https://github.com/CPH4-Laps/Integrator/pull/741) test(sql): base-prueba admite plantillaN8n: false para probar-entidades y probar-trozos-003 (#396)

PR de evidencias de QA: [#739](https://github.com/CPH4-Laps/Integrator/pull/739).

## [0.15.0] - 2026-10-13

Embeddings con el workflow 12 (historia #85, migración 014) y búsqueda híbrida RRF (historia #86, migración 020). Reglas de correo de la fase A, solo etiquetar (historia #677), aplicadas en el 03 del usuario con 7 días de simulacro, límite de 50 correos por ejecución y freno (migración 025, parte de #670). En pruebas, el n8n de prueba importa y publica en un solo paso (#556) y probar-migraciones usa el entorno compartido (#541). MENOR porque entran historias. Despliegue en el stack real: 13-oct-2026, 16:52–17:01 (ventana 6), MENOR; commit `b96e57e`. Por decisión del usuario, los PR #492, #565, #578 y #736 se fusionaron sin completar QA; lo pendiente está en cada PR.

### Desplegado

- Migraciones `014-embeddings-pendientes`, `020-busqueda-hibrida` y `025-simulacro-reglas` aplicadas en ese orden a las 16:54 con `migrate.ps1 -NoBackup` (#85, #86, #670); ninguna pendiente (24 aplicadas).
- Workflows 92 (sin publicar, como antes) y 12 Embeddings (nuevo, publicado) importados a las 16:56 con `importar-workflow.ps1 -SinReiniciar`; 13 con la fase 12 importado y publicado a las 16:59, con reinicio de n8n (25 s). El 06 no se reimportó y sigue publicado.
- 03 del usuario con las reglas de la fase A (#677) a las 16:58, sin reimportar el del repo:
  - Se partió de su exportación viva, que era idéntica nodo a nodo a una versión anterior del repo, sin ajustes propios. Se le pusieron los nodos y conexiones de `develop`, con el mismo id, sus ajustes y su credencial. Se importó y publicó.
  - Solo etiquetan e ignoran los destacados o con bandera. `banco` solo etiqueta, con los 10 dominios confirmados. Los `probable` quedan sin efecto.
  - `forward` solo con `forwards_enabled`.
- Simulacro de las reglas hasta el 2026-10-20 23:59 (UTC-5), con `reglas-modo.ps1 -Simulacro` (#670, PR #736):
  - Hasta entonces, 03 solo anota en `mail.rule_log`.
  - Después aplica las reglas, con como mucho 50 correos con acciones por ejecución, y el freno de 300 acciones en 24 h o el 50 % de un lote.
- Publicados al terminar: 02, 03, 05, 06, 08, 09, 10, 12, 13 y 14. No se reimportaron 01, 03 ni 04 desde el repo, ni el 11 (`workflows/pendientes/`).
- Comprobaciones:
  - Reenvíos automáticos desactivados (D35).
  - `diagnostico.ps1` sin fallos (un aviso: sin cuentas); lote del 13 tras el reinicio sin error, con la fase 12 `sin_trabajo`.
  - En n8n solo cambia `updatedAt` de 03, 12 (nuevo), 13 y 92; credenciales iguales.
  - Logs sin errores; `healthz` 200.
- Copia previa: `backups\mailhub-20261013-1653-antes-ventana6.sql` (2 958 702 bytes, sha256 `3e363df5e0567764c204b1dc3e28a2bcdf3875c097e93fbb562d79dad026e153`); copia final `backups\mailhub-20261013-1701-despues-ventana6.sql` (3 655 817 bytes, sha256 `10b1cb55d25b1fa31660b90a745eb4219541da1018e8d81b7e34c6a99a13fff1`). Copias en claro en `backups\` (ignorado por git); el usuario decidió no cifrarlas (#253, cerrada 13-oct).

### Issues resueltos

- [#85](https://github.com/CPH4-Laps/Integrator/issues/85) Workflow 12 de embeddings con qwen3-embedding:0.6b (PR [#492](https://github.com/CPH4-Laps/Integrator/pull/492))
- [#86](https://github.com/CPH4-Laps/Integrator/issues/86) Búsqueda híbrida RRF (semántica + texto completo) con filtros (PR [#565](https://github.com/CPH4-Laps/Integrator/pull/565))
- [#677](https://github.com/CPH4-Laps/Integrator/issues/677) reglas de correo fase A: solo etiquetar (destacados intocables, bancos protegidos, promociones, redes y apps) (PR [#683](https://github.com/CPH4-Laps/Integrator/pull/683))
- [#556](https://github.com/CPH4-Laps/Integrator/issues/556) el n8n de prueba importa y publica credenciales y workflows en un solo paso (PR [#578](https://github.com/CPH4-Laps/Integrator/pull/578))
- [#718](https://github.com/CPH4-Laps/Integrator/issues/718) con la importación en bloque de #578, arrancarN8n devuelve antes de que n8n registre lo publicado y probar-02-texto-oculto falla de forma intermitente (PR [#578](https://github.com/CPH4-Laps/Integrator/pull/578))
- [#541](https://github.com/CPH4-Laps/Integrator/issues/541) Fase B (3): probar-migraciones en el entorno compartido (PR [#553](https://github.com/CPH4-Laps/Integrator/pull/553))
- [#656](https://github.com/CPH4-Laps/Integrator/issues/656) probar-aviso-retenidos falla a veces en '90 sin errores' (03 no activo tras import + publish por CLI) (PR [#703](https://github.com/CPH4-Laps/Integrator/pull/703))
- [#720](https://github.com/CPH4-Laps/Integrator/issues/720) Registrar v0.14.0 (ventana 4) en CHANGELOG y VERSION (PR [#722](https://github.com/CPH4-Laps/Integrator/pull/722))
- [#726](https://github.com/CPH4-Laps/Integrator/issues/726) CHANGELOG del PR #722: [Sin publicar] no recoge #677 (PR #683) ni las evidencias fusionadas tras v0.14.1 (PR [#722](https://github.com/CPH4-Laps/Integrator/pull/722))
- [#737](https://github.com/CPH4-Laps/Integrator/issues/737) Registrar v0.15.0 (ventana 6) en CHANGELOG y VERSION (PR [#738](https://github.com/CPH4-Laps/Integrator/pull/738))

### PR sin issue enlazado

- [#736](https://github.com/CPH4-Laps/Integrator/pull/736) feat(reglas): simulacro, límite y freno de las reglas de 03 (migración 025). Parte de [#670](https://github.com/CPH4-Laps/Integrator/issues/670), que sigue abierta (papelera)

PR de evidencias de QA: [#723](https://github.com/CPH4-Laps/Integrator/pull/723), [#725](https://github.com/CPH4-Laps/Integrator/pull/725), [#727](https://github.com/CPH4-Laps/Integrator/pull/727), [#730](https://github.com/CPH4-Laps/Integrator/pull/730), [#733](https://github.com/CPH4-Laps/Integrator/pull/733), [#734](https://github.com/CPH4-Laps/Integrator/pull/734), [#735](https://github.com/CPH4-Laps/Integrator/pull/735).

## [0.14.1] - 2026-10-13

La herramienta `buscar_correos` del 06 devuelve como mucho 25 correos y recorta el texto a 120 caracteres para que la lista quepa en el contexto de 8192 (#282). Solo correcciones. Despliegue en el stack real: 13-oct-2026, 14:59–15:00 (ventana 5), PARCHE; commit `6c3464d`.

### Desplegado

- Sin migraciones.
- Workflow 06 reimportado con `importar-workflow.ps1 -SinReiniciar` (#282, PR #292). Quedó sin publicar por diseño (#721); se publicó con `n8n publish:workflow --id=mhResumenOllama6` y `docker compose restart n8n` (`healthz` 200 a las 15:00:22).
- Comprobaciones: `diagnostico.ps1` sin fallos (un aviso: sin cuentas); en n8n solo cambia `updatedAt` del 06, publicado con la versión al día; credenciales iguales y logs sin errores.
- Copia previa: `backups\mailhub-20261013-1459-antes-ventana5.sql` (3 353 466 bytes, sha256 `bbaa7dc8c3655ed1656f1ee13fe9f7035ebe95035b49c89799887d09438e5e66`); copia final `backups\mailhub-20261013-1500-despues-ventana5.sql` (3 421 541 bytes, sha256 `656d8a7878410740418631194544b3a3ba834ad12b9ee66152f31abd36453cae`). Copias en claro en `backups\` (ignorado por git); el usuario decidió no cifrarlas (#253, cerrada 13-oct).

### Issues resueltos

- [#282](https://github.com/CPH4-Laps/Integrator/issues/282) con num_ctx 8192 el chat del 06 corta la respuesta al listar 50 correos (PR [#292](https://github.com/CPH4-Laps/Integrator/pull/292))

## [0.14.0] - 2026-10-13

Resumen diario del 06 con un resumen por cuenta (historia #222), texto oculto del cuerpo detectado en el 02 sin coste cuadrático y con topes (#156, #676) y BigTIFF bloqueado en el 10 (#687). MENOR porque entra una historia. Despliegue en el stack real: 13-oct-2026, 14:51–14:54 (ventana 4), MENOR; commit `b5515a0`.

### Desplegado

- Sin migraciones: las 21 están aplicadas (la última, 023) y ninguna pendiente.
- Workflow 02 reimportado y publicado a las 14:52 con `importar-workflow.ps1 -SinReiniciar`: texto oculto en `raw.texto_oculto` (#156, PR #521) y detección lineal con topes `html_demasiado_grande` y `html_anidado` (#676, PR #699).
- Workflow 06 reimportado a las 14:52 con `importar-workflow.ps1 -SinReiniciar`: resumen por cuenta, tope `num_predict` y defensas ante inyección (#222 y #649, PR #252). El script lo dejó sin publicar; como antes estaba publicado, se publicó con `n8n publish:workflow --id=mhResumenOllama6` y `docker compose restart n8n` a las 14:53.
- Workflow 10 reimportado y publicado a las 14:52 (reinició n8n): BigTIFF hasta `formato_bloqueado` (#687, PR #702). n8n sin servicio unos 25 s y 20 s en los dos reinicios.
- No se reimportaron 01, 03 y 04 (del usuario) ni el 11 (`workflows/pendientes/`). #292 (tope de 25 en `buscar_correos`) no entra: sigue abierto.
- Comprobaciones: `diagnostico.ps1` sin fallos (un aviso: sin cuentas); en n8n solo cambia `updatedAt` de 02, 06 y 10, los tres publicados con la versión al día; credenciales iguales y logs sin errores.
- Copia previa: `backups\mailhub-20261013-1451-antes-ventana4.sql` (3 142 093 bytes, sha256 `d5b6c748a65a9c5b8b42372e466ac3c096c4213575bb1c495d90d5740eea8244`); copia final `backups\mailhub-20261013-1454-despues-ventana4.sql` (3 353 466 bytes, sha256 `cb787adee13d5c9c21af214458c8ace7aa1c8deda9c668221e9eb59b3530a8c5`). Copias en claro en `backups\` (ignorado por git); el usuario decidió no cifrarlas (#253, cerrada 13-oct).

### Issues resueltos

- [#222](https://github.com/CPH4-Laps/Integrator/issues/222) resumen diario del 06 con un resumen por cuenta (PR [#252](https://github.com/CPH4-Laps/Integrator/pull/252))
- [#676](https://github.com/CPH4-Laps/Integrator/issues/676) Detectar texto oculto (02) tarda un tiempo cuadratico con HTML muy anidado y puede tumbar un lote de ingesta (PR [#699](https://github.com/CPH4-Laps/Integrator/pull/699))
- [#687](https://github.com/CPH4-Laps/Integrator/issues/687) 10: un BigTIFF queda skipped/unsupported sin alerta en vez de formato_bloqueado (#661) (PR [#702](https://github.com/CPH4-Laps/Integrator/pull/702))
- [#700](https://github.com/CPH4-Laps/Integrator/issues/700) CHANGELOG sin los PR sin issue de las releases y rol de agente en flujo-de-ramas (QA de #695) (PR [#707](https://github.com/CPH4-Laps/Integrator/pull/707))
- [#668](https://github.com/CPH4-Laps/Integrator/issues/668) SAST local con Semgrep, sin enviar nada fuera del equipo (PR [#696](https://github.com/CPH4-Laps/Integrator/pull/696))
- [#706](https://github.com/CPH4-Laps/Integrator/issues/706) Registrar v0.13.0 (ventana 3) en CHANGELOG y VERSION (PR [#707](https://github.com/CPH4-Laps/Integrator/pull/707))

PR de evidencias de QA: [#708](https://github.com/CPH4-Laps/Integrator/pull/708), [#710](https://github.com/CPH4-Laps/Integrator/pull/710), [#711](https://github.com/CPH4-Laps/Integrator/pull/711), [#713](https://github.com/CPH4-Laps/Integrator/pull/713), [#716](https://github.com/CPH4-Laps/Integrator/pull/716), [#717](https://github.com/CPH4-Laps/Integrator/pull/717), [#719](https://github.com/CPH4-Laps/Integrator/pull/719).

## [0.13.0] - 2026-10-13

Reenvíos automáticos desactivados por defecto en la base (D35, historia #659, migración 023) y workflow 10 sin GraphicsMagick para los TIFF (#661). MENOR porque entra una historia. Despliegue en el stack real: 13-oct-2026, 13:59–14:01 (ventana 3), MENOR; commit `9ac7d08`.

### Desplegado

- Migración `023-reenvios-desactivados` aplicada hacia las 14:00 (#659, PR #688, merge `3c41802`); `scripts\reenvios.ps1` informa reenvíos desactivados (D35).
- Workflow 10 reimportado y publicado hacia las 14:00 con `importar-workflow.ps1`: los TIFF ya no pasan por GraphicsMagick de la imagen de n8n (#661, PR #678). n8n reiniciado (25 s).
- Publicados al terminar: 02, 03, 05, 06, 08, 09, 10, 13 y 14 (sin cambios salvo el 10).
- No se reimportaron el 02 (texto oculto de #156, PR #521) ni el 03 (la defensa de #659 ya está en la base; el cambio del 03 lo aplica el usuario a mano cuando quiera): están en el código sin aplicar. El workflow 11 sigue en `workflows/pendientes/` (#77, #78 y #682, PR #693), sin desplegar.
- Copia previa: `backups\mailhub-20261013-1359-antes-ventana3.sql` (3 031 521 bytes, sha256 `8988282787614b4aa087eabcf13330c48cc2f1fa7630faa04e268361108cda54`); copia final `backups\mailhub-20261013-1401-despues-ventana3.sql` (3 160 872 bytes, sha256 `3e57f9fc5aed07f3aee68541da177da622718179e3d5447b8213bccbe1fd1216`). Copias en claro en `backups\` (ignorado por git); el usuario decidió no cifrarlas (#253, cerrada 13-oct).

### Issues resueltos

- [#77](https://github.com/CPH4-Laps/Integrator/issues/77) Workflow 11 de extracción estructurada con JSON Schema (IA local) (PR [#393](https://github.com/CPH4-Laps/Integrator/pull/393))
- [#78](https://github.com/CPH4-Laps/Integrator/issues/78) Validación determinista de la extracción (evidencia, montos, fechas) (PR [#434](https://github.com/CPH4-Laps/Integrator/pull/434))
- [#659](https://github.com/CPH4-Laps/Integrator/issues/659) mailhub nunca reenvía por sí solo: reenvíos desactivados por defecto y solo el usuario los activa (PR [#688](https://github.com/CPH4-Laps/Integrator/pull/688))
- [#588](https://github.com/CPH4-Laps/Integrator/issues/588) turnos.js reclama a los 45 min el turno de una prueba larga cuyo proceso sigue vivo (mas n8n que turnos) (PR [#640](https://github.com/CPH4-Laps/Integrator/pull/640))
- [#661](https://github.com/CPH4-Laps/Integrator/issues/661) imagen de n8n 2.42.6 con libtiff vulnerable alcanzable por adjuntos (workflow 10, GraphicsMagick) (PR [#678](https://github.com/CPH4-Laps/Integrator/pull/678))
- [#682](https://github.com/CPH4-Laps/Integrator/issues/682) La validacion de ext-v2 acepta 98.45 para la cita $ 98.450 (monto 1000 veces menor) (PR [#693](https://github.com/CPH4-Laps/Integrator/pull/693))
- [#156](https://github.com/CPH4-Laps/Integrator/issues/156) texto oculto (display:none) llega a body_text: tratarlo como no confiable en la extracción (PR [#521](https://github.com/CPH4-Laps/Integrator/pull/521))
- [#555](https://github.com/CPH4-Laps/Integrator/issues/555) evaluación del OCR y la visión con escaneos y fotos fake degradados (10b/10c) (PR [#607](https://github.com/CPH4-Laps/Integrator/pull/607))
- [#587](https://github.com/CPH4-Laps/Integrator/issues/587) chore(pruebas): cuarto turno de pruebas solo con memoria libre, y medicion de capacidad (PR [#597](https://github.com/CPH4-Laps/Integrator/pull/597))
- [#610](https://github.com/CPH4-Laps/Integrator/issues/610) probar-10c-vision en el entorno de pruebas compartido (PR [#618](https://github.com/CPH4-Laps/Integrator/pull/618))
- [#665](https://github.com/CPH4-Laps/Integrator/issues/665) versionado SemVer con etiquetas, releases, CHANGELOG y VERSION (PR [#667](https://github.com/CPH4-Laps/Integrator/pull/667))
- [#694](https://github.com/CPH4-Laps/Integrator/issues/694) Versionado por despliegue en el stack real: CHANGELOG, VERSION y flujo de ramas (PR [#695](https://github.com/CPH4-Laps/Integrator/pull/695))

### PR sin issue enlazado

- [#495](https://github.com/CPH4-Laps/Integrator/pull/495) test: Fase B del entorno de pruebas compartido (sql, n8n, fixtures) (#396)

PR de evidencias de QA: [#671](https://github.com/CPH4-Laps/Integrator/pull/671), [#681](https://github.com/CPH4-Laps/Integrator/pull/681), [#689](https://github.com/CPH4-Laps/Integrator/pull/689), [#690](https://github.com/CPH4-Laps/Integrator/pull/690), [#692](https://github.com/CPH4-Laps/Integrator/pull/692), [#698](https://github.com/CPH4-Laps/Integrator/pull/698), [#701](https://github.com/CPH4-Laps/Integrator/pull/701).

## [0.12.0] - 2026-10-13

Corrección del OCR en bucle de glm-ocr (#602), diagnóstico de solo lectura (#626), veredicto del antivirus protegido (migración 019) y workflow 06 publicado con el resumen diario. Despliegue en el stack real: 13-oct-2026, 10:59–11:06 (ventana 2), MENOR; commit `c95803f`.

### Desplegado

- Migración `019-veredicto-antivirus-protegido` aplicada a las 11:03:29.
- Workflow 06 reimportado y publicado (resumen diario a las 07:00 con `qwen3.5:4b`) y workflow 10 reimportado y publicado con la corrección del OCR, a las 11:04, con `importar-workflow.ps1`.
- Publicados al terminar: 02, 03, 05, 06, 08, 09, 10, 13 y 14.
- Copia previa: `backups\mailhub-20261013-1102-antes-ventana2.sql` (documentada con 2 932 284 bytes y sha256 `849d689f…`); copia final `mailhub-20261013-1106-despues-ventana2.sql` (3 211 728 bytes, sha256 `7562439b…`). Copias en claro en `backups\` (ignorado por git); el usuario decidió no cifrarlas (#253, cerrada 13-oct).

### Issues resueltos

- [#626](https://github.com/CPH4-Laps/Integrator/issues/626) diagnóstico de solo lectura del estado de mailhub tras conectar una cuenta (ingesta, reglas, retenidos y alertas) (PR [#647](https://github.com/CPH4-Laps/Integrator/pull/647))
- [#602](https://github.com/CPH4-Laps/Integrator/issues/602) 10b: glm-ocr repite el texto hasta num_predict en la mitad de las páginas e impide que las imágenes con texto corto lleguen a visión (PR [#654](https://github.com/CPH4-Laps/Integrator/pull/654))
- [#367](https://github.com/CPH4-Laps/Integrator/issues/367) importar un workflow y volver a publicarlo con las reglas del bootstrap (n8n import:workflow despublica) (PR [#451](https://github.com/CPH4-Laps/Integrator/pull/451))
- [#510](https://github.com/CPH4-Laps/Integrator/issues/510) Fase B (2): probar-08, probar-13, probar-estricto y probar-borrador-m365-05 en el entorno compartido (PR [#527](https://github.com/CPH4-Laps/Integrator/pull/527))
- [#563](https://github.com/CPH4-Laps/Integrator/issues/563) probar-10b-ocr (y probar-10c-vision) en el entorno de pruebas compartido (PR [#567](https://github.com/CPH4-Laps/Integrator/pull/567))
- [#611](https://github.com/CPH4-Laps/Integrator/issues/611) Fase B (3): probar-politica-m365, probar-retencion-adjuntos y las pruebas de servicio de Tika y Ollama sin servicios propios (PR [#622](https://github.com/CPH4-Laps/Integrator/pull/622))

### PR sin issue enlazado

- [#531](https://github.com/CPH4-Laps/Integrator/pull/531) fix(sql): veredicto del antivirus solo por sus funciones (#337, hallazgo 3)

## [0.11.0] - 2026-10-13

MVP: OCR local con glm-ocr, visión con qwen3.5:4b, trozos con halfvec, grafo de entidades con la herramienta MCP `entidad`, política M365 en la base y retención de adjuntos. Despliegue en el stack real: 13-oct-2026, 07:14–07:21, MENOR; commit `8674ed3`.

### Desplegado

- Migraciones 003, 009, 011, 013, 015, 016, 017, 018, 021 y 022 aplicadas a las 07:17:27–07:17:33.
- Workflows importados y publicados: 02, 03, 05, 10 (`publicar-extraccion.ps1`), 13 (`publicar-orquestador.ps1`) y 14; importados sin publicar: 04 y 90. 01 no se tocó. n8n reiniciado a las 07:19.
- Publicados al terminar: 02, 03, 05, 08, 09, 10, 13 y 14.
- Copia previa: `backups\mailhub-20261013-0716-antes-despliegue-mvp.sql` (2 610 969 bytes, sha256 `97369ba7…`); copia final `mailhub-20261013-0721-despues-despliegue-mvp.sql` (sha256 `a5ad5a27…`). Ya no están en `backups\`.

### Issues resueltos

- [#68](https://github.com/CPH4-Laps/Integrator/issues/68) Retención de adjuntos 14: neutralizar binarios vencidos (PR [#376](https://github.com/CPH4-Laps/Integrator/pull/376))
- [#75](https://github.com/CPH4-Laps/Integrator/issues/75) OCR local con glm-ocr para escaneos y fotos de documentos (10b) (PR [#502](https://github.com/CPH4-Laps/Integrator/pull/502))
- [#76](https://github.com/CPH4-Laps/Integrator/issues/76) Visión con qwen3.5:4b para imágenes sin texto (10c) (PR [#511](https://github.com/CPH4-Laps/Integrator/pull/511))
- [#84](https://github.com/CPH4-Laps/Integrator/issues/84) Migración 003 de trozos con halfvec y texto completo en español (PR [#406](https://github.com/CPH4-Laps/Integrator/pull/406))
- [#91](https://github.com/CPH4-Laps/Integrator/issues/91) Tablas de entidades y menciones derivadas de las extracciones (PR [#437](https://github.com/CPH4-Laps/Integrator/pull/437))
- [#92](https://github.com/CPH4-Laps/Integrator/issues/92) Consultas por entidad y herramienta MCP de grafo (PR [#452](https://github.com/CPH4-Laps/Integrator/pull/452))
- [#333](https://github.com/CPH4-Laps/Integrator/issues/333) la política de que M365 no reenvía depende solo de 03 (sin barrera en la base ni en 04) (PR [#363](https://github.com/CPH4-Laps/Integrator/pull/363))
- [#368](https://github.com/CPH4-Laps/Integrator/issues/368) un reenvío retenido por imágenes inline sin obtener se queda pendiente para siempre (PR [#586](https://github.com/CPH4-Laps/Integrator/pull/586))
- [#390](https://github.com/CPH4-Laps/Integrator/issues/390) bootstrap.ps1 aborta con la salida redirigida cuando docker escribe en stderr (PR [#528](https://github.com/CPH4-Laps/Integrator/pull/528))
- [#475](https://github.com/CPH4-Laps/Integrator/issues/475) probar-borrador-m365-05.js falla con la migración 003: fija postgres:17-alpine y aplica todas las migraciones (PR [#406](https://github.com/CPH4-Laps/Integrator/pull/406))
- [#497](https://github.com/CPH4-Laps/Integrator/issues/497) guardia-evidencias: falso positivo con tres letras acentuadas seguidas y sus propios mensajes no se pueden guardar como evidencia (PR [#509](https://github.com/CPH4-Laps/Integrator/pull/509))
- [#500](https://github.com/CPH4-Laps/Integrator/issues/500) El entorno de pruebas compartido rechaza adjuntos de 25 MiB exactos (APP_MAX_FILE_SIZE 26214400) (PR [#516](https://github.com/CPH4-Laps/Integrator/pull/516))
- [#512](https://github.com/CPH4-Laps/Integrator/issues/512) un cid: con %40 en el HTML no empareja con el contentId de Graph y retiene el reenvío (fail-closed) (PR [#529](https://github.com/CPH4-Laps/Integrator/pull/529))
- [#530](https://github.com/CPH4-Laps/Integrator/issues/530) probar-verificar falla tras #310: verificar.js no espera la notificación inline_sin_obtener de ADJ-OUTLOOK-INLINE-01 y saca el asunto en la salida (PR [#564](https://github.com/CPH4-Laps/Integrator/pull/564))
- [#561](https://github.com/CPH4-Laps/Integrator/issues/561) El workflow 90 usa news.example en vez de example.test y ninguna guardia lo detecta (PR [#576](https://github.com/CPH4-Laps/Integrator/pull/576))
- [#575](https://github.com/CPH4-Laps/Integrator/issues/575) probar-borrador-m365-05.js: el assert que reproduce el hallazgo de #337 quedó obsoleto con la migración 018 (PR [#606](https://github.com/CPH4-Laps/Integrator/pull/606))
- [#579](https://github.com/CPH4-Laps/Integrator/issues/579) 14 vacía el binario de adjuntos aún en cola de OCR o de Tika (clean/pending_ocr) con más de 30 días (PR [#621](https://github.com/CPH4-Laps/Integrator/pull/621))
- [#596](https://github.com/CPH4-Laps/Integrator/issues/596) probar-entidad-mcp.js: los datos fake insertan mail.accounts sin kind y fallan desde la migracion 009 (PR [#625](https://github.com/CPH4-Laps/Integrator/pull/625))
- [#599](https://github.com/CPH4-Laps/Integrator/issues/599) La retención (011) vacía los binarios de imágenes aún en cola de OCR o visión (clean/pending_ocr, pending_vision) a los 30 días (PR [#621](https://github.com/CPH4-Laps/Integrator/pull/621))
- [#69](https://github.com/CPH4-Laps/Integrator/issues/69) workflow 14 – neutralización de binarios vencidos (PR [#376](https://github.com/CPH4-Laps/Integrator/pull/376))
- [#369](https://github.com/CPH4-Laps/Integrator/issues/369) documentar que cualquier cid: del HTML retiene el reenvío hasta escanear la imagen, aunque sea un logo (PR [#586](https://github.com/CPH4-Laps/Integrator/pull/586))
- [#464](https://github.com/CPH4-Laps/Integrator/issues/464) chore(pruebas): Fase B, suites de tests/av y tests/tika en el entorno de pruebas compartido (#396) (PR [#474](https://github.com/CPH4-Laps/Integrator/pull/474))
- [#465](https://github.com/CPH4-Laps/Integrator/issues/465) chore(pruebas): base plantilla con las migraciones de n8n aplicadas para arrancar el n8n de prueba en segundos (PR [#543](https://github.com/CPH4-Laps/Integrator/pull/543))
- [#554](https://github.com/CPH4-Laps/Integrator/issues/554) el orquestador 13 encadena OCR (10b) y visión (10c) y no cuenta sus colas como trabajo de Tika (PR [#566](https://github.com/CPH4-Laps/Integrator/pull/566))

### PR sin issue enlazado

- [#332](https://github.com/CPH4-Laps/Integrator/pull/332) docs: guía de la prueba final con cuentas reales (#21)
- [#517](https://github.com/CPH4-Laps/Integrator/pull/517) fix(sql): migración 018 con rol mail_ai y regla m365 en request_draft (#337)

PR de evidencias de QA: [#513](https://github.com/CPH4-Laps/Integrator/pull/513), [#525](https://github.com/CPH4-Laps/Integrator/pull/525), [#526](https://github.com/CPH4-Laps/Integrator/pull/526), [#532](https://github.com/CPH4-Laps/Integrator/pull/532), [#557](https://github.com/CPH4-Laps/Integrator/pull/557), [#558](https://github.com/CPH4-Laps/Integrator/pull/558), [#552](https://github.com/CPH4-Laps/Integrator/pull/552), [#560](https://github.com/CPH4-Laps/Integrator/pull/560), [#562](https://github.com/CPH4-Laps/Integrator/pull/562), [#568](https://github.com/CPH4-Laps/Integrator/pull/568), [#577](https://github.com/CPH4-Laps/Integrator/pull/577), [#589](https://github.com/CPH4-Laps/Integrator/pull/589), [#595](https://github.com/CPH4-Laps/Integrator/pull/595), [#598](https://github.com/CPH4-Laps/Integrator/pull/598), [#619](https://github.com/CPH4-Laps/Integrator/pull/619), [#624](https://github.com/CPH4-Laps/Integrator/pull/624), [#633](https://github.com/CPH4-Laps/Integrator/pull/633), [#639](https://github.com/CPH4-Laps/Integrator/pull/639), [#645](https://github.com/CPH4-Laps/Integrator/pull/645), [#648](https://github.com/CPH4-Laps/Integrator/pull/648).

## [0.10.0] - 2026-10-12

Postgres con pgvector, escaneo de imágenes inline filtradas (007), inline de Outlook sin obtener (008), lector de lotes (012) y todos los workflows reimportados. Último despliegue antes del MVP. Despliegue en el stack real: 12-oct-2026, 22:55–23:05, MENOR; commit `54d01fd`.

### Desplegado

- Postgres recreado con la imagen `mailhub-postgres:17-pgvector0.8.7` sobre el mismo volumen (`pasar-a-pgvector.ps1`) a las 22:55; n8n recreado.
- Migraciones `007-escanear-inline-filtradas` (22:57:03), `012-lector-batch-runs` (22:57:04) y `008-inline-outlook-sin-obtener` (23:04:57).
- Workflows 01, 02, 03, 05, 08, 09, 10, 13 y 14 importados a las 22:58, con 09 y 91 por primera vez, y todos (01 a 10, 13, 14, 90, 91 y 92) reimportados a las 23:05 con el código de este commit. Publicados al terminar: 02, 03, 05, 08, 09, 10, 13 y 14.
- Copia previa: La de `pasar-a-pgvector.ps1` (`pg_dumpall` del cluster y copia de `backup.ps1` en `backups\`) y las automáticas de `migrate.ps1`. Ya no están en el equipo.

### Issues resueltos

- [#291](https://github.com/CPH4-Laps/Integrator/issues/291) Escanear con el antivirus las imágenes inline filtradas antes de reenviar (PR [#306](https://github.com/CPH4-Laps/Integrator/pull/306))
- [#127](https://github.com/CPH4-Laps/Integrator/issues/127) imagenes solo inline de Outlook no se descargan (hasAttachments=false) (PR [#310](https://github.com/CPH4-Laps/Integrator/pull/310))
- [#396](https://github.com/CPH4-Laps/Integrator/issues/396) chore(pruebas): entorno de pruebas compartido y turnos de n8n (PR [#433](https://github.com/CPH4-Laps/Integrator/pull/433))

PR de evidencias de QA: [#499](https://github.com/CPH4-Laps/Integrator/pull/499), [#501](https://github.com/CPH4-Laps/Integrator/pull/501).

## [0.9.1] - 2026-10-12

Ollama con imagen fijada, sin root, de solo lectura y en red interna (#334). Solo correcciones. Despliegue en el stack real: 12-oct-2026, 21:48, PARCHE; commit `5cadf4e`.

### Desplegado

- Recreados con `--no-deps` `ollama-permisos`, `ollama` (0.40.3 fijada por digest, UID 1000, `read_only`) y `n8n` a las 21:48, desde la rama del PR #405, que se fusionó a las 21:59 (este commit). Postgres y Tika no se tocaron.
- Ninguna migración ni workflow. Lo que ya estaba fusionado de #83 (pgvector) y #366 (migración 012) se aplicó en v0.10.0.
- Copia previa: Copia con `backup.ps1 -Container mailhub-postgres-1` y `docker inspect` de n8n y ollama; el nombre del archivo no quedó registrado.

### Issues resueltos

- [#83](https://github.com/CPH4-Laps/Integrator/issues/83) Postgres con pgvector reutilizando el mismo volumen (C8, D10) (PR [#381](https://github.com/CPH4-Laps/Integrator/pull/381))
- [#339](https://github.com/CPH4-Laps/Integrator/issues/339) Un adjunto de 25 MiB exactos se escanea (tope coherente entre 08 y el antivirus) (PR [#395](https://github.com/CPH4-Laps/Integrator/pull/395))
- [#334](https://github.com/CPH4-Laps/Integrator/issues/334) Ollama usa la imagen latest y corre sin endurecer, como root y en la red default (PR [#405](https://github.com/CPH4-Laps/Integrator/pull/405))
- [#366](https://github.com/CPH4-Laps/Integrator/issues/366) mail_reader no puede leer mail.batch_runs y el README no dice con qué rol consultar last_stats (PR [#409](https://github.com/CPH4-Laps/Integrator/pull/409))
- [#81](https://github.com/CPH4-Laps/Integrator/issues/81) Ollama en red interna tras fijar los modelos (D14) (PR [#405](https://github.com/CPH4-Laps/Integrator/pull/405))
- [#435](https://github.com/CPH4-Laps/Integrator/issues/435) chore: reparar evidencias .txt con acentos rotos (mojibake) y comprobarlo en validate-workflows (PR [#444](https://github.com/CPH4-Laps/Integrator/pull/444))

PR de evidencias de QA: [#466](https://github.com/CPH4-Laps/Integrator/pull/466), [#467](https://github.com/CPH4-Laps/Integrator/pull/467), [#493](https://github.com/CPH4-Laps/Integrator/pull/493), [#494](https://github.com/CPH4-Laps/Integrator/pull/494), [#498](https://github.com/CPH4-Laps/Integrator/pull/498).

## [0.9.0] - 2026-10-12

Workflow 14 con el aviso horario de reenvíos retenidos (migración 010), PDF dañado sin OCR en el 10 y borradores M365 limitados en el 05. Despliegue en el stack real: 12-oct-2026, 20:28–20:48, MENOR; commit `2e6c553`.

### Desplegado

- Workflow 10 reimportado a las 20:30 (#341).
- Migración `010-aviso-reenvios-retenidos` aplicada a las 20:31:11 y workflow 14 importado y publicado a las 20:32 (#335).
- Workflow 05 reimportado y publicado a las 20:48 (#337, hallazgos 5 a 7).
- Copia previa: `C:\Code\Davi\backups-mailhub\mailhub-20261012-202849-antes-10-341.sql` (1 893 652 bytes, sigue en el equipo); `backups\mailhub-20261012-203038.sql` (sha256 `8a4b91ba…`) y `backups\mailhub-20261012-203107-antes-de-010-aviso-reenvios-retenidos.sql` (sha256 `2d205057…`), que ya no están; `C:\Code\Davi\qa-backups\mailhub-20261012-204748-qax-antes-05-pr412.sql` (1 929 443 bytes, sigue en el equipo).

### Issues resueltos

- [#53](https://github.com/CPH4-Laps/Integrator/issues/53) Workflow 91 Prueba de adjuntos (sin cuentas) (PR [#343](https://github.com/CPH4-Laps/Integrator/pull/343))
- [#335](https://github.com/CPH4-Laps/Integrator/issues/335) Aviso de reenvíos retenidos más de 1 hora (PR [#361](https://github.com/CPH4-Laps/Integrator/pull/361))
- [#338](https://github.com/CPH4-Laps/Integrator/issues/338) verificar.js compara el estado de cada adjunto con mail.attachments (PR [#346](https://github.com/CPH4-Laps/Integrator/pull/346))
- [#341](https://github.com/CPH4-Laps/Integrator/issues/341) Un PDF corrupto queda como no extraíble en lugar de esperar OCR (PR [#391](https://github.com/CPH4-Laps/Integrator/pull/391))
- [#288](https://github.com/CPH4-Laps/Integrator/issues/288) Hide-Sensitive no oculta valores con la clave en JSON escapado ni con espacio no separable (PR [#402](https://github.com/CPH4-Laps/Integrator/pull/402))
- [#305](https://github.com/CPH4-Laps/Integrator/issues/305) verificar-evaluacion no detecta tarjetas con puntos ni la cuenta destinataria real, y falla con excepción si falta un campo (PR [#407](https://github.com/CPH4-Laps/Integrator/pull/407))
- [#364](https://github.com/CPH4-Laps/Integrator/issues/364) fixtures-91.ps1 aborta con la salida redirigida (mismo patrón que #229) (PR [#394](https://github.com/CPH4-Laps/Integrator/pull/394))
- [#374](https://github.com/CPH4-Laps/Integrator/issues/374) README de #143: los decimales de EXECUTIONS_DATA_MAX_AGE sí acortan el plazo (Date.setHours trunca) (PR [#344](https://github.com/CPH4-Laps/Integrator/pull/344))
- [#54](https://github.com/CPH4-Laps/Integrator/issues/54) workflow 91 que inyecta los casos de adjuntos y compara con el manifiesto (PR [#343](https://github.com/CPH4-Laps/Integrator/pull/343))
- [#70](https://github.com/CPH4-Laps/Integrator/issues/70) aviso de reenvíos retenidos más de 1 hora (PR [#361](https://github.com/CPH4-Laps/Integrator/pull/361))
- [#90](https://github.com/CPH4-Laps/Integrator/issues/90) ¿hace falta Apache AGE o Neo4j para el grafo de entidades? (PR [#403](https://github.com/CPH4-Laps/Integrator/pull/403))
- [#143](https://github.com/CPH4-Laps/Integrator/issues/143) Verificar que n8n borra los binarios de ejecuciones no guardadas en ~/.n8n/storage (PR [#344](https://github.com/CPH4-Laps/Integrator/pull/344))

### PR sin issue enlazado

- [#412](https://github.com/CPH4-Laps/Integrator/pull/412) fix(mcp): borradores m365 solo al propio dominio, texto de terceros y rotacion del token (#337)

PR de evidencias de QA: [#362](https://github.com/CPH4-Laps/Integrator/pull/362), [#392](https://github.com/CPH4-Laps/Integrator/pull/392), [#404](https://github.com/CPH4-Laps/Integrator/pull/404), [#432](https://github.com/CPH4-Laps/Integrator/pull/432), [#455](https://github.com/CPH4-Laps/Integrator/pull/455).

## [0.8.0] - 2026-10-12

Tika en marcha, workflow 10 de extracción y workflow 13 orquestador de lotes publicados, y workflow 05 con las alertas sin correo. Despliegue en el stack real: 12-oct-2026, 17:09–17:38, MENOR; commit `a1dc345`.

### Desplegado

- Workflow 05 importado y publicado a las 17:09 (#199).
- Tika levantado a las 17:18.
- Workflows 10 y 13 importados a las 17:15 desde la rama del PR #283 y reimportados y publicados a las 17:38 desde develop `a1dc345` con `publicar-extraccion.ps1` y `publicar-orquestador.ps1`.
- Copia previa: `backups\mailhub-20261012-170859.sql` (sha256 `988e395a…`) antes del 05 y `backups\mailhub-20261012-173747-qa65-antes-import.sql` (1 923 819 bytes) antes de reimportar 10 y 13; la importación de las 17:15 se hizo sin copia. Ya no están en el equipo.

### Issues resueltos

- [#65](https://github.com/CPH4-Laps/Integrator/issues/65) Orquestador de lotes 13 con lease y presupuesto de tiempo (PR [#283](https://github.com/CPH4-Laps/Integrator/pull/283))
- [#229](https://github.com/CPH4-Laps/Integrator/issues/229) backup.ps1 y restore.ps1 abortan sin hacer nada cuando su salida se redirige a un log (PR [#336](https://github.com/CPH4-Laps/Integrator/pull/336))
- [#199](https://github.com/CPH4-Laps/Integrator/issues/199) alertas_recientes (05) muestra las alertas sin correo (PR [#342](https://github.com/CPH4-Laps/Integrator/pull/342))
- [#307](https://github.com/CPH4-Laps/Integrator/issues/307) probar-extracciones.js deja un volumen anónimo de Postgres en cada ejecución (PR [#308](https://github.com/CPH4-Laps/Integrator/pull/308))

## [0.7.0] - 2026-10-12

Orquestación de adjuntos 02 → 08 y modo estricto de reenvío (migración 005). Despliegue en el stack real: 12-oct-2026, 15:30, MENOR; commit `93a76ac`.

### Desplegado

- Migración `005-modo-estricto-reenvios` aplicada a las 15:30:00; modo estricto en `off` y 60 min.
- Workflows 01 (importado sin publicar), 02 y 08 (importados y publicados) a las 15:30; n8n reiniciado.
- Copia previa: `backups\mailhub-20261012-152959-antes-de-005-modo-estricto-reenvios.sql`. Ya no está en el equipo.

### Issues resueltos

- [#56](https://github.com/CPH4-Laps/Integrator/issues/56) Descargar adjuntos en 01 y conectarlos con 08 desde 02 (C4, C5) (PR [#230](https://github.com/CPH4-Laps/Integrator/pull/230))

## [0.6.0] - 2026-10-12

Migración 006 de la extracción con Tika y workflow 92 reimportado con el escenario de control de 20 adjuntos. Despliegue en el stack real: 12-oct-2026, 14:05–14:36, MENOR; commit `188b853`.

### Desplegado

- Migración `006-extraccion-tika` aplicada a las 14:05:31.
- Workflow 92 reimportado a las 14:36, con el cambio del PR #295 (fusionado a las 14:39, este commit). Tika todavía no se levantó.
- Copia previa: `backups\mailhub-20261012-140530-antes-de-006-extraccion-tika.sql` (automática de `migrate.ps1`). Ya no está en el equipo.

### Issues resueltos

- [#60](https://github.com/CPH4-Laps/Integrator/issues/60) Tika y workflow 10 para extraer texto de PDF digitales y Office (PR [#293](https://github.com/CPH4-Laps/Integrator/pull/293))
- [#74](https://github.com/CPH4-Laps/Integrator/issues/74) Conjunto de evaluación fake con verdad conocida (PR [#294](https://github.com/CPH4-Laps/Integrator/pull/294))
- [#224](https://github.com/CPH4-Laps/Integrator/issues/224) el chat del 06 da como total de no leídos las filas que devuelve buscar_correos y a veces inventa la cifra (PR [#285](https://github.com/CPH4-Laps/Integrator/pull/285))
- [#166](https://github.com/CPH4-Laps/Integrator/issues/166) Escenario fake de control con 20 adjuntos (límite exacto del tope) (PR [#295](https://github.com/CPH4-Laps/Integrator/pull/295))
- [#284](https://github.com/CPH4-Laps/Integrator/issues/284) probar-migraciones.js y probar-backup.js dejan un volumen anónimo de Postgres en cada ejecución (PR [#289](https://github.com/CPH4-Laps/Integrator/pull/289))

## [0.5.0] - 2026-10-12

Workflow 08 guarda los adjuntos, migración 002 de extracciones y workflow 06 reimportado. Despliegue en el stack real: 12-oct-2026, 13:16–13:35, MENOR; commit `cbb8c9c`.

### Desplegado

- Workflow 08 Guardar adjuntos importado y publicado a las 13:16.
- Migración `002-extracciones` aplicada a las 13:24:38.
- Workflow 06 reimportado a las 13:35.
- Copia previa: `backups\mailhub-20261012-132435-antes-de-002-extracciones.sql` (1 964 533 bytes, sha256 `ffd6781c…`). Ya no está en el equipo.

### Issues resueltos

- [#44](https://github.com/CPH4-Laps/Integrator/issues/44) Workflow 08 Guardar adjuntos con topes, MIME real, sha256 y filtros (PR [#221](https://github.com/CPH4-Laps/Integrator/pull/221))
- [#73](https://github.com/CPH4-Laps/Integrator/issues/73) Migración 002 de extracciones y escritura limitada de la IA (PR [#286](https://github.com/CPH4-Laps/Integrator/pull/286))
- [#257](https://github.com/CPH4-Laps/Integrator/issues/257) el driver de la GPU falla (0x116 VIDEO_TDR_FAILURE) durante mediciones con Ollama (PR [#280](https://github.com/CPH4-Laps/Integrator/pull/280))
- [#139](https://github.com/CPH4-Laps/Integrator/issues/139) mejoras de evidencia.ps1 y de la guía de QA (revisión del PR #95) (PR [#233](https://github.com/CPH4-Laps/Integrator/pull/233))

## [0.4.0] - 2026-10-12

Migración 004 del antivirus de adjuntos y la retención de reenvíos (C6). Despliegue en el stack real: 12-oct-2026, 12:21, MENOR; commit `69e2bdb`.

### Desplegado

- Migración `004-antivirus-reenvios` aplicada a las 12:21:40 con `migrate.ps1 -Container`, desde la rama del PR #200, que se fusionó en develop a las 12:37 (este commit).
- El workflow 09 no se importó en este despliegue.
- Copia previa: `backups\mailhub-20261012-122139-antes-de-004-antivirus-reenvios.sql` (automática de `migrate.ps1`). Ya no está en el equipo.

### Issues resueltos

- [#48](https://github.com/CPH4-Laps/Integrator/issues/48) Workflow 09 Antivirus fail-closed y reenvíos retenidos (C6) (PR [#200](https://github.com/CPH4-Laps/Integrator/pull/200))
- [#231](https://github.com/CPH4-Laps/Integrator/issues/231) un escaneo grande por una conexión keep-alive reutilizada con clamav-rest falla con EPIPE (PR [#200](https://github.com/CPH4-Laps/Integrator/pull/200))
- [#170](https://github.com/CPH4-Laps/Integrator/issues/170) medir la asignacion de cuenta en el resumen del workflow 06 (PR [#223](https://github.com/CPH4-Laps/Integrator/pull/223))
- [#171](https://github.com/CPH4-Laps/Integrator/issues/171) latencia de la extraccion ext-v2 (menos tokens de salida) (PR [#201](https://github.com/CPH4-Laps/Integrator/pull/201))

## [0.3.0] - 2026-10-12

Servicios de antivirus aislados en el stack (freshclam, clamd y clamav-rest, perfil `av`). Despliegue en el stack real: 12-oct-2026, 03:23, MENOR; commit `412796d`.

### Desplegado

- `docker compose up -d`: crea la red `av_net` y recrea n8n con los mismos workflows publicados.
- `docker compose --profile av up -d`: freshclam y clamd creados a las 03:23, con su volumen `clam_db`.
- Copia previa: `C:\Code\Davi\qa-backups\mailhub-20261012-0249-antes-de-198.sql` (1 898 023 bytes, sha256 `8a59d28f…`), con `backup.ps1`. Sigue en el equipo.

### Issues resueltos

- [#18](https://github.com/CPH4-Laps/Integrator/issues/18) Archivo EICAR solo dentro de un contenedor para probar el antivirus (PR [#174](https://github.com/CPH4-Laps/Integrator/pull/174))
- [#27](https://github.com/CPH4-Laps/Integrator/issues/27) has_attachments correcto en Gmail y Outlook, con attachments_meta (C3) (PR [#150](https://github.com/CPH4-Laps/Integrator/pull/150))
- [#39](https://github.com/CPH4-Laps/Integrator/issues/39) Servicios de antivirus aislados (clamd, freshclam, clamav-rest) (C7) (PR [#198](https://github.com/CPH4-Laps/Integrator/pull/198))
- [#28](https://github.com/CPH4-Laps/Integrator/issues/28) has_attachments siempre es false en correos de Gmail (PR [#150](https://github.com/CPH4-Laps/Integrator/pull/150))
- [#165](https://github.com/CPH4-Laps/Integrator/issues/165) la copia de seguridad del README en PowerShell 5.1 sale en UTF-16 y corrompe los acentos (PR [#168](https://github.com/CPH4-Laps/Integrator/pull/168))
- [#29](https://github.com/CPH4-Laps/Integrator/issues/29) attachments_meta y conservar binary en Normalizar (Gmail y Outlook) (PR [#150](https://github.com/CPH4-Laps/Integrator/pull/150))
- [#155](https://github.com/CPH4-Laps/Integrator/issues/155) workflow 06 usa qwen3.5:4b (PR [#162](https://github.com/CPH4-Laps/Integrator/pull/162))
- [#164](https://github.com/CPH4-Laps/Integrator/issues/164) JSON Schema y prompt de extracción ext-v1 versionados (PR [#169](https://github.com/CPH4-Laps/Integrator/pull/169))

## [0.2.0] - 2026-10-11

Primera migración en el stack: tablas de adjuntos y lotes con el mecanismo de migraciones (`migrate.ps1`). Despliegue en el stack real: 11-oct-2026, 17:09, MENOR; commit `1b685fe`.

### Desplegado

- Migración `001-adjuntos` aplicada a las 17:09:45 con `migrate.ps1`.
- Copia previa: `backups\mailhub-20261011-170943-antes-de-001-adjuntos.dump` (automática de `migrate.ps1`), más una copia propia de QA con `pg_dump -Fc`. Ya no están en el equipo.

### Issues resueltos

- [#4](https://github.com/CPH4-Laps/Integrator/issues/4) Estrategia de pruebas, plantilla de caso de prueba y convención de evidencias (PR [#95](https://github.com/CPH4-Laps/Integrator/pull/95))
- [#8](https://github.com/CPH4-Laps/Integrator/issues/8) Generador de correos fake (texto, HTML con tablas, Gmail y Graph) (PR [#145](https://github.com/CPH4-Laps/Integrator/pull/145))
- [#13](https://github.com/CPH4-Laps/Integrator/issues/13) Adjuntos fake (PDF, escaneo, imágenes inline, Office, ICS, ZIP, límites) (PR [#147](https://github.com/CPH4-Laps/Integrator/pull/147))
- [#23](https://github.com/CPH4-Laps/Integrator/issues/23) Ollama usa la GPU RTX 4050 (C1) (PR [#141](https://github.com/CPH4-Laps/Integrator/pull/141))
- [#31](https://github.com/CPH4-Laps/Integrator/issues/31) Volumen persistente de binarios para n8n (C2) (PR [#142](https://github.com/CPH4-Laps/Integrator/pull/142))
- [#35](https://github.com/CPH4-Laps/Integrator/issues/35) Migración 001 de adjuntos y lotes, con mecanismo de migraciones (PR [#167](https://github.com/CPH4-Laps/Integrator/pull/167))
- [#138](https://github.com/CPH4-Laps/Integrator/issues/138) 90 Prueba sin cuentas usa dominios reales (gmail.com, outlook.com, empresa.com) en lugar de example.test (PR [#148](https://github.com/CPH4-Laps/Integrator/pull/148))
- [#5](https://github.com/CPH4-Laps/Integrator/issues/5) redactar docs/qa/estrategia-pruebas.md (PR [#95](https://github.com/CPH4-Laps/Integrator/pull/95))
- [#7](https://github.com/CPH4-Laps/Integrator/issues/7) convención de evidencias en evidencias/<nº-issue>/ (PR [#95](https://github.com/CPH4-Laps/Integrator/pull/95))
- [#9](https://github.com/CPH4-Laps/Integrator/issues/9) catálogo de escenarios fake y formato del manifiesto (PR [#145](https://github.com/CPH4-Laps/Integrator/pull/145))
- [#10](https://github.com/CPH4-Laps/Integrator/issues/10) script generador de correos fake (Gmail raw y Graph) (PR [#145](https://github.com/CPH4-Laps/Integrator/pull/145))
- [#11](https://github.com/CPH4-Laps/Integrator/issues/11) workflow 92 «Cargar correos fake» (mhCargaFake00092) (PR [#145](https://github.com/CPH4-Laps/Integrator/pull/145))
- [#14](https://github.com/CPH4-Laps/Integrator/issues/14) generar PDF con texto y PDF escaneado (solo imagen) (PR [#147](https://github.com/CPH4-Laps/Integrator/pull/147))
- [#15](https://github.com/CPH4-Laps/Integrator/issues/15) imágenes inline, píxel 1×1, logo repetido, recibo e ICS (PR [#147](https://github.com/CPH4-Laps/Integrator/pull/147))
- [#16](https://github.com/CPH4-Laps/Integrator/issues/16) Office, ZIP, cifrados, archivo grande y MZ disfrazado (PR [#147](https://github.com/CPH4-Laps/Integrator/pull/147))
- [#22](https://github.com/CPH4-Laps/Integrator/issues/22) estructura de salida del trigger de Gmail en n8n 2.42.6 (sin cuenta real) (PR [#132](https://github.com/CPH4-Laps/Integrator/pull/132))
- [#24](https://github.com/CPH4-Laps/Integrator/issues/24) GPU y variables de Ollama en docker-compose (C1) (PR [#141](https://github.com/CPH4-Laps/Integrator/pull/141))
- [#25](https://github.com/CPH4-Laps/Integrator/issues/25) descargar modelos y medir rendimiento y VRAM (PR [#141](https://github.com/CPH4-Laps/Integrator/pull/141))
- [#146](https://github.com/CPH4-Laps/Integrator/issues/146) advertir en el README que docker compose down -v borra los volúmenes (PR [#154](https://github.com/CPH4-Laps/Integrator/pull/154))
- [#157](https://github.com/CPH4-Laps/Integrator/issues/157) README: limpieza de los datos de 92 explícita tras el cambio de patrones de #148 (PR [#161](https://github.com/CPH4-Laps/Integrator/pull/161))

### PR sin issue enlazado

- [#149](https://github.com/CPH4-Laps/Integrator/pull/149) chore(n8n): regla de reenvio de ejemplo con dominios example.test (#144)

## [0.1.0] - 2026-10-11

Instalación inicial de mailhub en el stack real: docker-compose con Postgres 17, n8n 2.42.6 y Ollama, esquema `sql/init.sql` y workflows 01 a 07 y 90. Despliegue en el stack real: 11-oct-2026, 14:32–14:54, Instalación; commit `0fd4518`.

### Desplegado

- Volúmenes `pg_data` y `n8n_data` creados a las 14:32, `ollama_data` a las 14:33 y `mail_files` a las 14:39.
- `bootstrap.ps1`: esquema `mail` y roles `mail_app` y `mail_reader` de `sql/init.sql`, credenciales internas y workflows 01 Ingesta, 02 Normalizar y guardar, 03 Reglas, 04 Ejecutor de acciones, 05 Servidor MCP, 06 Asistente local (Ollama), 07 Asistente Gemini y 90 Prueba sin cuentas, importados a las 14:54.
- En la misma instalación entraron, desde sus ramas de trabajo y antes de fusionarse en develop, el volumen `mail_files` (#31) y el workflow 92 Cargar correos fake (#8).
- Copia previa: No aplica: instalación nueva sobre volúmenes vacíos.

[Sin publicar]: https://github.com/CPH4-Laps/Integrator/compare/v0.15.0...HEAD
[0.15.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.14.1...v0.15.0
[0.14.1]: https://github.com/CPH4-Laps/Integrator/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/CPH4-Laps/Integrator/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/CPH4-Laps/Integrator/releases/tag/v0.1.0
