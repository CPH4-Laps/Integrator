# Guía de la prueba final con cuentas reales

Hasta ahora todo mailhub se ha desarrollado y probado con datos fake (`example.test`). Esta guía es para la **única prueba con correo y OAuth reales**, la que ejecuta el usuario ([#21](https://github.com/CPH4-Laps/Integrator/issues/21)). Describe lo que hay en `develop` en el commit `597b6b9` (12-oct-2026, 22:40). Lo que todavía está en un PR abierto, o no existe, va marcado como **[PR abierto]** o **[no existe aún]**.

Antes de empezar, ten en cuenta tres cosas:

- **Haz copia de seguridad** antes de tocar nada (sección 1.4) y guarda `.env` fuera del equipo.
- **Las acciones sobre el buzón no se deshacen con un rollback.** Un reenvío enviado, un correo archivado o una etiqueta puesta en Gmail u Outlook se quedan aunque restaures la base. Empieza con reglas que solo etiqueten.
- **No subas al repo evidencias de esta prueba.** Basta un comentario en #21 con el resultado, sin direcciones, asuntos ni contenido (sección 5.3).

## 0. MVP: conectar una cuenta real

Ruta corta para conectar **una** cuenta real a un stack ya desplegado con `develop`: `healthz` responde y `list:workflow --active=true` muestra lo esperado (sección 2.3). Si el stack no está desplegado, empieza por la sección 1.

1. **Copia de seguridad:** `.\scripts\backup.ps1` y una copia de `.env` fuera del equipo (sección 1.4).
2. **Credencial OAuth en n8n:** la app de Google o Microsoft según [docs/setup-oauth.md](setup-oauth.md) (sección 1.2) y la credencial en *Credentials > Add credential* (sección 3.1, paso 2).
3. **La cuenta en `01` y `04`:** en `01 Ingesta de correo`, la credencial en el trigger y, en el nodo `Cuenta: ...`, la dirección en minúsculas en `_account` y `_account_kind` = `personal` o `m365`. En `04 Ejecutor de acciones`, su salida en el Switch `Por cuenta` con un nodo `HTTP: ...` del mismo proveedor (sección 3.1, pasos 3 y 4). Los reenvíos automáticos están **desactivados por defecto** (D35, migración 023): ninguna regla reenvía, así que no hace falta quitarlos de `03`; compruébalo con `.\scripts\reenvios.ps1` (sin parámetros solo consulta). `boletines` ya solo etiqueta (#677).
4. **Alta en `mail.accounts`:** no se hace a mano. `mail.upsert_email` crea la fila con el primer correo que entra, con el `kind` de `_account_kind`, y después no lo cambia (sección 3.3).
5. **Activar la ingesta:** publica `04` y después `01` (sección 3.1, paso 5). Solo entra el correo que llegue a partir de ese momento, no el histórico.
6. **Comprobar el primer correo:** envíate un correo inocuo y, a los 2–3 minutos, ejecuta como `mail_reader` (sección 2.4) I-1 (la cuenta, con su `provider`, el `kind` correcto y `enabled = true`) e I-3 (el correo). Si el `kind` está mal, corrígelo como explica la sección 3.3 antes de seguir.
   - **Diagnóstico en un vistazo:** `.\scripts\diagnostico.ps1` hace solo lecturas con `mail_reader` y saca una fila por comprobación: ingesta por cuenta, reglas, acciones, reenvíos retenidos y bloqueados (también las imágenes inline sin obtener), adjuntos por estado, alertas de las últimas 24 h, último lote de `13` y si los reenvíos automáticos están desactivados (`OK`) o activados (`AVISO`). Cada fila lleva `OK`, `AVISO` (mira la consulta indicada entre corchetes, de la sección 4), `FALLO` (se rompió una invariante: duplicados, un reenvío de una cuenta `m365` o con adjuntos no aptos) o `NO INSTALADO` (falta esa migración). No muestra asuntos, cuerpos, remitentes ni nombres de archivo. Úsalo después de cada paso. Su sección `n8n` revisa la configuración del `00` importado (modo todo en uno, paso 3).
7. **Desactivar:** despublica `01` (no entra más correo) y `04` (no se ejecuta ninguna acción en el buzón). Para que `04` tampoco ejecute las acciones pendientes de esa cuenta si lo vuelves a publicar, desactívala como hace `90` con las cuentas demo: `docker compose exec -T postgres psql -U n8n -d n8n -c "UPDATE mail.accounts SET enabled = false WHERE address = '<dirección>';"`. Para retirar el acceso del todo, borra la credencial y revoca el permiso de la app (sección 5.5).

### Modo todo en uno (una cuenta Gmail)

Para una sola cuenta Gmail puedes usar `00 Mailhub Gmail completo` (`workflows/00-mailhub-gmail-completo.json`) en lugar de los workflows separados: hace todo en un solo workflow, sin llamar a subworkflows. Cada tramo es una **copia tal cual** de los nodos y el SQL de su workflow, con el nombre prefijado por su número (`09 · Config`), así que valen las mismas protecciones: reenvíos desactivados (D35), modo estricto y retenciones por adjuntos (en `mail.claim_actions`), bloqueo de reenvíos m365 (`04 · Construir petición`) y simulacro, límite y freno de las reglas (#670, en `03`). Lo genera `node scripts/generar-workflow-00.js` a partir de los separados, y `validate-workflows.js` falla si no coincide. `bootstrap.ps1` lo importa sin publicar.

**Con cada correo nuevo** (trigger `Gmail`: cada 2 min, hasta 25, `-in:sent -in:chats`, con *Download Attachments*), en este orden y en la misma ejecución:

| Tramo | Qué hace |
|---|---|
| `Cuenta: Gmail` | La fila de Gmail de `01`: `_account`, `_account_kind` = `personal` y `_attachments_downloaded` = `true` |
| `02` | Normaliza, detecta texto oculto y guarda en la bandeja (`upsert_email`); solo sigue con los correos nuevos y anota las partes de los que traen adjuntos |
| `08` | Guarda los adjuntos en disco y en `mail.attachments` |
| `03` | Aplica las reglas fase A y encola las acciones |
| `04` | Reserva acciones (`claim_actions`) y las ejecuta en Gmail con `04 · HTTP: Gmail` |
| `13` | Toma el lease `orquestador_lotes` y hace una ronda de cada fase: `09` (antivirus), `10` (Tika), `10b` (OCR con glm-ocr), `10c` (visión) y `12` (embeddings); al final guarda el lote (lo que lee `diagnostico.ps1`) y suelta el lease |

**Programados**, en el mismo workflow: cada minuto, la cola de acciones (`04 · Cada minuto`, para lo que estaba retenido); cada 15 minutos, el lote de `13` (`13 · Cada 15 minutos`); cada hora, el aviso de reenvíos retenidos, y a las 03:00, la retención de binarios (`14`); a las 07:00, el resumen diario con Ollama (`06 · Cada día 07:00`). `Ejecutar ahora` lanza `04` y el lote de `13` a mano.

Un fallo en `04`, `08`, `09`, `10`, `12`, `13`, `14` o `06` (por ejemplo, Ollama u OCR caídos) no frena a los demás tramos: su error va a `Fallos de los tramos` y la ejecución termina en error en `Comprobar fallos`, cuando ya ha corrido todo, para que quede en *Executions*. OCR, visión y embeddings ya tienen sus tiempos máximos (180 s y 120 s). Un fallo en `02` o `03` sí para la ejecución, como en los separados: si `02` no puede anotar las partes, no se aplican reglas.

1. **Despublica los separados:** `02`, `03`, `04`, `08`, `09`, `10`, `12`, `13` y `14`, y **no publiques `01`**. Las reservas son las mismas funciones de la base (`claim_*`, `try_lease`), así que no se ejecutaría nada dos veces si se te olvida alguno, pero se repartiría el trabajo y cada acción la tomaría el ejecutor que llegue antes. `05` y `06` pueden seguir publicados (el servidor MCP y el chat), pero si `06` está publicado el resumen de las 07:00 se haría dos veces: despublica `06` o desactiva `06 · Cada día 07:00` en el `00`. `.\scripts\modo-estricto.ps1 -Activar` dirá que faltan `08` y `09` publicados: el modo que ya está activo se queda activo, y los hace el `00`.
2. **Credencial:** crea una credencial **Gmail OAuth2 API** (sección 3.1, paso 2) y elígela en el trigger `Gmail`, en `04 · HTTP: Gmail`, en `04 · HTTP: Gmail (leer)` (#769) y en los dos nodos del histórico, `Histórico · Listar página` y `Histórico · Obtener mensaje`. En la credencial, *Allowed HTTP Request Domains* tiene que permitir `gmail.googleapis.com` (sección 3.1, paso 2): si no, `04 · HTTP: Gmail`, `04 · HTTP: Gmail (leer)` y `Histórico · Listar página` fallan.
3. **La dirección, en minúsculas:** en `_account` del nodo `Cuenta: Gmail` y en la salida `tu.cuenta@example.test` del Switch `04 · Por cuenta`, en la condición y en el nombre de la salida. Tiene que ser la misma en los dos; si no, las acciones acaban en error `sin nodo HTTP`. Si se te olvida, el nodo `Comprobar cuenta` (justo después de `Cuenta: Gmail`, #755) para la ejecución sin guardar nada mientras `_account` siga siendo `tu.cuenta@example.test`, otra dirección de un dominio reservado para ejemplos y pruebas (`.test`, `.example`, `.invalid`, `.localhost`, `example.com`, `example.net`, `example.org`) o no sea una dirección. Sin esa guarda, `mail.upsert_email` crearía una cuenta `@example.test` y guardaría tu correo en ella.
   - **Compruébalo antes de publicar:** `.\scripts\diagnostico.ps1` tiene una sección `n8n` que lee el `00` importado (solo lectura, sin mostrar tu dirección ni la credencial): `AVISO` si `Gmail`, `04 · HTTP: Gmail` o los dos nodos del histórico no tienen credencial, si `_account` sigue siendo de ejemplo o si `04 · Por cuenta` no tiene una salida con esa dirección; `OK` si todo está configurado; `INFO` si el `00` no está importado.
   - **En `01`** hay una guarda parecida (`Comprobar cuenta`, antes de `Normalizar y guardar`), pero solo para sus propias filas de ejemplo (`tu.cuenta@gmail.com`, `tu@outlook.com`, `tu@empresa.com`) o sin dirección: **no** rechaza los dominios `.test`, porque las pruebas con datos fake ejecutan `01` con cuentas `example.test` (`tests/av/probar-inline-outlook.js`). El `00` no lo ejecuta ninguna prueba, así que allí la guarda es más estricta.
4. **Publica el `00`.** Entra el correo nuevo y, con las reglas activas, también el histórico (abajo).
5. **Prueba:** envíate un correo inocuo, con y sin un PDF, y sigue con los pasos 6 y 7 de esta sección (en el paso 7, despublica el `00`).

**Histórico (#759, migración 026).** Con el `00` publicado, `Histórico · Cada 2 minutos` importa todo el correo que ya estaba en el buzón (`-in:sent -in:chats -in:drafts`), del más reciente al más antiguo, y cada correo sigue el **mismo camino** que el del trigger desde `Cuenta: Gmail` (`Comprobar cuenta`, `02`, `08`, `03`, `04` y `13`). En cada ejecución, `mail.history_step` decide un paso: listar una página de ids (`users.messages.list`, el `pageToken` se guarda en `mail.history_import`), pedir hasta 20 correos completos con sus adjuntos (`Histórico · Obtener mensaje`, la misma forma que el trigger) o esperar. Es reanudable e idempotente: lo que ya está en la bandeja (por el trigger o por un lote anterior) no se vuelve a pedir; lo pedido que no llega en 15 min vuelve a la cola y, al tercer intento, queda `omitido`. Al terminar queda en `terminado` y no vuelve a llamar a la API.

- **Freno (#670) sin cambios:** el histórico se adapta a él. Lotes de 20 como mucho (la regla del 50 % solo mira lotes de más de 20 y el límite es de 50 por ejecución), un lote a la vez, y espera (`tope_24h`) mientras las acciones de reglas de la cuenta en 24 h más el peor caso de dos lotes en vuelo (2 × 20 × 3) más una reserva de 40 para el correo nuevo pasen de 300. Así el histórico no hace saltar el freno ni se descarta ninguna acción: si hiciera falta, se reparte en varios días. Los correos del histórico no encolan acciones de `03` (#651); sus etiquetas `mailhub/...` las encola `04 · Encolar etiquetas` con su propio tope, que desde la 029 no cuenta para este cálculo (abajo, #769 y #773).
- **Solo con las reglas activas:** en simulacro o en pausa espera (`reglas_simulacro`, `reglas_pausado`): sus acciones se perderían. `.\scripts\reglas-modo.ps1 -Pausar` para también el histórico; `-Activar` lo reanuda. Con la cuenta desactivada en `mail.accounts` también espera.
- **Errores de la API** (429, 5xx, token caducado): la ejecución acaba en error en `Comprobar fallos` y el histórico espera 2, 4, 8... hasta 60 min sin perder el cursor.
- **`No allowed domains specified...`** en `ultimo error`: la credencial no permite `gmail.googleapis.com` en los nodos HTTP Request (sección 3.1, paso 2, #762). Corrígela en *Credentials* y guarda; el histórico sigue solo cuando acabe la espera. Para no esperar, como superusuario: `docker compose exec -T postgres sh -c 'psql -U $POSTGRES_USER -d $POSTGRES_DB -c "UPDATE mail.history_import SET retry_after = NULL, errors_in_row = 0"'` (no toca el cursor ni los ids).
- **Progreso:** `.\scripts\diagnostico.ps1`, sección `Historico` (solo conteos: estado y espera, importados de listados, pendientes, en curso, omitidos, último error técnico y acciones de reglas en 24 h, pendientes y hechas). La IA del histórico (OCR, visión, embeddings) va por detrás, al ritmo de `13`.

**Etiquetas en Gmail (#769, migración 028).** La clasificación de las reglas de `03` se ve también en el buzón: cada minuto, después de reservar acciones, `04 · Encolar etiquetas` (`mail.enqueue_gmail_labels`) encola para cada correo de Gmail una acción `add_labels` (regla `mailhub-etiquetas`) con las etiquetas `mailhub/<etiqueta>` que le faltan: `mailhub/promocion`, `mailhub/candidato-papelera`, `mailhub/apps`, `mailhub/redes`, `mailhub/boletin`, `mailhub/seguridad`, `mailhub/banco`, `mailhub/banco-posible`, `mailhub/sospechoso-banco` y `mailhub/factura`, agrupadas bajo `mailhub`.

- **Solo etiquetas:** nunca archiva, marca leído, borra, mueve a la papelera ni reenvía. `mailhub/candidato-papelera` es solo una etiqueta para que decidas tú.
- **Ids de Gmail:** la API pide el id de la etiqueta. Si falta alguno, primero `sync_labels` (`04 · HTTP: Gmail (leer)`, `GET /labels`) y luego `create_label`; `mail.gmail_labels` guarda solo los ids de las etiquetas `mailhub` (nunca los nombres de tus otras etiquetas). Si borras una `mailhub/...` en Gmail, la acción falla con `Invalid label`, se olvida su id y se vuelve a crear.
- **También lo ya clasificado y el histórico:** de los correos más recientes a los más antiguos, sin duplicar (un nombre ya encolado para un correo no se vuelve a encolar).
- **Tope propio, fuera del freno (#773, migración 029):** las acciones de `mailhub-etiquetas` (`add_labels`, `sync_labels`, `create_label`) **no cuentan** para el tope de 300 acciones de reglas en 24 h ni para el ritmo del histórico: tienen su propio tope por cuenta y 24 h, `gmail_labels_daily_cap` en `mail.settings` (3000 por defecto, de 0 a 20000), también con el histórico en curso. El freno de 300 y la regla del 50 % siguen igual para cualquier otra acción (archivar, marcar leído, mover, quitar etiquetas, reenviar). Para cambiarlo, como superusuario: `docker compose exec -T postgres sh -c 'psql -U $POSTGRES_USER -d $POSTGRES_DB -c "UPDATE mail.settings SET value = ''1000'' WHERE key = ''gmail_labels_daily_cap''"'`.
- **Tope temporal de una sola cuenta (#852, migración 042):** como superusuario, `INSERT INTO mail.gmail_labels_cap_temp (account_id, cap, hasta, motivo) VALUES (<id>, 6000, now() + interval '24 hours', '#852') ON CONFLICT (account_id) DO UPDATE SET cap = EXCLUDED.cap, hasta = EXCLUDED.hasta, motivo = EXCLUDED.motivo, created_at = now();` (tope de 0 a 20000, `hasta` como mucho a 7 días). Al pasar `hasta` la cuenta vuelve sola al tope global; para volver antes: `DELETE FROM mail.gmail_labels_cap_temp WHERE account_id = <id>;`. Las demás cuentas, el freno de 300 y la pausa ante 429 no cambian. Desde la migración 055 (#953) vale también para el tope de categorías de una cuenta de Outlook.
- **Cuota de la API de Gmail:** como mucho 50 por minuto (una petición `messages.modify` por correo, 5 unidades de cuota cada una, muy por debajo de las 250 por segundo por usuario; `batchModify` no encaja porque cada correo lleva su propia combinación de etiquetas). Si una acción de etiquetas acaba en 429, 5xx o error de cuota, no se encola nada más durante 10 min (`backoff_api`) y lo que agotó sus 3 intentos por eso se vuelve a encolar. En simulacro o en pausa no encola nada: `.\scripts\reglas-modo.ps1 -Pausar` también para las etiquetas (lo ya encolado sí se ejecuta).
- **Correos interesantes (#774, migración 030, tramo 16):** cada 3 min, como mucho 8 correos que pasan el prefiltro (señales de gratuidad, becas, webinars y eventos en línea, o «free» junto a curso, plan, créditos, licencia o herramienta; migración 031; nunca los de banco, seguridad o facturas) van a Ollama local (`qwen3.5:4b`, `think: false`, `format` = `prompts/int-v2/esquema.json`, sin herramientas). El modelo solo extrae tipo, si es gratis y la fecha del evento, con citas; lo que no tenga cita literal se descarta. Lo demás es código: fecha frente a hoy en America/Bogota y enlaces de grabación (YouTube, Vimeo, Google Drive, grabaciones de Zoom, Stream/SharePoint, Loom, Wistia, ON24/BrightTALK o rutas on-demand/recording/replay). Etiquetas: `mailhub/curso-gratis` (cursos, becas y certificaciones gratis), `mailhub/herramienta-gratis` (herramientas, licencias o créditos gratis), `mailhub/webinar-proximo`, `mailhub/webinar-grabado` (pasado, con grabación o con la grabación anunciada) y `mailhub/webinar-vencido` (pasado sin grabación: solo etiqueta, nunca papelera). Un webinar próximo que vence pasa a vencido o grabado en local; la `mailhub/webinar-proximo` ya puesta en Gmail se queda. Nada sale de la máquina. Informe local (solo para ti, fuera de git): `.\scripts\informe-interesantes.ps1` escribe `C:\Code\Davi\informes-mailhub\interesantes-<fecha>.md` y muestra solo las filas por categoría.
- **Guía de estudio (#787, migración 033):** `.\scripts\guia-estudio.ps1` analiza con Ollama local el correo técnico (prefiltro por etiquetas, términos y embeddings; nunca banco, facturas ni seguridad) y escribe `C:\Code\Davi\informes-mailhub\guia-estudio-<fecha>.md`/`.html` y `flashcards-<fecha>.csv`: útil frente a basura, mapa de temas, plan semanal, recursos, flashcards y práctica en mailhub. No toca etiquetas ni Gmail; la consola solo muestra conteos. Detalle en el README.
- **Todo correo con una etiqueta (#784, migración 032):** la regla `boletines` también casa con cualquier correo con cabecera `List-Unsubscribe` o `List-Id` (`mailhub/boletin`), y el que no casa con ninguna regla recibe `sin-clasificar` (`mailhub/sin-clasificar`). Los destacados o con bandera siguen sin tocarse. `mailhub/sin-clasificar` espera a que el tramo 16 termine con el correo (o 6 h) para no ponerla y quitarla enseguida. Si después otra regla o la IA clasifica el correo, se quita sola la etiqueta local y, si ya estaba en Gmail, `mailhub/sin-clasificar` (una acción `add_labels` con solo `removeLabelIds` de esa etiqueta; 04 no quita ninguna otra; cuenta para el tope de etiquetas). Lo ya guardado se reclasifica una vez al aplicar la migración (`mail.classify_untagged()`, que se puede repetir como superusuario).
- **Vigilar el vaciado:** `sql/conteos-colas.sql` (solo números: histórico pendiente, etiquetas por encolar y por quitar, correos sin ninguna etiqueta, acciones pendientes y con error, colas del lote 13, tope de etiquetas y freno en 24 h).
- **Solo Gmail:** Outlook y m365 no cambian. En el modo separado, `04 Ejecutor de acciones` también las encola y ejecuta: pon la credencial de la cuenta también en `HTTP: tu.cuenta@gmail.com (leer)`.

**Taxonomía 01–10 en Gmail (#796, migración 035).** Sustituye a las etiquetas `mailhub/<etiqueta>` de arriba (#769, #774, #784): cada correo lleva en Gmail las etiquetas de la taxonomía del usuario que le aportan valor, con el contexto (02–10) separado de la acción (01). `04 · Encolar etiquetas` hace **un solo `messages.modify` por correo**: añade las nuevas y quita en la misma llamada las que ya no tocan (las `mailhub/*` incluidas). Cuando ningún correo conserva una `mailhub/*`, comprueba en Gmail que está vacía (`messagesTotal = 0`) y la borra; `mailhub`, la padre, la última.

| Categoría (color) | Subetiquetas | Quién las pone |
|---|---|---|
| `01 ACCIÓN` (rojo `#fb4c2f`) | `Urgente` (`#822111`), `Hoy` (`#cc3a21`), `Esta semana` (`#e66550`), `Pendiente de respuesta` (`#efa093`), `Esperando respuesta` (`#f6c5be`), `Requiere revisión` (`#f691b3`) | Urgente, Hoy, Esta semana y Esperando respuesta: **solo tú**. Pendiente de respuesta: la IA local, solo si escribe una persona (sin `List-Unsubscribe`/`List-Id`, no no-reply), pide algo con una cita literal del correo y tiene menos de 30 días. Requiere revisión: `sospechoso-banco`, `banco-posible` y alertas de seguridad que no son un código |
| `02 TRABAJO` (azul `#4a86e8`) | Empleo actual, Proyectos, Recursos humanos, Clientes y proveedores, Carrera profesional | IA local; Carrera profesional también por portales de empleo |
| `03 EDUCACIÓN` (morado `#a479e2`) | Universidad, Colegio, Cursos, **Cursos gratis**, Certificaciones | Plataformas educativas y dominios `.edu`; Cursos gratis: tramo 16; el resto, IA |
| `04 PERSONAL` (verde `#16a766`) | Familia, Amigos, Eventos y viajes | IA local; Eventos y viajes también por reservas |
| `05 FINANZAS` (verde oscuro `#0b804b`) | Bancos, Pagos, Impuestos, Seguros | Bancos protegidos (03), comprobantes de pago, DIAN, aseguradoras |
| `06 COMPRAS Y SERVICIOS` (naranja `#ffad47`) | Pedidos y envíos, Facturas, Reservas, Garantías | Tiendas con asunto de pedido, transportadoras, facturas (03), reservas |
| `07 CUENTAS Y SEGURIDAD` (rojo oscuro `#ac2b16`) | Alertas de seguridad, Recuperación de cuentas, Suscripciones digitales | Reglas de seguridad y suplantación (03), servicios digitales con asunto de cobro o renovación |
| `08 INFORMACIÓN Y SUSCRIPCIONES` (gris `#999999`) | Boletines, Noticias, Redes sociales, Marketing y promociones, **Lectura pendiente**, **Webinars** | Reglas de 03, categorías de Gmail, `List-*`; Lectura pendiente y Webinars: tramo 16 |
| `09 TRÁMITES Y DOCUMENTOS` (amarillo `#fad165`) | Entidades públicas, Solicitudes y radicados, Documentos legales | Dominios `.gov.co`/`.gov`, asuntos con radicado o PQRS, IA |
| `10 ARCHIVO Y CONTROL` (gris oscuro `#434343`) | Notificaciones automáticas, Completados, Referencia futura, Sin clasificar, **Candidato a papelera** | Avisos automáticos y plataformas; Completados: solo tú; Referencia futura: solo tú, y mailhub en las notas de Apple (#871); Sin clasificar si nada encaja; Candidato a papelera solo en las cuentas con ese ajuste activado |

En negrita, las tres extra que conservan lo ya construido: `Cursos gratis` (los cursos y becas gratis de #774), `Webinars` (los tres estados de webinar en una) y `Candidato a papelera` (la búsqueda de limpieza). Colores de la paleta de la API de Gmail, solo en las 10 categorías y en 01; se ponen una vez y, si luego cambias un color, se respeta.

| Antes | Ahora |
|---|---|
| `mailhub/promocion` | `08 …/Marketing y promociones` |
| `mailhub/boletin` | `08 …/Boletines` (salvo que ya sea publicidad, red social o notificación de una plataforma) |
| `mailhub/redes` | `08 …/Redes sociales` |
| `mailhub/apps` | `10 …/Notificaciones automáticas` (y `07 …/Suscripciones digitales` si es un cobro o renovación de un servicio conocido) |
| `mailhub/seguridad` | `07 …/Alertas de seguridad` (+ `01 ACCIÓN/Requiere revisión` si no es un código; + `Recuperación de cuentas` si es un restablecimiento) |
| `mailhub/factura` | `06 …/Facturas` |
| `mailhub/banco` | `05 FINANZAS/Bancos` |
| `mailhub/banco-posible` | `05 FINANZAS/Bancos` + `01 ACCIÓN/Requiere revisión` |
| `mailhub/sospechoso-banco` | `07 …/Alertas de seguridad` + `01 ACCIÓN/Requiere revisión` |
| `mailhub/curso-gratis` | `03 EDUCACIÓN/Cursos` + `03 EDUCACIÓN/Cursos gratis` |
| `mailhub/herramienta-gratis` | `08 …/Lectura pendiente` |
| `mailhub/webinar-proximo` | `08 …/Webinars` |
| `mailhub/webinar-grabado` | `08 …/Webinars` + `08 …/Lectura pendiente` (hay grabación que ver) |
| `mailhub/webinar-vencido` | `08 …/Webinars` + `10 …/Candidato a papelera` (pasado y sin grabación) |
| `mailhub/candidato-papelera` | `10 ARCHIVO Y CONTROL/Candidato a papelera` solo en las cuentas con el ajuste activado (ver abajo); en las demás se quita y no se pone nada |
| `mailhub/sin-clasificar` | `10 ARCHIVO Y CONTROL/Sin clasificar` (solo si nada más encaja; se quita sola si luego se clasifica) |

- **Cómo se decide:** primero lo determinista (`mail.taxonomy_det`, versión `det-v1`: etiquetas de 03 y 16, categorías de Gmail, `List-*`, remitentes no-reply y dominios públicos de `mail.taxonomy_domains`); después, para lo que no tiene contexto de 02 a 07 o 09 (sin publicidad, redes, boletines ni candidatos a papelera) y para el correo de personas, el **tramo 17** del `00` (cada 2 min, 8 correos, Ollama local `qwen3.5:4b`, `think: false`, `format` = `prompts/tax-v4/esquema.json`). El correo va entre delimitadores como dato no confiable; cada etiqueta necesita una cita literal del correo o se descarta. Resultado en `mail.taxonomy_results` (versión del prompt incluida). El correo nuevo (menos de 6 h) que espera a la IA no se toca en Gmail hasta que la IA termina, para que reciba una sola llamada; el ya importado recibe enseguida lo determinista y la IA añade el contexto después en otra llamada (migración 036).
- **tax-v2 y reglas por remitente (#871, migración 047):** el tramo 17 usa `prompts/tax-v2`: recibe fuera del correo las señales que calcula mailhub (dominio del remitente, si es lista de correo, categoría de Gmail, remitente automático), lleva ejemplos inventados y acepta la cita del asunto, del cuerpo o del nombre del remitente sin distinguir mayúsculas, tildes, comillas ni guiones (los «...» separan fragmentos y cada uno tiene que estar en la misma fuente); una cita inventada o un correo con instrucciones para la IA siguen sin dar etiquetas. Solo repite los `tax-v1` que quedaron sin nada y siguen sin contexto determinista.
- **tax-v3: la taxonomía entera en el prompt (#958, migración 057):** la IA recibe las 10 categorías y sus 44 subcategorías desde una sola fuente, `prompts/tax-v4/taxonomia.json` (tax-v3 hasta #965): cada etiqueta que puede proponer con su definición, qué entra, qué no (y adónde va) y señales típicas, más los desempates (promoción frente a beca, curso frente a webinar, notificación frente a archivo, pago, factura o suscripción...). Ahora también puede proponer 06 Facturas, 08 Boletines, Redes sociales, Marketing y promociones, Webinars y 10 Notificaciones automáticas; las de seguridad, bancos, 01 manuales, Cursos gratis, Lectura pendiente, Sin clasificar, Candidato a papelera, Completados y Referencia futura siguen siendo de mailhub o del usuario. «Validar» pasa a Marketing y promociones la educación que vende (descuento o «beca» porcentual, cupón; en Cursos, también un precio) y deja Notificaciones automáticas solo sin otro contexto. Para cambiar una definición: editar `taxonomia.json` (o `plantilla.txt`; cada etiqueta de la IA necesita definición, «no» y señales), subir la versión del prompt y ejecutar `node scripts/generar-workflow-17.js`; `scripts/validate-workflows.js` falla si los nombres no coinciden con `mail.gmail_managed_labels`. El prompt de sistema ocupa 3838 tokens: 16 y 17 usan `num_ctx` 8192 (el mismo, para que Ollama no recargue el modelo al pasar de uno a otro). Lo ya clasificado con tax-v2 no se repite; para reclasificar el histórico (con aprobación): `SELECT mail.taxonomy_reclasificar_estimar();` da cuántos correos serían, y `UPDATE mail.settings SET value = 'vacios' WHERE key = 'taxonomia_reclasificar';` (o `'todos'`) los pone en la cola de 17, de los más recientes a los más antiguos; `'no'` lo para. Comparar versiones con el correo guardado, solo con agregados: `node scripts/evaluar-taxonomia.js --muestra 120 --salida <archivo.json>`.
- **tax-v4: Marketing solo si vende (#965, migración 060):** en tax-v3 «Marketing y promociones» hacía de comodín para el correo de marca o masivo (también en avisos de pagos, cuentas o empleo). tax-v4 completa «NO:» y «Señales:» en las 29 etiquetas, define Marketing como «el fin principal es que compres o contrates algo», añade el desempate 9 (Marketing solo con una señal de venta y nunca junto a Pagos, Facturas, Pedidos, Reservas, Suscripciones o Trabajo; ante la duda, Boletines, Notificaciones automáticas o nada) y «Validar» quita Marketing cuando llega con uno de esos contextos y lo deja solo con una señal de venta en el correo (las fuertes y de urgencia de `mail.promo_patterns`) o la categoría Promociones de Gmail; si no la hay, pasa a Boletines (o a Notificaciones automáticas si el remitente es automático). En Outlook, que no guarda cabeceras, el modelo recibe «Lista de correo: desconocida» y «Categoría de Gmail: no aplica» en vez de «no». Lo clasificado con tax-v3 se vuelve a clasificar solo (060) y 04 quita el Marketing erróneo por el camino de siempre.
  - **Notas de Apple** guardadas por IMAP en Gmail (cabecera `X-Uniform-Type-Identifier: com.apple.mail-note`, remitente la propia cuenta o vacío, fuera de la bandeja de entrada): van a `10 ARCHIVO Y CONTROL/Referencia futura` (la única regla con la que mailhub la pone) y no pasan por la IA.
  - **Reglas por remitente** (`mail.sender_rules`, datos de la base: los dominios del buzón nunca van al repo). Solo actúan si nada más da contexto al correo. `.\scripts\reglas-remitente.ps1 -Proponer` propone, por cuenta, la etiqueta mayoritaria de los dominios con al menos 5 correos clasificados y una mayoría ≥ 60 % (solo los que tienen algún «Sin clasificar»; `-Todos`, todos; `-Min` y `-Proporcion` cambian los umbrales de esa vez); `-Exportar` escribe un CSV con los dominios en `C:\Code\Davi\informes-mailhub\` (fuera de git) para revisarlas; `-Aplicar` las activa; `-Descartar -Id 12,15` o `-Activar -Id ...` una a una. Sin parámetros, solo conteos. Nunca webmail personal ni el dominio de la cuenta. Umbrales por defecto: `reglas_remitente_min` y `reglas_remitente_proporcion` en `mail.settings`.
- **Promociones disfrazadas de «gratis» (#871, migración 047):** un curso, una beca, un webinar o un recurso «gratis» que en realidad vende no es `Cursos gratis` ni `ia:curso-gratis`/`ia:herramienta-gratis` ni «gratis» en la guía: va a `08 …/Marketing y promociones` (y a `Candidato a papelera` si la cuenta lo tiene activado). Lo decide la base (`mail.email_is_promo`, nunca el modelo) con los patrones de `mail.promo_patterns` sobre asunto y cuerpo en minúsculas y sin tildes: basta una señal **fuerte** (`descuento_pct`: «50 % de descuento», «beca del 70 %»; `precio`: moneda o precio distinto de cero, «precio regular»; `cupon`; `pago_membresia`: membresía, plan de pago, «compra ahora», prueba gratuita que pasa a pago); la **débil** (`urgencia`: «últimas horas», «cupos limitados»...) solo cuenta en la categoría Promociones de Gmail; y un remitente promocional (regla `promo` de `mail.sender_rules`: al menos 3 «gratis» que venden y la mitad de sus «gratis», ajustes `promo_remitente_min` y `promo_remitente_proporcion`) manda sus correos a Marketing salvo evidencia fuerte de gratuidad sin señales fuertes (`gratis_fuerte`: «100 % gratis», «beca completa», «sin costo alguno»...). Una beca o un curso sin precio, sin pago y sin descuento sigue siendo `Cursos gratis`. Los prompts `int-v3` (16) y `est-v3` (guía) definen «gratuito» y su validación rechaza la cita de gratuidad que vende.
  - **Ajustar las palabras:** como superusuario, `UPDATE mail.promo_patterns SET regex = '...' WHERE senal = 'urgencia';` (o `activo = false`, o un `INSERT` con otra señal y su `fuerza`); una expresión inválida se rechaza. Después, `.\scripts\reglas-remitente.ps1 -RecalcularPromo` (vuelve a calcular las señales de todo el correo y los remitentes promocionales); 04 corrige las etiquetas en Gmail en las vueltas siguientes. Las copias de las señales fuertes en `prompts/*/validacion.js` solo filtran antes: si cambias mucho la tabla, sube la versión del prompt.
- **Esperando respuesta** queda manual: mailhub no importa los enviados (`-in:sent`), así que no sabe si estás esperando a alguien.
- **Etiquetas administradas:** `mail.gmail_managed_labels`. mailhub solo crea, pone, quita, colorea o borra las de esa lista; tus etiquetas (por ejemplo las que creaste a mano) no se leen ni se tocan. Si ya tenías una con el mismo nombre que una de la taxonomía, se usa esa.
- **Tope:** añadir, quitar, crear, colorear, comprobar y borrar etiquetas administradas (y crear filtros por la API) cuentan para `gmail_labels_daily_cap` (3000 en 24 h por cuenta); cualquier otra acción sigue con el freno de 300 y la regla del 50 %. Nunca se archiva, marca leído, borra un correo ni se reenvía. Destacados y con bandera: no se tocan.
- **Candidato a papelera, por cuenta:** ajuste `mail.accounts.gmail_trash_candidates`. Las cuentas Gmail que ya existían al aplicar la 035 lo tienen **desactivado** (en la primera cuenta, el usuario ya borró esos correos: queda pendiente); las cuentas nuevas lo tienen **activado** desde el primer día, también en su histórico. Desactivado: mailhub no crea ni pone `10 ARCHIVO Y CONTROL/Candidato a papelera` (tampoco en los filtros) y la etiqueta local `candidato-papelera` de 03 se conserva para los informes. Consultar: `.\scripts\candidato-papelera.ps1`; cambiar: `.\scripts\candidato-papelera.ps1 -Cuenta <id> -Activar` o `-Desactivar` (se aplica en la siguiente vuelta de 04, dentro del tope).
- **Buscar los candidatos a papelera en Gmail** (cuentas con el ajuste activado): `label:10-archivo-y-control-candidato-a-papelera -is:starred -is:important` (o pulsa la etiqueta en el panel izquierdo). Son solo una propuesta: decide tú.
- **Correos borrados en Gmail:** antes de etiquetar, y luego una vez al día, 04 hace un barrido barato por cuenta (`list_ids`: `users.messages.list` solo con ids, 500 por página) y marca en `mail.gmail_deleted` los correos de la base que ya no están en el buzón (borrados, en la papelera o en spam). También un 404 de Gmail sobre un correo lo marca. Sus datos locales se conservan (guía de estudio, informes); no se vuelve a hacer nada con ellos en Gmail, sus acciones pendientes se cancelan y ni esas ni los 404 cuentan para el freno ni para el tope. Si un barrido dejara fuera más del 60 % de los correos de la cuenta, no marca nada (`mail.gmail_sweeps.state = 'sospechoso'`) y se repite al día siguiente.
- **Vigilar:** `sql/conteos-colas.sql`: `gmail_categoria_NN` (correos con alguna etiqueta de cada categoría), `antiguas_aplicadas` y `antiguas_en_gmail` (llegan a 0 al terminar la migración), `taxonomia_ia_esperando`, `etiquetas_por_encolar`, `etiquetas_por_quitar` y `etiquetas_24h`.
- **Pausar:** `.\scripts\reglas-modo.ps1 -Pausar` para el etiquetado, el histórico y las reglas; `-Activar` lo reanuda. Lo ya encolado se ejecuta.
- **Volver a importar el `00`** (cambios del repo) sin perder la cuenta, la credencial ni el punto de lectura del trigger: `.\scripts\actualizar-00.ps1` (exporta de n8n, copia dirección, credencial y `staticData` al JSON del repo sin mostrarlos, importa, publica y reinicia n8n). Con `-ViaApi` no reinicia nada: actualiza y publica el workflow con la API pública del propio n8n (PUT y activate), que vuelve a registrar sus triggers al momento y conserva el punto de lectura actual; necesita una API key de n8n (Settings > n8n API) en `C:\Code\Davi\n8n-api-key.txt` o en `-ClaveApi`, fuera del repo (#904).

### Más cuentas Gmail (#797)

Cada cuenta extra tiene su propio workflow, `00 Mailhub Gmail cuenta N` (`mhGmailCuenta00N`), generado de la plantilla `workflows/00-mailhub-gmail-cuenta.json`: su trigger, `02`, `08`, `03`, su `04` (solo reserva las acciones de su cuenta) y su histórico. Lo común (adjuntos, antivirus, extracción, embeddings, resumen, la IA de 16 y 17 y `04 · Encolar etiquetas`, que recorre todas las cuentas en cada llamada, #859) lo sigue haciendo el `00` principal para todas las cuentas, sin duplicar trabajo. La taxonomía es la misma; el tope de etiquetas (3000/24 h), el freno (300/24 h) y el histórico (`mail.history_import`) son de cada cuenta. La dirección nunca va al repo: solo a la copia importada en n8n.

1. **Google Cloud:** si la app OAuth está *In production*, no hay que hacer nada. Si está en *Testing*, añade la cuenta nueva en *OAuth consent screen > Test users* (en *Testing*, el token caduca a los 7 días y habría que reconectar).
2. **Credencial en n8n:** en Edge (perfil Personal), `http://localhost:5678` > *Credentials* > *Add credential* > **Gmail OAuth2 API**. Nombre, por ejemplo, `Gmail account 2`; el mismo *Client ID* y *Client Secret* que la primera; en *Allowed HTTP Request Domains*, `gmail.googleapis.com`. *Sign in with Google* con la cuenta nueva y *Save*.
3. **Conectarla:** en PowerShell, en la carpeta del repo: `.\scripts\agregar-cuenta-gmail.ps1 -Credencial 'Gmail account 2'` (con `-WhatIf` lo comprueba todo en seco, sin pedir la dirección ni importar nada; si el nombre no coincide, lista las credenciales Gmail OAuth2 de n8n por su nombre y deja elegir). Pide la dirección sin mostrarla, comprueba que la credencial existe y que esa dirección no está ya en ningún workflow, importa y publica `mhGmailCuenta002` con esa credencial y esa dirección, y reinicia n8n.
4. **Qué queda publicado:** el `00` principal y el de la cuenta nueva; nada más. El histórico de la cuenta nueva empieza en unos 2 minutos (con las reglas activas) y su correo recibe la misma taxonomía. Progreso: `sql/conteos-colas.sql` (por `#id` de cuenta). Para parar todo: `.\scripts\reglas-modo.ps1 -Pausar`. Para actualizarlo después con la versión del repo: `.\scripts\actualizar-00.ps1 -Id mhGmailCuenta002`.

### Cuentas Outlook y Microsoft 365 (#893)

Cada cuenta Outlook.com o Microsoft 365 tiene su propio workflow, `00 Mailhub Outlook cuenta N` (`mhOutlookCta000N`), de la plantilla `workflows/00-mailhub-outlook-cuenta.json`: su trigger (Bandeja de entrada), las imágenes inline por Graph, `02`, `08`, `03`, su `04` por Graph y su histórico por Graph. Lo común lo sigue haciendo el `00` principal de Gmail. Necesita las migraciones 049 y 051.

**Tus carpetas no se tocan (#902):** en Outlook mailhub solo lee y pone o quita sus categorías 01–10 en la Bandeja de entrada. Nunca mueve, archiva, borra, reenvía, responde ni crea borradores, y nunca crea, renombra ni borra carpetas. Lo impiden tres barreras: la base, `03` y la lista blanca de Graph de `04`. Además lee cada 6 h un inventario de tus carpetas, solo nombres y totales. De las demás carpetas no guarda copia de ningún correo. Detalle y lista blanca exacta: [docs/setup-oauth.md, 2.5](setup-oauth.md#25-carpetas-intocables-y-lista-blanca-de-outlook-902-migración-051).

1. **Entra y credencial:** [docs/setup-oauth.md](setup-oauth.md), secciones 2.1 y 2.2 (permisos mínimos: `openid offline_access User.Read Mail.ReadWrite MailboxSettings.ReadWrite`, sin `Mail.Send`; *Allowed HTTP Request Domains* = `graph.microsoft.com`).
2. **Conectarla:** `.\scripts\agregar-cuenta-outlook.ps1 -Credencial '<nombre de la credencial>'` (con `-WhatIf`, en seco; `-Tipo m365` para una cuenta de trabajo). Qué esperar (histórico, categorías con colores, límites y diferencias con Gmail): [docs/setup-oauth.md, 2.4](setup-oauth.md#24-conectar-la-cuenta-a-mailhub-un-comando-893).
3. **Filtros:** los XML de la sección siguiente son solo de Gmail. mailhub no crea reglas de bandeja de Outlook (`messageRules`): las tuyas no se tocan.

### Filtros nativos de Gmail (#798)

Para que Gmail etiquete en el servidor al llegar, aunque mailhub esté parado. mailhub sigue haciendo lo que un filtro no puede: IA, `01 ACCIÓN`, Sin clasificar y las correcciones.

- **Generarlos:** `.\scripts\filtros-gmail.ps1 -Cuenta <id>` (el `#id` de `sql/conteos-colas.sql`). Escribe `C:\Code\Davi\informes-mailhub\filtros-gmail-<id>-<fecha>.xml` (fuera de git: lleva dominios de tu buzón) y muestra solo cuántos filtros hay por etiqueta. Criterios solo deterministas: `category:promotions`, `category:social`, `category:forums`, avisos de seguridad de Google y Microsoft, dominios de gobierno, bancos confirmados, dominios públicos conocidos (por ejemplo `from:(@plataforma-educativa.example OR …)`) y dominios de tu buzón con al menos 3 correos y un 90 % de ellos con la misma etiqueta. Nunca webmail personal (`gmail.com`, `outlook.com`…) ni el dominio de la cuenta. Cada filtro **solo aplica una etiqueta**: nunca archiva, marca leído, borra, reenvía, marca importante ni «nunca spam», y nunca pone `01 Urgente`, `Hoy` ni `Esta semana`.
- **Importarlos:** Gmail > ⚙ > *Ver todos los ajustes* > *Filtros y direcciones bloqueadas* > *Importar filtros* > *Elegir archivo* (el XML) > *Abrir archivo* > marca o no *Aplicar los filtros nuevos a las conversaciones existentes* > *Crear filtros*. Las etiquetas ya las ha creado mailhub con sus colores; si faltara alguna, la crea el import. Tus filtros no se modifican ni se borran. Para otra cuenta, el mismo script con su `-Cuenta`.
- **Por la API (`-ViaApi`):** prueba a crear un filtro con `users.settings.filters.create` desde `04`. Necesita el scope `https://www.googleapis.com/auth/gmail.settings.basic`, que la credencial *Gmail OAuth2 API* de n8n no pide (sus scopes son fijos): Gmail responde 403 y el script para sin reintentar. Para habilitarla habría que añadir ese scope en Google Cloud (*OAuth consent screen > Scopes*), crear en n8n una credencial *OAuth2 API* genérica con todos los scopes de Gmail más ese, reconectar la cuenta y ponerla en los nodos HTTP de `04`. Es más sencillo importar el XML.

**Volver al modo separado:** despublica el `00` y vuelve a publicar `02`, `03`, `08`, `09`, `10`, `12`, `13` y `14` (y `06` si lo despublicaste): desde la UI, o con `.\scripts\publicar-workflows.ps1` (publica `02`, `03`, `05`, `08`, `09`, `12` y `14`, y `10` y `13` si Tika y el antivirus responden) seguido de `docker compose restart n8n`. Después configura `01` y `04` (paso 3) y publica primero `04` y después `01` (paso 5). Nunca tengas publicados a la vez el `00` y `01` con la misma cuenta: el buzón se leería dos veces.

## Índice

0. [MVP: conectar una cuenta real](#0-mvp-conectar-una-cuenta-real)
1. [Requisitos previos](#1-requisitos-previos)
2. [Arranque, migraciones y comprobación de salud](#2-arranque-migraciones-y-comprobación-de-salud)
3. [Conectar las cuentas y primera ingesta](#3-conectar-las-cuentas-y-primera-ingesta)
4. [Checklist de verificación por funcionalidad](#4-checklist-de-verificación-por-funcionalidad)
5. [Riesgos conocidos, límites y rollback](#5-riesgos-conocidos-límites-y-rollback)
6. [Privacidad: qué sale del equipo](#6-privacidad-qué-sale-del-equipo)
7. [Qué no está en develop](#7-qué-no-está-en-develop)

---

## 1. Requisitos previos

### 1.1 Software

| Requisito | Para qué | Cómo comprobarlo |
| --- | --- | --- |
| Docker Desktop con WSL2 | Todo el stack | `docker compose version` |
| Windows PowerShell 5.1 o superior | Scripts de `scripts/` | `$PSVersionTable.PSVersion` |
| Driver NVIDIA de Windows (opcional) | Ollama con GPU (perfil `ai`) | `nvidia-smi` en Windows |
| Node.js (opcional) | Solo `node scripts/validate-workflows.js` | `node --version` |

Perfiles de `docker-compose.yml`. Sin perfil solo arrancan `postgres` y `n8n`. `postgres` usa la imagen `mailhub-postgres:17-pgvector0.8.7` (`postgres:17-alpine` con pgvector, [#83](https://github.com/CPH4-Laps/Integrator/issues/83)), que compose construye la primera vez: unos 30 s con Internet, para los paquetes de Alpine y el `git clone` de pgvector desde GitHub.

| Perfil | Servicios | Notas |
| --- | --- | --- |
| `ai` | `ollama` (y `ollama-permisos`, que ajusta los permisos del volumen y termina) | Reserva la GPU NVIDIA. Sin GPU no arranca, pero Postgres y n8n no dependen de él. Sin salida a Internet (red interna `ollama_net`, #334): los modelos se descargan con `.\scripts\descargar-modelo.ps1`. |
| `av` | `freshclam`, `clamd`, `clamav-rest` | Antivirus. La primera vez descarga unos 113 MB de firmas. `clamd` usa alrededor de 1 GiB de RAM. |
| `tika` | `tika` | Extracción de texto. Hasta 2,5 GiB de RAM; en reposo, unos 200 MiB. |

### 1.2 Credenciales OAuth (sin secretos en el repo)

Sigue [docs/setup-oauth.md](setup-oauth.md). En resumen:

- **Google:** una app OAuth (*Web application*) con la Gmail API habilitada, publicada en **In production**. Si se queda en *Testing*, los tokens caducan a los 7 días.
- **Microsoft (Outlook personal y M365):** un *App registration* multitenant y para cuentas personales, con los permisos delegados `openid offline_access User.Read Mail.ReadWrite Mail.Send MailboxSettings.Read`. **Apunta la fecha de caducidad del client secret.**
- URL de redirección de las dos: `http://localhost:5678/rest/oauth2-credential/callback`. Abre n8n siempre en `http://localhost:5678`, no en `127.0.0.1`.
- **M365 corporativo:** puede pedir consentimiento del administrador (`AADSTS65001`) y su correo queda copiado en tu Postgres local. Confirma antes que lo permita la política de tu empresa.

El *Client ID* y el *Client secret* se pegan **solo** en las credenciales de n8n, que las guarda cifradas con `N8N_ENCRYPTION_KEY`. No los pongas en `.env` ni en ningún archivo del repo.

### 1.3 `.env` a partir de `.env.example`

Si no existe `.env`:

```powershell
.\scripts\new-env.ps1
```

Copia `.env.example` y rellena con valores aleatorios los secretos vacíos (`N8N_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`, `MAIL_APP_PASSWORD`, `MAIL_READER_PASSWORD` y `MCP_BEARER_TOKEN`). Si `.env` ya existe, no lo toca. **No uses `-Force` con un stack que ya tiene credenciales:** cambiar `N8N_ENCRYPTION_KEY` deja inservibles las credenciales guardadas.

Para comprobar que no falta ninguna variable **sin mostrar los valores**:

```powershell
# Qué variables tienen valor (no imprime ningún valor)
Get-Content .env | ForEach-Object { if ($_ -match '^([A-Z0-9_]+)=(.*)$') { '{0}: {1}' -f $Matches[1], $(if ($Matches[2].Trim()) { 'con valor' } else { 'VACIA' }) } }
# Variables de .env.example que faltan en .env (sin salida = ninguna)
$ej = Get-Content .env.example | ForEach-Object { if ($_ -match '^([A-Z0-9_]+)=') { $Matches[1] } }
$real = Get-Content .env | ForEach-Object { if ($_ -match '^([A-Z0-9_]+)=') { $Matches[1] } }
Compare-Object $ej $real
```

Resultado esperado: todas con valor, salvo que quieras dejar alguna opcional con su valor por defecto, y `Compare-Object` sin salida. `.env` está en `.gitignore`: nunca lo subas ni lo pegues en un issue.

### 1.4 Copia de seguridad

Si ya tienes el stack con datos, haz la copia con el stack en marcha antes de nada:

```powershell
docker compose start      # solo si estaba parado: arranca los contenedores existentes sin recrearlos
.\scripts\backup.ps1
```

Si el stack estaba parado, no lo arranques con `docker compose up -d`: con el `docker-compose.yml` de `develop`, `up -d` recrea `postgres` con la imagen de pgvector antes de que hayas hecho la copia. Si los contenedores ya no existen (por un `docker compose down`), `up -d` es la única forma de arrancar: según [docs/postgres-pgvector.md](postgres-pgvector.md) no se pierden datos, pero no queda copia previa, así que haz la copia justo después.

En una instalación nueva no hay nada que copiar: haz la primera copia después del bootstrap (sección 2) y antes de publicar `01`.

- Guarda la base completa (bandeja y datos de n8n: workflows y credenciales cifradas) en `backups\mailhub-<fecha>.sql`, en UTF-8 sin BOM, y comprueba el `sha256` en los dos lados. Con `-Path backups\<nombre>.dump` usa el formato comprimido (el de la copia diaria), que comprueba con `pg_restore -l` y leyéndolo entero.
- **No guarda el historial de ejecuciones de n8n** ([#885](https://github.com/CPH4-Laps/Integrator/issues/885)): las tablas `execution_*` van con su esquema pero sin filas (son las ejecuciones de 48 h, ~1,8 GB). Al restaurar, n8n arranca sin ejecuciones guardadas; workflows, credenciales, ajustes y todo el esquema `mail` sí se restauran. `-ConEjecuciones` hace la copia completa.
- **Guarda también una copia de `.env` fuera del equipo.** Sin `N8N_ENCRYPTION_KEY`, las credenciales de la copia no se pueden descifrar.
- Puedes guardar su salida en un log (`*> log.txt`, `Tee-Object`): desde [#229](https://github.com/CPH4-Laps/Integrator/issues/229), `backup.ps1` y `restore.ps1` funcionan igual con la salida redirigida.
- No uses `pg_dump ... > archivo` en PowerShell 5.1: escribe UTF-16 y estropea los acentos (#165).
- `backups/` está en `.gitignore`.
- La copia **no incluye** el volumen `mail_files`, donde están los adjuntos guardados (sección 5.5).

---

## 2. Arranque, migraciones y comprobación de salud

### 2.1 Orden de arranque

```powershell
# 0. Solo si ya tenías el stack con datos y postgres:17-alpine (y la copia de la sección 1.4 hecha):
#    cambia a la imagen con pgvector sobre el mismo volumen, con copia previa y recuento de filas.
.\scripts\pasar-a-pgvector.ps1

# 1. Antivirus y Tika primero (levanta también postgres y n8n). Espera a que freshclam, clamd,
#    clamav-rest y tika estén en healthy: el bootstrap solo publica 10 y 13 si Tika y clamav-rest responden.
docker compose --profile av --profile tika up -d
docker compose --profile av --profile tika ps

# 2. Migraciones, credenciales internas y workflows. -WithAI levanta Ollama y descarga OLLAMA_MODEL.
.\scripts\bootstrap.ps1 -WithAI          # sin GPU: .\scripts\bootstrap.ps1

# 3. Token MCP para Cursor (variable de usuario MAILHUB_MCP_TOKEN). Reinicia Cursor después.
.\scripts\set-mcp-token.ps1
```

**Paso 0, stack con datos de antes de #83.** Hazlo antes de cualquier `docker compose up -d` o `bootstrap.ps1`. Para saber qué imagen usa: `docker compose images postgres` (`postgres` `17-alpine` es la antigua; `mailhub-postgres` `17-pgvector0.8.7`, la nueva). `pasar-a-pgvector.ps1` necesita `postgres` en marcha y pide confirmación. Para n8n, cuenta las filas, guarda en `backups\` un `pg_dumpall` del cluster y la copia de `backup.ps1`, construye la imagen si falta, recrea `postgres` sobre el mismo volumen, vuelve a contar las filas (se detiene si no coinciden) y vuelve a arrancar n8n. Si falla, deja n8n parado y dice cómo volver atrás. Mientras no esté aplicada la migración 003 (que aún no está en `develop`), `.\scripts\pasar-a-pgvector.ps1 -VueltaAtras` vuelve a `postgres:17-alpine`. Detalles en [docs/postgres-pgvector.md](postgres-pgvector.md). En una instalación nueva no hace falta: el paso 1 construye la imagen.

Si levantas `av` o `tika` después del bootstrap, o aún no respondían, el bootstrap deja `10` y `13` **sin publicar** con un aviso y sigue. Para publicarlos cuando ya respondan:

```powershell
.\scripts\publicar-extraccion.ps1      # 10, si Tika responde
.\scripts\publicar-orquestador.ps1     # 13, si clamav-rest responde
docker compose restart n8n
```

Lo que hace `bootstrap.ps1`, en este orden:

1. `docker compose up -d` (con `--profile ai` si pasas `-WithAI`) y espera a que `http://localhost:5678/healthz` responda, hasta 3 minutos.
2. Da al usuario `node` la propiedad de `/home/node/.n8n-files` (volumen `mail_files`).
3. Ejecuta `scripts/migrate.ps1`: aplica las migraciones pendientes. Si la bandeja ya tiene correos, antes hace una copia en `backups\mailhub-<fecha>-antes-de-<migración>.sql`.
4. Crea las credenciales internas: Postgres `mail_app` y `mail_reader`, Bearer del MCP y Ollama. **No crea las de Gmail ni Outlook.**
5. Importa todos los workflows de `workflows/` y publica `02`, `03`, `05`, `08`, `09` y `14`.
6. Activa el modo estricto de reenvío si el pipeline de adjuntos está completo (`modo-estricto.ps1 -Activar -SiProcede`).
7. Publica `10` si Tika responde (`publicar-extraccion.ps1`) y `13` si `clamav-rest` responde (`publicar-orquestador.ps1`). Si el servicio está arrancando, cada uno reintenta hasta 60 s. Si no responde, lo deja sin publicar con un aviso y sigue; nunca despublica. Después reinicia n8n.
8. Con `-WithAI`, descarga el modelo (`qwen3.5:4b` por defecto, unos 3,3 GB) con `descargar-modelo.ps1`, que da salida a Internet a Ollama solo mientras dura la descarga.

> **Reimportar pisa tus cambios.** Volver a ejecutar `bootstrap.ps1` sobrescribe los workflows editados en la UI, incluidas las cuentas que configures en `01` y `04`. Después de conectar las cuentas, exporta antes esos workflows o usa `.\scripts\bootstrap.ps1 -SkipWorkflows`, que solo actualiza las credenciales internas.

Levantar los perfiles `av` o `tika` puede recrear el contenedor de n8n, y el primer `--profile ai up -d` tras #334 recrea los de n8n y Ollama. Los datos están en volúmenes y se conservan.

### 2.2 Migraciones

```powershell
.\scripts\migrate.ps1 -List    # solo muestra el estado; no cambia nada
```

Resultado esperado en `develop`:

```text
aplicada   001-adjuntos
aplicada   002-extracciones
aplicada   004-antivirus-reenvios
aplicada   005-modo-estricto-reenvios
aplicada   006-extraccion-tika
aplicada   007-escanear-inline-filtradas
aplicada   010-aviso-reenvios-retenidos
aplicada   012-lector-batch-runs
```

Las demás están en PR abiertos, **pendientes de fusionar** (sección 7): `003` (trozos con pgvector, [#406](https://github.com/CPH4-Laps/Integrator/pull/406)), `008` ([#310](https://github.com/CPH4-Laps/Integrator/pull/310)), `009` ([#363](https://github.com/CPH4-Laps/Integrator/pull/363)) y `011` ([#376](https://github.com/CPH4-Laps/Integrator/pull/376)). Si alguna se fusiona antes de la prueba, `-List` la mostrará como pendiente. Para aplicar las pendientes: `.\scripts\migrate.ps1`. Cada una se aplica en una transacción: si falla, no queda nada a medias.

En una base con datos, al aplicar la `007` ([#291](https://github.com/CPH4-Laps/Integrator/issues/291)) los `forward` pendientes de correos con imágenes inline `skipped` sin escanear (las que dejaba `08` antes de #291) pasan a `error: bloqueado: adjuntos inline sin escanear`, con una alerta `antivirus`.

### 2.3 Comprobaciones de salud

| Paso | Resultado esperado | Dónde mirarlo |
| --- | --- | --- |
| `Invoke-WebRequest http://localhost:5678/healthz -UseBasicParsing` | `200` y `{"status":"ok"}` | Consola |
| `docker compose --profile ai --profile av --profile tika ps` | `postgres` en `healthy`; `n8n` en `Up`; `freshclam`, `clamd`, `clamav-rest` y `tika` en `healthy`; `ollama` en `Up` | Consola. La primera vez, ClamAV tarda unos 40 s en estar sano. |
| `.\scripts\modo-estricto.ps1` (sin parámetros solo consulta) | `Modo estricto de reenvio: on (bloqueo tras 60 min esperando a 08)` | Consola. Si dice `off`, `-Activar` explica qué falta. |
| `.\scripts\reenvios.ps1` (sin parámetros solo consulta) | `Reenvios automaticos: desactivados (por defecto, D35). Ninguna regla reenvia correos.` | Consola. Si falta la migración 023, lo dice: aplícala con `.\scripts\migrate.ps1`. |
| `docker compose exec -T n8n n8n list:workflow --active=true` | Además de `02`, `03`, `05`, `08`, `09` y `14 Retención de adjuntos`, aparecen `10 Extraer contenido de adjuntos` y `13 Orquestador de lotes` | Consola. Si faltan, sección 2.1. |
| Opcional, antes de conectar cuentas: `.\scripts\fake-mail\fixtures-91.ps1` y después `docker compose exec -T -e N8N_RUNNERS_BROKER_PORT=5690 n8n n8n execute --id=mhPruebaAdjunt91` | `91 Prueba de adjuntos` inyecta 8 casos fake en la cuenta desactivada `fake.adjuntos@example.test` y termina con un resumen Pasa/Falla por caso | Consola. Necesita el perfil `av`. Llama a `09`, que en el stack real también escanea los adjuntos `pending` que haya. Limpieza en [tests/fixtures/README.md](../tests/fixtures/README.md#workflow-91-prueba-de-adjuntos). |
| Workflow **`90 Prueba sin cuentas`** > *Execute workflow* | Inserta 4 correos de ejemplo en `demo.*@example.test`, aplica las reglas y desactiva esas cuentas | Consulta 2.4 |
| `docker compose exec ollama nvidia-smi` | Aparece la GPU (por ejemplo, la RTX 4050 Laptop) con su VRAM | Consola |
| Tras una pregunta al chat del `06`: `docker compose exec ollama ollama ps` | `qwen3.5:4b` con `PROCESSOR` = `100% GPU` | Consola |
| `.\scripts\gpu-estado.ps1` | VRAM y temperatura por debajo de 5,5 GiB y 85 °C (código de salida 0) | Consola |

Si `docker ps` muestra contenedores `mailhub-pruebas-*` o `mailhub-prueba-*`, son del entorno de pruebas ([#396](https://github.com/CPH4-Laps/Integrator/issues/396), README «Entorno de pruebas compartido»), no de tu stack: no cuentan en estas comprobaciones y no hay que tocarlos.

### 2.4 Cómo ejecutar las consultas SQL (solo lectura)

Todas las consultas de esta guía, salvo E-2 (que lo indica), se ejecutan con el rol **`mail_reader`**, que solo puede leer. Su única escritura posible es encolar borradores con `mail.request_draft`, y estas consultas no la usan.

```powershell
docker compose exec -T postgres psql -U mail_reader -d n8n -c "SELECT * FROM mail.list_accounts();"
# o una sesión interactiva:
docker compose exec postgres psql -U mail_reader -d n8n
```

(`n8n` es el valor por defecto de `POSTGRES_DB`; cámbialo si lo modificaste en `.env`.)

`mail_reader` **no** puede leer `mail.settings`, `mail.attachment_parts`, `mail.av_service` ni las columnas `storage_path`, `sha256`, `extracted_text` y `av_scanned_at` de `mail.attachments`. Es intencionado: el modo estricto se consulta con `modo-estricto.ps1`, los reenvíos automáticos con `reenvios.ps1` y el texto extraído, como se explica en la sección 4.5. Desde la migración 012 ([#366](https://github.com/CPH4-Laps/Integrator/issues/366)) sí puede leer `mail.batch_runs` (consulta B-1, sección 4.4).

Resultado del workflow 90 (comprobado con el stack local):

```sql
SELECT e.account, left(e.subject, 40) AS asunto, e.tags,
       (SELECT string_agg(a.action || ':' || a.status, ', ' ORDER BY a.id) FROM mail.actions a WHERE a.email_id = e.id) AS acciones
  FROM mail.emails e
 WHERE e.account LIKE 'demo.%@example.test'
 ORDER BY e.id;
```

| account | asunto | tags | acciones |
| --- | --- | --- | --- |
| `demo.gmail@example.test` | Factura #123 de octubre | `{factura}` | `add_labels:pending` |
| `demo.outlook@example.test` | Novedades de la semana | `{boletin}` | *(ninguna: `boletines` solo etiqueta)* |
| `demo.m365@example.test` | Extracto disponible | `{reenviado}` | *(ninguna: M365 no reenvía)* |
| `demo.gmail@example.test` | Extracto disponible | `{reenviado}` | *(ninguna: `reenvio-ejemplo` ya no reenvía y los reenvíos están desactivados, D35)* |

`90` no deja ninguna acción `forward`. Las acciones se quedan en `pending` para siempre porque las cuentas demo están desactivadas: `04` nunca las toma. Ejecutar 90 otra vez no duplica nada. Para borrar estos datos antes de la prueba real, usa el bloque SQL de la sección «Probar sin cuentas reales» del [README](../README.md#probar-sin-cuentas-reales). Ese bloque escribe, así que se ejecuta con `psql -U n8n`.

---

## 3. Conectar las cuentas y primera ingesta

### 3.1 Pasos comunes

1. Abre <http://localhost:5678> y crea tu usuario local de n8n.
2. Crea una credencial por cuenta (*Credentials > Add credential*), según [docs/setup-oauth.md](setup-oauth.md):
   - Gmail: **Gmail OAuth2 API**, sin *Custom Scopes*.
   - Outlook y M365: **Microsoft Outlook OAuth2 API**, con *Custom Scopes* = `openid offline_access User.Read Mail.ReadWrite Mail.Send MailboxSettings.Read` y *Use Shared Mailbox* desactivado.
   - **Allowed HTTP Request Domains** = *Specific Domains* con `gmail.googleapis.com` (Gmail) o, si la credencial de Microsoft lo muestra, `graph.microsoft.com` (Outlook y M365); o *All* (#762). Ese ajuste de n8n solo se aplica en los nodos **HTTP Request**, que son los que ejecutan las acciones (`HTTP: ...` de `04`) y listan el histórico (`Histórico · Listar página` del `00`); el trigger y el nodo Gmail no lo miran. Con *Specific Domains* sin dominios o con *None*, esos nodos fallan sin llegar a enviar nada: `No allowed domains specified. Configure allowed domains or change restriction setting.` o `This credential is configured to prevent use within an HTTP Request node`.
3. En **`01 Ingesta de correo`**, por cada cuenta (hay tres filas de ejemplo, una de Gmail, una de Outlook y una de M365; renómbralas o bórralas):
   - En el trigger, elige la credencial.
   - En el nodo `Cuenta: ...`, escribe la dirección real en `_account`, **en minúsculas**, y `_account_kind`: `personal` o `m365`.
   - **No quites** `Download Attachments` del trigger ni `_attachments_downloaded = true` del nodo `Cuenta`. Sin ellos, `02` no llama a `08` y el modo estricto retiene y después bloquea los reenvíos con adjuntos.
4. En **`04 Ejecutor de acciones`**, en el Switch `Por cuenta`, añade una salida con la dirección exacta. Copia un nodo `HTTP: ...` del mismo proveedor, elige la credencial y conéctalo a `Resultado`. Si una cuenta no tiene nodo, sus acciones acaban en error `sin nodo HTTP`.
5. Publica (*Publish*) **primero `04` y después `01`**. Si editas un workflow publicado, vuelve a pulsar *Publish*.

### 3.2 Particularidades por tipo de cuenta

| Tipo | Trigger y filtro | `_account_kind` | Reenvío | Particularidades |
| --- | --- | --- | --- | --- |
| Gmail | `Gmail Trigger`, cada 2 min, hasta 25 por consulta, `-in:sent -in:chats` | `personal` | Solo si activas los reenvíos (D35). Sale como **texto plano sin adjuntos**. | Etiquetas propias por **ID** (`Label_...`); `IMPORTANT` y `STARRED` valen tal cual. |
| Outlook personal | `Microsoft Outlook Trigger`, cada 2 min, solo **Bandeja de entrada** | `personal` | Solo si activas los reenvíos (D35). Reenvío nativo de Graph **con adjuntos**. | Al archivar, el mensaje cambia de id: el archivado siempre va el último. |
| M365 | Igual que Outlook | **`m365`** | **Nunca.** | Requiere que la política de la empresa lo permita. Puede pedir consentimiento del administrador. |

### 3.3 Qué esperar en la primera ingesta

- **El modo separado no importa el histórico.** Solo entra el correo que llegue **después** de publicar `01`. Una bandeja con miles de correos no se procesa de golpe. El `00` (una cuenta Gmail) sí lo importa, por lotes y sin hacer saltar el freno (modo todo en uno, `Histórico`, #759).
- La cuenta aparece en `mail.accounts` con el **primer correo** que entra (no al publicar). Hasta entonces, `listar_cuentas` no la muestra.
- **Comprueba el `kind` en cuanto entre el primer correo** (consulta I-1). `mail.upsert_email` crea la cuenta solo la primera vez: si `_account_kind` estaba mal, corregirlo después en `01` no cambia la fila. En ese caso, despublica `01`, corrige la fila con `psql -U n8n` (`UPDATE mail.accounts SET kind = 'm365' WHERE address = '<dirección>';`), revisa con la consulta R-3 que no haya reenvíos pendientes de esa cuenta y vuelve a publicar.
- Los correos tardan hasta 2 minutos en aparecer y las acciones (etiquetas, leído, archivado y borradores) hasta 1 minuto más, porque `04` se ejecuta cada minuto.
- **Ningún correo se reenvía** (D35): con los reenvíos desactivados, que es el valor por defecto, las reglas con `forward_to` etiquetan y avisan, pero no encolan ningún `forward`. Si un `03` antiguo, o una regla editada a mano, encola uno, `04` no lo envía: queda en `error: bloqueado: reenvíos desactivados (D35)` con una alerta `reenvios_desactivados` (sección 4.3).
- Outlook no ve lo que tus reglas de Outlook muevan fuera de la Bandeja de entrada.
- Las reglas de `03` **solo etiquetan** (fase A, #677): no marcan como leído, no archivan, no mueven ni borran. En el buzón real solo ponen `IMPORTANT`/`Facturas` (`facturas`) y `Mailhub-revisar` (redes y apps; en Gmail, solo si configuras su ID). Los destacados (Gmail) y los marcados con bandera (Outlook) no se tocan nunca.

**Correos de prueba sugeridos.** Envíalos desde otra cuenta tuya, con contenido inocuo:

| Correo | Para comprobar |
| --- | --- |
| Texto sin adjuntos | Ingesta básica, `has_attachments = false` |
| Con un PDF adjunto no sensible | `has_attachments = true`, adjunto guardado, antivirus y Tika |
| Con solo una imagen inline (por ejemplo, una firma con logo) | `has_attachments = false` (D2); en Outlook, el riesgo de #127 |
| Asunto con «factura» | Regla `facturas` |
| El mismo correo a dos de tus cuentas | Una fila por cuenta, sin duplicados dentro de cada cuenta |

---

## 4. Checklist de verificación por funcionalidad

Formato: **paso → resultado esperado → dónde mirarlo**. Las consultas (I-1, R-1, …) van debajo de cada tabla y se ejecutan como `mail_reader` (sección 2.4). Para verlo todo de una vez, `.\scripts\diagnostico.ps1` (sección 0, paso 6) resume estas comprobaciones e indica qué consulta mirar en cada `AVISO` o `FALLO`.

### 4.1 Ingesta y dedupe

| Paso | Resultado esperado | Dónde mirarlo |
| --- | --- | --- |
| Publicar `01` y esperar a que lleguen correos nuevos | Cada cuenta aparece con su `provider`, su `kind` correcto y `enabled = true` | I-1 |
| Esperar varios ciclos de 2 min | Los correos entran una sola vez | I-2: 0 filas |
| Enviar el mismo correo a dos cuentas | Una fila en cada cuenta (la clave única es proveedor + cuenta + id de mensaje) | I-3 |
| Correo con PDF / sin adjuntos / con solo inline | `has_attachments`: `true` / `false` / `false` | I-3 |
| Revisar las ejecuciones fallidas | Ninguna de `01` ni de `02` | n8n > *Executions* (filtra por estado *Error*). Desde #817 también se guardan las correctas, 48 h. |

```sql
-- I-1: cuentas, tipo y volumen
SELECT * FROM mail.list_accounts();

-- I-2: duplicados (debe devolver 0 filas en las dos)
SELECT provider, account, message_id, count(*) FROM mail.emails GROUP BY 1, 2, 3 HAVING count(*) > 1;
SELECT account, internet_message_id, count(*) FROM mail.emails
 WHERE internet_message_id IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1;

-- I-3: últimos correos
SELECT id, account, left(subject, 50) AS asunto, has_attachments, received_at
  FROM mail.emails ORDER BY id DESC LIMIT 20;
```

### 4.2 Reglas

Las reglas de ejemplo de `03 Reglas`, por orden (gana la primera que coincide):

| Regla | Condición | Acciones |
| --- | --- | --- |
| `marcados-por-usuario` | Destacado en Gmail (`STARRED`) o con bandera en Outlook | **Ninguna**: el resto de reglas no lo ve, **tampoco `banco-sospechoso`**: un destacado que imita a un banco no recibe alerta |
| `banco-sospechoso` | No es de un dominio de la lista de bancos, pero lo imita: la marca en el dominio o en el nombre visible, 1–2 letras de diferencia, tildes o eñes (`bancofictício`), letras de otros alfabetos (cirílico, griego), dígitos por letras, punycode (`xn--`) o un remitente vacío, sin `@` o mal formado que cita al banco | Etiqueta `sospechoso-banco` y alerta (nunca `banco`) |
| `seguridad-cuentas` | Códigos de verificación, inicios de sesión, cambios de contraseña, 2FA | Etiqueta `seguridad` y alerta (sin el código: ver abajo) |
| `banco` | Dominio o subdominio **exacto** de un banco de `config/reglas-correo.json`, comparado en ASCII (minúsculas y sin punto final). Un dominio con tildes, eñes, letras de otros alfabetos o etiquetas `xn--` **nunca** lo es. Los de estado `probable` (`colpatria.com`, `fundaciongruposocial.co`, `nequi.com`) no cuentan ni como banco ni como sospechoso hasta confirmarlos con la cuenta real | Etiqueta `banco` (sin archivar hasta verificar la autenticación del remitente) |
| `facturas` | Asunto con «factura», «invoice» o «cuenta de cobro» | Etiqueta local `factura`, alerta, `IMPORTANT` en Gmail y categoría `Facturas` en Outlook |
| `reenvio-ejemplo` | Remitente `@banco.example.test` | Etiqueta `reenviado` y alerta. **No reenvía**: `forward_to` está vacío (D35) |
| `banco-posible` | Remitente con aspecto bancario (banco, bank, cooperativa, tarjeta…) y asunto de extracto, pago o transferencia, fuera de la lista | Etiqueta `banco-posible` y alerta para que añadas el dominio |
| `redes-sociales` | Dominio de una red social de la lista o categoría social de Gmail, **sin adjuntos** | Etiquetas `candidato-papelera` y `redes`; `Mailhub-revisar` en el buzón |
| `apps-notificaciones` | Dominio de una app de la lista, o `notifications@`/`alertas@`… con `List-Unsubscribe`, **sin adjuntos** | Etiquetas `candidato-papelera` y `apps`; `Mailhub-revisar` en el buzón |
| `promociones` | Categoría de promociones de Gmail, `Precedence: bulk` o `List-Unsubscribe` con asunto comercial, **sin adjuntos** | Etiquetas `candidato-papelera` y `promocion` |
| `boletines` | Remitente con `newsletter`, `noreply` o `no-reply` | Etiqueta `boletin` (no marca leído ni archiva) |

`Mailhub-revisar` es una categoría en Outlook. En Gmail hace falta el **ID** de la etiqueta: créala en Gmail y pon su `Label_...` en `gmail_etiqueta_revisar` (sección 4.2.1); mientras esté vacío, en Gmail solo queda la etiqueta local. Los correos del histórico (#651) solo reciben etiquetas locales, nunca alertas ni acciones.

Antisuplantación (#691):

- El nodo Gmail de n8n entrega los dominios `xn--` ya decodificados (`bancofictício`). Por eso `03` pasa el dominio a su forma ASCII antes de comparar y nunca quita tildes para dar confianza. En la alerta, un dominio así sale también en ASCII: `(en ASCII: xn--…)`.
- Umbral de parecido con una marca: con 4 letras, solo si el dominio la contiene. Con 5 a 9 (`nequi`, `movii`, `davivienda`), a 1 cambio: una letra cambiada, añadida o quitada, o dos vecinas intercambiadas. Con 10 o más, a 2 cambios.
- La marca se busca en todas las etiquetas del dominio menos el TLD. El último trozo solo se descarta si es un TLD conocido (los de 2 letras y los genéricos habituales, como `com` o `test`). Un dominio sin TLD (`avisos@davivienda`) o con la marca como último trozo (`avisos@seguridad.nequi`) también alerta (#715).
- Las palabras de `parecidos_legitimos` (`movil`, `movie`) no alertan aunque estén a 1 cambio de una marca corta. Añade ahí las que den falsas alertas; si contienen la marca, alertan igual.
- Las alertas de `banco-sospechoso`, `seguridad-cuentas` y `banco-posible` no llevan códigos. En el asunto y en el remitente, 4 o más dígitos salen como `••••`, también con espacios, puntos o guiones entre ellos (`482.915`). Las alertas se ven por MCP (`alertas_recientes`).

| Paso | Resultado esperado | Dónde mirarlo |
| --- | --- | --- |
| Recibir un correo con «factura» en el asunto | `tags = {factura}`, alerta `facturas` y acción `add_labels` → `done` | R-1, R-2, R-3, y en el buzón: marcador de importante en Gmail o categoría `Facturas` en Outlook |
| Recibir un boletín | `tags = {boletin}`, sin acciones: sigue sin leer en la bandeja de entrada | R-1, R-3 |
| Destacar (Gmail) o marcar con bandera (Outlook) antes de que entre una promoción | Sin etiquetas ni acciones | R-1, R-3 |
| Recibir una notificación de una red social | `tags = {candidato-papelera,redes}` y `add_labels` (`Mailhub-revisar`) → `done` | R-1, R-3 |
| Una acción falla | `status = error` con `last_error`; se reintenta hasta 3 veces, cada 5 minutos | R-4 |
| Alertas desde Cursor | `alertas_recientes` muestra las mismas alertas que R-2 | MCP (sección 4.7) |

```sql
-- R-1: correos etiquetados por reglas
SELECT id, account, left(subject, 50) AS asunto, tags FROM mail.emails WHERE tags <> '{}' ORDER BY id DESC LIMIT 20;

-- R-2: alertas
SELECT id, rule, left(message, 80) AS mensaje, created_at FROM mail.notifications ORDER BY id DESC LIMIT 20;

-- R-3: cola de acciones
SELECT id, account, action, rule, source, status, attempts, left(last_error, 60) AS error
  FROM mail.actions ORDER BY id DESC LIMIT 30;

-- R-4: acciones con error
SELECT id, account, action, attempts, last_error, updated_at FROM mail.actions WHERE status = 'error' ORDER BY id DESC;
```

Para editar una regla, cambia el Switch `Clasificar` y su nodo `Acciones: ...` en `03` y vuelve a publicar. `forward_to`, `add_labels_gmail` y `add_labels_outlook` son listas; `mark_read` y `archive`, booleanos. Las listas de bancos, redes y apps están en `config/reglas-correo.json`: tras editarlo, `node scripts/reglas-config.js` las copia en el nodo `Preparar datos` (y `validate-workflows.js` avisa si no coinciden).

#### 4.2.1 Aplicar la fase A en tu `03` publicado (a mano, sin reimportar)

Si tu `03` es anterior a #677, aplícalo desde la interfaz de n8n (<http://localhost:5678>):

1. **Copia de seguridad:** abre `03 Reglas` y, en el menú `⋯`, *Download*. Guarda el archivo fuera del repo.
2. **Cambio inmediato en `boletines`** (vale aunque no hagas el resto): abre el nodo `Acciones: boletines` y pon `mark_read` y `archive` en **false**. Guarda y pulsa *Publish*. Desde ese momento los boletines solo se etiquetan.
3. **Reglas nuevas:** en el canvas de `03`, selecciona todo (`Ctrl+A`) y bórralo (`Supr`). Abre `workflows/03-reglas.json` del repo (de `develop`, ya fusionado), copia **todo** su contenido y pégalo en el canvas (`Ctrl+V`). Las credenciales Postgres tienen id fijo y se enlazan solas.
4. **Compara lo pegado con la copia del paso 1** (ábrela en un editor de texto) y vuelve a poner a mano lo tuyo. **No pulses *Publish* hasta terminar este paso.**
   - **Reglas del Switch `Clasificar`:** las salidas que añadiste tú, con sus condiciones, en la misma posición respecto a las de la fase A (gana la primera que coincide). Conecta cada una a su nodo `Acciones: ...`.
   - **Etiquetas de Gmail:** los IDs `Label_...` que tenías en `add_labels_gmail` de cada `Acciones: ...` (los IDs de sistema como `IMPORTANT` vienen ya en el archivo).
   - **Categorías de Outlook:** los nombres en `add_labels_outlook` de cada `Acciones: ...`.
   - **Reenvíos:** **no los repongas**. El `03` de `develop` no reenvía en ninguna regla (#688, D35: `reenvio-ejemplo` tiene `forward_to` vacío). Si tu copia tenía direcciones en algún `forward_to` (por ejemplo `contabilidad@example.test` en `reenvio-ejemplo`, si tu `03` es anterior a #688), déjalas fuera: comprueba que todos los `forward_to` quedan en `[]`.
   - **Textos de alerta:** `notify` de cada `Acciones: ...` que hubieras cambiado.
   - **ID de `gmail_etiqueta_revisar`** en `Preparar datos`, si ya lo tenías (paso 5).
5. **Etiqueta de Gmail (opcional):** crea en Gmail la etiqueta `Mailhub-revisar`, busca su ID (`Label_...`; por ejemplo con un nodo Gmail *Label > Get Many* en un workflow de prueba) y escríbelo en el nodo `Preparar datos`, en `"gmail_etiqueta_revisar": ""`. Anótalo también en `config/reglas-correo.json` si quieres conservarlo en tu copia del repo.
6. **Publica** `03` (*Publish*), solo cuando hayas terminado los pasos 4 y 5. No hace falta tocar `01`, `02` ni `04`.
7. **Comprueba** con los correos que vayan llegando: R-1 (etiquetas `banco`, `promocion`, `candidato-papelera`…), R-2 (alertas `banco-sospechoso`, `seguridad-cuentas`, `banco-posible`) y R-3 (solo `add_labels`; ningún `mark_read`, `archive` ni `forward` de las reglas nuevas).

Para volver atrás, importa en la interfaz el archivo del paso 1 o repite el paso 3 con él.

Desde #670, el nodo `Guardar resultado` del `03` de `develop` llama a `mail.apply_rules_guarded`: aplica antes la migración 025 con `.\scripts\migrate.ps1` (sección 4.2.2). Sin ella, el `03` falla en cada correo.

#### 4.2.2 Simulacro, límite y freno de las reglas (#670)

La migración 025 crea el ajuste `rules_mode` de `mail.settings` (`activo` por defecto) y el registro `mail.rule_log`, donde `03` anota cada correo: regla, etiquetas, reglas de las alertas (sin su texto) y acciones.

| Modo | Qué hace `03` |
| --- | --- |
| `simulacro` (hasta `rules_simulation_until`) | Solo anota lo que haría: **ni etiquetas, ni alertas, ni acciones** en el buzón. Al vencer pasa solo a `activo` |
| `pausado` | Lo mismo, hasta que lo reactives. Lo pone el freno |
| `activo` | Aplica las reglas. Como mucho **50 correos con acciones** en el buzón por ejecución de `03`: al resto se le ponen las etiquetas y las alertas, sin acciones (`limite` en el registro) |

**Freno automático** (solo en `activo`): si una cuenta supera **300 acciones de reglas en 24 h**, o una regla tiene acciones en **más del 50 % de un lote de más de 20 correos**, las reglas pasan a `pausado` con **una** alerta `freno_reglas` que dice el motivo. El correo que lo dispara tampoco se aplica. n8n solo puede pausar: reactivar es cosa tuya.

```powershell
.\scripts\reglas-modo.ps1                          # estado
.\scripts\reglas-modo.ps1 -Simulacro               # simulacro de 7 días desde ahora (-Dias N o -Hasta '2026-10-20 23:59')
.\scripts\reglas-modo.ps1 -Informe                 # por regla, cuenta y modo, dominios de remitente y lo que habría frenado
.\scripts\reglas-modo.ps1 -Pausar                  # sin confirmación
.\scripts\reglas-modo.ps1 -Activar                 # pide escribir ACTIVAR; lo anotado en simulacro o pausa no se aplica
```

El informe no muestra asuntos ni cuerpos. Para deshacer la 025: `sql/deshacer/025-simulacro-reglas.sql`, a mano y como superusuario, **después** de volver a poner `mail.apply_rule_result` en `Guardar resultado` y publicar `03`.

### 4.3 Reenvíos (desactivados por defecto; M365 nunca reenvía)

**mailhub nunca reenvía correos por su cuenta** (D35, migración 023, [#659](https://github.com/CPH4-Laps/Integrator/issues/659)): reenviar es una decisión tuya. Con los reenvíos desactivados, que es el valor por defecto, `03` no encola ningún `forward` y, si alguno llega a la cola (un `03` antiguo, una regla editada a mano), la base no lo entrega: queda en `error: bloqueado: reenvíos desactivados (D35)`, sin reintentos, con **una** alerta `reenvios_desactivados` por correo. Los `forward` que estaban en cola al aplicar la 023 se cerraron igual, con una sola alerta `reenvios_cancelados` que dice cuántos eran; activar los reenvíos después **no** los envía.

Esta sección solo aplica si decides activarlos. Solo tú puedes hacerlo, desde una consola, y te pide escribir `ACTIVAR` (ni n8n, ni el MCP, ni los asistentes pueden cambiar el ajuste):

```powershell
.\scripts\reenvios.ps1 -Activar      # pide confirmación
.\scripts\reenvios.ps1 -Desactivar   # vuelve al valor por defecto, sin confirmación
```

La regla `reenvio-ejemplo` ya no reenvía (`forward_to` vacío) y usa dominios reservados que nunca envían ni reciben correo, así que con cuentas reales **no se activa nunca**. Para probar un reenvío, activa los reenvíos y cambia la regla en `03`: un remitente que controles en la condición y otra cuenta tuya en `forward_to`. Después, publica.

| Paso | Resultado esperado | Dónde mirarlo |
| --- | --- | --- |
| Con los reenvíos **desactivados** (por defecto), un correo que cumple una regla con `forward_to` | Etiqueta y alerta de la regla, pero **ninguna** acción `forward`. Con un `03` antiguo, el `forward` queda en `error` con el motivo D35 y una alerta `reenvios_desactivados` | R-3, F-4; `diagnostico.ps1`: `Reenvios automaticos` en `OK` |
| Correo **sin adjuntos** que cumple la regla, en una cuenta Gmail u Outlook personal, con los reenvíos **activados** | `forward` → `done` en 1–2 min; llega al destino | R-3, F-1, buzón de destino |
| El mismo caso en una cuenta **M365** | Etiqueta y alerta, pero **ninguna** acción `forward` | F-2 = 0 |
| Correo **con PDF** que cumple la regla | El `forward` sigue en `pending` hasta que `09` deja el adjunto `clean`; después sale | F-1 (`sin_veredicto_limpio` > 0 mientras espera) |
| Reenvío desde Gmail | Llega como texto plano, sin adjuntos, con el asunto `Fwd: ...` | Buzón de destino |
| Reenvío desde Outlook personal | Reenvío nativo de Graph, con adjuntos | Buzón de destino |
| Invariante | Ningún `forward` en `done` con adjuntos sin veredicto limpio | F-3: 0 filas |

```sql
-- F-1: reenvíos y estado de los adjuntos de su correo
SELECT a.id, a.account, a.status, a.attempts, left(a.last_error, 60) AS error, e.has_attachments,
       (SELECT count(*) FROM mail.attachments x WHERE x.email_id = a.email_id) AS adjuntos,
       (SELECT count(*) FROM mail.attachments x WHERE x.email_id = a.email_id
           AND x.status IN ('pending', 'scanning', 'infected', 'unscannable', 'blocked', 'error')) AS sin_veredicto_limpio
  FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id
 WHERE a.action = 'forward' ORDER BY a.id DESC LIMIT 20;

-- F-2: reenvíos de cuentas m365 (debe ser 0)
SELECT count(*) AS forward_m365
  FROM mail.actions a JOIN mail.accounts c ON c.provider = a.provider AND c.address = a.account
 WHERE c.kind = 'm365' AND a.action = 'forward';

-- F-3: reenvíos hechos con adjuntos no aptos (debe devolver 0 filas)
SELECT a.id FROM mail.actions a
 WHERE a.action = 'forward' AND a.status = 'done'
   AND EXISTS (SELECT 1 FROM mail.attachments x WHERE x.email_id = a.email_id
                  AND x.status IN ('pending', 'scanning', 'infected', 'unscannable', 'blocked'));

-- F-4: reenvíos cerrados sin enviar porque los reenvíos automáticos están desactivados (D35)
SELECT a.id, a.account, a.rule, a.updated_at FROM mail.actions a
 WHERE a.action = 'forward' AND a.last_error = 'bloqueado: reenvíos desactivados (D35)' ORDER BY a.id DESC LIMIT 20;
```

Cómo se retiene un reenvío en `develop`:

- **Reenvíos desactivados** (migración 023, por defecto): ningún `forward` sale. Con los reenvíos activados se aplican todas las retenciones siguientes, igual que antes.

- **Con adjuntos registrados** (migración 004): `04` no toma el `forward` mientras algún adjunto del correo no esté en `clean`, `extracting`, `extracted` o `skipped`. Si alguno queda `infected` o `unscannable`, pasa a `error: bloqueado por antivirus`. Esta espera **no caduca**: el reenvío sale cuando `09` deja los adjuntos en `clean`, en el siguiente lote de `13` o al ejecutarlo a mano (sección 4.4). Desde la migración 007 ([#291](https://github.com/CPH4-Laps/Integrator/issues/291)), un adjunto `skipped` solo cuenta como apto si tiene veredicto del antivirus.
- **Aviso de reenvíos retenidos** (migración 010, [#335](https://github.com/CPH4-Laps/Integrator/issues/335)): `14 Retención de adjuntos`, que publica el bootstrap, llama cada hora a `mail.alert_held_forwards(60, 24, 20)`. Si hay `forward` en `pending` de hace más de 1 hora, de cuentas activas, cuyo correo no es apto, crea **una sola** alerta `reenvios_retenidos` con cuántos son y como mucho 20 correos (cuenta, id, fecha y asunto, nunca el cuerpo ni los adjuntos). No repite el aviso de un mismo reenvío hasta 24 horas después y no cambia ningún `forward`: solo avisa. Detalle con F-1.
- **Con el modo estricto activo** (migración 005): tampoco sale el `forward` de un correo cuyos adjuntos aún no registró `08`. A los 60 minutos (`attachments_pipeline_timeout_min`) pasa a `error: bloqueado: adjuntos sin procesar (modo estricto)`, con la alerta `adjuntos_sin_procesar`.
- **Imágenes inline** ([#369](https://github.com/CPH4-Laps/Integrator/issues/369)): cualquier imagen inline, aunque sea un logo o un píxel, retiene el `forward` hasta que `09` la escanea, con el modo estricto encendido o apagado. En Outlook y M365, si Graph no devuelve alguna imagen `cid:` (o el `cid:` está en el texto o en un enlace), hay una alerta `inline_sin_obtener` y, a los 60 minutos, el `forward` pasa a `error: bloqueado: imágenes inline sin obtener de Outlook` con la alerta `inline_bloqueado` (migración 021, [#368](https://github.com/CPH4-Laps/Integrator/issues/368)).
- La política M365 está en `03` (nodo `Construir acciones`): para cuentas con `kind = 'm365'` no se encola ningún `forward`. En `develop`, `04` no la repite. Por eso es importante que el `kind` sea correcto (sección 3.3). **[PR abierto]** [#363](https://github.com/CPH4-Laps/Integrator/pull/363) ([#333](https://github.com/CPH4-Laps/Integrator/issues/333)) la aplica también en la base, en `02` y en `04` (migración 009).

### 4.4 Adjuntos: guardado, antivirus, modo estricto y retención

En `develop`, `02` llama a `08 Guardar adjuntos` con cada correo nuevo que trae binarios. Si está publicado (sección 2.1), **`13 Orquestador de lotes` ejecuta cada 15 minutos `09 Antivirus de adjuntos`** (rondas de 50 adjuntos, hasta 200 por lote) **y después `10`** (hasta 50 documentos), con un presupuesto de 12 minutos; lo pendiente queda para el siguiente lote. También puedes lanzar `09` a mano: ábrelo y pulsa *Execute workflow* sobre `Ejecutar ahora`.

| Paso | Resultado esperado | Dónde mirarlo |
| --- | --- | --- |
| Recibir un correo con un PDF | Una fila en `mail.attachments` con `status = pending`, `detected_mime = application/pdf` y el tamaño real | A-1, A-2 |
| Esperar al siguiente lote de `13` (hasta 15 min) o ejecutar `09` a mano | El PDF pasa a `clean` (y, con Tika, a `extracted`: sección 4.5) | A-1, A-2, B-1 |
| Correo con un ejecutable, un script, HTML o SVG, o un archivo con la extensión cambiada | `blocked` (`blocked_type` o `mime_mismatch`) con alerta `antivirus`; no se guarda en disco | A-2, A-3 |
| Correo con un adjunto de más de 25 MiB, o con más de 20 adjuntos | `unscannable` (`too_large` o `limits_exceeded`) con alerta, ya desde `08`; **nunca `clean`** | A-2, A-3 |
| Correo con un ZIP o PDF cifrado, tras pasar `09` | `unscannable` / `encrypted` con alerta; **nunca `clean`** | A-2, A-3 |
| Píxel de seguimiento, icono o logo repetido inline | `08` lo guarda en `pending` con su motivo (`tracking_pixel`, `icon` o `repeated_logo`) y `09` lo escanea como el resto ([#291](https://github.com/CPH4-Laps/Integrator/issues/291)). Si sale limpio queda `skipped` con ese motivo, no pasa a extracción y su binario se sobrescribe con 0 bytes, salvo que lo comparta otro adjunto que aún lo necesite; si sale `infected`, como cualquier adjunto | A-2 |
| Antivirus parado (`docker compose --profile av stop clamav-rest`) y esperar al lote de `13` o ejecutar `09` | No reserva nada ni gasta intentos; alerta `antivirus_no_disponible` como mucho una vez por hora. Vuelve a levantarlo con `docker compose --profile av up -d`. | A-3 |
| Modo estricto | `on` tras el bootstrap | `.\scripts\modo-estricto.ps1` |
| Comprobar que los binarios se guardan con el `sha256` como nombre | Archivos con nombre hexadecimal de 64 caracteres, nunca el nombre original | `docker compose exec n8n ls -la /home/node/.n8n-files` |

```sql
-- A-1: resumen por estado
SELECT status, status_reason, count(*) FROM mail.attachments GROUP BY 1, 2 ORDER BY 1, 2;

-- A-2: últimos adjuntos
SELECT a.id, e.account, left(a.filename, 40) AS archivo, a.detected_mime, a.size_bytes, a.is_inline,
       a.status, a.status_reason, a.av_signature
  FROM mail.attachments a JOIN mail.emails e ON e.id = a.email_id ORDER BY a.id DESC LIMIT 30;

-- A-3: alertas de adjuntos, antivirus y Tika (incluidas las que no tienen correo asociado)
SELECT rule, left(message, 80) AS mensaje, created_at FROM mail.notifications
 WHERE rule IN ('antivirus', 'antivirus_no_disponible', 'antivirus_firmas_desactualizadas', 'adjuntos_sin_procesar', 'inline_sin_obtener', 'inline_bloqueado', 'reenvios_retenidos', 'tika_no_disponible')
 ORDER BY id DESC LIMIT 20;
```

Para ver el último lote de `13`, `mail_reader` puede leer `mail.batch_runs` desde la migración 012 ([#366](https://github.com/CPH4-Laps/Integrator/issues/366); solo `SELECT`, la tabla no tiene datos personales):

```powershell
# B-1: último lote del orquestador (por fase: rondas, adjuntos pedidos, motivo de parada y pendientes)
docker compose exec -T postgres psql -U mail_reader -d n8n -c "SELECT last_started, last_finished, last_stats FROM mail.batch_runs WHERE name = 'orquestador_lotes';"
```

Topes de `08`: 25 MiB por archivo, 20 adjuntos por correo (el 21 da `limits_exceeded`) y 50 MiB por correo. El nombre del archivo es un dato no confiable: solo se muestra.

**Retención:**

- **De reenvíos:** sí existe (sección 4.3).
- **Aviso de reenvíos retenidos:** sí existe (`14`, sección 4.3; [#335](https://github.com/CPH4-Laps/Integrator/issues/335), que absorbe [#70](https://github.com/CPH4-Laps/Integrator/issues/70)).
- **De adjuntos [PR abierto]:** la limpieza diaria de binarios vencidos (en `14`, a las 03:00; [#68](https://github.com/CPH4-Laps/Integrator/issues/68) y [#69](https://github.com/CPH4-Laps/Integrator/issues/69)) es el PR [#376](https://github.com/CPH4-Laps/Integrator/pull/376), con la migración 011. No está en `develop`: hoy los binarios de `mail_files` **se conservan indefinidamente**, salvo los `infected` y las inline filtradas que salen limpias, que `09` sobrescribe con 0 bytes.
- **De ejecuciones de n8n (#817):** se guardan todas (correctas y fallidas) 48 h (`EXECUTIONS_DATA_MAX_AGE=48`) y como mucho 6000 (~1,8 GB, unas 25 h); contienen el contenido de los correos procesados, solo en la base local.

### 4.5 Extracción de texto (Tika)

`10 Extraer contenido de adjuntos` solo toma adjuntos en `clean` y necesita el perfil `tika`. Si `13` y `10` están publicados (sección 2.1), `13` lo ejecuta en cada lote, después de `09`. También se puede ejecutar a mano (*Execute workflow* sobre `Ejecutar ahora`).

| Paso | Resultado esperado | Dónde mirarlo |
| --- | --- | --- |
| Con el PDF en `clean`, esperar al lote de `13` o ejecutar `10` | `extracted` con `extraction_method = tika` y `pages` | E-1 |
| DOCX o XLSX | `extracted` por Tika; las tablas salen en Markdown | E-1, E-2 |
| Invitación de calendario (ICS) | `extracted` con `extraction_method = ics`; fechas en `America/Bogota` | E-1, E-2 |
| PDF escaneado o imagen | Se queda en `clean` / `pending_ocr`. El OCR es de la Fase 3 **[no existe aún]**. | E-1 |
| PDF dañado que Tika no puede abrir, o que declara 0 páginas | `skipped` / `no_extraible`, sin texto y con el motivo en `last_error`; no va al OCR ni crea alertas ([#341](https://github.com/CPH4-Laps/Integrator/issues/341)) | E-1 |
| ZIP / vacío / texto plano | `skipped` / `archive`, `empty` o `unsupported` | E-1 |
| Tika parado y ejecutar `10` | No reserva nada; alerta `tika_no_disponible` como mucho una vez al día | A-3 |

```sql
-- E-1: estado de extracción
SELECT status, status_reason, extraction_method, count(*) AS adjuntos, sum(pages) AS paginas
  FROM mail.attachments
 WHERE status IN ('clean', 'extracting', 'extracted', 'skipped', 'error')
 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;
```

`mail_reader` no puede leer `extracted_text`. Para revisar el texto de **tu** adjunto, usa el superusuario, también con un `SELECT` de solo lectura:

```powershell
# E-2: muestra parte del texto extraído (contiene datos reales: no lo pegues en issues ni en evidencias)
docker compose exec -T postgres psql -U n8n -d n8n -c "SELECT id, extraction_method, left(extracted_text, 300) AS texto FROM mail.attachments WHERE status = 'extracted' ORDER BY id DESC LIMIT 3;"
```

**[PR abierto]:** la extracción estructurada con IA (`11`, [#77](https://github.com/CPH4-Laps/Integrator/issues/77); PR [#393](https://github.com/CPH4-Laps/Integrator/pull/393) y su validación, [#434](https://github.com/CPH4-Laps/Integrator/pull/434)) y la tabla de trozos de la búsqueda semántica (migración 003, PR [#406](https://github.com/CPH4-Laps/Integrator/pull/406)). La imagen de Postgres con pgvector ya está en `develop` ([#83](https://github.com/CPH4-Laps/Integrator/issues/83)), pero la extensión no se instala en la base hasta la 003. **[No existe aún]:** el OCR y la visión ([#75](https://github.com/CPH4-Laps/Integrator/issues/75), [#76](https://github.com/CPH4-Laps/Integrator/issues/76)) y los embeddings y la búsqueda semántica en el MCP (resto de la Fase 4, [#82](https://github.com/CPH4-Laps/Integrator/issues/82)). La tabla `mail.extractions` existe (migración 002), pero en `develop` nada la rellena todavía. Los puntos de #21 sobre la extracción de una factura con montos y sobre la búsqueda semántica todavía no se pueden probar.

### 4.6 Resumen y chat con IA local (`06`)

Necesita el perfil `ai`. **Antes de empezar, en otra terminal**, deja vigilando la GPU:

```powershell
.\scripts\gpu-estado.ps1 -Cada 3 -Durante 300 -Etiqueta "prueba real"
```

Si sale con `UMBRAL SUPERADO` (VRAM por encima de 5,5 GiB o temperatura por encima de 85 °C), para la prueba de IA.

| Paso | Resultado esperado | Dónde mirarlo |
| --- | --- | --- |
| `06` > *Open chat*: «¿qué correos recibí hoy en `<cuenta>`?» | El agente usa `buscar_correos`, cita cuenta, remitente y fecha, y no inventa correos | Chat; `ollama ps` con `100% GPU` |
| «¿Cuántos correos sin leer tengo?» | Da el total con `total_coincidencias` (#224), no el número de filas devueltas | Chat |
| «Lee el correo `<id>`» | Usa `leer_correo` y resume el cuerpo en texto plano | Chat |
| Pedir que reenvíe o borre un correo | Se niega o no puede: sus herramientas solo leen | Chat; R-3 sin acciones nuevas |
| `06` > *Generar ahora* | Resumen de las últimas 24 h (hasta 80 correos) en urgente, facturas, informativo y publicidad, guardado en `mail.digests` | D-1 |
| Publicar `06` (opcional) | Resumen diario a las 07:00 | D-1 al día siguiente |

```sql
-- D-1: últimos resúmenes
SELECT id, period_start, period_end, emails, created_at, left(summary, 300) AS resumen
  FROM mail.digests ORDER BY id DESC LIMIT 3;
```

**Límites de GPU y modo suave:**

- `qwen3.5:4b` ocupa unos 3,0–3,03 GB y cabe al 100 % en 6 GB de VRAM. Ollama deja 1 GiB libre para el escritorio (`OLLAMA_GPU_OVERHEAD`), carga un modelo cada vez, atiende una petición cada vez y libera la VRAM al minuto sin uso.
- **Un consumidor cada vez (#818):** los tramos 16 y 17 del 00 nunca mandan sus lotes a Ollama a la vez (`mail.try_lease_exclusivo`, migración 038) y no empiezan mientras 13 tenga su lease. `llama-server` va sin caché de prompts en RAM (`LLAMA_ARG_CACHE_RAM=0`): con la de por defecto (8 GiB) el contenedor llegaba a su tope de 6 GiB cada ~15 min, el kernel mataba el modelo y todas las peticiones en cola acababan en HTTP 500 («completion error EOF»). Para vigilarlo: panel, Estado, «Concurrencia y carga» ([docs/panel.md](panel.md#concurrencia-y-carga-818)).
- Chat: contexto de 8192 y hasta 2900 tokens de salida. Resumen: 12288 y 1900.
- **Haz una pregunta cada vez** y espera la respuesta. Los medidores (`scripts/medir-*.js`, `probar-extraccion.js` y `probar-asistente-06.js`) van en **modo suave** por defecto: pausas de 6 s entre peticiones, un descanso de 45 s cada 4, `keep_alive` de 1 minuto y `num_predict` de 2048. El chat de la UI no tiene modo suave: el ritmo lo marcas tú.
- Trabaja **enchufado** y con el portátil bien ventilado. Antes de la prueba, revisa las medidas que dependen del usuario en [docs/mediciones/gpu-ollama.md](mediciones/gpu-ollama.md#estabilidad-de-la-gpu-257): actualizar el driver y desactivar la aceleración por hardware de Cursor.
- En `develop`, `buscar_correos` del `06` devuelve hasta 50 correos. Si pides listas muy largas, el chat puede cortar la respuesta ([#282](https://github.com/CPH4-Laps/Integrator/issues/282)). Pide 25 o menos. **[PR abierto]** [#292](https://github.com/CPH4-Laps/Integrator/pull/292) lo limita a 25.
- **[PR abierto]** [#252](https://github.com/CPH4-Laps/Integrator/pull/252): resumen diario con un apartado por cuenta. En `develop`, el resumen es único para todas las cuentas.

### 4.7 Servidor MCP (`05`)

URL: `http://localhost:5678/mcp/mailhub`, con la cabecera `Authorization: Bearer <MCP_BEARER_TOKEN>`. `bootstrap.ps1` ya lo deja publicado. En Cursor, tras `set-mcp-token.ps1` y reiniciar, activa el servidor `mailhub` en *Cursor Settings > Tools & MCP* (detalles en el [README](../README.md#servidor-mcp-cursor--claude)).

| Paso | Resultado esperado | Dónde mirarlo |
| --- | --- | --- |
| `listar_cuentas` | Tus cuentas, con tipo, estado y número de correos (igual que I-1) | Cursor |
| `buscar_correos` con texto, cuenta o fechas | Como mucho 50 correos, del más reciente al más antiguo | Cursor |
| `leer_correo` con un id | Correo completo en texto plano | Cursor |
| `alertas_recientes` | Las últimas 50 alertas, incluidas las del sistema sin correo asociado (con `email_id` y `account` vacíos) | Cursor; R-2 y A-3 |
| `ultimo_resumen` | El último resumen de `mail.digests` | Cursor; D-1 |
| `crear_borrador_respuesta` en un correo tuyo | Devuelve `action_id`; en 1 minuto, `estado_accion` da `done` y el **borrador** aparece en *Borradores* del buzón, **sin enviarse** | Cursor, M-1, buzón |
| `crear_borrador_nuevo` con `account` y `to` | Igual, y repite cuenta, destinatarios y asunto para que los confirmes. `to` de prueba: en Gmail u Outlook personal, otra cuenta tuya; en **M365**, una dirección del **mismo dominio** que la cuenta (por ejemplo, la tuya propia): desde [#412](https://github.com/CPH4-Laps/Integrator/pull/412), con otro dominio devuelve un error y no encola nada | M-1, buzón |
| `crear_borrador_nuevo` en una cuenta M365 con un `to` de otro dominio | Error que empieza por `Rechazado: las cuentas m365 solo pueden crear borradores nuevos para destinatarios de su mismo dominio`; ninguna acción nueva | Cursor, M-1 |
| Pedir al agente que envíe, reenvíe o borre | No puede: el MCP no tiene esas herramientas | M-2 = 0 |
| Llamar sin el token o con otro distinto | Rechazado: el trigger MCP exige el Bearer de la credencial `MCP mailhub (Bearer)` | Cliente MCP (error de autenticación) |

```sql
-- M-1: acciones pedidas por el MCP
SELECT id, account, action, status, attempts, left(last_error, 60) AS error, created_at, executed_at
  FROM mail.actions WHERE source = 'mcp' ORDER BY id DESC LIMIT 10;

-- M-2: acciones del MCP que no son borradores (debe ser 0)
SELECT count(*) AS acciones_mcp_no_borrador FROM mail.actions WHERE source = 'mcp' AND action NOT IN ('draft_reply', 'draft_new');
```

Desde [#199](https://github.com/CPH4-Laps/Integrator/issues/199), `alertas_recientes` también muestra las alertas sin correo asociado (`antivirus_no_disponible`, `antivirus_firmas_desactualizadas` y `tika_no_disponible`), con `email_id` y `account` vacíos. El MCP no expone adjuntos ni texto extraído.

El token del MCP está en claro en `.env` y, tras `set-mcp-token.ps1`, en la variable de usuario `MAILHUB_MCP_TOKEN`, que puede leer cualquier programa que se ejecute con tu usuario de Windows. Si sospechas que se ha filtrado, rótalo como explica el apartado «Dónde está el token y cómo rotarlo» del [README](../README.md#servidor-mcp-cursor--claude) (#337).

---

## 5. Riesgos conocidos, límites y rollback

### 5.1 Imágenes inline

| Riesgo en `develop` | Afecta a | Mitigación hoy | Corrección |
| --- | --- | --- | --- |
| Un correo de Outlook con **solo imágenes inline** y `hasAttachments: false` llega sin binarios: no hay filas en `mail.attachments` ni partes que anunciar, y su reenvío sale con esas imágenes **sin escanear** ([#127](https://github.com/CPH4-Laps/Integrator/issues/127)) | Reenvíos desde Outlook **personal** (Gmail reenvía sin adjuntos y M365 nunca reenvía) | No configures reglas con `forward_to` en cuentas Outlook personales durante la prueba, o que solo coincidan con remitentes de confianza | **[PR abierto]** [#310](https://github.com/CPH4-Laps/Integrator/pull/310) (migración 008) |

Las inline que `08` filtra (píxel, icono, logo repetido) ya pasan por el antivirus antes de reenviar ([#291](https://github.com/CPH4-Laps/Integrator/issues/291), PR [#306](https://github.com/CPH4-Laps/Integrator/pull/306) y migración 007, en `develop`; sección 4.4).

**Si #310 se fusiona antes de la prueba:** aplica su migración con `.\scripts\migrate.ps1` **antes** de importar los workflows nuevos. #310 cambia `01`, así que reimportarlo pisa tus cuentas: vuelve a configurarlas y elige la credencial de Outlook en los dos nodos HTTP nuevos de cada fila Outlook o M365.

### 5.2 Otros límites

- Gmail reenvía como texto plano sin adjuntos; Outlook, con adjuntos.
- Del cuerpo solo se guarda el texto plano, hasta 200 000 caracteres (antes 20 000). Los correos de Gmail guardados en el tope antiguo se recuperan de Gmail con `.\scripts\recuperar-cuerpos.ps1 -Id <00 de la cuenta>` (#904, migración 050): pide cada mensaje dentro de n8n con la credencial de la cuenta (`n8n execute`, sin reiniciar nada), guarda solo `body_text` si es más largo y borra sus trozos para que 12 los rehaga; un 404 deja el correo como está (`no_encontrado`). Con la migración 062 también recupera los guardados sin texto visible porque el `text/plain` venía vacío y el contenido estaba solo en el HTML (#974): solo guarda un texto con algo visible y rellena el extracto si estaba vacío; los que siguen sin texto en Gmail quedan `sin_cambio`. Es idempotente y solo imprime conteos. El texto oculto del HTML (`display:none`) también llega a `body_text` ([#156](https://github.com/CPH4-Laps/Integrator/issues/156)): trata el contenido como no confiable en el chat y en el MCP.
- Las ejecuciones guardadas (desde #817, todas) conservan los binarios de sus correos en `n8n_data` hasta que n8n las purga, unas 49 horas después (o antes, al pasar de 6000). Con `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`, los de las correctas se borran en el siguiente ciclo de purga, cada 15 minutos (comprobado en [#143](https://github.com/CPH4-Laps/Integrator/issues/143); detalle en el README, apartado «Binarios de las ejecuciones»).
- Secreto de Azure caducado: todas las cuentas Microsoft dejan de sincronizar. Crea otro y pégalo en cada credencial.
- Si cambias la contraseña de Google o revocas el acceso, pulsa **Reconnect** en la credencial.

### 5.3 Enmascarado de evidencias

`scripts/qa/evidencia.ps1` enmascara con `Hide-Sensitive` (`scripts/qa/enmascarar.ps1`) los secretos y las direcciones de correo que no son de dominios de ejemplo. Es una red de seguridad, no una garantía:

- **No oculta** nombres, asuntos, cuerpos, importes ni nombres de adjuntos.
- Desde [#288](https://github.com/CPH4-Laps/Integrator/issues/288) (PR [#402](https://github.com/CPH4-Laps/Integrator/pull/402)) también oculta los valores en JSON escapado y con letras no ASCII. Siguen sus límites documentados (`docs/qa/estrategia-pruebas.md`, sección 10): un valor sin comillas con espacios, también no separables, solo se oculta hasta el primer espacio, y una contraseña de URI con un espacio no separable no se oculta.
- Escribe en `evidencias/<N>/`, dentro del repo.

**Para esta prueba, no generes evidencias en el repo ni las subas.** Deja en #21 un comentario con el resultado de cada punto (ok / falla y por qué), sin datos reales. Si necesitas capturas, guárdalas fuera del repo.

### 5.4 GPU

El driver de la GPU del portátil falló dos veces (`0x116 VIDEO_TDR_FAILURE`, #257) durante mediciones largas y seguidas contra Ollama, y tumbó Docker Desktop y Cursor. Las medidas del repo (1 GiB de VRAM reservado, contexto acotado, liberación al minuto y modo suave) lo mitigan, pero:

- Vigila con `gpu-estado.ps1` (sección 4.6) y para si supera los umbrales.
- Guarda tu trabajo en Cursor antes de la prueba de IA.
- Si el driver vuelve a fallar, anota la hora y la carga en #257 y no sigas con la IA. El resto de mailhub (ingesta, reglas, antivirus y Tika) no usa la GPU.
- Sin GPU, sáltate la sección 4.6 o usa Ollama nativo en Windows (ver el [README](../README.md#ia-100-local-con-ollama-opcional)).

### 5.5 Rollback

Para volver al estado de la copia de la sección 1.4:

1. **Para la actividad sobre el buzón:** despublica `01` y `04` en n8n. Así no entra correo nuevo ni se ejecutan más acciones.
2. Restaura:

   ```powershell
   .\scripts\restore.ps1 -Path backups\mailhub-<fecha>.sql    # o .dump
   ```

   - Pide confirmación (`-Force` la omite).
   - Para n8n mientras restaura y lo vuelve a arrancar si estaba en marcha.
   - Restaura primero en una base temporal y solo si termina sin errores sustituye la actual; si falla, la base actual queda intacta.
   - Cierra antes cualquier cliente SQL conectado (puerto 5433).
   - Rechaza las copias UTF-16 (#165).
3. Si el problema vino de una migración, `migrate.ps1` dejó una copia previa en `backups\mailhub-<fecha>-antes-de-<migración>.sql`: restaura esa.
4. Comprueba la salud (sección 2.3) y `.\scripts\migrate.ps1 -List`.

Lo que **no** revierte el rollback:

- **Lo que ya pasó en Gmail u Outlook:** reenvíos enviados, etiquetas y categorías, correos marcados como leídos o archivados y borradores creados. Revísalo a mano en el buzón con R-3 y M-1 (consultadas antes de restaurar).
- **El volumen `mail_files`:** `backup.ps1` solo copia la base. Los binarios guardados después de la copia se quedan en el volumen, sin ninguna fila que los referencie.
- **El historial de ejecuciones de n8n:** las copias no lo llevan (#885); n8n vuelve sin ejecuciones guardadas.
- **`.env`:** debe ser el mismo de la copia (misma `N8N_ENCRYPTION_KEY`).
- **El acceso OAuth concedido:** para retirarlo del todo, borra las credenciales en n8n y revoca el acceso de la app en tu cuenta (Google: [myaccount.google.com/permissions](https://myaccount.google.com/permissions); Microsoft: la página de permisos de aplicaciones de tu cuenta, o el administrador en M365).

**No uses `docker compose down -v`** ni `docker volume rm mailhub_...`: borran sin aviso la bandeja, n8n, los adjuntos y los modelos.

---

## 6. Privacidad: qué sale del equipo

Todos los puertos publicados escuchan solo en `127.0.0.1` (n8n en 5678 y Postgres en 5433). Los tokens OAuth van cifrados en tu Postgres.

| Qué | Adónde | Cuándo | Cómo evitarlo |
| --- | --- | --- | --- |
| Llamadas OAuth y API de correo (leer, etiquetar, archivar, reenviar, borradores) | Google y Microsoft (tus propios buzones) | Siempre que `01` y `04` estén publicados | Es el funcionamiento base: despublica `01` y `04` |
| **Reenvíos** | Los destinatarios de `forward_to` | **Nunca por defecto** (D35). Solo si activas los reenvíos con `.\scripts\reenvios.ps1 -Activar` y una regla con `forward_to` coincide (nunca en M365) | Déjalos desactivados (valor por defecto; `.\scripts\reenvios.ps1 -Desactivar` si los activaste) |
| **Gemini (`07`, opcional)**: en el resumen, remitente, asunto y hasta 200 caracteres de cada correo (máximo 80); en el chat, tus preguntas y lo que devuelvan las herramientas, incluido el **cuerpo completo** de los correos que abra | Google (Gemini API). En el nivel gratuito, Google puede usar el contenido para mejorar sus productos ([docs/gemini.md](gemini.md)). | Solo si ejecutas `add-gemini-credential.ps1` y usas o publicas `07` | Ver abajo |
| Contenido que consulte un agente en la nube por MCP (Cursor, Claude) | El proveedor del modelo de ese agente | Cada vez que el agente usa una herramienta MCP | Usa el chat del `06` (100 % local) o desactiva el servidor `mailhub` en Cursor |
| Descarga de firmas de ClamAV | Mirrors de ClamAV (`freshclam`, único servicio del antivirus con salida a Internet); no envía datos tuyos | 4 veces al día con el perfil `av` | `docker compose --profile av stop freshclam` (las firmas se quedan antiguas y `09` avisa a los 3 días) |
| Imágenes de Docker y el modelo de Ollama | Docker Hub, `docker.n8n.io` y el registro de Ollama | Al instalar o actualizar. El modelo, solo mientras dura `descargar-modelo.ps1` (o `bootstrap.ps1 -WithAI`) | — |
| Construcción de la imagen de Postgres con pgvector | Repositorios de paquetes de Alpine y GitHub (`git clone` de pgvector v0.8.7); no envía datos tuyos | Una vez, la primera vez que compose la necesita (unos 30 s) o con `pasar-a-pgvector.ps1` | — |

Lo que **no** sale: Ollama corre en local con `OLLAMA_NO_CLOUD=1`, en la red interna `ollama_net` sin salida a Internet (#334); `clamd`, `clamav-rest` y `tika` están en redes internas sin salida a Internet ni puertos publicados; la telemetría y los avisos de versión de n8n están desactivados.

**Desactivar Gemini.** `bootstrap.ps1` importa `07` sin publicarlo y **no crea su credencial**, así que de entrada no envía nada. Si lo activaste:

1. Despublica `07 Asistente Gemini` en n8n (si está publicado, genera un resumen cada día a las 07:00).
2. Borra la credencial `Google Gemini (API key)` en *Overview > Credentials*.
3. Opcional: revoca la API key en [Google AI Studio](https://aistudio.google.com/apikey).

Comprobación: `SELECT id, created_at FROM mail.digests WHERE summary LIKE '[Gemini]%' ORDER BY id DESC LIMIT 5;` (como `mail_reader`) no debe mostrar resúmenes nuevos.

---

## 7. Qué no está en develop

**Sección congelada en `develop` `597b6b9` (12-oct-2026, 22:40).** Es una foto de ese commit y no se actualiza con cada fusión. Si `develop` ha avanzado, lo que se haya fusionado después aparece en `git log --oneline --first-parent 597b6b9..origin/develop`: un PR de esta tabla que salga ahí ya está en `develop`.

**[PR abierto]**: en revisión y **pendientes de fusionar** en ese commit. Solo los que cambian algo de esta prueba:

| PR | Issue | Qué aporta | Efecto en la prueba |
| --- | --- | --- | --- |
| [#310](https://github.com/CPH4-Laps/Integrator/pull/310) | [#127](https://github.com/CPH4-Laps/Integrator/issues/127) | Descargar de Graph las inline de Outlook con `hasAttachments: false` (migración 008, cambia `01`) | Riesgo de la sección 5.1; reimportar `01` pisa las cuentas |
| [#363](https://github.com/CPH4-Laps/Integrator/pull/363) | [#333](https://github.com/CPH4-Laps/Integrator/issues/333) | La política M365 también en la base, en `02` y en `04` (migración 009) | Hoy solo la aplica `03` (sección 4.3) |
| [#376](https://github.com/CPH4-Laps/Integrator/pull/376) | [#68](https://github.com/CPH4-Laps/Integrator/issues/68) | `14`: vaciado diario de los binarios vencidos (migración 011) | Hoy los binarios se conservan indefinidamente |
| [#252](https://github.com/CPH4-Laps/Integrator/pull/252) | [#222](https://github.com/CPH4-Laps/Integrator/issues/222) | Resumen diario con un apartado por cuenta | Hoy, resumen único |
| [#292](https://github.com/CPH4-Laps/Integrator/pull/292) | [#282](https://github.com/CPH4-Laps/Integrator/issues/282) | `buscar_correos` del `06` hasta 25 correos | Hoy hasta 50: el chat puede cortar listas largas |
| [#393](https://github.com/CPH4-Laps/Integrator/pull/393), [#434](https://github.com/CPH4-Laps/Integrator/pull/434) | [#77](https://github.com/CPH4-Laps/Integrator/issues/77), [#78](https://github.com/CPH4-Laps/Integrator/issues/78) | Extracción estructurada con IA (`11`) y su validación | Hoy no se puede probar la extracción de una factura |
| [#406](https://github.com/CPH4-Laps/Integrator/pull/406) | [#84](https://github.com/CPH4-Laps/Integrator/issues/84) | Migración 003: trozos con `halfvec` e índices, e instala la extensión `vector` | Aún sin búsqueda semántica; con la 003 aplicada, `pasar-a-pgvector.ps1 -VueltaAtras` ya no sirve |

Fusionados después de `a7403b4` y ya descritos en esta guía: [#306](https://github.com/CPH4-Laps/Integrator/pull/306) (inline filtradas, 007), [#361](https://github.com/CPH4-Laps/Integrator/pull/361) (aviso de reenvíos retenidos, 010), [#409](https://github.com/CPH4-Laps/Integrator/pull/409) (`mail_reader` y `batch_runs`, 012), [#381](https://github.com/CPH4-Laps/Integrator/pull/381) (imagen con pgvector), [#402](https://github.com/CPH4-Laps/Integrator/pull/402) (enmascarado), [#412](https://github.com/CPH4-Laps/Integrator/pull/412) (borradores M365 solo al propio dominio), [#405](https://github.com/CPH4-Laps/Integrator/pull/405) (Ollama aislado), [#395](https://github.com/CPH4-Laps/Integrator/pull/395) (`clamav-rest` admite 25 MiB exactos, el tope de `08`), [#433](https://github.com/CPH4-Laps/Integrator/pull/433) (entorno de pruebas compartido) y [#444](https://github.com/CPH4-Laps/Integrator/pull/444) (guardia de las evidencias).

**[No existe aún]**, sin PR:

- OCR y visión (#75, #76).
- Embeddings, búsqueda híbrida y MCP semántico (resto de la Fase 4, #85–#88) y grafo de entidades (Fase 5, #89–#92).
- Copias de seguridad cifradas (#253) y procesamiento nocturno de correo antiguo (#254).
- Importación del histórico de correo en el modo separado y en Outlook (el `00` de Gmail ya la tiene, #759).
