# Evidencia issue #143 paso 03
# Comando: README del PR #344 frente a docker-compose.yml real y n8n 2.42.6
# Fecha: 2026-10-12 17:50:30 -05:00
# Rama: qa/143-evidencias  Commit: 823fd28
# Secretos y correos fuera de example.* enmascarados.

# Contraste del README del PR #344 (commit 823fd28) con el docker-compose.yml real y con n8n 2.42.6

== docker-compose.yml: variables EXECUTIONS_* del servicio n8n
docker-compose.yml:24|   n8n:
docker-compose.yml:43|       GENERIC_TIMEZONE: ${TIMEZONE:-America/Bogota}
docker-compose.yml:44|       TZ: ${TIMEZONE:-America/Bogota}
docker-compose.yml:49|       EXECUTIONS_DATA_SAVE_ON_SUCCESS: ${EXECUTIONS_DATA_SAVE_ON_SUCCESS:-none}
docker-compose.yml:50|       EXECUTIONS_DATA_PRUNE: "true"
docker-compose.yml:51|       EXECUTIONS_DATA_MAX_AGE: ${EXECUTIONS_DATA_MAX_AGE:-168}
  EXECUTIONS_DATA_HARD_DELETE_BUFFER: no definida -> valor por defecto de n8n
  EXECUTIONS_DATA_PRUNE_SOFT_DELETE_INTERVAL: no definida -> valor por defecto de n8n
  EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL: no definida -> valor por defecto de n8n
  EXECUTIONS_DATA_PRUNE_MAX_COUNT: no definida -> valor por defecto de n8n
  EXECUTIONS_DATA_SAVE_ON_ERROR: no definida -> valor por defecto de n8n

== .env.example (plantilla versionada; el .env real no se lee)
.env.example:29| EXECUTIONS_DATA_SAVE_ON_SUCCESS=none
.env.example:31| EXECUTIONS_DATA_MAX_AGE=168

== README.md del PR: parrafo nuevo
README.md:267| Binarios de las ejecuciones (#143, comprobado con n8n 2.42.6 en `tests/n8n/probar-binarios-ejecuciones.js`): cada ejecución escribe los suyos en `/home/node/.n8n/storage/workflows/<workflow>/executions/<ejecución>/binary_data/`, y n8n los borra junto con la ejecución, nunca antes. Las correctas que no se guardan se borran en el siguiente ciclo de purga (`EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL`, cada 15 min): hasta entonces su binario sigue en disco. Las fallidas, y las `crashed` que corta un reinicio de n8n, se guardan con sus binarios hasta `EXECUTIONS_DATA_MAX_AGE` más `EXECUTIONS_DATA_HARD_DELETE_BUFFER` (1 h por defecto): con los valores del stack, unas 169 h más el intervalo de la purga (`EXECUTIONS_DATA_PRUNE_SOFT_DELETE_INTERVAL`, 60 min). Todo depende de `EXECUTIONS_DATA_PRUNE=true`; con `false`, las correctas se borran al terminar, pero las fallidas no se borran nunca. n8n cuenta `MAX_AGE` y el buffer en horas enteras, así que los decimales no sirven para acortarlos. Las ejecuciones con `n8n execute` siguen las mismas reglas.

== Afirmacion por afirmacion (codigo: evidencia -02-; observado: evidencia -04-)
- [EXACTA] Ruta storage/workflows/<workflow>/executions/<ejecucion>/binary_data/
    observado en CP1, CP2 y CP3
- [EXACTA] n8n los borra junto con la ejecucion, nunca antes
    execution-persistence.js:339-348 (fila, binarios y JSON en el mismo hardDelete); el binario sigue mientras hay fila
- [EXACTA] Correctas no guardadas: se borran en el siguiente ciclo (HARD_DELETE_INTERVAL, cada 15 min); hasta entonces el binario sigue
    executions.config.js:22; execution-persistence.js:329-333 (deletedAt = ahora - buffer); CP1
- [EXACTA (con omisiones)] Fallidas y crashed: hasta MAX_AGE + HARD_DELETE_BUFFER (1 h por defecto)
    executions.config.js:115; execution.repository.js:240-242 (crashed con stoppedAt), 389-391, 421; CP2 y CP3. Omite: EXECUTIONS_DATA_PRUNE_MAX_COUNT=10000 (executions.config.js:114, execution.repository.js:393-403) puede purgarlas antes, y las ejecuciones anotadas no se purgan nunca (execution.repository.js:396 y 413)
- [APROXIMADA] Con los valores del stack, unas 169 h mas el intervalo de la purga (SOFT_DELETE_INTERVAL, 60 min)
    MAX_AGE 168 (docker-compose.yml) + buffer 1 h; el peor caso suma tambien el intervalo de borrado definitivo (15 min): ~170 h 15 min
- [EXACTA] Todo depende de PRUNE=true; con false las correctas se borran al terminar y las fallidas nunca
    main-system-tasks.js:17-20, executions-pruning.service.js:43-47, execution-persistence.js:335-336; CP4. El compose fija PRUNE "true" sin variable de .env
- [EXACTA] n8n cuenta MAX_AGE y el buffer en horas enteras
    execution.repository.js:389 y 421 (Date.setHours trunca)
- [INEXACTA] ... asi que los decimales no sirven para acortarlos
    MAX_AGE=167.5 -> 167 h y 168.9 -> 168 h (se trunca hacia abajo: un decimal SI deja el corte por debajo del valor configurado); buffer 0.5 -> 1 h casi todo el dia pero 0 h de 00:00 a 00:59 (hora local). Observado en CP5 con 168.9 -> 168 h
- [EXACTA segun el codigo] Las ejecuciones con n8n execute siguen las mismas reglas
    execution-lifecycle-hooks.js:436-447 solo excluye el modo manual (isManualMode), no el modo cli; QA no lo reproduce aparte: lo cubre la evidencia -01- de desarrollo (ejecucion 19, mode cli, borrada)
