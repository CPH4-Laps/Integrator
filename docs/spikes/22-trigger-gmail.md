# Spike #22: salida del trigger de Gmail (y Outlook) en n8n 2.42.6

Pregunta: ¿qué estructura exacta produce el trigger de Gmail con `simple: false`, con y sin `downloadAttachments`, dónde vienen los adjuntos y las imágenes inline, y cuál es la regla correcta de `has_attachments` según D2?

Método (D28, sin cuenta real):

1. Lectura del código instalado en la imagen `docker.n8n.io/n8nio/n8n:2.42.6` (`n8n-nodes-base/dist/nodes/Google/Gmail` y `Microsoft/Outlook`, `n8n-core`).
2. Ejecución de la función real `parseRawEmail` del nodo, dentro de esa imagen, sobre 9 correos MIME fake (`example.test`) con y sin `downloadAttachments`. Solo se simula `prepareBinaryData` (devuelve nombre, MIME y bytes).
3. Aplicación de la regla propuesta a esa salida y comparación con un manifiesto de resultados esperados.

Versiones observadas: n8n **2.42.6**, `mailparser` **3.9.3**.

Rutas dentro de la imagen (prefijo `NB = /usr/local/lib/node_modules/n8n/node_modules/.pnpm/n8n-nodes-base@file++++home+runner+_work+n8n+n8n+packages+nodes-base/node_modules/n8n-nodes-base/dist/nodes`):

| Archivo | Líneas | Qué hace |
| --- | --- | --- |
| `NB/Google/Gmail/GmailTrigger.node.js` | 326-336 | `simple: false` pide el mensaje con `format: 'raw'`. |
| `NB/Google/Gmail/GmailTrigger.node.js` | 366-369 | Con `simple: false` llama a `parseRawEmail` con el prefijo `options.dataPropertyAttachmentsPrefixName` (por defecto `attachment_`). |
| `NB/Google/Gmail/GenericFunctions.js` | 113-149 | `parseRawEmail`: `simpleParser` de mailparser, copia `id`, `threadId`, `labelIds`, `sizeEstimate`, crea binarios solo si `options.downloadAttachments` y **borra** `attachments` y `headerLines` del JSON. |
| `NB/Microsoft/Outlook/trigger/GenericFunctions.js` | 14-24, 63-73 | Outlook: `output` raw/simple/fields y descarga de adjuntos. |
| `NB/Microsoft/Outlook/v2/transport/index.js` | 129-153 | `downloadAttachments`: solo si `message.hasAttachments === true`. |
| `NB/Set/v2/helpers/utils.js` | 49-51 | El Set 3.4 de `01` («Cuenta: ...») conserva `binary` (no tiene `stripBinary`). |
| `n8n-core/dist/binary-data/binary-data.service.js` | `store()` | Forma del binario: `fileSize` legible y `bytes` exacto. |

## 1. Salida JSON del trigger de Gmail (`simple: false`)

Es igual con y sin `downloadAttachments`. Ejemplo del caso G5 (HTML con logo inline + PDF), datos fake:

```json
{
  "id": "fake-g5-inline-y-pdf",
  "threadId": "fake-hilo-g5-inline-y-pdf",
  "labelIds": ["INBOX", "UNREAD"],
  "sizeEstimate": 1154,
  "headers": {
    "from": "From: \"Proveedor Fake\" <facturacion@proveedor.example.test>",
    "to": "To: fake.gmail@example.test",
    "subject": "Subject: G5 inline y PDF",
    "date": "Date: Thu, 15 Oct 2026 10:00:00 -0500",
    "message-id": "Message-ID: <g5@proveedor.example.test>",
    "mime-version": "MIME-Version: 1.0",
    "content-type": "Content-Type: multipart/mixed; boundary=\"b5\""
  },
  "html": "<p>Logo:</p><img src=\"data:image/png;base64,iVBORw0KGgo...\" alt=\"logo\">",
  "text": "Hola, adjuntamos la factura fake FAC-001 por 1.234.567,89 COP.",
  "textAsHtml": "<p>Hola, adjuntamos la factura fake FAC-001 por 1.234.567,89 COP.</p>",
  "subject": "G5 inline y PDF",
  "date": "2026-10-15T15:00:00.000Z",
  "from": { "value": [{ "address": "facturacion@proveedor.example.test", "name": "Proveedor Fake" }], "html": "...", "text": "\"Proveedor Fake\" <facturacion@proveedor.example.test>" },
  "to": { "value": [{ "address": "fake.gmail@example.test", "name": "" }], "html": "...", "text": "fake.gmail@example.test" },
  "messageId": "<g5@proveedor.example.test>"
}
```

Detalles que importan:

- **`attachments` no existe** (`attachments: undefined` en `GenericFunctions.js:138`). Por eso `02 Normalizar`, que calcula `Array.isArray(m.attachments) && m.attachments.length > 0`, da **siempre `false`** en Gmail, con o sin descarga. Esto confirma el bug #28.
- `headers` es un objeto con la clave en minúsculas y como valor **la línea completa** (`"Content-Type: multipart/mixed; ..."`), no solo el valor. Solo están las cabeceras de nivel superior y, si una se repite (`Received`), queda la última.
- No vienen `raw`, `payload`, `snippet` ni `internalDate`. `cc`, `inReplyTo` y `references` aparecen solo si existen en el correo.
- `date` ya es ISO (string), `from`/`to`/`cc` tienen el formato de mailparser (`{ value: [{ address, name }], html, text }`), que `02` ya entiende.
- **Imágenes inline:** mailparser (`keepCidLinks: false`, que el nodo no permite cambiar) sustituye cada `src="cid:..."` por un `data:` URI con la imagen completa en base64. En el JSON ya no queda ningún `cid:` y cada imagen inline viaja dos veces (en `html` y como binario, si se descarga).

## 2. Binarios (`downloadAttachments`)

| Opción | Resultado |
| --- | --- |
| `downloadAttachments: false` (configuración actual de `01`) | **Sin `binary`**, aunque el correo tenga adjuntos. No queda ninguna pista de los adjuntos salvo la cabecera `content-type`. |
| `downloadAttachments: true` | Un binario por cada elemento de `attachments` de mailparser, en el orden del árbol MIME: `attachment_0`, `attachment_1`... (prefijo configurable con *Attachment Prefix*). |

Qué entra como binario (observado):

| Caso fake | Binarios con descarga |
| --- | --- |
| G3 PDF adjunto | `attachment_0` = `factura-fake.pdf`, `application/pdf` |
| G4 solo imagen inline con `cid` | `attachment_0` = `logo.png`, `image/png` (es inline) |
| G5 imagen inline + PDF | `attachment_0` = `logo.png` (inline), `attachment_1` = `factura-fake.pdf` |
| G7 imagen con `Content-Disposition: inline` sin `cid` | `attachment_0` = `foto.png` |
| G8 invitación `text/calendar` dentro de `multipart/alternative` | `attachment_0` **sin nombre**, `text/calendar` |
| G9 correo adjunto (`message/rfc822`) | `attachment_0` = `reenviado.eml`, `message/rfc822` |

Forma de cada binario en n8n (modo `filesystem`): `{ mimeType, fileType, fileExtension, fileName, fileSize: "70 B", bytes: 70, id: "filesystem-v2:...", data: "filesystem-v2" }`. **No incluye** `contentDisposition`, `cid`, `related` ni `isInline`: mailparser sí los tenía (ver `mailparser_attachments_descartados` en el fixture), pero el nodo los descarta.

## 3. Trigger de Outlook (Graph)

- Con `output: raw` (configuración de `01`) el JSON es el mensaje de Graph, con `hasAttachments`. Graph **excluye los adjuntos inline** de `hasAttachments`, que es justo D2.
- `downloadAttachments` **solo descarga si `hasAttachments === true`** (`transport/index.js:139`) y entonces descarga **todos** los de `/messages/{id}/attachments`, incluidos los inline. El binario se llama `<prefijo><i>`, con `fileName = attachment.name`, sin `isInline` ni `contentId`.
- Consecuencia: un correo de Outlook con **solo imágenes inline** no trae binarios, así que esas imágenes no llegarían a 08 (D2 dice que sí se procesan). Ver «Riesgos».
- El HTML de Graph conserva `src="cid:image001.png@..."`, de modo que un binario inline se reconoce porque su nombre aparece tras `cid:`.

## 4. Regla propuesta de `has_attachments` (C3, coherente con D2)

Implementación de referencia, sin dependencias y lista para el nodo Code: [`tests/fixtures/spike-22/regla-has-attachments.js`](../../tests/fixtures/spike-22/regla-has-attachments.js).

**Gmail** (`adjuntosGmail(m, binary, descargados)`):

1. Si hay binarios o `01` descargó adjuntos (`descargados`):
   - Un binario es **inline** si en `m.html` hay un `data:` URI con el mismo MIME y el mismo número de bytes (`binary.bytes`); cada `data:` URI se empareja una sola vez.
   - Un binario `text/calendar` **sin nombre** es parte del cuerpo (invitación), no un adjunto.
   - `has_attachments = true` si queda al menos un binario que no es inline ni cuerpo.
2. Si no hay binarios y no se descargaron: `has_attachments = true` si `headers['content-type']` empieza por `Content-Type: multipart/mixed`.

**Outlook:** `has_attachments = hasAttachments` (sin cambios). En `attachments_meta`, un binario es inline si su nombre aparece como `cid:<nombre>` en el HTML.

> Implementado en `02 Normalizar` (#27) con los dos ajustes de QA de #29: en Outlook, si hay binarios, `has_attachments` es `true` solo si alguno no es inline (si no hay binarios, `hasAttachments`); y los `cid:` que no coinciden con ningún nombre se asignan a las imágenes restantes, de menor a mayor tamaño. En Outlook, `cid` guarda el `cid:` emparejado. Prueba: `node scripts/fake-mail/probar-normalizar.js`.

`attachments_meta` por binario: `{ clave, nombre, mime_declarado, bytes, inline, cid: null, es_cuerpo }`. El `cid` **no se puede recuperar** en Gmail (mailparser lo sustituye) ni en Outlook (el nodo no lo devuelve): queda `null`.

Resultado sobre el fixture (salida real de `parseRawEmail`), igual al manifiesto en los 22 casos:

| Caso | Con descarga | Sin descarga (regla de cabecera) |
| --- | --- | --- |
| G1 texto plano | false | false |
| G2 texto + HTML | false | false |
| G3 PDF | **true** | **true** |
| G4 solo inline (D2) | false (`logo.png` inline) | false |
| G5 inline + PDF | **true** (`logo.png` inline) | **true** |
| G6 `multipart/mixed` sin adjuntos | false | true (falso positivo conocido) |
| G7 imagen inline sin `cid` | **true** | **true** |
| G8 invitación ICS en el cuerpo | false | false |
| G9 correo adjunto | **true** | **true** |
| O1–O4 Outlook | igual a `hasAttachments`; en O4 `image001.png` sale como inline | — |

## 5. Propuesta de corrección (para #27/#28/#29 y #56/#57)

1. **`01 Ingesta`** (C4, #57): en el trigger de Gmail `options.downloadAttachments = true` (prefijo `attachment_` por defecto) y en los de Outlook `options.downloadAttachments = true`. En cada nodo «Cuenta: ...» añadir `_attachments_downloaded = true` para que `02` distinga «no hay adjuntos» de «no se descargaron».
2. **`02 Normalizar`** (C3, #29):
   - Sustituir `has_attachments: Array.isArray(m.attachments) && ...` por la regla de la sección 4 (`adjuntosGmail` y `adjuntosOutlook`).
   - Añadir `attachments_meta` a la salida y devolver `{ json, binary }` para conservar los binarios hasta el nodo de C5 (#58), recordando que el nodo Postgres no propaga `binary`.
3. **Fixtures (#10):** el generador debe producir para Gmail la forma de la sección 1 (`headers` con la línea completa, `html` con `data:` URI en lugar de `cid:`, sin `attachments`) y los binarios con `bytes`. Los `.eml` de este spike sirven de semilla.
4. Mientras `downloadAttachments` siga apagado, la regla de cabecera ya corrige el caso principal del bug #28 (PDF adjunto → `true`).

## 6. Riesgos que solo confirma un buzón real (anotar en la prueba final #21)

- **Outlook con solo imágenes inline**: el trigger no las descarga (`hasAttachments = false`). Si D2 exige procesarlas, hace falta una llamada extra a `/messages/{id}/attachments` (issue aparte).
- Remitentes que ya ponen `data:` URI propios en el HTML: podrían emparejarse con un adjunto real del mismo MIME y tamaño (muy improbable por el requisito de bytes exactos).
- Invitaciones de Google Calendar: suelen llevar además `invite.ics` como adjunto con nombre, que contaría como adjunto.
- Imágenes inline sin `cid` (G7, Apple Mail): Gmail las muestra como adjuntos; se cuentan como adjunto. Comprobar que Graph hace lo mismo.
- Adjuntos `itemAttachment`/`referenceAttachment` de Outlook (`$value`) y nombres con caracteres no ASCII.
- Memoria: cada imagen inline viaja en base64 dentro de `html`; con muchos logos el JSON de la ejecución crece.

## Cómo reproducir

```powershell
node tests/fixtures/spike-22/generar-mime.js
docker run --rm -v "${PWD}/tests/fixtures/spike-22:/work" --entrypoint node docker.n8n.io/n8nio/n8n:2.42.6 /work/ejecutar-en-n8n.js
node tests/fixtures/spike-22/probar-regla.js
```

| Archivo | Contenido |
| --- | --- |
| `tests/fixtures/spike-22/generar-mime.js` | Genera los 9 `.eml` fake (G1–G9). |
| `tests/fixtures/spike-22/eml/` | Los `.eml` generados (versionados como fixture para #10). |
| `tests/fixtures/spike-22/ejecutar-en-n8n.js` | Ejecuta `parseRawEmail` real dentro de la imagen de n8n. |
| `tests/fixtures/spike-22/salida-parseRawEmail.json` | Salida observada (JSON, binarios y adjuntos que mailparser descarta). |
| `tests/fixtures/spike-22/outlook-graph-fake.json` | Items fake con la forma del trigger de Outlook. |
| `tests/fixtures/spike-22/manifiesto-spike22.json` | Resultado esperado por caso. |
| `tests/fixtures/spike-22/regla-has-attachments.js` | Regla propuesta. |
| `tests/fixtures/spike-22/probar-regla.js` | Aplica la regla y la compara con el manifiesto. |
| `evidencias/22/probar-regla.txt` | Salida de la última ejecución. |
