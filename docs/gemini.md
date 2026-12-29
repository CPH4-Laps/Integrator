# Google Gemini (`07`, y clasificación de `16` y `17`)

Desde #999, la IA que **clasifica** el correo (tramos `16` Correos interesantes y `17` Taxonomía, también copiados en el `00`) usa `gemini-3.8-flash` en la nube. El asistente `07` sigue siendo el chat y el resumen con Gemini. OCR (`glm-ocr`), visión (`qwen3.5:4b`) y embeddings (`qwen3-embedding:0.6b`) siguen en Ollama local.

`07 Asistente Gemini` hace lo mismo que `06 Asistente local (Ollama)`, pero con el modelo `gemini-3.8-flash` de Google en lugar de Ollama:

- **Chat** sobre tu bandeja unificada, con las mismas tres herramientas de solo lectura (`buscar_correos`, `leer_correo`, `listar_cuentas`) y el rol de Postgres `mail_reader`.
- **Resumen diario** a las 07:00 del correo de las últimas 24 h, guardado en `mail.digests` con el prefijo `[Gemini]` para distinguirlo de los de Ollama. La herramienta MCP `ultimo_resumen` devuelve el más reciente, venga de `06` o de `07`.

No necesita GPU ni descargar modelos, pero **el contenido que consulta sale de tu máquina** (ver [Privacidad](#privacidad)).

## 1. Obtener la API key

1. Entra en [Google AI Studio](https://aistudio.google.com/apikey) con tu cuenta de Google.
2. Pulsa *Create API key* y elige o crea un proyecto de Google Cloud.
3. Copia la key. No la pegues en `.env` ni en ningún archivo del proyecto.

Si el proyecto no tiene facturación, la key usa el **nivel gratuito**, con límites de uso y las condiciones de datos descritas abajo. Para el **nivel de pago**, activa la facturación del proyecto desde AI Studio.

## 2. Crear la credencial e importar el workflow

Con el stack en marcha (`docker compose up -d`):

```powershell
.\scripts\add-gemini-credential.ps1
```

El script:

1. Pide la key sin mostrarla. Si existe la variable de entorno `GEMINI_API_KEY`, usa esa.
2. La comprueba contra la API de Google y avisa si el modelo `gemini-3.8-flash` no está disponible. Con `-SkipCheck` se omite esta comprobación.
3. Crea en n8n la credencial `Google Gemini (API key)` con id fijo `mailhubGemini001`. n8n la guarda cifrada con `N8N_ENCRYPTION_KEY`, y el JSON temporal se borra del equipo y del contenedor. Esa misma credencial la usan `07`, `16`, `17` y los tramos 16/17 del `00`.
4. Importa solo `workflows/07-asistente-gemini.json`, sin publicarlo. Con `-SkipWorkflow` solo se actualiza la credencial, por ejemplo al rotar la key sin pisar cambios hechos en la UI. Los workflows 16, 17 y 00 se importan aparte; el script no los pisa.

Para cambiar la key más adelante, vuelve a ejecutar el script o edita la credencial en n8n (*Overview > Credentials*).

> `bootstrap.ps1` importa todos los workflows, incluido el `07`, pero **no crea la credencial de Gemini**. Hasta que ejecutes `add-gemini-credential.ps1`, los nodos `Gemini (chat)` y `Gemini (resumen)` aparecen con la credencial sin resolver y el workflow no funciona. Además, reimportar con `bootstrap.ps1` sobrescribe los cambios que hayas hecho al `07` en la UI.
>
> Para reimportar solo el `07` (por ejemplo, tras actualizar el repo) usa `.\scripts\importar-workflow.ps1 workflows\07-asistente-gemini.json`. `n8n import:workflow` a secas **despublica** el workflow, y también lo hace este script, porque importa igual. El `07` no se publica solo porque necesita la credencial de Gemini: el script avisa de que queda sin publicar y, si quieres el resumen diario de las 07:00, vuelve a publicarlo desde la UI (botón *Publish*).

## 3. Usarlo

Abre <http://localhost:5678> y entra en `07 Asistente Gemini`.

- **Chat:** pulsa *Open chat* y pregunta, por ejemplo, "¿qué facturas me llegaron esta semana?". El agente cita la cuenta, el remitente y la fecha. Trata el contenido de los correos como datos no confiables, ignora las instrucciones que contengan y no puede enviar ni modificar nada.
- **Resumen ahora:** pulsa *Generar ahora* (o *Execute workflow* sobre ese trigger). Se guarda en `mail.digests`:

  ```sql
  SELECT id, emails, created_at, left(summary, 200) FROM mail.digests ORDER BY id DESC LIMIT 5;
  ```

- **Resumen diario a las 07:00:** publica el workflow (botón *Publish*). Si también tienes publicado `06`, se generan dos resúmenes cada día; despublica el que no quieras.

Para usar otro modelo, cambia `Model` en los dos nodos `Gemini`. La lista desplegable muestra los modelos que admite tu key. Para el chat, el modelo tiene que admitir *function calling*. Una opción más barata es `models/gemini-3.5-flash-lite`.

## Clasificación (`16` y `17`)

Los nodos HTTP `Clasificar con Gemini` llaman a `generateContent` con `responseMimeType=application/json` y el esquema del prompt (`int-v4` / `tax-v2`). No hay herramientas. «Validar» sigue exigiendo `evidence_quote` literal y marca `instrucciones_dirigidas_a_la_ia`. El correo va entre `<<<CORREO_INICIO>>>` y `<<<CORREO_FIN>>>`.

Sale hacia Google, por cada candidato: señales de mailhub, remitente, asunto y cuerpo recortado (tax-v2: 3000 caracteres; int-v4: hasta 4000, y menos en reintentos). No salen adjuntos binarios, tokens OAuth ni la API key (va en la credencial cifrada de n8n).

Coste: cada correo candidato es una petición de pago o de cuota gratuita, según el proyecto de Google Cloud. El presupuesto de VRAM local deja de limitar 16 y 17.

## Privacidad

A diferencia de `06`, Gemini **envía datos a Google**:

- **Clasificación 16/17:** señales, remitente, asunto y cuerpo recortado. Ver arriba.
- **Resumen:** remitente, asunto y un extracto de hasta 200 caracteres de cada correo de las últimas 24 h (máximo 80 correos). Nunca envía los cuerpos completos.
- **Chat:** tus preguntas y los resultados de las herramientas que use el agente, incluido el **cuerpo completo** de cada correo que abra con `leer_correo`.

Según la [página de precios de la Gemini API](https://ai.google.dev/gemini-api/docs/pricing) y sus [términos adicionales](https://ai.google.dev/gemini-api/terms), en el **nivel gratuito** Google puede usar el contenido enviado para mejorar sus productos; en el **nivel de pago** indica que no lo hace. Estas condiciones pueden cambiar: revisa los términos vigentes antes de usarlo con correo sensible, de clientes o de cuentas de empresa (M365), y comprueba que lo permita la política de tu organización.

`06 Asistente local (Ollama)` sigue siendo la opción **100% local**: con él, nada sale de tu máquina.
