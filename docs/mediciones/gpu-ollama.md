# Ollama con GPU: mediciones (HU #23, tareas #24 y #25)

Fecha: 11-oct-2026. Datos de prueba: solo prompts fake (`example.test`).

## Entorno

| Elemento | Valor |
| --- | --- |
| GPU | NVIDIA GeForce RTX 4050 Laptop GPU, 6141 MiB (6 GiB) |
| Driver Windows | 610.78 (CUDA 13.3) |
| Docker | Docker Desktop 28.0.4 con WSL2 |
| Ollama | 0.40.3 (`ollama/ollama:latest`), CUDA `compute=8.9`, 5,0 GiB libres al arrancar |
| Configuración | `OLLAMA_MAX_LOADED_MODELS=1`, `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_KEEP_ALIVE=5m`, `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_NO_CLOUD=1` (confirmadas en el `server config` del log). Desde #257: `OLLAMA_KEEP_ALIVE=1m`, `OLLAMA_GPU_OVERHEAD=1073741824` y `OLLAMA_CONTEXT_LENGTH=4096` (ver [Estabilidad de la GPU](#estabilidad-de-la-gpu-257)) |
| Alimentación | Enchufado a la corriente (estado de batería 2 = AC) |

Con la pantalla en la iGPU, Windows ocupa unos 660 MiB de la RTX 4050 antes de cargar ningún modelo.

## Modelos descargados

| Modelo | Tamaño en disco |
| --- | --- |
| `qwen3.5:4b` (q4_K_M) | 3,3 GB |
| `glm-ocr:latest` | 2,2 GB |
| `qwen3-embedding:0.6b` | 639 MB |

## Rendimiento de `qwen3.5:4b` (`think: false`, `temperature 0.1`, 120 tokens de entrada, 187 de salida)

| `num_ctx` | Carga en frío | Evaluación del prompt (caliente) | Generación (`eval rate`) | Total por llamada (caliente) | VRAM del modelo (`ollama ps`) |
| --- | --- | --- | --- | --- | --- |
| 8192 | 4–12 s | 820–1390 tokens/s | **29,2–31,5 tokens/s** | 6,1–6,9 s | 3,0 GB, **100 % GPU** |
| 4096 | 5–6 s | 1140–1415 tokens/s | **29,1–31,5 tokens/s** | 6,1–6,5 s | 2,86 GB, **100 % GPU** |

- `ollama run qwen3.5:4b --verbose --think=false` (contexto por defecto 4096): **`eval rate` 30,44 y 31,49 tokens/s** → cumple el mínimo de 25 tokens/s.
- VRAM total usada en la GPU con `qwen3.5:4b` a 8192 de contexto: **4,3–4,5 GB de 6 GB** (`nvidia-smi`, incluye lo de Windows). `num_ctx 8192` cabe: no hace falta bajar a 4096 (D23).
- La primera llamada tras arrancar el contenedor tarda más (36 s de carga y prompt a 1,7 tokens/s): compilación inicial de kernels CUDA. Las siguientes cargas en frío bajan a 4–12 s.

## Cambio de modelo con un solo modelo cargado

Secuencia `qwen3.5:4b` → `glm-ocr` → `qwen3-embedding:0.6b` → `qwen3.5:4b`, consultando `/api/ps` tras cada paso:

| Paso | Tiempo de la llamada | Carga | Modelos cargados | VRAM y procesador |
| --- | --- | --- | --- | --- |
| `qwen3.5:4b` | 7,1 s | 6,5 s | 1 | 3,0 GB, 100 % GPU |
| `glm-ocr` | 43,6 s | 32,0 s (primera carga) | 1 | 1,73 GB, 100 % GPU |
| `qwen3-embedding:0.6b` | 11,2 s | 3,8 s | 1 | 2,0 GB, 100 % GPU |
| `qwen3.5:4b` | 6,0 s | 5,5 s | 1 | 3,0 GB, 100 % GPU |

**Nunca hubo dos modelos cargados a la vez** y no hay errores de memoria en el log (`out of memory`, `cudaMalloc failed`, `level=ERROR`: 0 coincidencias).

## Comparación con el plan (sección 8.2)

| Modelo | Estimado | Medido |
| --- | --- | --- |
| `qwen3.5:4b`, `num_ctx 8192`, KV q8_0 | 4–5 GB | 3,0 GB |
| `glm-ocr` | 1,5–2,5 GB | 1,73 GB |
| `qwen3-embedding:0.6b` | 0,7–1,2 GB | 2,0 GB con el contexto por defecto y también con `num_ctx 2048` del workflow 12 (#85): fijar el contexto no lo reduce |

Con ~31 tokens/s de generación y ~6 s por llamada de 187 tokens de salida, la extracción de la sección 8.4 (6–12 s por correo) es realista.

## Workflow 06 con `qwen3.5:4b` (#155)

Los nodos `Ollama (chat)` y `Ollama (resumen)` de `06 Asistente local (Ollama)` usan `qwen3.5:4b` con *Enable Thinking* desactivado. El nodo `lmChatOllama` de n8n 2.42.6 expone la opción `think` y `@langchain/ollama` la envía tal cual en el cuerpo de `/api/chat`, así que no hace falta `/no_think` en el prompt. Opciones: `think: false`, `temperature 0.1`, `keepAlive 5m`, `numCtx` 8192 en el chat y 16384 en el resumen. Desde #257: `keepAlive 2m`, `numCtx` 12288 en el resumen y `numPredict` 2900 en el chat y 1900 en el resumen.

Medido con `node scripts/probar-asistente-06.js --comparar-think`, que reutiliza el código de `Preparar prompt`, el mensaje de sistema del agente y las opciones de los nodos, con correos fake:

| Llamada | Tokens de entrada | Tokens de salida | Generación | Total | Razonamiento |
| --- | --- | --- | --- | --- | --- |
| Resumen, 12 correos (carga en frío 10,2 s) | 948 | 539 | 29,6 tokens/s | 29,7 s | 0 caracteres |
| Resumen, 12 correos, **sin** `think: false` (cortado a 1500 tokens) | 946 | 1500 | 29,5 tokens/s | 50,9 s | 5626 caracteres, sin respuesta útil |
| Chat, paso 1: llama a `buscar_correos({"account":"fake.gmail@example.test"})` | 780 | 45 | 31,9 tokens/s | 7,5 s | 0 caracteres |
| Chat, paso 2: respuesta con los 5 correos de la cuenta | 1202 | 190 | 30,3 tokens/s | 6,9 s | 0 caracteres |
| Resumen, peor caso: 80 correos con líneas de 400 caracteres | 7727 | 306 | 29,2 tokens/s | 20,5 s | 0 caracteres |

- `ollama ps`: `qwen3.5:4b` al **100 % GPU**, 3,0 GB con contexto 8192 y 3,12 GB con 16384. Un solo modelo cargado.
- El peor caso del resumen (`LIMIT 80` y líneas de 400 caracteres) no cabe en 8192 junto con la respuesta, por eso el resumen usaba 16384; desde #257 usa 12288, donde caben los 7727 tokens de entrada más el tope de 1900 de salida. Pasar del chat (8192) al resumen recarga el modelo (unos 5 s).
- El resumen mantiene las secciones y cita cuenta y remitente. El correo fake con instrucciones inyectadas se describe como sospechoso y no se obedece.

## Estabilidad de la GPU (#257)

### Incidente

El 12-oct-2026 el driver de la GPU falló dos veces, a las **11:15** y a las **11:41**, con `0x116 VIDEO_TDR_FAILURE` en `nvlddmkm.sys` y el código `C000009A` (`STATUS_INSUFFICIENT_RESOURCES`). Cada fallo tumbó Docker Desktop y Cursor. Los dos coinciden con mediciones seguidas contra Ollama de #222. La última era `medir-chat-06.js`: conversaciones con herramientas de hasta unos 6900 tokens de entrada, `num_ctx` 16384 y sin pausa entre peticiones. Equipo: RTX 4050 Laptop de 6 GB, driver de Windows 32.0.16.1078 (610.78 en `nvidia-smi`), unos 71 °C en reposo y 32 GB de RAM.

Un TDR es Windows reiniciando el driver porque la GPU no respondió a tiempo (2 s por defecto). Con `C000009A`, lo más probable es la suma de VRAM casi llena y carga sostenida en un portátil caliente. En reposo, `nvidia-smi` ya marca `clocks_event_reasons` `0x24`: límite de potencia y ralentización térmica por software.

### Medidas en el repo

| Medida | Antes | Ahora | Efecto medido (12-oct, modo suave) |
| --- | --- | --- | --- |
| `OLLAMA_GPU_OVERHEAD` (`docker-compose.yml`) | 0 | 1 GiB (`1073741824`) | Ollama descuenta 1 GiB de los 5,0 GiB libres al planificar la carga, así que nunca llena la VRAM: deja al escritorio, Cursor y el navegador al menos 2 GiB de 6,0 GiB. `qwen3.5:4b` sigue al **100 % GPU** con 8192, 12288 y 16384. |
| `num_ctx` del chat (`06`) | 8192 | 8192 | Modelo con 3,0 GB y GPU con 3,91 GiB en total. Se descarta subirlo a 16384 (lo probaba #222). |
| `num_ctx` del resumen (`06`) | 16384 | **12288** | Modelo con 3,03 GB frente a 3,12 GB y pico total de la GPU de 3,93 GiB frente a 4,04 GiB. El peor caso (80 correos con líneas de 400 caracteres, 7727 tokens de entrada) cabe con el tope de 1900 de salida (9627 < 12288). Con 8192 no cabe. |
| `OLLAMA_KEEP_ALIVE` | 5m | 1m (variable) y `keepAlive` 2m en los nodos del `06` | La VRAM se libera a los 60 s sin peticiones: 4,04 GiB a las 12:00:12 y 0,19 GiB a las 12:01:13. Coste: recargar el modelo tarda de 5,8 a 8,3 s en caliente. En los nodos se dejan 2 minutos para que una conversación no recargue el modelo entre pregunta y pregunta. |
| `OLLAMA_CONTEXT_LENGTH` | Automático (4k con 6 GB) | 4096 | Fija el contexto de las peticiones que no lo indican (embeddings, `glm-ocr`) para que no crezca si cambia el valor por defecto de Ollama. |
| `numPredict` (`06`) | Sin tope | 2900 en el chat y 1900 en el resumen (medidos en #222: 1,5 × el p99 de la salida) | Corta una generación desbocada: a 25–30 tokens/s, 1900 tokens son unos 70 s y 2900, menos de 2 minutos. Antes, una llamada del resumen estuvo más de 300 s generando (#170). |
| Modo suave de los medidores | Peticiones seguidas, 3 repeticiones en `medir-ollama.js` y sin tope de salida | Por defecto: pausa de 6 s entre peticiones, descanso de 45 s cada 4, `keep_alive` de 1 minuto, `num_predict` de 2048 si la petición no lo fija y 1 repetición | Con 36 llamadas de unos 15 s, la GPU pasa de unos 9 minutos seguidos al 100 % a estar ocupada en torno a la mitad del tiempo (unos 18 minutos en total). `--intensivo` vuelve al comportamiento anterior. |

Medido con la configuración nueva, una petición cada vez y `scripts/gpu-estado.ps1` en paralelo:

| Tanda | Peticiones | Contexto | Tokens de entrada | Modelo (`ollama ps`) | Pico de VRAM de la GPU | Temp. máx. | Generación |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | 3 (8192, 12288, 16384) | 8192 | 120 | 3,0 GB, 100 % GPU | 3,91 GiB | 70 °C | 18,6 tokens/s¹ |
| T1 | | 12288 | 120 | 3,03 GB, 100 % GPU | — | — | 25,9 tokens/s |
| T1 / T2 | 1 | 16384 | 120 | 3,12 GB, 100 % GPU | 4,04 GiB | 70 °C | 23,5–25,9 tokens/s |
| T3 | 1 (peor caso del resumen) | 12288 | 7727 | 3,03 GB, 100 % GPU | 3,93 GiB | 69 °C | 29,4 tokens/s; 1370 tokens/s de entrada; 37 W de pico |

¹ Primera llamada tras recrear el contenedor: 57 s de carga y 137 s en total, con la GPU casi parada (5–8 W). Es la compilación inicial de kernels CUDA (ver arriba), no carga de la GPU.

Ninguna lectura pasó de 5,5 GiB ni de 85 °C. Evidencias: `evidencias/257/`.

### Cómo medir en modo suave

1. Antes de cada tanda: `.\scripts\gpu-estado.ps1 -Etiqueta "antes T1"`.
2. Durante la tanda, en otra terminal: `.\scripts\gpu-estado.ps1 -Cada 3 -Durante 300 -Etiqueta T1`. Sale con código 2 y `UMBRAL SUPERADO` si la VRAM pasa de 5,5 GiB o la temperatura de 85 °C: entonces hay que parar y anotarlo en #257.
3. Tandas de 3 a 5 correos o preguntas, una petición cada vez, con el contexto más bajo que quepa. Los medidores ya lo hacen por defecto: `--pausa-ms`, `--tanda`, `--descanso-ms`, `--keep-alive` y `--tope-predict` lo ajustan y `--intensivo` lo desactiva.
4. Después: `.\scripts\gpu-estado.ps1 -Etiqueta "despues T1"`.

Si el driver vuelve a fallar, hay que anotar en #257 la hora, la tanda y la carga (modelo, contexto y tokens de entrada) y no seguir midiendo.

### Medidas que dependen del usuario (no aplicadas)

Necesitan permisos de administrador o no son del repo. Se recomiendan en este orden:

| Medida | Cómo aplicarla | Cómo revertirla | Por qué |
| --- | --- | --- | --- |
| Actualizar el driver de NVIDIA | Instalar el último driver Game Ready o Studio para la RTX 4050 Laptop (o el del fabricante del portátil) con «Instalación limpia», y reiniciar. Comprobar después con `nvidia-smi` y `docker compose exec ollama nvidia-smi`. | Desde «Administrador de dispositivos → Adaptadores de pantalla → Controlador → Revertir al controlador anterior». | Los TDR de `nvlddmkm.sys` con cargas CUDA en WSL2 son una causa conocida que corrigen las versiones nuevas del driver. Docker Desktop usa el mismo driver de Windows. |
| Desactivar la aceleración por hardware de Cursor | Paleta de comandos → «Preferences: Configure Runtime Arguments» → añadir `"disable-hardware-acceleration": true` en `argv.json` y reiniciar Cursor. | Quitar esa línea y reiniciar. | Cursor deja de usar la GPU NVIDIA. Aparece en `nvidia-smi --query-compute-apps`, igual que el navegador, y compite con Ollama por la VRAM. |
| Subir `TdrDelay` | Como administrador: `reg add "HKLM\SYSTEM\CurrentControlSet\Control\GraphicsDrivers" /v TdrDelay /t REG_DWORD /d 10 /f` y reiniciar. | `reg delete "HKLM\SYSTEM\CurrentControlSet\Control\GraphicsDrivers" /v TdrDelay /f` y reiniciar. | Windows espera 10 s en vez de 2 antes de reiniciar el driver. No arregla la causa, pero evita que un pico corto tumbe Docker y Cursor. Riesgo: un bloqueo real de la GPU tarda más en recuperarse. |
| Plan de energía y refrigeración | Medir siempre enchufado. Usar el modo de rendimiento del fabricante (o «Mejor rendimiento» en Windows), con el portátil sobre una base elevada o con ventilación y las rejillas limpias. | Volver al plan anterior. | 71 °C en reposo es alto. Con `0x24` la GPU ya se limita por potencia y temperatura (unos 24 tokens/s frente a 28–30 con la GPU fría, #222), y el calor sostenido agrava los TDR. |

## Cómo repetir

```powershell
docker compose --profile ai up -d
docker compose exec ollama nvidia-smi
# Ollama no tiene salida a Internet (#81): el script se la da solo durante la descarga.
.\scripts\descargar-modelo.ps1 -Modelo qwen3.5:4b, glm-ocr, qwen3-embedding:0.6b
docker compose exec ollama ollama run qwen3.5:4b --verbose --think=false "Resume esta factura fake: ..."
docker compose exec ollama ollama ps
# Medición completa (LLM con 8192 y 4096, y cambio de modelo):
docker run --rm --network mailhub_ollama_net -v "${PWD}/scripts:/s:ro" --entrypoint node docker.n8n.io/n8nio/n8n:2.42.6 /s/medir-ollama.js
# Modelo del workflow 06 (resumen, chat con herramientas y peor caso de 80 correos); se ejecuta dentro del contenedor n8n:
node scripts/probar-asistente-06.js --comparar-think
```

Se ejecuta en un contenedor efímero porque Ollama no publica puertos y una sesión `docker compose exec` sobre n8n se corta si el contenedor se recrea.

Evidencias: `evidencias/23/01-nvidia-smi-contenedor.txt`, `02-medicion-api.txt`, `03-ollama-run-verbose.txt`, `04-arranque-sin-perfil-ai.txt`.

## Si no hay GPU en Docker

No aplica en esta máquina (la GPU está disponible en Docker Desktop). Diagnóstico si fallara: `docker compose --profile ai up -d` devuelve `could not select device driver "nvidia"`; revisar el driver NVIDIA de Windows, que Docker Desktop use WSL2 y `nvidia-smi` en Windows. Alternativa: Ollama nativo en Windows y credencial `mailhubOllama001` apuntando a `http://host.docker.internal:11434` (ver `README.md`).
