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

1. Entra a [Microsoft Entra admin center](https://entra.microsoft.com/) > **Applications > App registrations > New registration**.
   - Si solo tienes cuentas personales, Microsoft ya no permite registrar apps fuera de un directorio. Crea una [cuenta gratuita de Azure](https://azure.microsoft.com/free/): genera un directorio ("Default Directory") donde registrar la app. Registrar apps no tiene coste.
   - Si tienes permisos en un tenant M365 propio, puedes registrarla ahí.
2. Datos del registro:
   - Name: `mailhub-local`.
   - Supported account types: **Accounts in any organizational directory (Any Microsoft Entra ID tenant - Multitenant) and personal Microsoft accounts (e.g. Skype, Xbox)**. Esta opción es la que permite conectar a la vez cuentas personales y corporativas.
   - Redirect URI: plataforma **Web**, `http://localhost:5678/rest/oauth2-credential/callback`.
3. En **Overview**, copia el **Application (client) ID**.
4. **Certificates & secrets > New client secret**: copia el **Value**, no el *Secret ID*. **Apunta la fecha de caducidad** (máximo 24 meses): cuando caduque, todas las cuentas Microsoft dejan de sincronizar hasta que crees otro secreto y lo pegues en cada credencial.
5. **API permissions > Add a permission > Microsoft Graph > Delegated permissions**. Añade:
   - `openid`, `offline_access`, `User.Read`
   - `Mail.ReadWrite`, `Mail.Send`, `MailboxSettings.Read`

### 2.2 Conectar cada cuenta en n8n

1. **Credentials > Add credential > Microsoft Outlook OAuth2 API**.
2. Pega el Client ID y el Client Secret (el *Value*).
3. Activa **Custom Scopes** y en **Enabled Scopes** escribe exactamente:

   ```
   openid offline_access User.Read Mail.ReadWrite Mail.Send MailboxSettings.Read
   ```

   Los scopes por defecto de n8n incluyen además contactos, calendarios y permisos `*.Shared`. Algunos no los admiten las cuentas personales y, en las corporativas, obligan a pedir más consentimiento. Con esta lista funcionan los triggers, el nodo de Outlook y el ejecutor de acciones.
4. Si la credencial muestra **Allowed HTTP Request Domains**, elige *Specific Domains* y escribe `graph.microsoft.com` (o deja *All*): lo usan los nodos `HTTP: ...` de `04` (#762).
5. Deja **Use Shared Mailbox** desactivado y pulsa **Connect my account**. Elige la cuenta (n8n fuerza el selector de cuenta).
6. Renombra la credencial como `Outlook - tu@outlook.com` o `M365 - tu@empresa.com`.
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

---

## 3. Dónde se usa cada credencial

| Workflow | Qué hay que hacer por cada cuenta |
| --- | --- |
| `01 Ingesta de correo` | Un trigger (Gmail u Outlook) con su credencial, más un nodo `Cuenta: ...` con la dirección. |
| `04 Ejecutor de acciones` | Una salida del Switch `Por cuenta` y un nodo HTTP con la credencial de esa cuenta. |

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
| `No allowed domains specified. Configure allowed domains or change restriction setting.` o `This credential is configured to prevent use within an HTTP Request node` (en `04` o en `Histórico · Listar página`) | *Allowed HTTP Request Domains* de la credencial en *Specific Domains* sin dominios, o en *None*. Solo afecta a los nodos HTTP Request: el trigger sigue funcionando. | *Specific Domains* con `gmail.googleapis.com` o `graph.microsoft.com` (secciones 1.2 y 2.2), o *All*, y guarda la credencial. |
