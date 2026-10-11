# Ollama con GPU: mediciones (HU #23, tareas #24 y #25)

Fecha: 11-oct-2026. Datos de prueba: solo prompts fake (`example.test`).

## Entorno

| Elemento | Valor |
| --- | --- |
| GPU | NVIDIA GeForce RTX 4050 Laptop GPU, 6141 MiB (6 GiB) |
| Driver Windows | 610.78 (CUDA 13.3) |
| Docker | Docker Desktop 28.0.4 con WSL2 |
| Ollama | 0.40.3 (`ollama/ollama:latest`), CUDA `compute=8.9`, 5,0 GiB libres al arrancar |
| Configuración | `OLLAMA_MAX_LOADED_MODELS=1`, `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_KEEP_ALIVE=5m`, `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_NO_CLOUD=1` (confirmadas en el `server config` del log) |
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
| `qwen3-embedding:0.6b` | 0,7–1,2 GB | 2,0 GB (contexto por defecto; bajará fijando `num_ctx` en el workflow 12) |

Con ~31 tokens/s de generación y ~6 s por llamada de 187 tokens de salida, la extracción de la sección 8.4 (6–12 s por correo) es realista.

## Workflow 06 con `qwen3.5:4b` (#155)

Los nodos `Ollama (chat)` y `Ollama (resumen)` de `06 Asistente local (Ollama)` usan `qwen3.5:4b` con *Enable Thinking* desactivado. El nodo `lmChatOllama` de n8n 2.42.6 expone la opción `think` y `@langchain/ollama` la envía tal cual en el cuerpo de `/api/chat`, así que no hace falta `/no_think` en el prompt. Opciones: `think: false`, `temperature 0.1`, `keepAlive 5m`, `numCtx` 8192 en el chat y 16384 en el resumen.

Medido con `node scripts/probar-asistente-06.js --comparar-think`, que reutiliza el código de `Preparar prompt`, el mensaje de sistema del agente y las opciones de los nodos, con correos fake:

| Llamada | Tokens de entrada | Tokens de salida | Generación | Total | Razonamiento |
| --- | --- | --- | --- | --- | --- |
| Resumen, 12 correos (carga en frío 10,2 s) | 948 | 539 | 29,6 tokens/s | 29,7 s | 0 caracteres |
| Resumen, 12 correos, **sin** `think: false` (cortado a 1500 tokens) | 946 | 1500 | 29,5 tokens/s | 50,9 s | 5626 caracteres, sin respuesta útil |
| Chat, paso 1: llama a `buscar_correos({"account":"fake.gmail@example.test"})` | 780 | 45 | 31,9 tokens/s | 7,5 s | 0 caracteres |
| Chat, paso 2: respuesta con los 5 correos de la cuenta | 1202 | 190 | 30,3 tokens/s | 6,9 s | 0 caracteres |
| Resumen, peor caso: 80 correos con líneas de 400 caracteres | 7727 | 306 | 29,2 tokens/s | 20,5 s | 0 caracteres |

- `ollama ps`: `qwen3.5:4b` al **100 % GPU**, 3,0 GB con contexto 8192 y 3,12 GB con 16384. Un solo modelo cargado.
- El peor caso del resumen (`LIMIT 80` y líneas de 400 caracteres) no cabe en 8192 junto con la respuesta, por eso el resumen usa 16384. Pasar del chat (8192) al resumen (16384) recarga el modelo (unos 5 s).
- El resumen mantiene las secciones y cita cuenta y remitente. El correo fake con instrucciones inyectadas se describe como sospechoso y no se obedece.

## Cómo repetir

```powershell
docker compose --profile ai up -d
docker compose exec ollama nvidia-smi
docker compose exec ollama ollama pull qwen3.5:4b
docker compose exec ollama ollama pull glm-ocr
docker compose exec ollama ollama pull qwen3-embedding:0.6b
docker compose exec ollama ollama run qwen3.5:4b --verbose --think=false "Resume esta factura fake: ..."
docker compose exec ollama ollama ps
# Medición completa (LLM con 8192 y 4096, y cambio de modelo):
docker run --rm --network mailhub_default -v "${PWD}/scripts:/s:ro" --entrypoint node docker.n8n.io/n8nio/n8n:2.42.6 /s/medir-ollama.js
# Modelo del workflow 06 (resumen, chat con herramientas y peor caso de 80 correos); se ejecuta dentro del contenedor n8n:
node scripts/probar-asistente-06.js --comparar-think
```

Se ejecuta en un contenedor efímero porque Ollama no publica puertos y una sesión `docker compose exec` sobre n8n se corta si el contenedor se recrea.

Evidencias: `evidencias/23/01-nvidia-smi-contenedor.txt`, `02-medicion-api.txt`, `03-ollama-run-verbose.txt`, `04-arranque-sin-perfil-ai.txt`.

## Si no hay GPU en Docker

No aplica en esta máquina (la GPU está disponible en Docker Desktop). Diagnóstico si fallara: `docker compose --profile ai up -d` devuelve `could not select device driver "nvidia"`; revisar el driver NVIDIA de Windows, que Docker Desktop use WSL2 y `nvidia-smi` en Windows. Alternativa: Ollama nativo en Windows y credencial `mailhubOllama001` apuntando a `http://host.docker.internal:11434` (ver `README.md`).
