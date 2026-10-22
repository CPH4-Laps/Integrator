# Observabilidad local: Grafana, Loki y Alloy (perfil `obs`)

Logs de todos los contenedores del proyecto compose `mailhub`, redactados antes de guardarse, y paneles y alertas de salud en un Grafana local. Todo en el equipo: nada sale a Internet, ni datos ni telemetría. La configuración está en el repo (`observabilidad/`) y se cambia por PR.

```powershell
.\scripts\migrate.ps1                                  # una vez: migración 041 (rol mail_grafana y esquema obs)
.\scripts\observabilidad.ps1 -Preparar -Arrancar -Abrir # claves en .env, clave del rol, levanta SOLO el perfil obs y abre Grafana
.\scripts\observabilidad.ps1 -CopiarClave              # copia la clave de admin al portapapeles (no la muestra)
.\scripts\observabilidad.ps1 -Comprobar                # solo números: líneas por servicio y fugas (debe ser 0)
.\scripts\observabilidad.ps1                           # estado de los contenedores, Grafana y Loki
.\scripts\observabilidad.ps1 -Parar                    # parar (los datos se conservan)
```

Grafana: **http://127.0.0.1:3001** (otro puerto con `GRAFANA_HOST_PORT`), usuario `admin` y la clave `GRAFANA_ADMIN_PASSWORD` de `.env`. `-Arrancar` hace `docker compose --profile obs up -d --no-deps docker-socket-proxy loki alloy grafana`: no reinicia ni recrea ningún otro servicio.

## Piezas

| Servicio | Imagen (fijada por digest) | Qué hace | Red | Memoria |
| --- | --- | --- | --- | --- |
| `docker-socket-proxy` | `tecnativa/docker-socket-proxy:v0.5.0` | Única vía a Docker. Solo `GET`/`HEAD` de `_ping`, `containers/json`, `networks` (lista), `containers/<id>/json` y `containers/<id>/logs`; el resto, 403 | `obs_docker` (interna) | 64 MiB |
| `loki` | `grafana/loki:3.7.9` | Guarda los logs ya redactados (monolítico, filesystem en `loki_data`) | `obs_net` (interna) | 768 MiB |
| `alloy` | `grafana/alloy:v1.21.1` | Descubre los contenedores del proyecto `mailhub`, lee sus logs, los redacta y los envía a Loki | `obs_net` y `obs_docker` | 256 MiB |
| `grafana` | `grafana/grafana:13.2.4` | Paneles y alertas | `default` (postgres; publica en 127.0.0.1) y `obs_net` (loki) | 768 MiB |

Todos sin root (salvo el proxy, que necesita ser dueño del socket), con `read_only` (salvo Grafana: compose copia sus *secrets* dentro del contenedor y no puede con el disco de solo lectura; a cambio, las claves no salen en el *inspect*), `cap_drop: [ALL]`, `no-new-privileges`, límites de memoria, CPU y procesos y la rotación de logs común (`x-logging`). Healthchecks en el proxy (`/_ping`), Alloy (`/-/ready`) y Grafana (`/api/health`); la imagen de Loki es *distroless* (sin shell ni cliente HTTP) y su `/ready` lo comprueba `scripts\observabilidad.ps1`.

**Por qué un proxy y no el socket.** Montar `/var/run/docker.sock` en Alloy le daría el control de Docker (y del equipo). El proxy de tecnativa con `CONTAINERS=1` aún dejaría pasar `GET /containers/<id>/archive` y `/export`, que copian archivos de cualquier contenedor (la base de datos, los adjuntos), así que `observabilidad/docker-socket-proxy/haproxy.cfg.template` sustituye su plantilla por una lista cerrada de rutas. Riesgo que queda: el *inspect* (`containers/<id>/json`, que Alloy usa para saber si el contenedor tiene TTY) incluye las variables de entorno de los contenedores; Alloy no las guarda ni las envía, y el proxy solo es accesible desde la red interna `obs_docker`.

**Desde ahora.** Docker devuelve todo el log de un contenedor cuando Alloy no tiene posición guardada. El primer paso del pipeline descarta toda línea con más de 2 minutos, y Loki rechaza además lo que tenga más de 1 hora (`reject_old_samples`). Las posiciones se guardan en `alloy_data`: tras un reinicio corto de Alloy sigue donde iba; si estuvo parado más de 2 minutos, ese hueco no se ingiere.

**Solo el proyecto `mailhub`.** `discovery.docker` filtra por la etiqueta `com.docker.compose.project=mailhub` y una regla `keep` lo repite: VibeVoice y cualquier otro proyecto quedan fuera. Etiquetas en Loki: `proyecto`, `servicio` (el de compose), `contenedor`, `stream` (stdout o stderr) y `nivel`.

**Nivel.** Lo primero que parezca un nivel en la línea (`level=error`, `"level":"error"`, `ERROR:` de Postgres…) normalizado a `error`, `warn`, `info`, `debug`, `fatal` u `otro`; en Ollama, toda respuesta 5xx de la API es `error`. Es aproximado: una línea `info` que contenga la palabra «error» cuenta como error.

## Privacidad: Loki solo recibe logs redactados

El pipeline `loki.process "privacidad"` de `observabilidad/alloy/config.alloy` se aplica a todas las líneas antes de enviarlas. Loki no tiene otra entrada (no publica puertos y solo Alloy le escribe).

1. Descarta lo que tenga más de 2 minutos.
2. Postgres: descarta las líneas `STATEMENT:`, `DETAIL:`, `CONTEXT:`, `HINT:`, `QUERY:` y `LOCATION:` (llevan SQL y valores) y las que no empiezan por la fecha del `log_line_prefix` (continuaciones de una sentencia en varias líneas). Desde #829 Postgres ya no las escribe; esto es la segunda barrera.
3. Redacta:
   - direcciones de correo (también con la `@` codificada como `%40`) → `<email>`;
   - `Bearer <token>`, tokens de acceso de Google (`ya29.`), de refresco (`1//0…`) y JWT → `<token>`;
   - valores de `refresh_token`, `access_token`, `id_token`, `client_secret`, `api_key`, `password` y `authorization` en JSON, query string o logfmt, y la clave de una URL `usuario:clave@host` → `<redactado>`;
   - cabeceras `Subject:`, `From:`, `To:`, `Cc:`, `Bcc:` y `Reply-To:`: queda solo el nombre de la cabecera → `Subject: <redactado>`;
   - campos de contenido en JSON (`subject`, `from`, `to`, `cc`, `bcc`, `snippet`, `body`, `text`, `html`…) → `"subject":"<redactado>"`.
4. Corta cada línea a 2 KiB (después de redactar, para no dejar media dirección sin redactar). Loki corta además a 4 KB.

**Comprobación continua.** La alerta «Fuga: dirección, token o cabecera sin redactar en Loki» busca cada minuto, en los últimos 10 minutos de Loki, las mismas expresiones sin redactar: debe dar siempre 0. Los paneles muestran el mismo contador («Fugas sin redactar») y `scripts\observabilidad.ps1 -Comprobar` lo cuenta en las últimas 24 h sin mostrar ninguna línea. La expresión está en tres sitios que deben cambiar juntos: `config.alloy` (redacción), `provisioning/alerting/reglas.yaml` (alerta) y `scripts/observabilidad.ps1` (`$patronFuga`); los paneles la repiten.

**Si salta la alerta de fuga.** 1) Para Alloy (`docker compose --profile obs stop alloy`). 2) Corrige el pipeline por PR. 3) Para borrar lo ya guardado, para Loki y borra su volumen (`docker compose --profile obs stop loki` y `docker volume rm mailhub_loki_data`: solo ese volumen, nunca `down -v`), y vuelve a arrancar con `-Arrancar`. Se pierde el histórico de logs, no datos de mailhub.

**Postgres en Grafana.** La fuente de datos «mailhub Postgres» usa el rol `mail_grafana` (migración 041): sin acceso a ninguna tabla, sin heredar de `mail_reader`, `mail_app` ni `mail_panel` (que puede leer correos con `panel.correo`), sesiones de solo lectura y `statement_timeout` de 20 s. Solo puede ejecutar estas funciones `SECURITY DEFINER`, que devuelven números, estados fijos y el `#id` de cada cuenta (nunca direcciones, asuntos, cuerpos, remitentes, nombres de archivo ni textos de error):

| Función | Devuelve |
| --- | --- |
| `obs.cuentas()` | Por cuenta: histórico pendiente y en curso, errores seguidos, etiquetas por encolar y en cola, etiquetas y freno usados en 24 h con sus topes, acciones pendientes y con error |
| `obs.adjuntos()` | Adjuntos por estado |
| `obs.ia()` | Intereses (`int-v4`, #897; pendiente = correo sin ninguna fila, #871), taxonomía y embeddings: pendientes, en curso, con error y hechos en 1 h |
| `obs.n8n()` | Ejecuciones con error en 1 h y 24 h, colgadas más de 10 min y workflows publicados |
| `obs.invariantes()` | Las filas de `sql/invariantes.sql` (sin la de sesión ni la comparación con la ejecución anterior) |

`obs.invariantes()` es una copia de `sql/invariantes.sql`: si cambias una invariante, cambia también la función en una migración nueva.

**Grafana sin llamadas externas.** Sin estadísticas de uso, comprobación de versiones ni de plugins, noticias, gravatar, enlaces de opinión, plugins preinstalados ni descarga de claves de plugins, sin instantáneas (tampoco externas), sin paneles públicos y sin SMTP. Sin acceso anónimo ni registro. Cookies `SameSite=strict` (sin `Secure`, porque es HTTP en `127.0.0.1`), CSP activada, sin incrustar en otras webs. Las claves (`GRAFANA_ADMIN_PASSWORD`, `GRAFANA_SECRET_KEY`, que cifra lo que Grafana guarda en su base, y `GRAFANA_DB_PASSWORD`) llegan como *secrets* de compose: no salen en `docker inspect`. Loki y Alloy, sin estadísticas de uso (`analytics.reporting_enabled: false` y `--disable-reporting`). Loki, Alloy y el proxy solo están en redes internas (sin salida a Internet). Grafana no: necesita la red `default` para llegar a Postgres (como n8n y el panel), y en Docker Desktop cualquier red no interna tiene salida (hace NAT en su propia capa, aunque la red tenga desactivado el MASQUERADE). Por eso lo que garantiza que Grafana no llame fuera es la configuración de arriba, y `scripts\observabilidad.ps1 -Comprobar` cuenta sus conexiones TCP abiertas hacia IP públicas (debe ser 0).

## Consumo medido (21-oct, stack real)

En reposo, con unas 500 líneas por minuto (casi todas de Ollama): Loki ~115 MiB, Alloy ~68 MiB, docker-socket-proxy ~29 MiB y Grafana ~370 MiB (108 procesos); CPU por debajo del 2 % cada uno salvo picos de Loki al consultar o compactar. En disco: imágenes ~740 MB (Grafana 460, Alloy 213, Loki 46 y proxy 19) y, tras la primera hora, `loki_data` < 1 MB, `grafana_data` ~2 MB y `alloy_data` < 100 KB. En el primer arranque Alloy leyó unas 20 000 líneas antiguas del log de Docker y las descartó todas (`loki_process_dropped_lines_total{reason="antiguo"}`).

Con el panel «Salud mailhub» abierto, cada refresco (5 min) hace tres consultas pesadas a Postgres: `obs.cuentas()` (~11 s) y `obs.invariantes()` (~9 s), por `mail.gmail_labels_missing`, y `obs.ia()` (~3 s), por `mail.taxonomy_labels`. Los tres gráficos de cuentas reutilizan la tabla (fuente «-- Dashboard --») y la alerta de invariantes va cada 15 min.

## Retención

- Loki: 14 días (`retention_period: 336h`, el compactor borra cada 10 min lo caducado, con 2 h de margen).
- Logs de Docker de los cuatro servicios: la rotación común, 3 × 10 MB por contenedor.
- Grafana guarda en `grafana_data` su base SQLite (usuario, sesiones y estado de las alertas), sin logs ni datos de mailhub.

## Paneles

Carpeta **mailhub**:

- **Logs mailhub**: líneas, errores, fugas (debe ser 0) y servicios con logs en el rango; volumen por servicio y por nivel; errores por servicio; explorador de logs con filtros de servicio, nivel y texto.
- **Salud mailhub**: Ollama 5xx (10 min), errores de n8n en el log (1 h), errores de todos los servicios, fugas en 24 h; series de 5xx de Ollama, errores por servicio y arranques, paradas y memoria vistos en los logs; colas por cuenta (histórico, etiquetas, tope y freno de 24 h, acciones), histórico pendiente por cuenta, etiquetas por encolar, tope y freno usados (%), adjuntos por estado, IA local pendiente, ejecuciones de n8n y la tabla de invariantes.

## Alertas

Carpeta **mailhub alertas** (Alertas > Reglas de alerta). Sin contact points externos ni SMTP: solo se ven en Grafana (la política por defecto apunta al contacto de correo de Grafana, que sin SMTP no envía nada).

| Regla | Condición | Cada |
| --- | --- | --- |
| Fuga: dirección, token o cabecera sin redactar en Loki | > 0 líneas en 10 min | 1 min |
| Ollama: más de 5 errores 500 en 10 min | > 5 | 1 min |
| n8n: más de 10 errores en el log en 1 h | > 10 | 1 min |
| Contenedor que escribía y lleva 30 min sin logs | n8n, clamd, clamav-rest, panel u ollama con logs en las 6 h anteriores y ninguno en 30 min | 1 min |
| Ningún log de mailhub en 15 min | 0 líneas durante 5 min (Alloy, el proxy o Loki caídos) | 1 min |
| Adjuntos en error | > 0 (`obs.adjuntos()`) | 5 min |
| Invariantes en FALLO | > 0 (`obs.invariantes()`, unos 9 s de consulta) | 15 min |
| n8n: más de 10 ejecuciones con error en 1 h | > 10 (`obs.n8n()`) | 5 min |

Postgres tiene `log_checkpoints=off` y casi no escribe, Tika y freshclam pasan horas callados y el proxy solo escribe avisos: por eso la alerta de contenedor sin logs solo mira los servicios que escriben con regularidad.

## Añadir o cambiar paneles y alertas (por PR)

Lo aprovisionado no se puede editar ni borrar desde la UI. Para cambiarlo:

1. **Panel**: en Grafana, *Dashboards > New* (o *Save as* una copia de uno existente), edítalo y expórtalo (*Export > Export as JSON*, sin «Export for sharing externally»). Pon un `uid` fijo, `editable: false` y las fuentes con `uid` `mailhub-loki` o `mailhub-pg`, guárdalo en `observabilidad/grafana/dashboards/<nombre>.json` y borra la copia de la UI. Grafana recarga la carpeta cada 60 s.
2. **Alerta**: añade la regla en `observabilidad/grafana/provisioning/alerting/reglas.yaml` con un `uid` único (`mh-...`). Las plantillas de las anotaciones usan `.Values.A.Value` y `.Labels.<etiqueta>` (sin `$`, para que la interpolación de variables de entorno del aprovisionamiento no las borre). Para cargarla: `docker compose --profile obs restart grafana`.
3. **Datos de Postgres**: solo a través de funciones del esquema `obs` que devuelvan números, en una migración nueva con su `GRANT EXECUTE ... TO mail_grafana`. Nunca `GRANT SELECT` sobre tablas al rol.
4. **Pipeline de Alloy**: cambia `observabilidad/alloy/config.alloy` y valídalo arrancándolo aislado, porque `alloy validate` no construye los *stages* (no detecta, por ejemplo, un selector de `stage.match` mal escrito): `docker run --rm --network none --user 473:473 --tmpfs /var/lib/alloy/data:uid=473,gid=473 -v ${PWD}\observabilidad\alloy:/etc/alloy:ro grafana/alloy:v1.21.1 run --disable-reporting --storage.path=/var/lib/alloy/data /etc/alloy/config.alloy` no debe escribir `failed to evaluate config` (los errores de conexión con el proxy son normales sin red; Ctrl+C para salir). En los selectores de `stage.match`, las cadenas de LogQL van entre comillas dobles (no admite comillas invertidas). Aplícalo con `docker compose --profile obs restart alloy`. Si tocas la redacción, actualiza también la alerta de fuga y `$patronFuga`.
5. **Loki**: `docker run --rm --network none -v ${PWD}\observabilidad\loki\loki.yaml:/etc/loki/loki.yaml:ro grafana/loki:3.7.9 '-config.file=/etc/loki/loki.yaml' '-verify-config'`.

En el PR: `docker compose --profile obs config --quiet`, las validaciones de arriba y, tras desplegar, `scripts\observabilidad.ps1 -Comprobar` con 0 fugas.

## Consultas LogQL útiles

En *Explore* con la fuente «mailhub Loki» (todas devuelven líneas ya redactadas):

```logql
{proyecto="mailhub", servicio="n8n", nivel="error"}                          # errores de n8n
{proyecto="mailhub", servicio="ollama"} |~ `\| 5[0-9]{2} \|`                 # respuestas 5xx de Ollama
{proyecto="mailhub", servicio="postgres"} |= "FATAL"                         # fallos de Postgres
{proyecto="mailhub", servicio=~"clamd|clamav-rest"} |~ `(?i)error|timeout`   # antivirus
sum by (servicio) (count_over_time({proyecto="mailhub"} [5m]))               # volumen por servicio
sum by (servicio) (count_over_time({proyecto="mailhub", nivel=~"error|fatal"} [1h]))  # errores por servicio en 1 h
topk(5, sum by (contenedor) (bytes_over_time({proyecto="mailhub"} [1h])))    # contenedores que más escriben
sum(count_over_time({proyecto="mailhub"} |~ `(?i)out of memory|oom|killed` [24h]))  # cortes por memoria
```

## Volver atrás

`.\scripts\observabilidad.ps1 -Parar` y, si se quieren quitar los contenedores, `docker compose --profile obs rm -f docker-socket-proxy loki alloy grafana`. Los volúmenes `loki_data`, `alloy_data` y `grafana_data` solo contienen logs redactados y la base de Grafana; se borran uno a uno con `docker volume rm mailhub_<volumen>` si hace falta. El rol y las funciones: `sql/deshacer/041-observabilidad-grafana.sql`.
