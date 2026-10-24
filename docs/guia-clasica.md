# Guía de estudio con pipeline clásico (#972, prototipo en sombra)

La guía de un tema con cientos de correos de un mismo remitente (magia en la cuenta #5634: 603 correos asignados por la regla de #960) salía pobre. La extracción `est-v4` juzga cada correo entero con `qwen3.5:4b` (14-30 s por correo; el análisis `rem-v1`, unos 72 s) y descarta casi todo: 602 de 603 son «no educativos» para est-v4 y 476 de 499 son «venta» para rem-v1. El problema no es solo la velocidad. En boletines que mezclan una lección con la venta de un curso, decidir por correo entero tira también los párrafos que enseñan.

Este prototipo hace el grueso con técnicas clásicas y deterministas, sin LLM, y deja al LLM local solo la redacción final sobre unas 20-30 piezas. Es **en sombra**: lee la base en una sesión `READ ONLY` y no cambia etiquetas, categorías, temas, workflows, topes, freno ni reglas. Todo corre en Node 18 sin dependencias nuevas y nada sale de la máquina.

## Uso

```powershell
.\scripts\guia-clasica.ps1 -Cuenta 5634 -Tema magia            # guía v2 con redacción local
.\scripts\guia-clasica.ps1 -Cuenta 5634 -Tema magia -SinLlm    # solo la parte clásica (segundos)
node scripts\clasificador-clasico.js --salida evidencias\972\metricas-clasificador.json   # evaluación del clasificador
node tests\ia\probar-guia-clasica.js                          # prueba sintética (example.test), sin Docker ni modelo
```

Salida en `C:\Code\Davi\informes-mailhub\` (pestaña Informes del panel): `guia-estudio-c<cuenta>-<fecha>-v2.md` y `.html`, y `flashcards-c<cuenta>-<fecha>-v2.csv`. Con `-Metricas <ruta>`, un JSON solo con agregados. La consola nunca muestra asuntos, cuerpos, remitentes ni direcciones.

## Diseño

| Paso | Qué hace | Dónde |
|---|---|---|
| 1. Segmentación y reglas | Párrafos por líneas en blanco y viñetas. Si el cuerpo llega aplanado desde HTML (en magia, mediana de 3 líneas por correo), parte en frases y las agrupa en ventanas de ~420 caracteres; cada frase con señal de pie, baja, seguimiento, evento o venta forma su propio segmento. Descarta vacíos, enlaces, inyección, reenvíos, bajas, avisos legales, saludos, despedidas, seguimiento, cortos y venta (patrones activos de `mail.promo_patterns` más llamadas a la acción propias). | `scripts/clasico/texto.js` |
| 2. Correos casi idénticos | SimHash de 64 bits sobre shingles de 3 tokens del **contenido** (sin saludos, pies ni venta, que comparten boletines distintos); 4 bandas de 16 bits (Hamming ≤ 3 comparte al menos una), confirmación con Jaccard ≥ 0,7; se queda el más reciente. | `texto.js`, `pipeline.js` |
| 3. Párrafos casi idénticos | Igual, con Jaccard ≥ 0,5; un párrafo presente en ≥ 35 % de los correos únicos es plantilla (firma, biografía). | `pipeline.js` |
| 4. Tema y valor didáctico | Léxico generado solo desde `prompts/tema-asig-v3/taxonomia.json`: BM25 con la `descripcion` y aciertos distintos de `terminos`; los `terminos_negativos` anulan el tema. Se descartan los párrafos dominados por otro tema. Puntuación = señales didácticas + tema + largo − venta; bandas de confianza alta (contenido o descarte) y dudosos. | `lexico.js`, `pipeline.js` |
| 5. Conceptos y piezas | k-means esférico sobre TF-IDF (semilla fija), TextRank sobre las frases de cada grupo y MMR (coseno ≤ 0,5). Cupo de 2 a 5 piezas por concepto (como mucho 8 conceptos y 26 piezas); cada pieza es la frase central más la siguiente, extracto literal. | `modelos.js`, `pipeline.js` |
| 6. Redacción | Una llamada por concepto a `qwen3.5:4b` (`think: false`, `format` = `prompts/gcl-v2/esquema.json`, `num_ctx` 8192 como 16/17, `keep_alive` 2m), piezas entre delimitadores y neutralizadas. Cada idea, práctica y flashcard debe traer una cita literal de su pieza o se descarta (`prompts/gcl-v2/validacion.js`). Un reintento con temperatura 0. `--prompt gcl-v1` repite la versión anterior. | `guia-clasica.js` |
| 7. Turno en Ollama | Antes de cada petición cede ante los leases de 17, 16 y 13 y ante otro modelo u otro `num_ctx` cargado (no provoca recargas). Respeta el candado `C:\Code\Davi\ollama-en-uso.txt`, salvo que lo tenga un proceso que también cede por los leases (análisis del remitente o guías de #960, evaluación de #958): con esos se intercala. | `scripts/clasico/ollama.js` |

Los embeddings ya calculados no se usan para los párrafos: solo 103 de los 603 correos de magia tienen trozos vectorizados (de 1200 caracteres), y calcular más obligaría a cambiar de modelo en Ollama. Sí se usan en el kNN del clasificador.

## Resultados en #5634, tema magia (solo agregados)

Ver `evidencias/972/metricas-guia.json` y `evidencias/972/metricas-clasificador.json`.

| Medida | Antes (est-v4 correo a correo) | Ahora (clásico + redacción) |
|---|---|---|
| Correos que van al LLM uno a uno | 604 | 0 |
| Llamadas al LLM | 605 | 8 (una por concepto) |
| Tiempo de LLM | 217 min (más 597 min del análisis rem-v1, que no forma parte de la guía) | 1,6 min (3906 tokens, 43,9 tok/s, 0 recargas de modelo) |
| Tiempo total de reloj | ~6 h de extracción en dos tandas, más la guía | 6,5 min, de ellos 3,3 min esperando turno cediendo a 16/17 |
| Parte sin LLM | - | entre 1,3 s y 32 s para los 604 correos, según la carga de la máquina |
| Material que llega a la guía | 2 correos educativos | 26 piezas de 24 correos únicos, en 8 conceptos |
| Ideas y flashcards con cita literal verificada | - | 20 ideas (5 descartadas) y 18 flashcards (2 descartadas) |

Versiones del prompt de redacción con las mismas 26 piezas: `gcl-v1` dio 5 ideas válidas (3 descartadas) y 13 flashcards, con 6 de los 8 conceptos sin ideas. `gcl-v2` exige en el esquema 2-6 ideas y 2-4 flashcards (`minItems`, que la gramática de Ollama sí aplica) y pide extraer la enseñanza también de piezas narrativas: 20 ideas válidas (80 % de las propuestas) y 18 flashcards. La validación de citas sigue descartando lo que el modelo no puede sustentar.

Embudo: 604 correos; 144 sin contenido (141 con el cuerpo vacío en la base, sin HTML guardado) y 130 casi duplicados, así que quedan 330 únicos. Párrafos: 2282 totales, 1778 de contenido, 1550 sin duplicados, 1536 tras el filtro de tema y 265 candidatos. Salen 10 conceptos (8 en la guía, que cubren el 87 % de los candidatos) y 26 piezas: ninguna con señal de venta y todas con términos del tema.

Contraste honesto: las piezas salen de correos que rem-v1 etiquetó como «venta», porque el prototipo rescata párrafos dentro de ellos. Los 5 correos que rem-v1 marcó como «enseñanza» llegan a candidatos, pero ninguno queda entre las 26 piezas. Que una pieza sea útil para aprender hay que juzgarlo leyendo la guía; las métricas solo dicen que no vende y que habla del tema.

### Clasificador ligero (CA3)

Regresión logística sobre TF-IDF (asunto, cuerpo y dominio del remitente) y kNN sobre la media de los embeddings de `mail.chunks`; mezcla con peso elegido en calibración. Validación del 20 % por hash del id, nunca usada para entrenar.

| Tarea | Validación | Clase mayoritaria | Acuerdo con el LLM | Sin LLM con confianza alta | Acuerdo en ese tramo | Umbral 0,9: cobertura / acuerdo |
|---|---|---|---|---|---|---|
| Educativo (est-v4/v3/v2) | 309 | 73,5 % | 87,7 % | 82,5 % | 96,1 % | 60,5 % / 98,9 % |
| tax17 (tax-v4) | 227 | 79,3 % | 86,8 % (macro-F1 0,44) | 87,2 % | 92,9 % | 62,6 % / 96,5 % |
| Tema (tema-asig-v3, sin reglas) | 80 | 16,3 % | 62,5 % | 26,3 % | 95,2 % | 0 % / - |

`mail.tema_correcciones` está vacía, así que el acuerdo con las correcciones del usuario no se puede medir todavía (el script lo calcula en cuanto haya). El acuerdo se mide contra etiquetas del LLM, no contra una verdad revisada. Además, el dominio del remitente como rasgo hace la cifra algo optimista, porque el mismo remitente aparece en entrenamiento y validación (en producción también se repite).

## Propuesta de integración (no ejecutada)

1. **Clasificador clásico delante del tramo 17 (taxonomía).** Primero en sombra durante 1-2 semanas: una tabla nueva `mail.clasico_predicciones` (email_id, tarea, clase, p, versión `cls-v1`) que escribe un paso nuevo del orquestador, sin tocar `taxonomy_results`. El kNN puede ir en SQL con pgvector (`ORDER BY embedding <=> $1 LIMIT 7` sobre trozos de correos ya clasificados, con HNSW) y la regresión logística en un nodo Code sin dependencias (vocabulario de 30 000 términos × 9 clases, unos 2 MB de JSON versionado). Si el acuerdo con 17 sigue ≥ 96 % con p ≥ 0,9, ese tramo (~60 % del correo) se clasifica sin LLM (método `clasico`). Un 5 % al azar sigue yendo al LLM para medir la deriva, y el resto va a 17 como hoy. Umbral por clase, porque el macro-F1 es bajo en las categorías minoritarias. Reentrenar cada semana con `taxonomy_results` y las correcciones.
2. **Prefiltro educativo de la guía.** Antes de `est-v4`, los correos con p(no educativo) ≥ 0,9 pasan a `descartado` con motivo `clasico_no_educativo` sin llamar al modelo: unas 6 de cada 10 llamadas menos, con un 98,9 % de acuerdo en validación.
3. **Temas con regla remitente → tema.** Para temas como magia, la guía v2 (párrafos) sustituye a la extracción correo a correo: segundos de CPU y ≤ 8 llamadas en vez de horas.
4. **Informe por temas.** Mantener el LLM (solo 26 % con confianza alta) y pedir correcciones en el panel (pestaña Clasificación) para tener verdad propia.

Cualquiera de estos pasos necesita historia propia, migración con su deshacer y despliegue por el coordinador; este prototipo no despliega nada.
