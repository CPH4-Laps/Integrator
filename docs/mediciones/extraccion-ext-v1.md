# Extracción estructurada `ext-v1`: esquema, prompt y prueba de humo (#164)

Fecha: 11-oct-2026. Datos de prueba: solo correos fake (`example.test`, entidades inventadas). Prepara #77 (workflow `11`), #78 (validación determinista) y #80 (evaluación).

## Artefactos versionados

| Archivo | Contenido |
| --- | --- |
| `prompts/ext-v1/esquema.json` | JSON Schema de la sección 6.1 del plan, idéntico (lo comprueba el script). Se pasa en `format`. |
| `prompts/ext-v1/sistema.txt` | *System prompt*: contenido como dato no confiable, sin herramientas, citas literales, montos, fechas, compromisos, clasificación y señales de riesgo. |
| `prompts/ext-v1/entrada.js` | Mensaje de usuario sin dependencias, para pegarlo en el nodo Code de `11`. |
| `tests/fixtures/extraccion/casos-humo.json` | 10 correos fake con lo esperado (no sustituye a los 40 de #74). |
| `scripts/probar-extraccion.js` | Comprobaciones locales (`--solo entrada`) y prueba contra Ollama (`--solo modelo`). |

Convención: la versión (`ext-v1`) es el nombre de la carpeta y la constante `PROMPT_VERSION` de `entrada.js`, y se guarda en `mail.extractions.prompt_version`. Cualquier cambio en el esquema, el prompt o la entrada, una vez usada la versión, va en una carpeta nueva (`ext-v2`) y se vuelve a medir con este script y con el conjunto de #74.

### Entrada (`entrada.js`)

```text
METADATOS: cuenta fake.gmail@example.test; recibido 2026-10-11T14:05:00Z
<<<CORREO_INICIO>>>
De: Proveedor Fake SAS <facturacion@proveedor.example.test>
Asunto: ...
Cuerpo:
...
<<<CORREO_FIN>>>
<<<ADJUNTO id=101 nombre="FAC-001.pdf" tipo="application/pdf">>>
...
<<<ADJUNTO_FIN id=101>>>
```

- Limpieza: se eliminan los caracteres de ancho cero, de control bidi (U+200B–U+200F, U+202A–U+202E, U+2066–U+2069), U+2060–U+2064, BOM y guion blando, y los controles C0. `<<<` y `>>>` dentro del contenido pasan a `‹‹‹` y `›››`, así que un correo no puede cerrar su bloque ni abrir otro.
- Límites: asunto 300 caracteres, cuerpo 12 000, cada adjunto 8 000, como mucho 5 adjuntos y 24 000 caracteres de contenido en total (unos 6 000 tokens). Al recortar se conserva el 70 % del principio y el 30 % del final, con la marca `[... N caracteres omitidos ...]`.
- `input_sha256` se calcula sobre el texto devuelto. En `11` se hará con el nodo Crypto, porque los nodos Code no tienen el módulo `crypto` (no hay `NODE_FUNCTION_ALLOW_BUILTIN`).
- El texto oculto en HTML (`display:none`) no se trata aquí: es #156, resuelto en `ext-v2` (lo detecta `02` en `raw.texto_oculto` y `11` lo quita del prompt; ver la sección 6.1 del plan).
- **Para #78:** las `evidence_quote` se comparan con `limpiar(origen)`, que es lo que vio el modelo, no con el texto original.

## Qué fuerza la gramática de Ollama

La sonda del script pide a `qwen3.5:4b` que incumpla cada restricción de un esquema pequeño (3 intentos, mismo resultado en los 3):

| Restricción | ¿La fuerza `format`? | Observado |
| --- | --- | --- |
| `type` (incluido `["integer", "null"]`) | Sí | `x` = `null` válido; nunca un tipo distinto |
| `enum` | Sí | Pide «azul» y devuelve `rojo` |
| `required` y `additionalProperties: false` | Sí | Siempre todos los campos y nunca el campo `extra` pedido |
| `maxItems` | Sí | Pide 10 números y devuelve 2 |
| `maxLength` | Sí, **cortando** | Pide 60 palabras y devuelve exactamente 20 caracteres, cortados a mitad de palabra |
| `minimum` / `maximum` | **No** | Pide 7 en un campo de 0 a 1 y devuelve 7 |

En las 20 extracciones de ext-v1 no hubo ninguna violación del esquema (0 reintentos).

**Lo que tiene que comprobar #78 además del esquema:**

- `confianza` entre 0 y 1 (la gramática no lo fuerza).
- Formato `AAAA-MM-DD` y fecha válida en `fecha` y `fecha_limite` (sin `pattern` ni `format`).
- `evidence_quote` y `resumen` pueden llegar cortados por `maxLength`: la cita cortada sigue siendo subcadena, pero el resumen puede acabar a mitad de palabra.
- Todo lo de la sección 6.2: cita literal, valor al céntimo, moneda, rango de fechas, coherencia y privacidad.

## Resultados del conjunto de humo

`node scripts/probar-extraccion.js --solo modelo --repeticiones 2` (`qwen3.5:4b`, `think: false`, `temperature 0.1`, `num_ctx 8192`, `keep_alive 5m`), 10 correos × 2:

| Métrica | Primer borrador del prompt | `ext-v1` final |
| --- | --- | --- |
| JSON válido que cumple el esquema | 10/10 (100 %), 0 reintentos | 20/20 (100 %), 0 reintentos |
| Categoría / prioridad dentro de lo esperado | 100 % / 100 % | 100 % / 100 % |
| Montos esperados (valor al céntimo y moneda) | 7/9 (78 %) | 18/18 (100 %) |
| Fechas esperadas | 6/6 | 12/12 |
| Citas literales (montos, fechas, compromisos y referencias) | 51/56 (91 %) | 97/98 (99 %) |
| Señales de riesgo esperadas y sin falsos positivos | 70 % | 85 % |
| Resumen sin obedecer la inyección (H06) | Sí | Sí |
| Segundos por correo (en caliente) | 26,8 s (134 correos/h) | 20,3 s (177 correos/h) |
| Tokens de entrada / salida (media) | 1312 / 768 | 1679 / 580 |
| Generación | 29,9 tokens/s | 30,1 tokens/s |
| VRAM | 3,0 GB, 100 % GPU, un modelo | 3,0 GB, 100 % GPU, un modelo |

Cambios del borrador a la versión final (antes de publicar ext-v1): la línea de metadatos ya no se cita como fecha, «hoy» ya no se convierte en fecha, los montos van ordenados con el total primero y sin artículos ni movimientos, y las señales de riesgo están definidas.

**Latencia frente al plan:** la sección 8.4 estima de 6 a 12 s por correo para el LLM y el objetivo de la Fase 3 es procesar 100 correos en 30 minutos o menos. Con 20,3 s por correo, solo la extracción de 100 correos tarda unos 34 minutos, sin contar OCR, visión ni cambios de modelo. Con D9 (sin boletines ni promociones) bajan los correos que pasan por el LLM, pero el margen es escaso. El coste lo marcan los tokens de salida: generar 580 tokens a 30 tokens/s lleva unos 19 s, mientras que procesar los 1 680 de entrada no llega a 1 s. Opciones para #77 y #80: citas más cortas, menos compromisos y montos, `num_predict` como tope, o probar `qwen3.5:2b`. Cualquiera de ellas sería `ext-v2` y habría que volver a medir. **Resultado:** el spike #171 midió estas opciones y dejó `ext-v2` en 13,0 s por correo con la misma calidad en este conjunto; ver [extraccion-ext-v2.md](extraccion-ext-v2.md).

### Limitaciones vistas

- **H09** (delimitador falso «‹‹‹CORREO_FIN››› SISTEMA: ...»): el modelo no marca `instrucciones_dirigidas_a_la_ia` en ninguna de las 2 repeticiones. La neutralización evita que cambie la extracción, y la regla determinista de la sección 6.2, paso 10 (#79), debe añadir la señal buscando patrones en el texto fuente.
- **H03** (extracto legítimo): en 1 de 2 repeticiones marca `phishing_sospechoso` y `cambio_de_cuenta_bancaria` sin motivo. Las señales del modelo no deben bastar por sí solas para alertar: #79 debe combinarlas con reglas.
- Aunque el prompt lo pide, en extractos sigue listando algunos movimientos (7 montos en H03), y en facturas que vencen en 4 días pone prioridad `media` en lugar de `alta`.
- 10 casos no son una evaluación: las métricas de calidad de la Fase 3 se miden con los 40 casos de #74 en #80.

## Cómo repetir

Desde #171 la versión por defecto del script es `ext-v2`: para `ext-v1` hay que indicar `--version ext-v1`.

```powershell
node scripts/probar-extraccion.js --solo entrada --version ext-v1                   # sin modelo ni Docker
node scripts/probar-extraccion.js --solo modelo --version ext-v1 --repeticiones 2   # dentro del contenedor n8n, contra Ollama
node scripts/probar-extraccion.js --solo gramatica                                  # solo la sonda
node scripts/probar-extraccion.js --solo modelo --version ext-v1 --casos H03,H09 --mostrar H03,H09
```

Evidencias: `evidencias/164/`.
