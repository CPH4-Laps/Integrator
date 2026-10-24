# Clasificador clásico entrenable y guía por párrafos (#976, en sombra)

Petición del usuario (24-oct): «usa python, y que se pueda alimentar entrenar». Sustituye al prototipo Node de #972 (PR #973, cerrado sin fusionar): el mismo enfoque, en Python, con un modelo que se puede **alimentar con correcciones y reentrenar con el tiempo**. Todo es local: nada sale de la máquina.

Está **en sombra**: guarda sus predicciones en una tabla aparte (`mail.ml_predicciones`) y no cambia etiquetas, categorías, temas, workflows, topes, freno, reglas ni `taxonomia_reclasificar`. La integración delante del tramo 17 es una propuesta (al final) que necesita aprobación.

## Puesta en marcha (una vez)

```powershell
.\scripts\migrate.ps1                  # migración 063 (hace copia previa si hay correos)
.\scripts\ml.ps1 -Preparar -Construir  # clave ML_DB_PASSWORD en .env (sin mostrarla), LOGIN de mail_ml e imagen mailhub-ml
.\scripts\ml.ps1 -Pruebas              # pytest con datos fake, sin red ni base de datos
```

Cada orden corre en un contenedor efímero (`docker compose run --rm --no-deps ml ...`): al terminar no queda nada corriendo. Memoria: como mucho 1,5 GB mientras dura la orden.

## Cómo alimentarlo y entrenarlo

| Quiero... | Orden |
|---|---|
| Entrenar desde cero las tres tareas | `.\scripts\ml.ps1 entrenar --tarea todas` |
| Añadir lo nuevo (correcciones, etiquetas nuevas del LLM) sin empezar de cero | `.\scripts\ml.ps1 actualizar --tarea todas` |
| Entrenar dando más peso a las categorías con pocos ejemplos | `.\scripts\ml.ps1 entrenar --tarea tax17 --equilibrar 0.5` |
| Ver la calidad del modelo activo | `.\scripts\ml.ps1 evaluar --tarea tax17` |
| Guardar predicciones en sombra de lo ya clasificado | `.\scripts\ml.ps1 predecir --tarea todas --sombra` |
| Sacar los correos en los que más duda, para etiquetarlos | `.\scripts\ml.ps1 exportar-dudosos --tarea tax17 --n 40` |
| Cargar un lote de etiquetas mías | `.\scripts\ml.ps1 importar-etiquetas C:\ruta\lote.csv` |
| Ver las versiones y volver a una anterior | `.\scripts\ml.ps1 modelos --tarea tax17` y `.\scripts\ml.ps1 activar tax17-20261024-102416` |

Tareas: `tax17` (categoría 01-10 del tramo 17), `educativo` (sí / no, como la extracción de la guía) y `tema` (tema del informe por temas).

**Ciclo recomendado para alimentarlo:**

1. Etiqueta los dudosos. En el panel (pestaña **Clasificación → Categoría y educativo**, solo en local) elige «Dudosos», mira cada correo y guarda la categoría o si es educativo correctos. O bien, `exportar-dudosos` deja en `C:\Code\Davi\ml-mailhub\intercambio\dudosos-<tarea>-<fecha>.csv` las columnas `email_id,tarea,etiqueta_propuesta,confianza,etiqueta_correcta`: rellena `etiqueta_correcta` (busca el correo por id en la pestaña Correos) e impórtalo con `importar-etiquetas`. El CSV solo lleva ids y etiquetas, nunca contenido.
2. Las correcciones de tema que ya haces en Clasificación → Temas (`mail.tema_correcciones`) también se usan.
3. `actualizar --tarea todas` aprende lo nuevo (incremental, con un repaso de ejemplos anteriores para no olvidar) y crea una versión nueva; `predecir --tarea todas --sombra` vuelve a predecir con ella.
4. De vez en cuando (o si cambia mucho el correo), `entrenar --tarea todas` desde cero.

Formato del CSV para `importar-etiquetas` (coma, punto y coma o tabulador; cabecera obligatoria):

```csv
email_id,tarea,etiqueta
12345,tax17,03
12346,educativo,si
12347,tema,magia
```

`tarea` puede faltar si se pasa `--tarea`. `etiqueta` admite `01`-`10` (o la etiqueta completa, «03 EDUCACIÓN/…»), `si`/`no` y el id de un tema de `mail.tema_catalogo`. Repetir un correo sustituye su corrección. La salida solo cuenta filas guardadas y descartadas por motivo.

## Diseño

### Etiquetas: de dónde aprende y con qué peso

| Prioridad | Fuente | Tabla | Peso por defecto |
|---|---|---|---|
| 1 | Corrección tuya (panel o CSV) | `mail.ml_correcciones`; para temas, también `mail.tema_correcciones` | 3 |
| 2 | Regla por remitente (#960) | `mail.ml_reglas_correos()` (solo id, tema y categoría; nunca la dirección) | 2 |
| 3 | Etiqueta del LLM (etiqueta débil) | `taxonomy_results` (`tax-v4`), `study_extractions` (`est-v4/v3/v2`), `tema_asignaciones` (posición 1, sin reglas) | 1 |

Por correo manda la fuente de más prioridad y, dentro de ella, la más reciente. Los pesos se cambian con `--peso-usuario`, `--peso-regla` y `--peso-llm`; `--fuentes llm` entrena solo con el LLM (para comparar con el prototipo).

`--equilibrar E` (0-1, #983) multiplica además el peso de cada ejemplo por (n de la clase mayoritaria / n de su clase)^E, con tope 10, para que las categorías con pocos ejemplos no colapsen en la mayoritaria (08 es ~79 % de las etiquetas de tax17). `entrenar` usa 0 por defecto (sin cambio); `actualizar` hereda el valor de la versión activa. El valor y los factores por clase quedan en `parametros` de `mail.ml_modelos`.

### Características y modelos

- **Texto:** asunto y cuerpo (4000 caracteres) limpios y normalizados (`texto.py`: sin tildes, sin URL ni direcciones, raíz ligera es/en) más el dominio del remitente como token, con `HashingVectorizer` (2^18) y TF-IDF. Con hashing no hay vocabulario que crezca, así que el modelo admite `partial_fit`; el idf se fija en el entrenamiento completo.
- **Embeddings:** la media de los trozos del cuerpo ya guardados en `mail.chunks` (`halfvec(1024)` de `qwen3-embedding:0.6b`). No se calcula ninguno nuevo ni se llama a Ollama.
- **Señales deterministas:** patrones de `mail.promo_patterns` (fuertes y débiles), llamadas a la acción, señales didácticas, instrucciones dirigidas a una IA, cabeceras de lista (`mail.ml_senales`: dos booleanos, sin leer el JSON crudo), categorías del propio Gmail (`CATEGORY_*`), proveedor y longitud.
- **Modelos:** regresión logística `SGDClassifier(loss="log_loss")` entrenada con `partial_fit` y el peso de cada fuente, y kNN por coseno (k = 7, votos similitud⁴ × peso) sobre los embeddings. La mezcla, la temperatura (calibración) y el umbral de confianza alta se eligen en un tramo de calibración; el umbral es el más bajo cuya cota inferior de Wilson del acuerdo en calibración llega al objetivo (95 % por defecto, `--objetivo`).
- **Partición:** por hash del id (la misma que el prototipo Node): 20 % validación, que nunca se entrena; del resto, 25 % calibración.
- **Versiones:** cada entrenamiento crea una fila en `mail.ml_modelos` (fecha, padre si es incremental, ejemplos por fuente y partición, parámetros, métricas y sha256 del artefacto) y un artefacto `C:\Code\Davi\ml-mailhub\modelos\<tarea>\<versión>.joblib` (fuera de git). Una versión nueva se activa sola si su acuerdo en validación no baja más de 0,5 puntos respecto a la activa medida sobre la misma validación (`--activar` / `--no-activar` lo fuerzan). Se conservan los artefactos de las 10 versiones más recientes por tarea (la fila de las demás queda). Un artefacto cuyo sha256 no coincide no se carga.
- **Métricas (solo agregados):** acuerdo, línea base de la clase mayoritaria, macro-F1, por clase, por fuente, matriz de confusión agregada, ECE (calibración), cobertura y acuerdo con confianza alta y con umbrales 0,8 y 0,9, y la curva cobertura-acuerdo.

### Seguridad y privacidad

- Rol `mail_ml` (migración 063): lee solo las columnas que necesita (asunto, cuerpo, remitente, etiquetas del proveedor, embeddings de los trozos y las etiquetas del LLM, de las reglas y del usuario) y escribe solo en `mail.ml_modelos`, `mail.ml_predicciones` y `mail.ml_correcciones`. No ve `raw`, destinatarios, el texto de los trozos ni las direcciones de las reglas; no puede tocar `mail.actions`, etiquetas ni categorías.
- Contenedor `read_only`, `cap_drop: ALL`, `no-new-privileges`, sin puertos, usuario sin root, redes `default` (Postgres) y `ollama_net` (solo la guía). Dependencias fijadas por versión y hash; sin vulnerabilidades conocidas en OSV a 24-oct-2026. Para actualizarlas: `pip download --only-binary=:all:` y `pip hash` en un `python:3.12-slim` desechable, revisar OSV y volver a pasar las pruebas.
- Los artefactos y los CSV de intercambio son datos derivados del correo: se quedan en `C:\Code\Davi\ml-mailhub\` (fuera de git). La salida de consola y los JSON de métricas solo llevan conteos y porcentajes.
- El contenido de los correos es dato no confiable: solo se cuenta, se compara y se recorta.

## Resultados del primer entrenamiento real (24-oct, solo agregados)

Ver `evidencias/976/`. Validación apartada por hash, nunca entrenada:

| Tarea | Validación | Acuerdo (clase mayoritaria) | Confianza alta: cobertura / acuerdo | Umbral 0,9: cobertura / acuerdo | ECE |
|---|---|---|---|---|---|
| tax17 (tax-v4 + reglas) | 427 | 91,3 % (83,5 %) | 92,0 % / 95,4 % | 77,2 % / 97,6 % | 0,013 |
| educativo (est-v4/v3/v2) | 309 | 87,7 % (73,5 %) | 85,1 % / 95,1 % | 77,7 % / 96,7 % | 0,042 |
| tema (LLM + reglas) | 201 | 85,1 % (60,2 %) | 81,6 % / 95,7 % | 68,7 % / 99,3 % | 0,040 |

Comparación justa con el prototipo Node, misma foto de datos y misma validación, entrenando ambos solo con etiquetas del LLM (`node-misma-foto.json` y `python-solo-llm.json`):

| Tarea | Node: acuerdo · macro-F1 · umbral 0,9 | Python: acuerdo · macro-F1 · umbral 0,9 | Python: cobertura con acuerdo ≥ 98 % |
|---|---|---|---|
| educativo | 87,4 % · 0,836 · 61,2 % / 98,4 % | 87,7 % · 0,844 · 77,7 % / 96,7 % | 75,4 % |
| tax17 | 86,4 % · 0,417 · 59,1 % / 96,6 % | 88,4 % · 0,463 · 66,1 % / 97,0 % | 53,5 % |
| tema | 62,5 % · 0,514 · 0 % / — | 61,2 % · 0,474 · 16,2 % / 92,3 % | 13,8 % |

En educativo y tax17 Python iguala o mejora; en temas (80 casos de validación) empata dentro del ruido (un correo). Límites: el acuerdo se mide contra etiquetas del LLM y de las reglas, no contra una verdad revisada; `mail.tema_correcciones` y `mail.ml_correcciones` están vacías, así que el acuerdo con tus correcciones aún no se puede medir (las métricas lo muestran «por fuente» en cuanto haya). El macro-F1 de tax17 y temas es bajo porque hay categorías con muy pocos ejemplos: ahí es donde más ayudan tus correcciones. El dominio del remitente como rasgo hace la cifra algo optimista (el mismo remitente aparece en entrenamiento y validación, también en producción).

**Sombra sobre lo ya clasificado** (`sombra-1.json`, 4646 predicciones en ~20 s): en validación, tax17 91,3 % de acuerdo con la etiqueta vigente (92,0 % con confianza alta y 95,4 % de acuerdo en ese tramo), educativo 87,7 % (85,1 % / 95,1 %) y tema 85,1 % (81,6 % / 95,7 %).

## Validación de punta a punta y deriva (24-oct, tarde, #983; solo agregados)

Todas las órdenes funcionan en el stack real y el contenedor no queda encendido: `modelos`, `evaluar`, `predecir --sombra` (18 355 correos por tarea en ~4 min; solo escribe en `mail.ml_predicciones` y en las métricas de `mail.ml_modelos`), `exportar-dudosos` (CSV con solo ids, propuesta y confianza), `importar-etiquetas` (1 guardada y 3 descartadas por motivo en un CSV de prueba, deshecha después como superusuario porque `mail_ml` no puede borrar correcciones), `actualizar` (versión hija con 462 ejemplos nuevos) y `activar` (ida y vuelta a la versión original).

**Deriva.** Desde el entrenamiento de las 10:24 el LLM clasificó 792 correos más con tax-v4, sobre todo de Outlook, y la foto cambió:

| tax17, misma validación por hash | Validación | Acuerdo | Macro-F1 | Confianza alta: cobertura / acuerdo |
|---|---|---|---|---|
| Versión activa (10:24) | 589 | 86,4 % | 0,397 | 90,0 % / 90,4 % (objetivo 95 %) |
| `actualizar` (incremental) | 595 | 88,1 % | 0,463 | 84,7 % / 95,8 % |
| `entrenar`, `--equilibrar 0` | 595 | 87,7 % | 0,455 | 81,3 % / 96,3 % |
| `entrenar`, `--equilibrar 0.5` | 595 | 88,2 % | 0,470 | 76,0 % / 95,4 % |
| `entrenar`, `--equilibrar 1` | 595 | 88,1 % | 0,469 | 78,0 % / 93,8 % |

Sobre las 735 etiquetas de tax-v4 posteriores al entrenamiento, la versión activa coincide en el 72,9 % (76,5 % con confianza alta) y todos los desacuerdos son «LLM = X, ml = 08» (103 con LLM = 02 TRABAJO, sobre todo portales de empleo y reclutadores de Outlook). La confianza alta no protege ante la deriva: hay que reentrenar cuando `evaluar` muestre muchos `ejemplos_entrenamiento_sin_ver` (431 a las 14:15) o cuando el acuerdo en validación baje más de 2-3 puntos. Con `--equilibrar 0.5` el recall de 03 sube de 0,29 a 0,50 y el ECE baja de 0,037 a 0,023, pero 04, 07 y 10 siguen en 0 (3-8 casos de validación): ahí hacen falta correcciones del usuario.

**Tema fuera de dominio.** El modelo de `tema` no tiene clase «ninguno»: aplicado a todo el buzón (`--alcance todos`) asigna «magia» a 6652 correos, cuando la regla por remitente solo cubre 603. Sus predicciones solo tienen sentido sobre correos educativos (los que ya pasan por el informe por temas); no lo apliques al buzón entero hasta que tenga una clase «ninguno» con ejemplos negativos.

## Guía por párrafos (`scripts\guia-clasica.ps1`)

El mismo pipeline del prototipo, en Python (`ml/mailhub_ml/guia/`): segmentación (también de cuerpos aplanados desde HTML) y limpieza por reglas; correos y párrafos casi idénticos fuera (SimHash de 64 bits con BLAKE2b, 4 bandas de 16 bits y Jaccard); párrafos repetidos en muchos correos como plantilla; léxico de `prompts/tema-asig-v3/taxonomia.json` (BM25 + términos, los negativos anulan); k-means sobre TF-IDF y TextRank con MMR. En la selección de piezas, además, un plus a las frases con señal didáctica y a los párrafos con términos del tema, y un correo distinto por pieza dentro de cada concepto antes de repetir correo. La redacción final usa `qwen3.5:4b` (`think: false`, `format` = `prompts/gcl-v2/esquema.json`, `num_ctx` 8192, `keep_alive` 2m) con las piezas entre delimitadores; cada idea, práctica y flashcard debe traer una cita literal de su pieza o se descarta.

**Turno en Ollama (cooperativo):** antes de cada petición cede mientras estén vigentes los leases de 17, 16 o 13, o mientras Ollama tenga cargado otro modelo u otro `num_ctx`. `scripts\ml.ps1` gestiona el candado `C:\Code\Davi\ollama-en-uso.txt` en el anfitrión: espera al de otro proceso no cooperativo vigente, no toca nunca el de un proceso cooperativo (se intercala con él), lo toma si está libre o caducado, lo refresca cada 5 min y lo suelta al terminar.

Salida en `C:\Code\Davi\informes-mailhub\`: `guia-estudio-c<cuenta>-<fecha>-v2.md` y `.html`, y `flashcards-c<cuenta>-<fecha>-v2.csv`. `-SinLlm` hace solo la parte clásica.

**Parte clásica, misma foto de datos, cuenta #5634, tema magia** (`guia-sinllm-node.json`, `guia-sinllm-python.json`): mismo embudo (604 correos, 466 únicos, 296 candidatos, 10 conceptos y 8 en la guía) y, en Python, más piezas con señal didáctica (9 frente a 5), todas con términos del tema (24 de 24 frente a 23 de 25), 9 términos del tema en las piezas frente a 8, los mismos 23 correos distintos y cobertura de candidatos del 89,2 % frente al 88,5 %. Una pieza menos (24 frente a 25, por debajo del máximo de 26). La parte clásica tarda ~11 s en Python frente a ~2 s en Node; no importa al lado de la redacción.

**Guía completa con redacción** (`metricas-guia.json`, 24-oct 10:37): 8 llamadas a `qwen3.5:4b` (una por concepto), sin reintentos ni errores, 89 s de LLM, 3729 tokens a 44,9 tok/s y 0 recargas de modelo; 375 s esperando turno (cediendo a 17, 16 y 13). 20 ideas con cita literal verificada (5 descartadas) y 16 flashcards (3 descartadas). El prototipo Node, por la mañana y con los cuerpos de entonces: 20 ideas (5 descartadas) y 18 flashcards (2 descartadas), 95 s de LLM a 43,9 tok/s. Antes (est-v4 correo a correo): 604 llamadas, 217 min de LLM y 2 correos educativos.

## Reentrenamiento programado (propuesta, no activado)

Una tarea programada de Windows a diario a las 03:15 (después de la copia de las 02:30):

```powershell
.\scripts\ml.ps1 actualizar --tarea todas; .\scripts\ml.ps1 predecir --tarea todas --sombra
```

Unos 2 minutos y 1,5 GB de RAM como mucho, sin Ollama. Se activaría solo con aprobación (y la crearía el coordinador, como la de la copia diaria).

## Propuesta de integración (no ejecutada)

1. **Delante del tramo 17 (taxonomía).** Un paso nuevo antes de 17 que llame a `predecir` para los candidatos nuevos: si la categoría tiene confianza alta (≥ umbral de la versión activa: hoy 92 % de los correos con 95,4 % de acuerdo en validación, o 77 % con 97,6 % si se exige p ≥ 0,9), se aplica sin LLM con método `clasico`; el resto va a 17 como hoy. Un 5 % al azar de los de confianza alta sigue yendo al LLM para medir la deriva. Primero 1-2 semanas en sombra comparando con 17.
2. **Prefiltro educativo de la guía.** Antes de `est-v4`, los correos con p(no educativo) ≥ 0,9 pasan a `descartado` (motivo `clasico_no_educativo`) sin llamar al modelo. En validación, el 77,7 % de los correos tiene p ≥ 0,9 (la mayoría, «no educativo») con un 96,7 % de acuerdo: del orden de 2 a 3 llamadas menos de cada 4.
3. **Temas con regla remitente → tema.** La guía v2 por párrafos sustituye a la extracción correo a correo: segundos de CPU y ≤ 8 llamadas en vez de horas.
4. **Informe por temas.** Mantener el LLM para los temas sin regla (62 % de acuerdo del clasificador) y usar las correcciones del panel para mejorar.

Cualquiera de estos pasos necesita historia propia, migración con su deshacer y despliegue por el coordinador.
