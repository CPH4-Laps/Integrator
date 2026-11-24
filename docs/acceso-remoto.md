# Acceso remoto privado al panel (#876)

El panel solo escucha en `127.0.0.1:5680`. Para vigilar mailhub desde el móvil fuera de casa hay dos caminos privados; ninguno abre puertos en el router ni publica nada en Internet sin autenticación:

| | Dev Tunnel privado de VS Code | Tailscale `serve` (recomendado) |
| --- | --- | --- |
| Quién puede entrar | Solo tu cuenta de GitHub (la misma con la que VS Code reenvía el puerto) | Solo los dispositivos de tu tailnet |
| Dónde se descifra el tráfico | En el relay de Microsoft (`*.devtunnels.ms` termina TLS): Microsoft podría ver las peticiones, la clave del panel y las respuestas | En tu PC (`tailscaled`): WireGuard extremo a extremo; el servidor de coordinación de Tailscale solo ve metadatos (dispositivos, claves públicas, IPs) y los relays DERP solo ven paquetes cifrados |
| Requisitos | VS Code abierto con el puerto reenviado | Tailscale instalado en el PC y en el móvil, con la misma cuenta |
| Prohibido | Visibilidad **Public** del puerto | **Tailscale Funnel** (publica en Internet) |

Por eso en remoto el panel, por defecto, **no** sirve contenido de correos ni informes.

## Qué se ve y qué no en remoto

Una petición es remota si llega por un proxy (Dev Tunnels y Tailscale `serve` fijan `X-Forwarded-For`, `X-Forwarded-Host` y `X-Forwarded-Proto`, que el cliente no puede quitar) o con un `Host` que no es de loopback. Dos interruptores independientes deciden lo que se ve; uno no abre el otro:

| Variable (`.env`) | Por defecto | `true` en remoto |
| --- | --- | --- |
| `PANEL_REMOTO_CORREOS` | `false`: pestaña Correos oculta, `/api/correos` y `/api/correos/<id>` 403 y el visor `/correo/<id>` (enlaces de informes y guías, #981) muestra «Disponible solo en local» sin pedir datos; los adjuntos nunca se descargan en remoto | Buscador y detalle de correos (no recomendado con Dev Tunnels) |
| `PANEL_REMOTO_INFORMES` (#906) | `false`: pestaña Informes oculta, `/api/informes` y `/informes/...` 403 | Pestaña Informes con la lista blanca de abajo |

- **Se ve siempre:** Estado (reglas, servicios, concurrencia, cuentas con la dirección enmascarada `ab…@dominio`, histórico, etiquetas pendientes, IA, errores técnicos redactados, auditoría) y Etiquetas (recuentos; sin enlace a los correos si Correos está oculto). La cabecera muestra «Acceso remoto · sin correos» mientras Correos esté oculto.
- **Controles:** igual que en local, con la clave del panel y su diálogo de confirmación (Pausar disponible; Activar exige escribir `ACTIVAR`). La fila de `panel.auditoria` queda marcada como remota: `ip` empieza por `remoto` y `navegador` por `[remoto <host>]`.

### Informes en remoto (`PANEL_REMOTO_INFORMES=true`)

Decisión del usuario del 22-oct: el túnel es privado (solo su cuenta de GitHub), va por HTTPS y el panel pide su clave, así que los informes pueden verse fuera de casa; Correos sigue oculto.

- **Se listan y se sirven** solo archivos de `informes-mailhub` (raíz y hasta dos niveles de subcarpetas) cuyo nombre cumple una de estas reglas, sin distinguir mayúsculas:
  - extensión `.html`, `.md` o `.xlsx` (guías de estudio, informes por temas, análisis por remitente, `vigilancia-mailhub.md`, correos interesantes);
  - `flashcards-<letras, números y guiones>.csv` (tarjetas de estudio).
- **No se listan y responden 403** (en local siguen disponibles): `reglas-remitente-*.csv` (dominios de remitentes exportados) y cualquier otro `.csv`, `filtros-gmail-*.xml` (filtros de Gmail con dominios) y cualquier otra extensión (`.txt`, `.log`, `.json`, `.pdf`, `.xml`, `.sql`, `.ps1`, `.js`...). La regla se aplica por el nombre, exista o no el archivo.
- **Cifrados:** en remoto los archivos no se sirven por `/informes/...` (responde 403); se piden por `POST /api/informes/archivo` con la ruta dentro del cuerpo cifrado y llegan cifrados (ver [Cifrado de aplicación](#cifrado-de-aplicación-en-remoto-915)). El navegador los descifra: los HTML se muestran en el visor aislado, los Markdown en la propia página y los Excel y CSV se descargan ya descifrados.
- **Igual que en local:** solo lectura (la carpeta se monta `:ro`), path traversal bloqueado (`..`, barras invertidas, enlaces simbólicos) y HTML aislado con su propia CSP (`sandbox` sin `allow-same-origin` y sin red: sus scripts no ven el panel ni su clave). En remoto el HTML descifrado se pinta dentro de `/visor-informe.html`, un marco del panel con esa misma CSP que recibe el HTML por `postMessage`. Un `blob:` o un `srcdoc` heredarían la CSP del panel y romperían los estilos y scripts del informe. En local siguen `Content-Disposition` y `Cache-Control: no-store`.
- **Auditoría:** cada archivo pedido en remoto deja en el log del panel (`docker compose logs panel`) una línea `{"evento":"informe-remoto","t":"<hora UTC>","archivo":"<ruta>","resultado":"servido|bloqueado|sin-cifrar|no-existe","descarga":true|false}`, sin el contenido ni la IP.

**Privacidad:** los informes contienen datos derivados de tus correos (asuntos, remitentes, enlaces y extractos). Con el Dev Tunnel el HTTPS solo llega hasta el relay de Microsoft (`*.devtunnels.ms`), que termina el TLS y ve las peticiones tal como salen del navegador. Por eso en remoto el panel añade su propio cifrado de aplicación (sección siguiente), con los límites que se explican allí. Con Tailscale `serve` (opción 2) el cifrado es extremo a extremo hasta tu PC.

**Desactivarlo:** pon `PANEL_REMOTO_INFORMES=false` (o borra la línea) en `.env` y recrea solo el panel con `docker compose --profile panel up -d --build --no-deps panel`. Para cortar todo el acceso remoto, deja de reenviar el puerto (ver abajo).

## Cifrado de aplicación en remoto (#915)

Siempre activo en remoto, sin variable que lo apague; en local (`127.0.0.1`) no cambia nada y los scripts siguen usando `X-Panel-Token`.

- **La clave no viaja.** En remoto escribes `PANEL_TOKEN` en el navegador y se queda solo en la memoria de la pestaña: no va a `sessionStorage` ni a cookies, y al recargar hay que volver a escribirla. El navegador (WebCrypto) y el panel (`node:crypto`) derivan de ella con HKDF-SHA-256 dos claves distintas: una HMAC-SHA-256 para autenticar y una AES-256-GCM para cifrar. La sal es `mailhub-panel-e2e-v1` y las info son `mailhub-panel auth v1` y `mailhub-panel cifrado v1`. Una petición remota con `X-Panel-Token` responde 401: así el panel antiguo, que la mandaba en claro, deja de funcionar en remoto en vez de seguir exponiéndola.
- **Peticiones firmadas.** Cada petición lleva `X-Panel-Ts` (milisegundos), `X-Panel-Nonce` (16 bytes aleatorios) y `X-Panel-Firma`. La firma es el HMAC de la versión, el método, la ruta con su query, el timestamp, el nonce y el SHA-256 del cuerpo. El panel admite ±60 s de diferencia de hora (si el móvil va desfasado, corrige una vez con la hora del PC) y anota cada nonce durante 2 minutos: una petición repetida, con otra firma o fuera de hora responde 401 «Clave incorrecta o sesión caducada». Las firmas incorrectas cuentan para el límite de 20 fallos por minuto y quedan en el log (`evento: firma-remota`, solo el motivo).
- **Cuerpos y respuestas cifrados.** Los controles (pausar o activar reglas, papelera, reintentar el histórico) envían su cuerpo cifrado. Toda respuesta a una petición autenticada (estado, etiquetas, lista y archivos de Informes, también los errores 403, 404 o 500) sale como `application/octet-stream` con `X-Panel-Cifrado: v1` y el formato IV aleatorio de 96 bits, texto cifrado y etiqueta GCM. La AAD es la versión, el método, la ruta, el timestamp y el nonce de la petición, así que una respuesta no se puede reutilizar para otra. El navegador rechaza cualquier respuesta remota correcta que no venga cifrada. Siguen en claro el código HTTP, el tamaño, las rutas de la API (no los nombres de los informes, que van en el cuerpo) y los 401 y 429 anteriores a la autenticación.
- **Interfaz.** La cabecera muestra «Cifrado de extremo a extremo de aplicación: activo». Si la firma o el descifrado fallan, vuelve a la pantalla de la clave con «Clave incorrecta o sesión caducada».
- **CSP.** La del panel solo añade `frame-src 'self'` para el visor de informes; ningún dominio externo.

### Lo que protege y lo que no

- **Protege contra la lectura pasiva del relay**, es decir, sus registros o una inspección del tráfico descifrado: sin la clave no ve ni la clave ni los datos, y no puede repetir ni alterar peticiones sin que se note.
- **No protege contra un intermediario activo.** El HTML y el JavaScript del panel también llegan por el relay, así que quien controle el relay podría cambiar el script para capturar la clave cuando la escribes y, con ella, todo lo demás. Subresource Integrity no lo evita, porque el HTML que declara los hashes también pasa por el relay. Por eso no es un cifrado de extremo a extremo perfecto: es una capa contra la lectura pasiva.
- **La protección completa es Tailscale** (`serve`, [#883](https://github.com/CPH4-Laps/Integrator/issues/883)): el TLS y WireGuard terminan en tu PC y ningún tercero ve ni sirve el JavaScript.

### Rotar la clave

Hasta el 22-oct la clave viajaba en claro hasta el relay en la cabecera `X-Panel-Token`. Rótala ahora y cada vez que sospeches que se ha visto:

```powershell
.\scripts\panel.ps1 -RotarClave
```

Genera un `PANEL_TOKEN` nuevo, lo guarda en `.env` y lo copia al portapapeles sin mostrarlo, y recrea solo el panel (`--no-deps`: n8n y Postgres no se tocan). Guarda la clave nueva en tu gestor de contraseñas y vuelve a entrar en el panel en local y en el móvil; la anterior deja de valer.

### Comprobarlo

- Pruebas con vectores sintéticos (derivación, HMAC, cifrado y descifrado entre WebCrypto y `node:crypto`, timestamp viejo, nonce repetido, HMAC incorrecto, texto cifrado alterado): `panel/test/cifrado.test.ts`. Se ejecutan en cada `docker build` del panel, y si fallan no se genera la imagen.
- Humo contra el panel en marcha, imitando el relay, sin mostrar la clave ni el host y sin abrir informes:

  ```powershell
  $env:PANEL_TOKEN = (Select-String -Path .env -Pattern '^PANEL_TOKEN=(.+)$').Matches[0].Groups[1].Value
  $env:HUMO_HOST = ((Select-String -Path .env -Pattern '^PANEL_ALLOWED_HOSTS=(.+)$').Matches[0].Groups[1].Value -split ',')[0].Trim()
  node panel\test\humo-remoto.mjs
  Remove-Item Env:PANEL_TOKEN, Env:HUMO_HOST
  ```
- **Cabeceras:** en remoto por HTTPS, `Strict-Transport-Security`; siempre CSP `connect-src 'self'`, `X-Frame-Options: DENY` y `Cache-Control: no-store` en la API. La CSP no admite ningún dominio de Microsoft ni de Tailscale: todo es mismo origen.

## Configuración (`.env`)

```dotenv
# Hosts exactos host[:puerto], separados por comas, sin comodines. 127.0.0.1 y localhost se aceptan siempre.
PANEL_ALLOWED_HOSTS=demo-5680.example.test
PANEL_REMOTO_CORREOS=false
PANEL_REMOTO_INFORMES=false
```

Un valor distinto de `true` o `false` en cualquiera de los dos impide arrancar el panel.

El servidor valida `Host`, `X-Forwarded-Host` y `Origin` contra esa lista exacta: un reenvío desde un host que no está en ella responde 403 (motivo `reenvio` en el log) y una entrada con `*`, esquema o ruta impide arrancar el panel. Tras cambiar `.env`, recrea **solo** el panel:

```powershell
docker compose --profile panel up -d --build --no-deps panel
```

## Opción 1: Dev Tunnel privado de VS Code

1. En VS Code, pestaña **Puertos** → **Reenviar un puerto** → `5680`. Comprueba que la columna **Visibilidad** dice **Privado** (clic derecho → Visibilidad del puerto → Privado). Nunca **Public**.
2. Copia la dirección reenviada (`https://<id>-5680.<región>.devtunnels.ms`) y añade el host, sin `https://`, a `PANEL_ALLOWED_HOSTS` en `.env`; recrea el panel con el comando de arriba.
3. Comprueba que es privado, sin cookies: debe responder 302 al login de GitHub, nunca 200.

   ```powershell
   curl.exe -s -o NUL -w "%{http_code} %{redirect_url}`n" https://<id>-5680.<región>.devtunnels.ms/api/estado
   # 302 https://global.rel.tunnels.api.visualstudio.com/auth/github?...
   ```

4. En el móvil abre la dirección, inicia sesión en GitHub con **tu** cuenta, acepta el aviso de Dev Tunnels y escribe la clave del panel (`PANEL_TOKEN`; mejor desde un gestor de contraseñas que la sincronice).

El panel, en remoto, envía la cookie de sesión del túnel (`credentials: 'same-origin'`), la cabecera `X-Tunnel-Skip-AntiPhishing-Page: true` y no sigue redirecciones: si la sesión del túnel caduca, muestra «La sesión del túnel ha caducado: recarga la página». El relay reescribe `Host` y `Origin` a `localhost`; el panel usa `X-Forwarded-Host` para saber el host real.

**Quitarlo:** en la pestaña Puertos, clic derecho en 5680 → **Dejar de reenviar el puerto** (o cierra VS Code), y quita el host de `PANEL_ALLOWED_HOSTS` y recrea el panel con `--no-deps`.

## Opción 2: Tailscale `serve` (recomendada)

Pendiente: Tailscale no estaba instalado el 22-oct. Pasos previstos:

1. Instala Tailscale en el PC (<https://tailscale.com/download/windows>) y en el móvil (App Store o Google Play) e inicia sesión **con la misma cuenta** en los dos.
2. En la consola de administración de Tailscale activa **MagicDNS** y **HTTPS Certificates**. El certificado es de Let's Encrypt: el nombre `<equipo>.<tailnet>.ts.net` queda en los registros públicos de Certificate Transparency (el nombre, no el tráfico).
3. Publica el panel y Grafana **solo dentro de la tailnet** (nunca `tailscale funnel`):

   ```powershell
   tailscale serve --bg --https=443 http://127.0.0.1:5680
   tailscale serve --bg --https=8443 http://127.0.0.1:3001
   tailscale serve status
   ```

4. Añade `<equipo>.<tailnet>.ts.net` a `PANEL_ALLOWED_HOSTS` y recrea el panel con `--no-deps`. Para Grafana, `GF_SERVER_ROOT_URL` debería pasar a `https://<equipo>.<tailnet>.ts.net:8443/` (el acceso local por `127.0.0.1:3001` sigue funcionando: Grafana no fuerza el dominio); queda para el siguiente paso, junto con `scripts\acceso-remoto.ps1` (`-Estado`, `-Activar`, `-Quitar`).
5. En el móvil, con Tailscale conectado: `https://<equipo>.<tailnet>.ts.net/` (panel) y `https://<equipo>.<tailnet>.ts.net:8443/` (Grafana).

**Quitarlo:** `tailscale serve reset`, quitar el host de `PANEL_ALLOWED_HOSTS` y recrear el panel con `--no-deps`.

## Avisos en el móvil (propuesta, sin implementar)

Las alertas de Grafana (8 aprovisionadas, #843) y del vigilante solo se ven hoy abriendo Grafana. Opciones que no sacan datos de correos:

- **ntfy autoalojado en la tailnet** (contenedor `binwiederhier/ntfy` en `127.0.0.1`, publicado con `tailscale serve`) y un contact point *webhook* de Grafana con solo el nombre y el estado de la alerta. En Android la app de ntfy recibe al instante desde el servidor propio. En iOS no hay push sin pasar por `ntfy.sh` (`upstream-base-url`: solo reenvía un aviso con el id del mensaje, sin texto, y la app lo descarga de tu servidor); sin él, solo llega con la app abierta.
- **Correo a ti mismo** con solo el título de la alerta (SMTP de Grafana, ahora desactivado: necesitaría una contraseña de aplicación como secret de compose).
- **Telegram o similar:** funciona en iOS y Android sin servidor propio, pero el texto pasa por un tercero; solo con el título de la alerta.

Ninguna está activada: el contact point se prepara cuando decidas cuál.
