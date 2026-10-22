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
| `PANEL_REMOTO_CORREOS` | `false`: pestaña Correos oculta, `/api/correos` y `/api/correos/<id>` 403 | Buscador y detalle de correos (no recomendado con Dev Tunnels) |
| `PANEL_REMOTO_INFORMES` (#906) | `false`: pestaña Informes oculta, `/api/informes` y `/informes/...` 403 | Pestaña Informes con la lista blanca de abajo |

- **Se ve siempre:** Estado (reglas, servicios, concurrencia, cuentas con la dirección enmascarada `ab…@dominio`, histórico, etiquetas pendientes, IA, errores técnicos redactados, auditoría) y Etiquetas (recuentos; sin enlace a los correos si Correos está oculto). La cabecera muestra «Acceso remoto · sin correos» mientras Correos esté oculto.
- **Controles:** igual que en local, con la clave del panel y su diálogo de confirmación (Pausar disponible; Activar exige escribir `ACTIVAR`). La fila de `panel.auditoria` queda marcada como remota: `ip` empieza por `remoto` y `navegador` por `[remoto <host>]`.

### Informes en remoto (`PANEL_REMOTO_INFORMES=true`)

Decisión del usuario del 22-oct: el túnel es privado (solo su cuenta de GitHub), va por HTTPS y el panel pide su clave, así que los informes pueden verse fuera de casa; Correos sigue oculto.

- **Se listan y se sirven** solo archivos de `informes-mailhub` (raíz y hasta dos niveles de subcarpetas) cuyo nombre cumple una de estas reglas, sin distinguir mayúsculas:
  - extensión `.html`, `.md` o `.xlsx` (guías de estudio, informes por temas, análisis por remitente, `vigilancia-mailhub.md`, correos interesantes);
  - `flashcards-<letras, números y guiones>.csv` (tarjetas de estudio).
- **No se listan y responden 403** (en local siguen disponibles): `reglas-remitente-*.csv` (dominios de remitentes exportados) y cualquier otro `.csv`, `filtros-gmail-*.xml` (filtros de Gmail con dominios) y cualquier otra extensión (`.txt`, `.log`, `.json`, `.pdf`, `.xml`, `.sql`, `.ps1`, `.js`...). La regla se aplica por el nombre, exista o no el archivo.
- **Enlaces firmados:** un enlace o una pestaña nueva no pueden enviar `X-Panel-Token`, así que en remoto `/api/informes` (que sí la exige) devuelve cada archivo con una firma HMAC de la clave del panel, ligada a su ruta y válida 15 minutos; `/informes/...` sin firma, con la de otro archivo o caducada responde 401 (y cuenta para el límite de 20 fallos por minuto). La lista se refresca cada minuto con la pestaña abierta; si un enlace caduca, vuelve a la pestaña Informes.
- **Igual que en local:** solo lectura (la carpeta se monta `:ro`), path traversal bloqueado (`..`, barras invertidas, enlaces simbólicos), HTML aislado con su propia CSP (`sandbox` sin `allow-same-origin` y sin red: sus scripts no ven el panel ni su clave), `Content-Disposition` (`inline` para HTML y Markdown, `attachment` para Excel y CSV o con «Descargar») y `Cache-Control: no-store`.
- **Auditoría:** cada archivo pedido en remoto deja en el log del panel (`docker compose logs panel`) una línea `{"evento":"informe-remoto","t":"<hora UTC>","archivo":"<ruta>","resultado":"servido|bloqueado|sin-firma|no-existe","descarga":true|false}`, sin el contenido ni la IP.

**Privacidad:** con el Dev Tunnel, el tráfico va cifrado con HTTPS solo hasta el relay de Microsoft (`*.devtunnels.ms`), que termina el TLS y puede ver las peticiones, la clave del panel y los informes descargados. Los informes contienen datos derivados de tus correos: asuntos, remitentes, enlaces y extractos. Con Tailscale `serve` (opción 2) el cifrado es extremo a extremo hasta tu PC.

**Desactivarlo:** pon `PANEL_REMOTO_INFORMES=false` (o borra la línea) en `.env` y recrea solo el panel con `docker compose --profile panel up -d --build --no-deps panel`. Para cortar todo el acceso remoto, deja de reenviar el puerto (ver abajo).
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
