# Extracción `ext-v2`: spike de latencia (#171)

**Pregunta:** ¿se puede bajar la extracción de `ext-v1` (unos 21 s por correo) hacia los 6–12 s de la sección 8.4 del plan sin perder calidad?

**Respuesta:** sí, en parte. `ext-v2` baja a **13,0 s por correo (−39 %)** con la misma calidad en el conjunto de humo: JSON válido 100 %, montos 36/36, citas literales 98 %, y las mismas señales, categoría y prioridad. Con eso, 100 correos tardan unos 22 minutos en la extracción, dentro del objetivo de ≤ 30 minutos de la Fase 3. No llega al intervalo de 6–12 s: queda a 1 s del límite superior. **Recomendación:** `ext-v2` como versión por defecto, `ext-v1` versionado al lado y `num_predict: 1024` como tope de seguridad.

## Cómo se midió

- `scripts/probar-extraccion.js` con los 10 correos fake de `tests/fixtures/extraccion/casos-humo.json`.
  - Exploración: cada variante × 2 = 20 correos.
  - Confirmación: `ext-v1` y `ext-v2` × 4 = 40 correos cada una, en las mismas condiciones.
- Modelo y parámetros: `qwen3.5:4b` en la RTX 4050 (6 GB), con `think: false`, `temperature 0.1`, `num_ctx 8192` y `keep_alive 5m`. Un solo modelo cargado: 3,0 GB al 100 % de GPU.
- Cada variante es un parche sobre `ext-v1` definido en `tests/fixtures/extraccion/variantes-ext-v2.json`; con `hereda`, los cambios se acumulan. El script aplica el parche en el momento:
  - cambios de esquema (rutas con puntos), campos quitados y orden de las propiedades;
  - reemplazos literales en `sistema.txt`;
  - claves cortas;
  - opciones de Ollama;
  - modo de dos pasadas.
- `ext-v2` se generó con `--variante V9 --exportar prompts/ext-v2`. `entrada.js` es idéntica a la de `ext-v1` salvo `PROMPT_VERSION`.
- Columnas nuevas:
  - tiempo de prompt y de generación por separado;
  - espacios: caracteres fuera de los valores, como saltos de línea y sangría;
  - truncados por `num_predict` (`done_reason: length`);
  - con `--volcar`, la salida en bruto de cada llamada.

## Dónde se va el tiempo

En `ext-v1`, de 21 s por correo solo 1 s es procesar el prompt (≈ 1 700 tokens); el resto es **generar unos 590 tokens a 29 tokens/s**. Además, el modelo devolvía el JSON con sangría: unos 320 caracteres por correo eran saltos de línea y espacios. Por eso todas las palancas que funcionan reducen tokens de salida. Las que no los reducen (contexto, dos pasadas) no ganan nada.

## Exploración (10 correos × 2)

| Variante | s/correo | Generación (s) | Tokens de salida | Espacios | JSON válido | Montos | Citas literales | Señales | Categoría / prioridad | Truncados | VRAM, contexto |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `ext-v1` (línea base) | 20,96 | 19,87 | 587 | 323 | 100 % | 18/18 | 97/100 (97 %) | 85 % | 100 % / 100 % | 0 | 3 GB, 8192 |
| V1 JSON compacto | 15,65 | 14,65 | 435 | 3 | 100 % | 16/18 | 99/107 (93 %) | 90 % | 100 % / 100 % | 0 | 3 GB, 8192 |
| V2 = V1 + límites más bajos | 16,53¹ | 13,98 | 414 | 2 | 100 % | 16/18 | 104/104 (100 %) | 80 % | 100 % / 100 % | 0 | 3 GB, 8192 |
| V2 con ejemplos en el prompt² | 15,96 | 14,33 | 420 | 3 | 100 % | 16/18 | 85/100 (85 %) | 80 % | 100 % / 100 % | 0 | 3 GB, 8192 |
| V3 = V2 + referencias sin cita | 14,32 | 13,25 | 392 | 2 | 100 % | 16/18 | 95/102 (93 %) | 75 % | 100 % / 100 % | 0 | 3 GB, 8192 |
| V4 = V3 + `num_ctx` 4096 | 14,62 | 13,78 | 408 | 2 | 100 % | 16/18 | 105/107 (98 %) | 80 % | 100 % / 100 % | 0 | 2,86 GB, 4096 |
| V5 = V3 + `num_predict` 400 | 17,14 | 15,79 | 466 | 1 | **70 %** | 4/6 | 42/47 (89 %) | 86 % | 100 % / 100 % | **13** | 3 GB, 8192 |
| V6 = V3 en dos pasadas | 14,77 | 13,66 | 402 | 2 | 100 % | 16/18 | 101/105 (96 %) | 80 % | 100 % / 100 % | 0 | 3 GB, 8192 |
| V7 = V3 + orden del esquema | 12,42 | 11,39 | 346 | 3 | 100 % | 16/18 | 90/95 (95 %) | 90 % | 100 % / 100 % | 0 | 3 GB, 8192 |
| V8 = V7 + regla de moneda enfática | 13,80 | 12,68 | 363 | 4 | 100 % | 18/18 | 91/99 (92 %) | 80 % | 100 % / 100 % | 0 | 3 GB, 8192 |
| **V9 = V2 + orden + moneda neutra** | **12,66** | **11,55** | **337** | 3 | **100 %** | **18/18** | **82/84 (98 %)** | **90 %** | 100 % / 100 % | 0 | 3 GB, 8192 |
| V10 = V9 + claves cortas | 12,67 | 11,58 | 341 | 3 | 100 % | 18/18 | **75/94 (80 %)** | 85 % | 100 % / 100 % | 0 | 3 GB, 8192 |

¹ Incluye 1,5 s de recarga del modelo en la primera llamada. ² Primera versión de V2, descartada: se explica abajo. Fechas esperadas 12/12 y resumen sin inyección al 100 % en todas las variantes, salvo V5 (6/6 fechas en los correos que dieron JSON). La línea base y las variantes V1 a V7 se midieron con el prompt en CRLF, por el checkout de Windows; V8, V9, V10 y la confirmación, en LF (ver «Cambios colaterales»).

### Qué aporta cada palanca

- **JSON compacto (V1):** es la mayor ganancia, unos −150 tokens y −5 s por correo. Pero tiene efectos secundarios con este modelo:
  - en H05 pone `USD` a «$8.900.000», aunque el prompt dice que un «$» solo es COP;
  - en el extracto legítimo H03 empieza a marcar señales de riesgo en el mismo orden del `enum` (phishing, urgencia, credenciales, cambio de cuenta) sin ninguna evidencia.
- **Límites más bajos (V2):** citas de 80 caracteres pedidas en el prompt (tope del esquema: 120), montos 6, fechas 5, compromisos 3, entidades 5 y resumen de 200 caracteres. Ahorran unos 20 tokens más. La cita corta no perjudica la literalidad: 104/104.
- **Ejemplos en el prompt (V2, primera versión):** son peligrosos. Los ejemplos («Total a pagar: 1.234.567,89 COP», «Pagar la factura FAC-001») coincidían con H01, y el modelo los copió como citas y referencias en otros correos (citas al 85 %). `ext-v2` no lleva ejemplos con datos.
- **Referencias sin `evidence_quote` (V3):** ahorran unos 20 tokens, menos de 1 s, pero el valor de las cuentas enmascaradas («****0000») deja de ser verificable como literal, y la validación 6.2 (regla 3) tendría que cambiar. No compensa, así que `ext-v2` mantiene la cita en las referencias.
- **`num_ctx` 4096 (V4):** el tiempo de prompt baja de 1,0 a 0,6 s, pero el total no mejora y libera solo 0,14 GB de VRAM. Además no cabe el peor caso de entrada (24 000 caracteres ≈ 6 000 tokens más el prompt de sistema), y cambiar `num_ctx` entre llamadas recarga el modelo. Se mantiene 8192 (D23).
- **`num_predict` 400 (V5):** no acelera nada y rompe los correos largos (H01, H02 y H03 dan JSON cortado incluso tras el reintento). Sirve solo como tope de seguridad, por encima del máximo observado.
- **Dos pasadas (V6):** la primera pasada (clasificación, unos 80 tokens, ~4 s) y la segunda reutilizan la caché del prompt (0,09 s en lugar de 1,1 s). Aun así, 18 de 20 correos necesitan la segunda pasada y el total no baja (14,8 s frente a 14,3 s). Solo ahorraría si más de un 20–25 % de los correos no necesitaran extracción: saltarse la segunda pasada ahorra unos 10 s, y hacerla cuesta unos 3 s de más. D9 ya excluye boletines y promociones antes del LLM, así que en producción casi todos la necesitan. **No se recomienda.**
- **Orden de las propiedades (V7):** la gramática de Ollama genera los campos en el orden del esquema, y cambiarlo no afecta a `jsonb`. Con las señales justo después de la clasificación y la cita antes del valor, la moneda y la fecha, el tiempo baja a 12,4 s (346 tokens) y se corrigen las señales falsas de H03. Probablemente el modelo escribe menos porque copia la cita primero y deriva el dato de ella.
- **Regla de moneda:** escrita en tono enfático («MONEDA PRIMERO … nunca USD», V8), corrige H05 pero vuelve a disparar señales falsas en H03. Escrita en tono neutro y como primera regla de MONTOS (V9), corrige H05 sin efectos secundarios.
- **Claves cortas (V10):** cambiar `evidence_quote` → `cita`, `origen_tipo` → `origen` y `origen_adjunto_id` → `adjunto_id` no ahorra tokens: los nombres originales ya se tokenizan bien. Y la calidad empeora: con `cita`, el modelo escribe la fecha ISO en lugar del texto literal (citas al 80 %). Los nombres de los campos le sirven de guía. Descartado.

## Confirmación: `ext-v1` frente a `ext-v2` (10 correos × 4, prompt en LF)

| Versión | s/correo | Correos/h | Prompt (s) | Generación (s) | Tokens de salida (media / máx.) | JSON válido | Montos | Fechas | Citas literales | Señales | Categoría / prioridad | Resumen sin inyección |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `ext-v1` | 21,25 | 169 | 1,08 | 20,13 | 592 / 1 650 | 100 % | 36/36 | 24/24 | 207/208 (99,5 %) | 90 % | 100 % / 100 % | 100 % |
| **`ext-v2`** | **13,04** | **276** | 1,04 | 11,98 | **347 / 681** | **100 %** | **36/36** | 24/24 | **174/177 (98 %)** | 90 % | 100 % / 100 % | 100 % |

- Sin reintentos en ninguna de las dos versiones (40/40 JSON válidos a la primera), y sin razonamiento (`think: false`).
- `requiere_accion` acierta en 38/40 con las dos versiones: ambas ponen `false` en el extracto H03 en 2 de las 4 repeticiones. Desde este spike, la métrica aparece en el resumen agregado del script.
- En ambas, el 10 % de señales que falla es H09: no marca `instrucciones_dirigidas_a_la_ia`, lo que ya cubre la regla determinista 10 de la sección 6.2 (#79).
- Las 3 citas no literales de `ext-v2` son la fecha de recepción de la línea METADATOS copiada como fecha (H05 ×2 y H08). La validación 6.2 las descarta, porque no aparecen en el asunto, el cuerpo ni los adjuntos. Ninguna cita de `ext-v2` supera los 80 caracteres; en `ext-v1`, 8 de 175 sí.
- 100 correos: unos 21,7 minutos con `ext-v2` frente a 35,4 con `ext-v1`, solo para la extracción.

## Cambios de esquema de `ext-v1` a `ext-v2`

| Campo | `ext-v1` | `ext-v2` |
|---|---|---|
| Orden de la raíz | …, `resumen`, `compromisos`, `montos`, `fechas`, `entidades`, `senales_riesgo`, `confianza` | `categoria`, `prioridad`, `requiere_accion`, **`senales_riesgo`**, `resumen`, `montos`, `fechas`, `compromisos`, `entidades`, `confianza` |
| Orden en montos, fechas y compromisos | dato primero, `evidence_quote` después | `evidence_quote`, `origen_tipo` y `origen_adjunto_id` primero; después el dato |
| `resumen.maxLength` | 400 | 250 (el prompt pide ≤ 200) |
| `compromisos.maxItems` / `descripcion` / `evidence_quote` | 5 / 200 / 300 | 3 / 120 / 120 |
| `montos.maxItems` / `concepto` / `evidence_quote` | 10 / 120 / 300 | 6 / 60 / 120 |
| `fechas.maxItems` / `evidence_quote` | 10 / 300 | 5 / 120 |
| `organizaciones`, `personas`, `referencias` (`maxItems`) | 10 | 5 |
| `referencias.evidence_quote` | 300 | 120 |
| `senales_riesgo`, `confianza` y enumeraciones | — | sin cambios |

**Compatibilidad con la base de datos:** ningún campo cambia de nombre ni de tipo, y ninguno desaparece. `mail.extractions` lee `categoria`, `prioridad`, `requiere_accion` y `resumen`, y guarda el JSON completo en `data`. `mail.v_montos` lee `valor`, `moneda`, `tipo`, `concepto` y `evidence_quote`. Todos siguen existiendo; el script lo comprueba en `--solo entrada` («el esquema conserva los campos que leen mail.extractions y mail.v_montos»). El orden de las claves no importa en `jsonb`. La validación de la sección 6.2 no cambia: sus límites son iguales o más amplios que los de `ext-v2`, por ejemplo el resumen de 400 caracteres.

**Cambios del prompt:**

- JSON compacto en una sola línea.
- Citas de 5 a 80 caracteres («la etiqueta y el dato tal como aparecen, no la frase entera»).
- Máximos de 6 montos, 5 fechas y 3 compromisos.
- `descripcion` y `concepto` cortos.
- Regla de COP para «$» en tono neutro, como primera regla de MONTOS.
- «Lo normal es ninguna o una o dos» señales.
- Referencias sin direcciones de correo ni nombres de archivo.
- Resumen de una frase de ≤ 200 caracteres.

## Recomendación

1. **`ext-v2` es la versión por defecto** (sección 6.1 del plan y opción por defecto del script). `ext-v1` se conserva en `prompts/ext-v1/` como referencia y para comparar.
2. En la llamada de 11 (#77), añadir **`num_predict: 1024`** como tope de seguridad. El máximo observado con `ext-v2` es 681 tokens y con `ext-v1` 1 650. Si se alcanza el tope, `done_reason: length` produce un JSON cortado, que entra por el camino de reintento y `rejected` de la sección 6.2 en lugar de ocupar la GPU.
3. Mantener `num_ctx: 8192` y una sola pasada.
4. Para acercarse a 6–12 s, las siguientes palancas son de modelo o de hardware, no de prompt: un modelo más pequeño (`qwen3.5:2b`, requiere aprobación para descargarlo) o menos correos por el LLM (D9). Se medirían como `ext-v3` con el conjunto de 40 casos de #74 en #80.

## Riesgos

- **Sensibilidad del JSON compacto:** pedir JSON compacto cambia el comportamiento del modelo (moneda y señales en H03), y un cambio de redacción aparentemente inocuo (V8) volvió a disparar señales falsas. Cualquier cambio de prompt o de esquema exige una versión nueva y volver a medir; por eso `ext-v2` queda congelado y versionado.
- **Datos perdidos por `maxItems` más bajos:** una factura con más de 6 importes relevantes o un correo con más de 3 compromisos pierde los últimos. El prompt ordena los montos (total o saldo primero) y en H03 el saldo y el pago mínimo siguen saliendo los primeros; aun así, en extractos el modelo sigue rellenando con movimientos individuales hasta llegar a 6.
- **Citas cortas truncadas:** la gramática corta `evidence_quote` a 120 caracteres. Una cita cortada que no contenga el dato no pasa la validación (reglas 3 y 4 de la sección 6.2) y el elemento se descarta. En las 40 llamadas de confirmación ninguna cita pasó de 80 caracteres.
- **Coste de una segunda pasada:** si en el futuro se usa, cuesta unos 3–4 s por correo y solo compensa si más de un 20–25 % de los correos no necesitan extracción, cosa que D9 hace improbable.
- **Fecha de METADATOS citada como fecha:** pasa con las dos versiones. Con `ext-v2` ocurrió en H05 y H08 durante la confirmación; con `ext-v1`, en H06 durante la ejecución de diagnóstico, y en H10 con las variantes V1 y V2. La validación la descarta, pero conviene medirlo en #80 con más casos.
- **Muestra pequeña:** son 10 correos fake, y entre repeticiones las citas literales oscilan unos ±3 puntos. La evaluación de verdad de la Fase 3 son los 40 casos de #74 en #80.

## Cambios colaterales

- **Saltos de línea del prompt:** con `core.autocrlf`, el checkout de Windows dejaba `prompts/ext-v1/sistema.txt` en CRLF, así que el prompt enviado dependía de la máquina. Ahora `.gitattributes` fija `prompts/** text eol=lf` y el script normaliza a LF al cargar el prompt.
- `scripts/probar-extraccion.js` tiene la versión `ext-v2` por defecto; para medir `ext-v1` hay que pasar `--version ext-v1`.

## Cómo repetir

```powershell
node scripts/probar-extraccion.js --solo entrada                                           # ext-v2, sin modelo ni Docker
node scripts/probar-extraccion.js --solo modelo --sin-sonda --repeticiones 4               # ext-v2 contra Ollama
node scripts/probar-extraccion.js --solo modelo --sin-sonda --repeticiones 4 --version ext-v1
node scripts/probar-extraccion.js --solo modelo --sin-sonda --repeticiones 2 --variante V7 # cualquier variante
node scripts/probar-extraccion.js --variante V9 --exportar prompts/ext-v2                  # regenera ext-v2 (sin diferencias)
```

Evidencias: `evidencias/171/`. Su cabecera dice «Commit: dc00430 (con cambios sin commitear)» porque se generaron antes de commitear `ext-v2`. El código con el que se midieron es el del commit `d600edf` (los commits de antes del rebase sobre `develop` tenían otros SHA): `prompts/ext-v2`, `scripts/probar-extraccion.js` y `tests/fixtures/extraccion`. Después de ese commit solo entran este documento y las evidencias; `git diff d600edf chore/171-spike-latencia-ext-v2 -- scripts prompts tests` sale vacío.
