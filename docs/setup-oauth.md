# Conectar cuentas Gmail, Outlook y Microsoft 365 a n8n local

Todas las cuentas se conectan por OAuth2 contra **tus propias apps** de Google y Microsoft, así que los tokens se quedan cifrados en tu Postgres local y nadie más (ni n8n, ni Composio) actúa como intermediario.

Necesitas crear **una sola app por proveedor**. Con ella conectas todas las cuentas de ese proveedor, con una credencial de n8n por cuenta.

URL de redirección (igual para ambos proveedores):

```
http://localhost:5678/rest/oauth2-credential/callback
```

---

## 1. Google (cuentas @gmail.com)

### 1.1 Crear la app

1. Entra a [Google Cloud Console](https://console.cloud.google.com/) con cualquiera de tus cuentas y crea un proyecto, por ejemplo `mailhub-local`.
2. **APIs y servicios > Biblioteca**: busca **Gmail API** y pulsa **Habilitar**.
3. **Google Auth Platform > Branding**: nombre de la app (`mailhub-local`) y tu correo de soporte.
4. **Google Auth Platform > Audience**: tipo de usuario **External**.
5. **Google Auth Platform > Clients > Create client**:
   - Tipo: **Web application**.
   - Authorized redirect URIs: `http://localhost:5678/rest/oauth2-credential/callback`.
   - Guarda el **Client ID** y el **Client secret**.
6. **Google Auth Platform > Audience > Publish app**, para pasarla a **In production**.

> **Importante:** si la app se queda en *Testing*, Google invalida los refresh tokens de Gmail a los **7 días** y tendrías que reconectar cada cuenta todas las semanas. En *In production* sin verificar no caducan. La única diferencia es que, al conectar, Google muestra "Google no ha verificado esta app": pulsa **Configuración avanzada > Ir a mailhub-local (no seguro)**. Es seguro porque la app es tuya. El límite es de 100 usuarios, de sobra para uso personal.

### 1.2 Conectar cada cuenta en n8n

1. En n8n: **Credentials > Add credential > Gmail OAuth2 API**.
2. Pega el Client ID y el Client Secret. Deja **Custom Scopes** desactivado.
3. En **Allowed HTTP Request Domains**, elige *Specific Domains* y escribe `gmail.googleapis.com` (o deja *All*). Lo usan los nodos HTTP Request de `04` y del histórico del `00` (#762).
4. **Sign in with Google**: elige la cuenta y acepta los permisos.
5. Renombra la credencial como `Gmail - tu.cuenta@gmail.com`.
6. Repite el proceso por cada cuenta Gmail, con el mismo Client ID y Secret.

Si cambias la contraseña de la cuenta de Google o revocas el acceso en [myaccount.google.com/permissions](https://myaccount.google.com/permissions), el token deja de valer y hay que pulsar **Reconnect** en la credencial.

---

## 2. Microsoft (Outlook/Hotmail/Live personales y Microsoft 365)

Outlook.com ya no admite IMAP con contraseña, así que OAuth con Microsoft Graph es la única vía.

### 2.1 Crear la app (App Registration)

1. Entra a [Microsoft Entra admin center](https://entra.microsoft.com/) > **Entra ID > App registrations > New registration** (en versiones anteriores del portal: *Identity > Applications > App registrations*).
   - Si solo tienes cuentas personales, Microsoft ya no permite registrar apps fuera de un directorio. Crea una [cuenta gratuita de Azure](https://azure.microsoft.com/free/): genera un directorio ("Default Directory") donde registrar la app. Registrar apps no tiene coste.
   - Si tienes permisos en un tenant M365 propio, puedes registrarla ahí.
2. Datos del registro:
   - Name: `mailhub-local`.
   - Supported account types: **Accounts in any organizational directory (Any Microsoft Entra ID tenant - Multitenant) and personal Microsoft accounts (e.g. Skype, Xbox)**. Esta opción es la que permite conectar a la vez cuentas personales y corporativas.
   - Redirect URI: plataforma **Web**, `http://localhost:5678/rest/oauth2-credential/callback`.
3. En **Overview**, copia el **Application (client) ID**.
4. **Certificates & secrets > New client secret**: copia el **Value**, no el *Secret ID*. **Apunta la fecha de caducidad** (máximo 24 meses): cuando caduque, todas las cuentas Microsoft dejan de sincronizar hasta que crees otro secreto y lo pegues en cada credencial.
5. **API permissions > Add a permission > Microsoft Graph > Delegated permissions**. Añade solo estos (permisos mínimos, #893):
   - `openid`, `offline_access`, `User.Read`
   - `Mail.ReadWrite`: leer el correo, sus adjuntos y la lista de carpetas, y poner y quitar categorías. Graph no tiene un permiso «solo categorías»: lo que mailhub puede hacer con él lo limita la lista blanca de la sección 2.5.
   - `MailboxSettings.ReadWrite`: crear las categorías 01–10 con su color (`masterCategories`). Con `MailboxSettings.Read` las categorías se ponen igual, pero sin color.
   - **Sin `Mail.Send`:** mailhub nunca envía, reenvía ni responde desde Outlook (ni personal ni M365) y tampoco crea borradores (2.5). Si la app ya lo tenía, quítalo (**Remove permission**).

### 2.2 Conectar cada cuenta en n8n

1. **Credentials > Add credential > Microsoft Outlook OAuth2 API**.
2. Pega el Client ID y el Client Secret (el *Value*).
3. Activa **Custom Scopes** y en **Enabled Scopes** escribe exactamente:

   ```
   openid offline_access User.Read Mail.ReadWrite MailboxSettings.ReadWrite
   ```

   Los scopes por defecto de n8n incluyen además contactos, calendarios y permisos `*.Shared`. Algunos no los admiten las cuentas personales y, en las corporativas, obligan a pedir más consentimiento. Con esta lista funcionan el trigger, el nodo de Outlook del histórico y el ejecutor de acciones. **Si ya tenías la credencial con la lista anterior** (`Mail.Send MailboxSettings.Read`), cambia *Enabled Scopes*, guarda y pulsa **Reconnect**.
4. En **Allowed HTTP Request Domains**, elige *Specific Domains* y escribe `graph.microsoft.com`: lo usan los nodos HTTP Request del `00 Mailhub Outlook cuenta` (`04 · HTTP: Outlook`, `04 · HTTP: Outlook (leer)`, `Histórico · Listar página` y los de imágenes inline). Sin dominio, esos nodos fallan; el trigger sigue funcionando.
5. Deja **Use Shared Mailbox** desactivado y pulsa **Connect my account**. Elige la cuenta (n8n fuerza el selector de cuenta).
6. Renombra la credencial si quieres (por ejemplo `Outlook personal` o `M365 trabajo`): solo letras, números, espacios y `. _ ( ) -`. El nombre es lo que se pasa al script de la sección 2.4.
7. Repite el proceso por cada cuenta.

### 2.3 Cuentas Microsoft 365 corporativas

- Muchos tenants bloquean que un usuario autorice apps de terceros. Si al conectar ves **"Need admin approval"** (`AADSTS65001` o `AADSTS90094`), pide al administrador de ese tenant que abra este enlace y acepte (sustituye los valores):

  ```
  https://login.microsoftonline.com/<dominio-o-tenant-id>/adminconsent?client_id=<CLIENT_ID>
  ```

- Las políticas de acceso condicional (dispositivo administrado, MFA, ubicación) también pueden bloquear la conexión o el refresco del token. Eso solo lo resuelve el administrador.
- **Cumplimiento:** copiar correo corporativo a una base de datos personal o reenviarlo fuera de la empresa puede incumplir la política de tu empresa (DLP, retención, confidencialidad). En `mail.accounts` estas cuentas quedan con `kind = 'm365'`, y las reglas de ejemplo **no reenvían** correos de cuentas `m365`. Revísalo con tu empresa antes de activar la ingesta.
- **El correo de una cuenta `m365` nunca se reenvía** (#333, migración 009). Hay varias barreras y cada una basta por sí sola. `03` solo encola un `forward` en cuentas `personal`. La base rechaza cualquier `forward` de una cuenta `m365`, venga de una regla, de una inserción a mano o de otro workflow, y `claim_actions` no lo entrega. `04` lo vuelve a comprobar antes de construir la petición y, si llega uno, lo deja en `error` sin llamar al proveedor.
- **Cómo se fija el tipo.** Lo decide `_account_kind` (`personal` o `m365`) en el nodo `Cuenta: ...` de `01` y se valida en **cada** ingesta:
  - Sin `_account_kind`, o con otro valor, `02` falla con un mensaje que lo pide y no guarda nada. Nunca supone `personal`.
  - Si una cuenta guardada como `personal` recibe un correo con `_account_kind = m365`, pasa a `m365`.
  - Una cuenta `m365` nunca se rebaja sola. Si `01` la marca `personal`, sigue como `m365` y aparece una alerta `politica_m365` de discrepancia.
- **Al pasar una cuenta a `m365`** (por la ingesta o a mano), sus `forward` pendientes o reintentables quedan en `error` sin reintentos, con el motivo «bloqueado: política M365», y aparece **una** alerta `politica_m365` para la cuenta (sin cuerpo ni adjuntos).
- **Si aun así un `forward` de una cuenta `m365` llega a la cola** (por ejemplo, insertado como superusuario), no sale: `claim_actions` no lo entrega a `04` y lo deja en `error` sin reintentos, con **una** alerta `politica_m365` que da el número de la acción. Lo mismo si `04` lo recibe por otra vía y lo bloquea: una sola alerta por acción, aunque `04` vuelva a pasar.
- **Consultar o corregir el tipo.** `.\scripts\tipo-cuenta.ps1` lista las cuentas y su tipo. Para subir una a `m365` sin esperar a un correo:

  ```powershell
  .\scripts\tipo-cuenta.ps1 -Cuenta tu@empresa.com -Tipo m365
  ```

  Rebajar una cuenta de `m365` a `personal` solo lo puede hacer el superusuario de Postgres; `mail_app`, la credencial de los workflows, no puede. El script lo hace como superusuario y pide `-Confirmar` (`-Tipo personal -Confirmar`; con `-Proveedor gmail|outlook` si la dirección existe en los dos). Hazlo solo si la cuenta de verdad no es corporativa y corrige también `_account_kind` en `01`, o la siguiente ingesta la volverá a subir. Los reenvíos ya cancelados siguen cancelados.

### 2.4 Conectar la cuenta a mailhub (un comando, #893)

Con la credencial de la sección 2.2 ya conectada, en PowerShell, en la carpeta del repo:

```powershell
.\scripts\agregar-cuenta-outlook.ps1 -Credencial 'Microsoft Outlook account' -WhatIf   # en seco: no pide nada ni importa nada
.\scripts\agregar-cuenta-outlook.ps1 -Credencial 'Microsoft Outlook account'           # de verdad
.\scripts\agregar-cuenta-outlook.ps1 -Credencial 'M365 trabajo' -Tipo m365            # cuenta de trabajo o de centro educativo
```

- Pide la dirección sin mostrarla, comprueba que la base tiene las migraciones 049 y 051, que la credencial existe y que esa dirección no está ya en ningún workflow, importa y publica `00 Mailhub Outlook cuenta N` (`mhOutlookCta000N`, de la plantilla `workflows/00-mailhub-outlook-cuenta.json`) con esa credencial, esa dirección y ese tipo, y reinicia n8n una vez. Si el nombre de la credencial no coincide, lista las Microsoft Outlook OAuth2 de n8n (solo el nombre) y deja elegir.
- **Tipo:** sin `-Tipo`, `personal` solo si el dominio es de Outlook.com (`outlook.*`, `hotmail.*`, `live.*`, `msn.com`); cualquier otro dominio queda `m365`, que nunca reenvía (2.3). Para m365, el script recuerda la política y el consentimiento del administrador si hizo falta.
- **Qué hace la cuenta nueva:** su trigger vigila la **Bandeja de entrada** cada 2 min (con adjuntos y, si faltan, las imágenes inline por Graph); 02, 08 y 03 como en Gmail; y lo común (antivirus, extracción, embeddings, resumen, IA de 16 y 17) lo sigue haciendo el `00` principal de Gmail para todas las cuentas: tiene que estar publicado.
- **Histórico:** con las reglas activas (`.\scripts\reglas-modo.ps1`), la Bandeja de entrada entera por Graph, del más reciente al más antiguo, 20 correos cada 2 min, dentro del freno de 300 acciones de reglas en 24 h; ante un 429 o un 5xx espera lo que diga `Retry-After` (o 2, 4, 8... hasta 60 min). Cada 6 h vuelve a mirar lo reciente por si el trigger se saltó algo. Las demás carpetas no se importan salvo que lo actives, y siempre en solo lectura (2.5).
- **Categorías con colores:** la taxonomía 01–10 son **categorías de Outlook** con el mismo nombre que las etiquetas de Gmail (`02 TRABAJO/Proyectos`...). En el primer minuto con las reglas activas se crean las que falten con su color (01 rojo, 02 azul, 03 morado, 04 verde, 05 verde oscuro, 06 naranja, 07 arándano, 08 gris, 09 amarillo, 10 gris oscuro; `01 ACCIÓN/Urgente` rojo oscuro; las subcategorías, el de su categoría). Después, cada minuto, un PATCH por correo que **solo** añade o quita categorías administradas: las tuyas se conservan, y nunca pone `01 ACCIÓN/Urgente`, `Hoy` ni `Esta semana`. Si cambias el color de una, se respeta.
- **Límites:** tope de 3000 acciones de etiquetas/categorías en 24 h por cuenta y freno de 300 acciones de reglas en 24 h, como en Gmail. Nada más que categorías: ver 2.5.
- **Diferencias con Gmail:** categorías en vez de etiquetas (planas, no anidadas: el «/» es parte del nombre); solo la Bandeja de entrada; si mueves un correo de carpeta, su id de Graph cambia y mailhub no lo sigue ni lo devuelve (el 404 no se reintenta ni gasta topes); no hay barrido de borrados. Los filtros nativos (`scripts\filtros-gmail.ps1`, XML) son solo de Gmail; mailhub no crea reglas de bandeja de Outlook (`messageRules`).
- **Actualizarlo** con la versión del repo, conservando cuenta, tipo, credencial y punto de lectura del trigger: `.\scripts\actualizar-00.ps1 -Id mhOutlookCta0001` (con `-SinReiniciar` no reinicia n8n; el workflow nuevo se activa en el siguiente reinicio o al volver a publicarlo desde la UI). **Pararlo todo:** `.\scripts\reglas-modo.ps1 -Pausar`.

### 2.5 Carpetas intocables y lista blanca de Outlook (#902, migración 051)

mailhub no toca la organización de tu buzón de Outlook. Solo **lee** y **pone o quita sus categorías 01–10 en los correos de la Bandeja de entrada**. Nunca mueve, archiva, copia, borra (ni a Elementos eliminados), reenvía, responde, envía ni crea borradores, y nunca crea, renombra ni borra carpetas ni reglas de bandeja. Lo garantizan tres barreras independientes, y cada una basta por sí sola:

1. **La base** (trigger `actions_outlook_lista_blanca` en `mail.actions`). En una cuenta `outlook` solo se aceptan estas acciones:
   - `sync_labels`, `create_label` y `patch_label` de la regla `mailhub-etiquetas` con una categoría de la taxonomía.
   - `add_labels` de `mailhub-etiquetas`, solo con categorías de la taxonomía y solo sobre un correo de la Bandeja de entrada.
   - `mark_read`, solo si activas `outlook_marcar_leido` y solo en la Bandeja de entrada.

   Cualquier otra (venga de una regla, del agente, del MCP o de una inserción a mano) queda en `error` con `attempts = 99` y el motivo «bloqueado: ...». No se reserva nunca, volver a ponerla en cola no la desbloquea y salta la invariante `outlook_acciones_bloqueadas_7d` (FALLO), además de verse en los errores del panel.
2. **`03`**: en Outlook las reglas no encolan ninguna acción (las categorías las encola `04 · Encolar categorías`); `mark_read`, solo con el ajuste.
3. **`04 · Lista blanca Graph`**: un nodo justo antes de cada nodo HTTP de `04`. Solo deja pasar:

   | Método | URL de Graph (`https://graph.microsoft.com/v1.0/me`) | Para qué |
   | --- | --- | --- |
   | GET | `/messages/{id}?$select=id,categories` | leer las categorías de un correo |
   | GET | `/outlook/masterCategories` | leer las categorías maestras |
   | PATCH | `/messages/{id}`, cuerpo solo `categories` | poner o quitar categorías administradas (las tuyas se conservan) |
   | POST | `/outlook/masterCategories`, cuerpo `displayName` (taxonomía) y `color` | crear una categoría 01–10 |
   | PATCH | `/outlook/masterCategories/{id}`, cuerpo solo `color` | colorearla |
   | PATCH | `/messages/{id}`, cuerpo solo `isRead: true` | solo con `outlook_marcar_leido` |

   El resto de los nodos solo hacen GET de lectura: el trigger (solo la Bandeja de entrada), las imágenes inline, el histórico, el inventario de carpetas y la lectura de un correo. `node scripts/auditar-graph-outlook.js --detalle` lista cada nodo con su método y su URL, y prueba las dos listas blancas con 39 peticiones prohibidas (mover, copiar, borrar, carpetas, reglas, reenviar, responder, enviar, borradores...). `validate-workflows.js` la ejecuta siempre.

- **Inventario de carpetas (solo lectura):** cada 6 h, `Carpetas · Cada 5 minutos` lee con GET la lista de tus carpetas y subcarpetas: nombre, ruta, total y sin leer, nunca el contenido. Lo guarda en `mail.mail_folders`, y cada correo importado guarda su carpeta (`mail.emails.folder_id`, con la ruta en `mail.email_folders`). En el panel, la tarjeta de la cuenta muestra «Carpetas: solo lectura» y el inventario; en el acceso remoto, de cada nombre solo la inicial.
- **De las demás carpetas no se guarda copia de ningún correo** (decisión del 22-oct, 15:56): ni cuerpo, ni asunto, ni adjuntos. Solo el inventario de carpetas y, en una fase siguiente, un índice local de remitente y carpeta para proponerte reglas de Outlook.
- **Índice remitente→carpeta (migración 052, activado):** para conocer tu forma de organizar el correo, mailhub recorre con GET los mensajes de tus carpetas propias, también las que cuelgan de la Bandeja de entrada. No mira la Bandeja de entrada, Borradores, Enviados, Elementos eliminados, Correo no deseado, Bandeja de salida, lo que cuelga de ellas ni las ocultas. De cada mensaje pide **solo** `from`, `sender`, `parentFolderId` y `receivedDateTime`, y guarda **solo agregados** en `mail.outlook_sender_folders`: remitente, carpeta, número de correos y primera y última fecha. Nunca guarda copia, asunto, cuerpo, adjuntos ni ids de esos correos. Recorre página a página y es reanudable. Ante un 429 espera el `Retry-After`. Cada 7 días lo rehace entero y cada 20 h suma solo lo nuevo. Se desactiva con `.\scripts\outlook-carpetas.ps1 -Cuenta <id> -Indice off`.
- **Carpeta sugerida y su categoría:** cuando entra en la Bandeja de entrada un correo de un remitente que sueles guardar en una carpeta (3 correos o más y al menos el 60 % en ella), mailhub guarda esa carpeta como sugerida (`mail.outlook_email_suggestions`). Si no hay datos del remitente, mira su dominio (5 correos o más y el 60 %, nunca webmail ni el dominio de tu cuenta). Si la carpeta tiene categoría, el correo la recibe, y sustituye a «Sin clasificar». Nunca mueve el correo. mailhub propone la categoría de cada carpeta por su nombre (`mail.outlook_folder_categories`, origen `auto`). La cambias con `.\scripts\outlook-carpetas.ps1 -Cuenta <id> -Carpeta '<ruta>' -Categoria '<categoría 01–10>'` o la quitas con `-SinCategoria`.
- **Propuestas de reglas de Outlook:** `.\scripts\proponer-reglas-outlook.ps1` deja en `C:\Code\Davi\informes-mailhub\reglas-outlook-<fecha>.html` y `.csv`, fuera de git, las propuestas «de remitente o dominio R → carpeta X (N correos, % en X)», ordenadas por los correos que cubrirían. Marca como conflicto lo repartido entre varias carpetas. En la consola solo salen conteos. `-Aplicar -Ids 1,2` aprueba las que elijas y pide que escribas `APLICAR` en cada lote: por defecto, una regla que solo asigna la categoría; con `-Mover`, también que **Outlook** las mueva a su carpeta al recibirlas (lo hace Outlook, no mailhub). Crear las reglas (`messageRules`) queda fuera del pipeline automático y de la lista blanca de `04`. En esta versión solo quedan aprobadas en `mail.outlook_rule_requests`, y el ejecutor llega aparte, con tu aprobación.
- **Marcar como leído (desactivado por defecto):** `.\scripts\outlook-carpetas.ps1 -Cuenta <id> -MarcarLeido on`. Solo en la Bandeja de entrada. Sin el script, el estado de cada cuenta: `.\scripts\outlook-carpetas.ps1`.
- **Correos marcados o anclados (petición del 22-oct, 15:32):** a un correo con bandera (marcado o completado) o anclado, mailhub no le pone ni le quita categorías. Lo mira al encolar y otra vez justo antes del PATCH. Cada 6 h vuelve a leer la bandera y el anclado (GET, `check_marca`): si se los quitas, vuelve a categorizarse. Ajuste por cuenta `mail.accounts.no_etiquetar_marcados` (sin valor: activado en Outlook, desactivado en Gmail).
- **Si mueves un correo de carpeta:** mailhub no lo sigue ni lo devuelve. Su categoría se queda donde esté y el siguiente intento de cambiarla da 404, que no se reintenta.

---

## 3. Dónde se usa cada credencial

| Workflow | Qué hay que hacer por cada cuenta |
| --- | --- |
| `01 Ingesta de correo` | Un trigger (Gmail u Outlook) con su credencial, más un nodo `Cuenta: ...` con la dirección. |
| `04 Ejecutor de acciones` | Una salida del Switch `Por cuenta` y un nodo HTTP con la credencial de esa cuenta. |
| `00 Mailhub Gmail cuenta N` / `00 Mailhub Outlook cuenta N` | Nada a mano: `scripts\agregar-cuenta-gmail.ps1` o `scripts\agregar-cuenta-outlook.ps1` ponen la credencial y la dirección. |

Los pasos detallados para añadir o quitar cuentas están en el [README](../README.md).

---

## 4. Errores frecuentes

| Error | Causa | Solución |
| --- | --- | --- |
| `redirect_uri_mismatch` (Google) / `AADSTS50011` (Microsoft) | La URL de redirección no coincide exactamente. | Usa `http://localhost:5678/rest/oauth2-credential/callback`, sin barra final, y abre n8n en `http://localhost:5678`, no en `127.0.0.1`. |
| `invalid_grant` a los 7 días (Google) | La app sigue en *Testing*. | Publícala en *In production* y reconecta. |
| `AADSTS700016` / "unauthorized_client" | La app no admite ese tipo de cuenta. | Supported account types debe ser *multitenant + personal accounts*. |
| `AADSTS7000215` / `invalid_client` | Se copió el *Secret ID* en lugar del *Value*, o el secreto caducó. | Crea otro secreto y pega el *Value*. |
| `AADSTS70000` / scope inválido en cuentas personales | Scopes por defecto de n8n con permisos `*.Shared`. | Activa Custom Scopes con la lista de la sección 2.2. |
| `Need admin approval` | El tenant M365 bloquea el consentimiento de usuario. | Consentimiento del administrador (sección 2.3). |
| `ErrorAccessDenied` o `HTTP 403` en `create_label` / `patch_label` de una cuenta Outlook | La credencial no tiene `MailboxSettings.ReadWrite`. | Las categorías se ponen igual, sin color. Para los colores: scope de la sección 2.2 y **Reconnect**. |
| `no está en Outlook (HTTP 404: movido de carpeta o borrado)` en una acción | El correo se movió de la Bandeja de entrada (su id de Graph cambia) o se borró. | Nada: no se reintenta ni gasta freno ni tope. |
| `bloqueado: Outlook solo categorías...`, `bloqueado: lista blanca de Graph...` o invariante `outlook_acciones_bloqueadas_7d` en FALLO | Algo intentó en Outlook una acción fuera de la lista blanca (2.5): mover, archivar, reenviar, borradores, marcar como leído sin el ajuste... | No se hizo nada en el buzón. Revisa de dónde vino la acción (regla, agente, MCP); no se reintenta. |
| `invalid regular expression: invalid repetition count(s)` en `Histórico · Guardar página` de una cuenta Outlook | La migración 049 validaba los ids de Graph con `{1,512}` y Postgres solo admite hasta 255. | Migración 051: el histórico sigue solo en la siguiente vuelta, sin reiniciar nada. |
| `No allowed domains specified. Configure allowed domains or change restriction setting.` o `This credential is configured to prevent use within an HTTP Request node` (en `04` o en `Histórico · Listar página`) | *Allowed HTTP Request Domains* de la credencial en *Specific Domains* sin dominios, o en *None*. Solo afecta a los nodos HTTP Request: el trigger sigue funcionando. | *Specific Domains* con `gmail.googleapis.com` o `graph.microsoft.com` (secciones 1.2 y 2.2), o *All*, y guarda la credencial. |
