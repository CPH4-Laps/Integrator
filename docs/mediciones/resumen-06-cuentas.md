# Cuenta y sección en el resumen diario del workflow 06 (#170)

**Pregunta.** ¿El resumen diario del workflow `06` (`qwen3.5:4b`) atribuye cada correo a la cuenta correcta y a la sección correcta? Si no, ¿qué cambio lo arregla?

**Respuesta.** No: con el prompt actual, **el 16 % de los correos que llevan cuenta la llevan equivocada** y solo el 59 % de los correos citados tiene la cuenta correcta (los demás no la indican). El error es reproducible: en B1 los mismos dos correos salen con la cuenta de su vecino en 8 y 9 de las 9 repeticiones. Agrupar los correos por cuenta en un solo resumen corrige la cuenta (100 %), pero baja la sección del 93 % al 85 % y esconde más urgentes y facturas en «Publicidad». **Lo que funciona es un resumen por cuenta** (una llamada por cuenta con el prompt actual): cuenta al 100 % por construcción, sección al 91 % y menos urgentes o facturas degradados (3 frente a 21). Es un cambio de estructura del workflow, no de prompt, así que queda propuesto en la historia #222; este PR no modifica el workflow.

## Conjunto y método

- **Conjunto** (`tests/fixtures/resumen-06/bandejas.json`): 40 remitentes fake (`example.test`, nombres inventados) con la sección esperada; 4 bandejas de 24 h de 12, 20, 30 y 40 correos repartidos entre `fake.gmail@`, `fake.outlook@` y `fake.m365@example.test`. Un mismo remitente aparece en cuentas distintas según la bandeja, para que la cuenta no se pueda deducir del remitente. Los correos ambiguos admiten dos secciones (por ejemplo, la alerta de tarjeta puede ir en Urgente o en Facturas).
- **Llamada** (`scripts/medir-resumen-06.js`): el código de `Preparar prompt` del workflow (o de una variante) sobre los correos de la bandeja, y `/api/chat` con las opciones del nodo `Ollama (resumen)`: `qwen3.5:4b`, `think: false`, temperatura 0.1, `num_ctx` 16384, `keep_alive` 5m. No importa el workflow ni toca Postgres.
- **Lectura del resumen**: un correo está **citado** si una línea contiene su dirección o el nombre del remitente. Su **cuenta** es la que aparece en esa línea junto al remitente (o el subtítulo de cuenta anterior, si la línea no la trae). Su **sección** es el último encabezado de sección anterior a la línea.
- **Métricas**:

| Métrica | Definición |
| --- | --- |
| Cobertura | Correos no publicitarios citados / correos no publicitarios (la publicidad se puede resumir con un número). |
| Precisión de cuenta | Citados con la cuenta correcta / citados con alguna cuenta. |
| Exactitud de cuenta | Citados con la cuenta correcta / citados (no indicar la cuenta cuenta como fallo). |
| Precisión de sección | Citados en una sección esperada / citados. |
| Degradados | Correos de Urgente o de Facturas que aparecen en Informativo o en Publicidad: el error que más daño hace. |

## Prompt actual, por bandeja y en total

3 repeticiones por bandeja (36 resúmenes, 306 correos):

| Bandeja | Correos | Cobertura | Precisión de cuenta | Exactitud de cuenta | Precisión de sección | Degradados | s por resumen |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B1 | 12 | 27/27 | 75 % | 50 % | 100 % | 0 | 16,3 |
| B2 | 20 | 43/45 | 82 % | 72 % | 90 % | 0 | 27,2 |
| B3 | 30 | 64/69 | 85 % | 61 % | 92 % | 2 | 37,2 |
| B4 | 40 | 78/90 | 81 % | 60 % | 93 % | 6 | 46,7 |
| **Total** | 306 | 212/231 | **82 %** | **62 %** | **93 %** | 8 | 31,8 |

Con las 4 ejecuciones del prompt actual juntas (918 correos), la precisión de cuenta es del 84 %, la exactitud del 59 % y la sección del 93 %. El error típico es tomar la cuenta del correo de la línea anterior o siguiente: en B1, el proveedor (`fake.gmail@`) sale como `fake.m365@` en 8 de 9 repeticiones y el cliente que pide firmar el contrato (`fake.outlook@`) sale como `fake.gmail@` en las 9.

## Variantes probadas

Todas con las mismas bandejas y opciones; las variantes son el código de `Preparar prompt` definido en el script. «Ejecuciones» cuenta las veces que se midió la variante en días y órdenes distintos.

| Variante | Qué cambia | Ejecuciones | Resúmenes | Cobertura | Precisión de cuenta | Exactitud de cuenta | Precisión de sección | Degradados (por 100 citados) | s por resumen | Tokens de salida |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Prompt actual | Orden cronológico, «indica la cuenta y el remitente» | 4 | 36 | 633/693 | 84 % | 59 % | **93 %** | 21 (2,4) | 29,8 | 897 |
| `agrupado` | Correos agrupados por cuenta (`CUENTA x`), orden de copiar la cuenta del grupo, publicidad por cuenta | 3 | 28 | 505/539 | **100 %** | **100 %** | 85 % | 31 (4,6) | 20,8 | 621 |
| `agrupado_definido` | `agrupado` + definición de Informativo y de Publicidad | 1 | 8 | 142/154 | 99 % | 99 % | 88 % | 6 (3,1) | 15,5 | 600 |
| `agrupado_pub_simple` | `agrupado` sin pedir la publicidad por cuenta | 1 | 12 | 223/231 | 98 % | 96 % | 82 % | 6 (2,0) | 22,9 | 679 |
| `agrupado_un_punto` | Agrupado + «un punto por correo» en las secciones 1 a 3 | 2 | 20 | 349/385 | 98 % | 77 % | 85 % | 9 (1,9) | 26,0 | 784 |
| `cronologico_un_punto` | Orden cronológico + «un punto por correo» | 1 | 8 (1 fallido¹) | 121/154 | 87 % | 81 % | 85 % | 2 (1,2) | 25,6 | 760 |
| `por_correo` | Plantilla de línea «- [cuenta] Remitente: …» | 1 | 8 | 152/154 | 83 % | 83 % | 0 % | 0 | 41,3 | 1215 |
| `agrupado_por_correo` | Agrupado + la plantilla de línea | 1 | 8 | 128/154 | 99 % | 99 % | 31 % | 4 (2,3) | 24,4 | 712 |
| **Un resumen por cuenta** (`--por-cuenta`) | Prompt actual, una llamada por cuenta | 1 | 12 (36 llamadas) | **227/231** | **100 %** | **100 %** | **91 %** | **3 (1,0)** | 36,3 | 1059 |

¹ Una de sus 8 llamadas generó durante más de 300 s sin terminar y agotó la espera de `fetch` (`UND_ERR_HEADERS_TIMEOUT`). El script la cuenta como un resumen vacío: sus correos salen como no citados, y la cobertura y la exactitud de esa variante incluyen ese fallo. Es la columna `fallos = 1` de la evidencia `20261012-0218-03-variantes-comparadas.txt`. Las demás variantes no tuvieron fallos.

Las evidencias 03 y 04 indican «Commit: f52147f (con cambios sin commitear)». `f52147f` es el commit de las variantes antes del rebase sobre `develop`; tras el rebase es `65a9e8e`. Los cambios sin commitear en ese momento eran este documento y el `README.md`, que entraron en el commit siguiente. El medidor (`scripts/medir-resumen-06.js`) y el conjunto (`tests/fixtures/resumen-06/bandejas.json`) no cambian después de ese commit en esta rama: `git diff 65a9e8e chore/170-cuenta-resumen-06 -- scripts tests` sale vacío.

Por bandeja, el resumen por cuenta (3 repeticiones) da:

| Bandeja | Cobertura | Precisión de cuenta | Precisión de sección | Degradados | s por resumen |
| --- | --- | --- | --- | --- | --- |
| B1 | 27/27 | 100 % | 83 % | 0 | 26,6 |
| B2 | 45/45 | 100 % | 100 % | 0 | 35,1 |
| B3 | 68/69 | 100 % | 88 % | 3 | 41,9 |
| B4 | 87/90 | 100 % | 92 % | 0 | 41,6 |

### Qué se aprende de cada variante

- **Agrupar por cuenta arregla la cuenta** en todas las variantes (98–100 %), porque el modelo copia la cuenta del grupo en vez de la de la línea vecina.
- **Pero en un solo resumen empeora la sección.** El modelo de 4B recorre la entrada cuenta por cuenta: junta varios correos de la misma cuenta en un punto y cierra con una línea de publicidad por cuenta, donde mete al proveedor, al banco, la póliza o la alerta de fraude de la tarjeta. Ni definir las secciones (`agrupado_definido`) ni dejar de pedir la publicidad por cuenta (`agrupado_pub_simple`) lo corrigen.
- **«Un punto por correo» ayuda poco y es inestable.** Con la entrada agrupada, la primera ejecución dio 88 % de sección y 0 degradados; la segunda, 83 % y 9 degradados. En B1 sube a Urgente facturas y avisos (50 % de sección). Con la plantilla de línea explícita (`por_correo`), el modelo deja de escribir secciones.
- **El orden cronológico con «un punto por correo»** no arregla la cuenta (87 %) y una de sus llamadas se desbocó: generó durante más de 300 s sin terminar.
- **Un resumen por cuenta** no le pide al modelo que atribuya cuentas: cada llamada solo ve los correos de una cuenta y el resumen final los pone bajo su encabezado. La sección queda en el nivel del prompt actual (91 % frente a 93 %, dentro de la variación entre ejecuciones) y degrada menos urgentes o facturas.

## Recomendación

Implementar el resumen por cuenta en el workflow (#222):

- `Preparar prompt` emite un elemento por cuenta, con el mismo texto de prompt.
- `Resumir y clasificar` procesa cada elemento.
- Un nodo nuevo, `Unir resúmenes`, junta los textos bajo `## Cuenta <cuenta>` para `Guardar resumen`.

De media cuesta unos 6 s más por resumen (36,3 s frente a 29,8 s) y unos 160 tokens más de salida: unos 10 s más con 12 correos y unos 5 s menos con 40, porque cada llamada es corta. Se ejecuta a las 07:00, sin usuario esperando. No conviene aplicar `agrupado` ni `agrupado_un_punto` mientras tanto: cambian un error de cuenta por errores de sección que esconden urgentes y facturas.

## Riesgos y límites

- **La medición es heurística.** Lee texto libre: si el modelo cita un remitente con otro nombre, no cuenta como citado; si lo nombra en una línea de resumen final («Urgente: 7 correos (…)»), toma la sección de esa línea. Los errores de cuenta y de sección se listan por correo (`errores_cuenta`, `errores_seccion`) para revisarlos a mano.
- **Hay variación entre ejecuciones** aun con temperatura 0.1: la precisión de sección de una misma variante varía hasta 6 puntos entre ejecuciones (`agrupado`: del 83 % al 89 %; el prompt actual, del 92 % al 94 %). Por eso las variantes candidatas se midieron con 2 o 3 repeticiones y el prompt actual en 4 ejecuciones.
- **Generación desbocada.** El nodo `Ollama (resumen)` no fija `num_predict`; una variante generó más de 300 s sin terminar. Con el prompt actual no se observó, pero un tope (por ejemplo, 1500 tokens) acotaría el peor caso.
- **El resumen por cuenta hereda el estilo del prompt actual**: a veces junta varios remitentes en un punto («Remitentes principales: …») y repite la cuenta dentro de cada sección. La cuenta no puede salir mal porque cada bloque solo contiene correos de su cuenta, pero el texto es más largo (1059 frente a 897 tokens de media).
- **Conjunto pequeño y sintético.** Son 40 remitentes con fragmentos cortos y en español; con correos reales (asuntos en inglés, hilos, remitentes de la misma empresa en varias cuentas) las cifras pueden cambiar.
- **La sección esperada es una decisión de producto.** Un boletín o una recomendación de compra pueden leerse como «Informativo»; el conjunto los anota como «Publicidad», que es lo que pide el prompt.

## Cómo repetir

Desde la raíz del repo, con el stack levantado y el perfil `ai` (el script se reenvía a `docker compose exec -T n8n`):

```bash
# Prompt actual, 3 repeticiones, con el texto de B4
node scripts/medir-resumen-06.js --variantes actual --repeticiones 3 --mostrar B4
# Variantes candidatas
node scripts/medir-resumen-06.js --variantes actual,agrupado,agrupado_un_punto --repeticiones 2
# Un resumen por cuenta con el prompt actual
node scripts/medir-resumen-06.js --variantes actual --por-cuenta --repeticiones 3
# Antes y después de cambiar el workflow (prompt de otra referencia de git frente al actual)
node scripts/medir-resumen-06.js --anterior origin/develop --variantes anterior,actual --repeticiones 3
# Solo ver el prompt de una variante
node scripts/medir-resumen-06.js --solo-prompt --variantes agrupado --bandejas B1
```

Cada llamada imprime una línea `FILA {json}` en cuanto termina; al final, la tabla por bandeja, el total por variante y una línea `RESUMEN {json}`. Una llamada que agota la espera cuenta como resumen vacío y no aborta la medición. Las salidas de estas mediciones están en `evidencias/170/`.
