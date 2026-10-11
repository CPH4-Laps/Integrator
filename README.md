# mailhub: bandeja unificada local con n8n

Conecta todas tus cuentas **Gmail**, **Outlook/Hotmail** y **Microsoft 365** a un n8n que corre en tu máquina. Con eso tienes:

- **Bandeja unificada** en Postgres local, con búsqueda de texto completo en todas las cuentas.
- **Reglas automáticas**: etiquetar, avisar, marcar como leído, archivar y reenviar.
- **Servidor MCP** para que Cursor (o Claude) busque y lea tu correo y prepare **borradores** (nunca envía).
- **IA 100% local** opcional con Ollama: chat sobre tu correo y resumen diario clasificado.

Todo queda en `127.0.0.1`: los tokens OAuth van cifrados en tu Postgres y no hay intermediarios en la nube.

```mermaid
flowchart LR
    gmail["Gmail"] -->|OAuth2| ingesta
    outlook["Outlook / M365"] -->|OAuth2 Graph| ingesta
    subgraph local [Docker en 127.0.0.1]
        ingesta["01 Ingesta"] --> normalizar["02 Normalizar y guardar"]
        normalizar --> pg[("Postgres: esquema mail")]
        normalizar --> reglas["03 Reglas"]
        reglas --> cola[("mail.actions")]
        cola --> ejecutor["04 Ejecutor de acciones"]
        mcp["05 Servidor MCP"] --> pg
        mcp --> cola
        ollama["06 Asistente local (Ollama)"] --> pg
    end
    ejecutor -->|"etiquetas, archivar, reenviar, borradores"| gmail
    ejecutor --> outlook
    cursorApp["Cursor / Claude"] -->|Bearer token| mcp
```

## Por qué n8n y no Composio

Composio corre su SDK en local, pero los tokens OAuth y cada llamada pasan por su nube (`backend.composio.dev`). Solo se puede alojar uno mismo en el plan Enterprise. Como el requisito es que los datos no salgan de tu máquina, aquí se usan los nodos nativos de n8n con tus propias apps OAuth, y el MCP Server Trigger de n8n cubre lo que aportaría Composio.

## Requisitos

- Docker Desktop.
- Windows PowerShell 5.1 o superior (los scripts están en `scripts/`).
- Node.js, solo si quieres ejecutar `scripts/validate-workflows.js`.

## Puesta en marcha

```powershell
.\scripts\new-env.ps1        # crea .env con secretos aleatorios
.\scripts\bootstrap.ps1      # levanta Postgres + n8n, crea credenciales internas e importa los workflows
.\scripts\set-mcp-token.ps1  # deja el token MCP disponible para Cursor
```

> **Guarda una copia de `N8N_ENCRYPTION_KEY`** (está en `.env`) fuera de esta máquina. Sin ella no se pueden descifrar las credenciales OAuth guardadas.

Después:

1. Abre <http://localhost:5678> y crea tu usuario de n8n (es local; no se envía a ningún sitio).
2. Crea las apps OAuth y conecta cada cuenta siguiendo [docs/setup-oauth.md](docs/setup-oauth.md).
3. Configura las cuentas en los workflows (siguiente sección) y **publícalos** (botón *Publish*, arriba a la derecha) en este orden: `04 Ejecutor de acciones` y después `01 Ingesta de correo`.

`02 Normalizar y guardar`, `03 Reglas` y `05 Servidor MCP` ya quedan publicados tras el bootstrap.

### Probar sin cuentas reales

Abre `90 Prueba sin cuentas` y pulsa *Execute workflow*. Inserta 4 correos de ejemplo (formatos Gmail y Graph) en las cuentas `demo.gmail@example.test`, `demo.outlook@example.test` y `demo.m365@example.test` (dominio reservado, RFC 2606), aplica las reglas y desactiva esas cuentas para que el ejecutor no las procese. Para borrar los datos de prueba:

```sql
DELETE FROM mail.actions  WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
DELETE FROM mail.emails   WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
DELETE FROM mail.accounts WHERE address LIKE 'demo.%@example.test' OR address LIKE 'demo@%';
```

`LIKE 'demo@%'` borra las filas de las cuentas demo antiguas (`demo@gmail.com`, `demo@outlook.com`, `demo@empresa.com`), que `90` creaba antes de pasar a `example.test`.

Puedes ejecutar SQL con `docker compose exec postgres psql -U n8n -d n8n` o con cualquier cliente en `localhost:5433`.

Para una batería más completa, `92 Cargar correos fake` carga 34 escenarios deterministas en las cuentas `fake.*@example.test`:
- texto, facturas HTML con tablas, texto oculto, duplicado, boletines, M365 con regla de reenvío, prompt injection y cuerpo largo;
- 23 con adjuntos: PDF con texto y escaneado, imágenes inline, píxel, logo repetido, iconos, recibo JPEG, ICS, DOCX, XLSX, ZIP, `MZ` disfrazado y 21 adjuntos.

Esas cuentas se crean desactivadas, así que el ejecutor nunca toca sus acciones. El catálogo, la verdad esperada de cada escenario y el generador están en [`tests/fixtures/README.md`](tests/fixtures/README.md):

```powershell
node scripts/fake-mail/generar.js       # regenera tests/fixtures/ y workflows/92 (misma semilla, mismos archivos)
# Ejecuta "92 Cargar correos fake" en la UI y después:
node scripts/fake-mail/verificar.js     # compara la bandeja con tests/fixtures/manifiesto.json
```

Para borrarlos, usa las mismas tres sentencias con `LIKE '%@example.test'` en lugar de `'demo@%'`.

## Añadir o quitar cuentas

Cada cuenta aparece en **dos** workflows:

| Workflow | Qué añadir |
| --- | --- |
| `01 Ingesta de correo` | Copia una fila (trigger + `Cuenta: ...`), elige la credencial en el trigger y pon la dirección real en `_account`. Para cuentas de empresa, `_account_kind = m365`. |
| `04 Ejecutor de acciones` | En el Switch `Por cuenta`, añade una salida con la dirección exacta. Copia un nodo `HTTP: ...` del mismo proveedor, elige la credencial y conéctalo a `Resultado`. |

Las filas de ejemplo (`tu.cuenta@gmail.com`, `tu@outlook.com`, `tu@empresa.com`) se renombran o se borran. Tras editar un workflow publicado, vuelve a pulsar *Publish*.

Detalles de la ingesta:

- Solo entra correo que llegue **después** de publicar `01`. No hay importación del histórico.
- Gmail excluye enviados y chats (`-in:sent -in:chats`). Outlook vigila solo la **Bandeja de entrada**. Ambos consultan cada 2 minutos.
- Un mismo correo nunca se duplica: hay una clave única por proveedor, cuenta e id de mensaje.

## Reglas (`03 Reglas`)

El Switch `Clasificar` tiene una salida por regla y **gana la primera que coincide**. Cada salida va a un nodo `Acciones: ...` con estos campos:

| Campo | Efecto |
| --- | --- |
| `tags` | Etiquetas locales en la bandeja unificada (`mail.emails.tags`). |
| `notify` | Alerta con plantilla (`{from}`, `{subject}`, `{account}`). Se consulta con la herramienta MCP `alertas_recientes`. |
| `add_labels_gmail` | **IDs** de etiqueta de Gmail: `IMPORTANT`, `STARRED` o `Label_...` para etiquetas propias. |
| `add_labels_outlook` | Nombres de categoría de Outlook. Si no existen en tu lista de categorías, se asignan igualmente, sin color. |
| `mark_read` / `archive` | Marcar como leído / archivar en el buzón de origen. |
| `forward_to` | Reenviar a esas direcciones. **Nunca se aplica a cuentas `m365`.** |

Para obtener el ID de una etiqueta propia de Gmail, añade temporalmente un nodo *Gmail > Label > Get Many* con la credencial de la cuenta y ejecútalo.

Las reglas de ejemplo son `facturas` (asunto con "factura", "invoice" o "cuenta de cobro"), `boletines` (remitentes newsletter o noreply: se marcan como leídos y se archivan) y `reenvio-ejemplo` (remitentes `@banco.example.test`, reenvío a `contabilidad@example.test`; los dos son dominios reservados que nunca reciben correo: cámbialos o borra la regla).

Las acciones sobre el buzón no se ejecutan en línea: se encolan en `mail.actions` y `04 Ejecutor de acciones` las procesa cada minuto, con hasta 3 reintentos. Para ver los fallos:

```sql
SELECT id, account, action, attempts, last_error, updated_at
  FROM mail.actions WHERE status = 'error' ORDER BY id DESC;
```

## Servidor MCP (Cursor / Claude)

URL: `http://localhost:5678/mcp/mailhub`, con la cabecera `Authorization: Bearer <MCP_BEARER_TOKEN>`.

| Herramienta | Qué hace |
| --- | --- |
| `listar_cuentas` | Cuentas conectadas, con número de correos y fecha del último. |
| `buscar_correos` | Búsqueda por texto, cuenta, remitente, etiqueta, no leídos y fechas. |
| `leer_correo` | Correo completo en texto plano. |
| `alertas_recientes` | Alertas generadas por las reglas. |
| `ultimo_resumen` | Último resumen diario de Ollama. |
| `crear_borrador_respuesta` / `crear_borrador_nuevo` | Encolan un **borrador** en la cuenta correspondiente. |
| `estado_accion` | Indica si el borrador ya está en el buzón. |

Las herramientas usan el rol de Postgres `mail_reader`. Es de solo lectura, y su única escritura posible es la función `mail.request_draft`, que valida los datos y solo crea borradores. Aunque un correo malicioso intente manipular al agente (prompt injection), este no puede enviar, borrar ni reenviar nada.

**Cursor:** el proyecto incluye [.cursor/mcp.json](.cursor/mcp.json), que lee el token de la variable de usuario `MAILHUB_MCP_TOKEN`. La crea `scripts/set-mcp-token.ps1`. Reinicia Cursor y activa el servidor `mailhub` en *Cursor Settings > Tools & MCP*. Para tenerlo en todos tus proyectos, copia el bloque a `%USERPROFILE%\.cursor\mcp.json`.

**Claude Desktop** (solo admite servidores por stdio, así que se usa el puente `mcp-remote`) en `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mailhub": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:5678/mcp/mailhub", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer <MCP_BEARER_TOKEN de .env>" }
    }
  }
}
```

> Si el modelo del agente está en la nube (Cursor, Claude), el contenido de los correos que consulte **sí sale** hacia ese proveedor. Para que nada salga, usa el asistente local con Ollama.

## IA 100% local con Ollama (opcional)

```powershell
.\scripts\bootstrap.ps1 -WithAI -SkipWorkflows   # levanta Ollama y descarga OLLAMA_MODEL (por defecto llama3.1:8b, unos 5 GB)
```

En `06 Asistente local (Ollama)`:

- **Chat:** pulsa *Open chat* y pregunta, por ejemplo, "¿qué facturas me llegaron esta semana?". El agente usa herramientas de solo lectura.
- **Resumen diario:** publícalo para que a las 07:00 resuma y clasifique el correo de las últimas 24 h en urgente, facturas, informativo y publicidad. Se guarda en `mail.digests`. Pruébalo con *Generar ahora*.

Para el chat, el modelo tiene que admitir *tool calling* (`llama3.1:8b`, `qwen2.5:7b`).

**GPU NVIDIA.** El servicio `ollama` reserva la GPU (`deploy.resources.reservations.devices` con `driver: nvidia`) y fija un modelo cargado a la vez, una petición en paralelo, `keep_alive` de 5 minutos, *flash attention*, caché KV `q8_0` y `OLLAMA_NO_CLOUD=1`. Necesita el driver NVIDIA de Windows y Docker Desktop con WSL2; compruébalo con `docker compose exec ollama nvidia-smi` y, tras una consulta, `docker compose exec ollama ollama ps` (columna `PROCESSOR` = `100% GPU`). Mediciones en una RTX 4050 Laptop de 6 GB: [docs/mediciones/gpu-ollama.md](docs/mediciones/gpu-ollama.md).

Sin GPU, el contenedor `ollama` no arranca, pero Postgres y n8n no dependen de él: usa `docker compose up -d` sin `--profile ai`. Para usar Ollama en CPU, anula la reserva en un `docker-compose.override.yml` local (`services: { ollama: { deploy: !reset null } }`), o instala Ollama nativo en Windows y apunta la credencial `mailhubOllama001` a `http://host.docker.internal:11434`.

## Antivirus local (ClamAV, perfil `av`)

Preparación de la fase 2 (adjuntos): ningún adjunto pasará a un parser sin un veredicto limpio de ClamAV. De momento solo están los servicios; el workflow que escanea (09) llegará con #48.

```powershell
docker compose --profile av up -d     # freshclam + clamd + clamav-rest
docker compose --profile av ps        # los tres en "healthy"
```

- **Servicios.** `freshclam` descarga las firmas (unos 113 MB) en el volumen `clam_db` y comprueba si hay nuevas 4 veces al día. Es el único con salida a Internet. `clamd` (`clamav/clamav:1.5.4_base`) las carga y escanea. `clamav-rest` (`benzino77/clamav-rest-api:1.6.16`) traduce HTTP a clamd para n8n (`POST http://clamav-rest:8080/api/v1/scan`, campo `FILES`; `GET /api/v1/version` da el motor, la base y su fecha).
- **Aislamiento.** Dos redes internas sin salida a Internet: `av_net` (n8n y `clamav-rest`) y `clamd_net` (`clamav-rest` y `clamd`). n8n no llega a `clamd`, y `clamd`, que es quien abre los archivos hostiles, no llega a n8n. `freshclam` solo tiene salida a Internet y el volumen de firmas; `clamd` las recarga del volumen cada 10 minutos. Ninguno publica puertos. Los tres corren sin root, con el sistema de archivos en solo lectura, sin capacidades y con límites de memoria, CPU y procesos.
- **n8n se une a `av_net`** solo para llegar a `clamav-rest`, sin perder su salida a Internet. Al cambiar sus redes, el siguiente `docker compose up -d` **recrea el contenedor de n8n** (los datos están en volúmenes y se conservan).
- **Recursos (medidos).** Primer arranque: unos 40 s hasta tener los tres sanos (incluida la descarga de firmas). Después, `clamd` tarda unos 15 s en cargarlas. RAM: `clamd` 0,95 GiB en reposo y 1,15 GiB de pico (límite 2,5 GiB), `clamav-rest` < 100 MiB y `freshclam` ~110 MiB. Imágenes: 43 MB y 97 MB.
- **Límites.** Hasta 25 MiB por archivo (más da 413). Los comprimidos se analizan hasta 100 MiB descomprimidos, 10 niveles y 1000 archivos; lo que se pasa, o va cifrado, da `Heuristics.Limits.Exceeded.*` o `Heuristics.Encrypted.*` y nunca se da por limpio. Detalle en `config/clamav/clamd.conf` y en la sección 7 de [docs/plan-adjuntos-ia.md](docs/plan-adjuntos-ia.md).
- **Fail-closed.** Para n8n, un archivo solo está limpio con `HTTP 200`, `success: true` e `is_infected: false`. Si `clamd` no responde, `clamav-rest` devuelve 500; si `clamav-rest` no está, la conexión falla. En los dos casos el adjunto se queda sin escanear y no pasa a parseo.
- **Probarlo sin tocar el stack.** `node tests/av/probar-antivirus.js` levanta los tres servicios del `docker-compose.yml` en un proyecto efímero `mailhub-prueba-av-<hex>` con su propio volumen de firmas, comprueba aislamiento, puertos, endurecimiento, detección (EICAR solo se genera dentro del contenedor cliente), límites, memoria y fail-closed, y al terminar borra contenedores, redes y volumen. Tarda unos 4 minutos y descarga las firmas; con `--semilla <volumen>` las copia de un volumen existente.

Para pararlo: `docker compose --profile av stop freshclam clamd clamav-rest`. Si borras `clam_db`, `freshclam` vuelve a descargar las firmas.

## Operación

| Tarea | Cómo |
| --- | --- |
| Arrancar / parar | `docker compose up -d` / `docker compose stop` |
| Quitar los contenedores | `docker compose down` conserva los datos. **No uses `docker compose down -v`** (ni `docker volume rm mailhub_...`): borra sin aviso los volúmenes `pg_data` (correo unificado), `n8n_data` (workflows, credenciales cifradas y binarios), `mail_files` (adjuntos) y `ollama_data` (modelos descargados). Sin copia de seguridad no se recuperan |
| Logs | `docker compose logs -f n8n` |
| Copia de seguridad | `docker compose exec -T postgres pg_dump -U n8n n8n > backups\mailhub.sql`, más una copia de `.env` |
| Actualizar n8n | Cambia `N8N_VERSION` en `.env` y ejecuta `docker compose up -d` (haz copia de seguridad antes) |
| Reimportar workflows | `.\scripts\bootstrap.ps1` (sobrescribe los cambios hechos en la UI; exporta antes los que hayas editado) |
| Validar JSON editados | `node scripts/validate-workflows.js`. También falla si algún archivo del repo contiene la firma EICAR completa: Defender lo pondría en cuarentena. Los archivos de prueba del antivirus se generan solo dentro del contenedor con `.\scripts\fake-mail\eicar.ps1`; ver [tests/fixtures/README.md](tests/fixtures/README.md) |
| Secreto de Azure caducado | Crea otro en Azure y pégalo en cada credencial `Microsoft Outlook OAuth2 API` |

Privacidad: por defecto n8n **no guarda** las ejecuciones correctas (`EXECUTIONS_DATA_SAVE_ON_SUCCESS=none`), para no duplicar tu correo en su historial, y borra las fallidas a los 7 días. La telemetría y los avisos de versión de n8n están desactivados. Para depurar, pon `EXECUTIONS_DATA_SAVE_ON_SUCCESS=all` en `.env` y ejecuta `docker compose up -d`.

Archivos en disco: n8n monta el volumen `mail_files` en `/home/node/.n8n-files`, la única carpeta que pueden leer y escribir los nodos *Read/Write Files from Disk* (`N8N_RESTRICT_FILE_ACCESS_TO`, que en n8n 2.x ya vale `~/.n8n-files` por defecto). Ahí guardarán los adjuntos los workflows de la fase 2; ningún otro servicio monta ese volumen. Los binarios que pasan entre nodos tampoco se cargan en memoria: n8n 2.x los escribe en disco por defecto (modo `filesystem` de `N8N_DEFAULT_BINARY_DATA_MODE`, no hace falta configurarlo) en `/home/node/.n8n/storage`, dentro del volumen `n8n_data`. Un volumen nuevo se crea con dueño `root`; el bootstrap se lo pasa a `node`. Si levantas el stack sin el bootstrap, ejecuta una vez `docker compose exec -u root n8n chown node:node /home/node/.n8n-files`. Para comprobarlo, `tests/n8n/prueba-volumen-binarios.json` escribe y lee un archivo fake en el volumen (impórtalo con `n8n import:workflow` y ejecútalo desde la UI).

## Limitaciones conocidas

- Sin importación del histórico: solo entra el correo recibido después de activar la ingesta.
- Outlook solo vigila la Bandeja de entrada. Lo que tus reglas de Outlook muevan a otras carpetas no entra; ajústalo en `Folders to Include` del trigger.
- El reenvío desde Gmail se envía como texto plano sin adjuntos. Desde Outlook se usa el reenvío nativo de Graph, que sí incluye adjuntos.
- Al archivar en Outlook el mensaje cambia de id, así que una acción posterior sobre ese mismo correo fallará. Por eso el archivado siempre se ejecuta el último.
- Solo se guarda el cuerpo en texto plano (hasta 20.000 caracteres), no los adjuntos.
- El correo de cuentas M365 corporativas queda copiado en tu Postgres local. Revisa que lo permita la política de tu empresa.

## Estructura

```
docker-compose.yml         Postgres 17 + n8n 2.42.6 (+ Ollama con GPU y --profile ai, + ClamAV con --profile av), solo en 127.0.0.1
config/clamav/             clamd.conf y freshclam.conf (los de la imagen con los límites del plan)
.env.example               Variables; .env se genera con scripts/new-env.ps1
sql/init.sql               Esquema mail, roles mail_app / mail_reader y funciones
tests/fixtures/            Correos fake: catálogo, manifiesto (verdad esperada) y fixtures del spike #22
tests/av/                  Prueba de los servicios de antivirus en un proyecto Docker efímero (node tests/av/probar-antivirus.js)
workflows/                 Workflows de n8n (se importan con el bootstrap)
scripts/                   new-env, bootstrap, set-mcp-token, validate-workflows
tests/n8n/                 Workflows de prueba manual (el bootstrap no los importa)
docs/setup-oauth.md        Apps OAuth de Google y Microsoft paso a paso
.cursor/mcp.json           Conexión MCP de Cursor
```
