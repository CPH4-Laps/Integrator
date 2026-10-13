# Registro de cambios

Todos los cambios relevantes de mailhub se anotan en este archivo.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el proyecto usa [versionado semántico](https://semver.org/lang/es/). Cada versión es una etiqueta anotada `vX.Y.Z` sobre un commit de `develop`, con su [release en GitHub](https://github.com/CPH4-Laps/Integrator/releases). Cómo y cuándo se etiqueta: [docs/flujo-de-ramas.md](docs/flujo-de-ramas.md#versionado). La versión desplegada está en [`VERSION`](VERSION).

Las versiones 0.0.x son las iteraciones anteriores al MVP: el estado inicial, el cierre de Sprint 1 y cada promoción de `develop` a `stg`. Las promociones se etiquetan sobre el commit de `develop` que se fusionó en `stg`, que tiene el mismo árbol que el merge de `stg`. Los números de migración 014 y 020 no existen.

## [Sin publicar]

Lo fusionado en `develop` después de `v0.1.1` y aún no desplegado en el stack real.

### Añadido

- Versionado semántico: etiquetas y releases de v0.0.1 a v0.1.1, este `CHANGELOG.md`, el archivo `VERSION`, la sección de versionado de `docs/flujo-de-ramas.md` y la versión en la cabecera de `scripts/diagnostico.ps1`. [#665](https://github.com/CPH4-Laps/Integrator/issues/665).

## [0.1.1] - 2026-10-13

Corrección del OCR con glm-ocr que repetía texto (#602), diagnóstico de solo lectura (#626), veredicto del antivirus protegido con la migración 019 y workflow 06 publicado. Hito: Ventana de despliegue en el stack real del 13-oct-2026 a las 11:02: migración 019, corrección del OCR en el workflow 10 y workflow 06 publicado.

### Añadido

- Diagnóstico de solo lectura del estado de mailhub con mail_reader (#626). PR [#647](https://github.com/CPH4-Laps/Integrator/pull/647); [#626](https://github.com/CPH4-Laps/Integrator/issues/626).
- Migraciones incluidas: `019-veredicto-antivirus-protegido.sql`.

### Cambiado

- probar-10b-ocr en el entorno compartido con Ollama falso aislado (#563). PR [#567](https://github.com/CPH4-Laps/Integrator/pull/567); [#563](https://github.com/CPH4-Laps/Integrator/issues/563).
- Fase B (2), seis suites mas en el entorno compartido (#510). PR [#527](https://github.com/CPH4-Laps/Integrator/pull/527); [#510](https://github.com/CPH4-Laps/Integrator/issues/510).
- importar-workflow.ps1 reimporta y vuelve a publicar con las reglas del bootstrap (#367). PR [#451](https://github.com/CPH4-Laps/Integrator/pull/451); [#367](https://github.com/CPH4-Laps/Integrator/issues/367).
- probar-politica-m365, probar-retencion-adjuntos y las pruebas de servicio de Tika y Ollama sin servicios propios (#611). PR [#622](https://github.com/CPH4-Laps/Integrator/pull/622); [#611](https://github.com/CPH4-Laps/Integrator/issues/611).

### Corregido

- glm-ocr sin repeticiones en 10b: tope por página, parada en el eco y recorte del bucle (#602). PR [#654](https://github.com/CPH4-Laps/Integrator/pull/654); [#602](https://github.com/CPH4-Laps/Integrator/issues/602).

### Seguridad

- Veredicto del antivirus solo por sus funciones (#337, hallazgo 3). PR [#531](https://github.com/CPH4-Laps/Integrator/pull/531).

## [0.1.0] - 2026-10-13

MVP desplegado en el stack real: OCR local con glm-ocr, visión con qwen3.5:4b, trozos con halfvec, grafo de entidades con la herramienta MCP entidad, política M365 en la base, retención de adjuntos y migraciones 003, 009, 011, 013, 015 a 018, 021 y 022. Hito: Despliegue del MVP en el stack real el 13-oct-2026 a las 07:21.

### Añadido

- OCR local con glm-ocr en el workflow 10, cola pending_ocr y migración 016 (#75). PR [#502](https://github.com/CPH4-Laps/Integrator/pull/502); [#75](https://github.com/CPH4-Laps/Integrator/issues/75).
- Migración 013 con entidades, menciones y aristas del grafo en Postgres (#91). PR [#437](https://github.com/CPH4-Laps/Integrator/pull/437); [#91](https://github.com/CPH4-Laps/Integrator/issues/91).
- Consultas por entidad y herramienta MCP entidad (#92). PR [#452](https://github.com/CPH4-Laps/Integrator/pull/452); [#92](https://github.com/CPH4-Laps/Integrator/issues/92).
- Retencion de binarios de adjuntos en el workflow 14 (#68). PR [#376](https://github.com/CPH4-Laps/Integrator/pull/376); [#68](https://github.com/CPH4-Laps/Integrator/issues/68), [#69](https://github.com/CPH4-Laps/Integrator/issues/69).
- Visión local con qwen3.5:4b para imágenes sin texto (#76). PR [#511](https://github.com/CPH4-Laps/Integrator/pull/511); [#76](https://github.com/CPH4-Laps/Integrator/issues/76).
- Migracion 003 mail.chunks con halfvec, HNSW y texto completo sin acentos (#84). PR [#406](https://github.com/CPH4-Laps/Integrator/pull/406); [#84](https://github.com/CPH4-Laps/Integrator/issues/84), [#475](https://github.com/CPH4-Laps/Integrator/issues/475).
- Fases 10b (OCR) y 10c (visión) en serie sin contar sus colas como trabajo de Tika (#554). PR [#566](https://github.com/CPH4-Laps/Integrator/pull/566); [#554](https://github.com/CPH4-Laps/Integrator/issues/554).
- Migraciones incluidas: `003-trozos-pgvector.sql`, `009-politica-m365.sql`, `011-retencion-adjuntos.sql`, `013-grafo-entidades.sql`, `015-consultas-entidad.sql`, `016-ocr-glm.sql`, `017-vision-qwen.sql`, `018-rol-ia-y-borradores-m365.sql`, `021-bloqueo-inline-sin-obtener.sql`, `022-retencion-sin-colas.sql`.

### Cambiado

- Guía de la prueba final con cuentas reales (#21). PR [#332](https://github.com/CPH4-Laps/Integrator/pull/332).
- Suites de tests/av y tests/tika en el entorno compartido, con --efimero opcional (#464). PR [#474](https://github.com/CPH4-Laps/Integrator/pull/474); [#464](https://github.com/CPH4-Laps/Integrator/issues/464).
- Plantilla de n8n para que el n8n de prueba arranque sin migrar (#465). PR [#543](https://github.com/CPH4-Laps/Integrator/pull/543); [#465](https://github.com/CPH4-Laps/Integrator/issues/465).
- Evidencia de que probar-entidad-mcp.js ya crea cuentas con tipo (#596). PR [#625](https://github.com/CPH4-Laps/Integrator/pull/625); [#596](https://github.com/CPH4-Laps/Integrator/issues/596).
- Evidencias de QA de esta versión en `evidencias/` (PR [#525](https://github.com/CPH4-Laps/Integrator/pull/525), [#526](https://github.com/CPH4-Laps/Integrator/pull/526), [#532](https://github.com/CPH4-Laps/Integrator/pull/532), [#557](https://github.com/CPH4-Laps/Integrator/pull/557), [#558](https://github.com/CPH4-Laps/Integrator/pull/558), [#552](https://github.com/CPH4-Laps/Integrator/pull/552), [#560](https://github.com/CPH4-Laps/Integrator/pull/560), [#562](https://github.com/CPH4-Laps/Integrator/pull/562), [#568](https://github.com/CPH4-Laps/Integrator/pull/568), [#577](https://github.com/CPH4-Laps/Integrator/pull/577), [#589](https://github.com/CPH4-Laps/Integrator/pull/589), [#595](https://github.com/CPH4-Laps/Integrator/pull/595), [#598](https://github.com/CPH4-Laps/Integrator/pull/598), [#619](https://github.com/CPH4-Laps/Integrator/pull/619), [#624](https://github.com/CPH4-Laps/Integrator/pull/624), [#633](https://github.com/CPH4-Laps/Integrator/pull/633), [#639](https://github.com/CPH4-Laps/Integrator/pull/639), [#645](https://github.com/CPH4-Laps/Integrator/pull/645), [#648](https://github.com/CPH4-Laps/Integrator/pull/648)).

### Corregido

- Guardia de evidencias sin falsos positivos con vocales acentuadas y salida guardable (#497). PR [#509](https://github.com/CPH4-Laps/Integrator/pull/509); [#497](https://github.com/CPH4-Laps/Integrator/issues/497).
- clamav-rest del entorno compartido con el tope de 25 MiB exactos (#500). PR [#516](https://github.com/CPH4-Laps/Integrator/pull/516); [#500](https://github.com/CPH4-Laps/Integrator/issues/500).
- No abortar con la salida redirigida cuando docker escribe en stderr (#390). PR [#528](https://github.com/CPH4-Laps/Integrator/pull/528); [#390](https://github.com/CPH4-Laps/Integrator/issues/390).
- verificar.js espera inline_sin_obtener por su regla y no saca asuntos (#530). PR [#564](https://github.com/CPH4-Laps/Integrator/pull/564); [#530](https://github.com/CPH4-Laps/Integrator/issues/530).
- El workflow 90 usa news.example.test y una guardia avisa de dominios fuera de .test. PR [#576](https://github.com/CPH4-Laps/Integrator/pull/576); [#561](https://github.com/CPH4-Laps/Integrator/issues/561).
- cid: codificado (%40) empareja con el contentId de Graph en 02 (#512). PR [#529](https://github.com/CPH4-Laps/Integrator/pull/529); [#512](https://github.com/CPH4-Laps/Integrator/issues/512).
- Bloqueo a los 60 min de los reenvíos con imágenes inline sin obtener y documentación de la retención por cid: (#368, #369). PR [#586](https://github.com/CPH4-Laps/Integrator/pull/586); [#368](https://github.com/CPH4-Laps/Integrator/issues/368), [#369](https://github.com/CPH4-Laps/Integrator/issues/369).
- La retención no vacía adjuntos clean que esperan Tika, OCR o visión (#599, #579). PR [#621](https://github.com/CPH4-Laps/Integrator/pull/621); [#579](https://github.com/CPH4-Laps/Integrator/issues/579), [#599](https://github.com/CPH4-Laps/Integrator/issues/599).
- probar-borrador-m365-05 espera que la 018 rechace tambien con la consulta anterior (#575). PR [#606](https://github.com/CPH4-Laps/Integrator/pull/606); [#575](https://github.com/CPH4-Laps/Integrator/issues/575).

### Seguridad

- Migración 018 con rol mail_ai y regla m365 en request_draft (#337). PR [#517](https://github.com/CPH4-Laps/Integrator/pull/517).
- La política M365 se aplica en la base, en 02 y en 04. PR [#363](https://github.com/CPH4-Laps/Integrator/pull/363); [#333](https://github.com/CPH4-Laps/Integrator/issues/333).

## [0.0.9] - 2026-10-12

Fase 2 de adjuntos casi completa: workflows 08, 10 (Tika), 13, 14 y 91, migraciones 002 y 005 a 012, imagen de Postgres con pgvector, Ollama y MCP endurecidos y entorno de pruebas compartido. Hito: Última promoción develop → stg con el PR [#514](https://github.com/CPH4-Laps/Integrator/pull/514) (merge 46b2377, mismo árbol que este commit; stg, PREproduccion y PRD siguen en 46b2377).

### Añadido

- Workflow 08 guarda adjuntos con topes, tipo real, sha256 y filtros (#44). PR [#221](https://github.com/CPH4-Laps/Integrator/pull/221); [#44](https://github.com/CPH4-Laps/Integrator/issues/44).
- Migracion 002 de extracciones y escritura limitada de la IA (#73). PR [#286](https://github.com/CPH4-Laps/Integrator/pull/286); [#73](https://github.com/CPH4-Laps/Integrator/issues/73).
- Tika y workflow 10 para extraer texto de PDF digitales, Office e ICS (#60). PR [#293](https://github.com/CPH4-Laps/Integrator/pull/293); [#60](https://github.com/CPH4-Laps/Integrator/issues/60).
- Conjunto de evaluación fake de 40 correos con la extracción esperada. PR [#294](https://github.com/CPH4-Laps/Integrator/pull/294); [#74](https://github.com/CPH4-Laps/Integrator/issues/74).
- Orquestación de adjuntos 02 → 08 y modo estricto de reenvío (#56). PR [#230](https://github.com/CPH4-Laps/Integrator/pull/230); [#56](https://github.com/CPH4-Laps/Integrator/issues/56).
- Workflow 13 orquestador de lotes con lease, rondas por fase y presupuesto (#65). PR [#283](https://github.com/CPH4-Laps/Integrator/pull/283); [#65](https://github.com/CPH4-Laps/Integrator/issues/65).
- Workflow 91 Prueba de adjuntos (#53). PR [#343](https://github.com/CPH4-Laps/Integrator/pull/343); [#53](https://github.com/CPH4-Laps/Integrator/issues/53), [#54](https://github.com/CPH4-Laps/Integrator/issues/54).
- verificar.js compara el estado de cada adjunto con mail.attachments (#338). PR [#346](https://github.com/CPH4-Laps/Integrator/pull/346); [#338](https://github.com/CPH4-Laps/Integrator/issues/338).
- Aviso horario de reenvios retenidos en el workflow 14 (#335). PR [#361](https://github.com/CPH4-Laps/Integrator/pull/361); [#70](https://github.com/CPH4-Laps/Integrator/issues/70), [#335](https://github.com/CPH4-Laps/Integrator/issues/335).
- Imagen con pgvector y paso del volumen existente con copia previa y vuelta atrás (#83). PR [#381](https://github.com/CPH4-Laps/Integrator/pull/381); [#83](https://github.com/CPH4-Laps/Integrator/issues/83).
- Escanear con el antivirus las imagenes inline filtradas antes de reenviar. PR [#306](https://github.com/CPH4-Laps/Integrator/pull/306); [#291](https://github.com/CPH4-Laps/Integrator/issues/291).
- Inline de Outlook con hasAttachments false: Graph, anuncio y retencion (migracion 008). PR [#310](https://github.com/CPH4-Laps/Integrator/pull/310); [#127](https://github.com/CPH4-Laps/Integrator/issues/127).
- Migraciones incluidas: `002-extracciones.sql`, `005-modo-estricto-reenvios.sql`, `006-extraccion-tika.sql`, `007-escanear-inline-filtradas.sql`, `008-inline-outlook-sin-obtener.sql`, `010-aviso-reenvios-retenidos.sql`, `012-lector-batch-runs.sql`.
- Workflows añadidos: `08-guardar-adjuntos`, `10-extraer-contenido`, `13-orquestador-lotes`, `14-retencion-adjuntos`, `91-prueba-adjuntos`.

### Cambiado

- n8n borra los binarios de las ejecuciones con la purga (#143). PR [#344](https://github.com/CPH4-Laps/Integrator/pull/344); [#143](https://github.com/CPH4-Laps/Integrator/issues/143), [#374](https://github.com/CPH4-Laps/Integrator/issues/374).
- ADR 001, grafo de entidades en Postgres con CTE recursivas. PR [#403](https://github.com/CPH4-Laps/Integrator/pull/403); [#90](https://github.com/CPH4-Laps/Integrator/issues/90).
- Reparar acentos rotos y comprobarlo en validate-workflows (#435). PR [#444](https://github.com/CPH4-Laps/Integrator/pull/444); [#435](https://github.com/CPH4-Laps/Integrator/issues/435).
- Entorno de pruebas compartido y turnos de n8n (#396). PR [#433](https://github.com/CPH4-Laps/Integrator/pull/433); [#396](https://github.com/CPH4-Laps/Integrator/issues/396).
- Evidencias de QA de esta versión en `evidencias/` (PR [#362](https://github.com/CPH4-Laps/Integrator/pull/362), [#392](https://github.com/CPH4-Laps/Integrator/pull/392), [#404](https://github.com/CPH4-Laps/Integrator/pull/404), [#432](https://github.com/CPH4-Laps/Integrator/pull/432), [#455](https://github.com/CPH4-Laps/Integrator/pull/455), [#466](https://github.com/CPH4-Laps/Integrator/pull/466), [#467](https://github.com/CPH4-Laps/Integrator/pull/467), [#493](https://github.com/CPH4-Laps/Integrator/pull/493), [#494](https://github.com/CPH4-Laps/Integrator/pull/494), [#498](https://github.com/CPH4-Laps/Integrator/pull/498), [#499](https://github.com/CPH4-Laps/Integrator/pull/499), [#501](https://github.com/CPH4-Laps/Integrator/pull/501), [#513](https://github.com/CPH4-Laps/Integrator/pull/513)).

### Corregido

- Estabilidad de la GPU con Ollama: reserva de VRAM, contextos, topes y modo suave (#257). PR [#280](https://github.com/CPH4-Laps/Integrator/pull/280); [#257](https://github.com/CPH4-Laps/Integrator/issues/257).
- probar-migraciones y probar-backup no dejan volumenes anonimos (#284). PR [#289](https://github.com/CPH4-Laps/Integrator/pull/289); [#284](https://github.com/CPH4-Laps/Integrator/issues/284).
- buscar_correos devuelve total_coincidencias y el agente no inventa recuentos (#224). PR [#285](https://github.com/CPH4-Laps/Integrator/pull/285); [#224](https://github.com/CPH4-Laps/Integrator/issues/224).
- Escenario de control con exactamente 20 adjuntos (#166). PR [#295](https://github.com/CPH4-Laps/Integrator/pull/295); [#166](https://github.com/CPH4-Laps/Integrator/issues/166).
- probar-extracciones.js borra el volumen anonimo de su Postgres. PR [#308](https://github.com/CPH4-Laps/Integrator/pull/308); [#307](https://github.com/CPH4-Laps/Integrator/issues/307).
- alertas_recientes muestra las alertas sin correo (#199). PR [#342](https://github.com/CPH4-Laps/Integrator/pull/342); [#199](https://github.com/CPH4-Laps/Integrator/issues/199).
- backup, restore, migrate y eicar con la salida redirigida (#229). PR [#336](https://github.com/CPH4-Laps/Integrator/pull/336); [#229](https://github.com/CPH4-Laps/Integrator/issues/229).
- Un PDF dañado queda skipped/no_extraible en 10 en lugar de ir a OCR (#341). PR [#391](https://github.com/CPH4-Laps/Integrator/pull/391); [#341](https://github.com/CPH4-Laps/Integrator/issues/341).
- verificar-evaluacion detecta tarjetas con puntos, cualquier direccion y manifiestos mal formados (#305). PR [#407](https://github.com/CPH4-Laps/Integrator/pull/407); [#305](https://github.com/CPH4-Laps/Integrator/issues/305).
- Hide-Sensitive oculta valores en JSON escapado y con letras no ASCII (#288). PR [#402](https://github.com/CPH4-Laps/Integrator/pull/402); [#288](https://github.com/CPH4-Laps/Integrator/issues/288).
- fixtures-91.ps1 con la salida redirigida (#364). PR [#394](https://github.com/CPH4-Laps/Integrator/pull/394); [#364](https://github.com/CPH4-Laps/Integrator/issues/364).
- Un adjunto de 25 MiB exactos se escanea (tope común de 08 y clamav-rest) (#339). PR [#395](https://github.com/CPH4-Laps/Integrator/pull/395); [#339](https://github.com/CPH4-Laps/Integrator/issues/339).
- mail_reader puede leer mail.batch_runs y el README dice con qué rol consultar last_stats (#366). PR [#409](https://github.com/CPH4-Laps/Integrator/pull/409); [#366](https://github.com/CPH4-Laps/Integrator/issues/366).

### Seguridad

- Borradores m365 solo al propio dominio, texto de terceros y rotacion del token (#337). PR [#412](https://github.com/CPH4-Laps/Integrator/pull/412).
- Imagen fijada, sin root, solo lectura y en red interna (#334, #81). PR [#405](https://github.com/CPH4-Laps/Integrator/pull/405); [#81](https://github.com/CPH4-Laps/Integrator/issues/81), [#334](https://github.com/CPH4-Laps/Integrator/issues/334).

## [0.0.8] - 2026-10-12

Enmascarado de evidencias ampliado y evidencia.ps1 pulido. Hito: Promoción develop → stg con el PR [#290](https://github.com/CPH4-Laps/Integrator/pull/290) (merge b370555, mismo árbol que este commit).

### Cambiado

- Ampliar el enmascarado de evidencias y pulir evidencia.ps1 (#139). PR [#233](https://github.com/CPH4-Laps/Integrator/pull/233); [#139](https://github.com/CPH4-Laps/Integrator/issues/139).

## [0.0.7] - 2026-10-12

Workflow 09 de antivirus de adjuntos y retención de reenvíos C6 con la migración 004. Hito: Promoción develop → stg con el PR [#287](https://github.com/CPH4-Laps/Integrator/pull/287) (merge e7db2fe, mismo árbol que este commit).

### Añadido

- Workflow 09 de antivirus de adjuntos y retencion de reenvios C6 (#48). PR [#200](https://github.com/CPH4-Laps/Integrator/pull/200); [#48](https://github.com/CPH4-Laps/Integrator/issues/48), [#231](https://github.com/CPH4-Laps/Integrator/issues/231).
- Migraciones incluidas: `004-antivirus-reenvios.sql`.
- Workflows añadidos: `09-antivirus-adjuntos`.

## [0.0.6] - 2026-10-12

Cierre de Sprint 1: spike de latencia de la extracción con ext-v2 por defecto y medición de la cuenta y la sección del resumen de 06. Hito: Cierre de Sprint 1 (regresión de QA sobre este commit) y promoción develop → stg con el PR [#255](https://github.com/CPH4-Laps/Integrator/pull/255) (merge 0817cfd, mismo árbol).

### Cambiado

- Spike de latencia de la extraccion, ext-v2 por defecto (#171). PR [#201](https://github.com/CPH4-Laps/Integrator/pull/201); [#171](https://github.com/CPH4-Laps/Integrator/issues/171).
- Medir cuenta y seccion del resumen 06 (#170). PR [#223](https://github.com/CPH4-Laps/Integrator/pull/223); [#170](https://github.com/CPH4-Laps/Integrator/issues/170).

## [0.0.5] - 2026-10-12

Servicios de antivirus aislados (freshclam, clamd y clamav-rest), EICAR solo dentro del contenedor, esquema y prompt de extracción ext-v1, workflow 06 con qwen3.5:4b sin razonamiento y copias de seguridad UTF-8. Hito: Promoción develop → stg con el PR [#232](https://github.com/CPH4-Laps/Integrator/pull/232) (merge 6764b55, mismo árbol que este commit).

### Añadido

- EICAR solo dentro del contenedor y guardia anti-firma literal (#18). PR [#174](https://github.com/CPH4-Laps/Integrator/pull/174); [#18](https://github.com/CPH4-Laps/Integrator/issues/18).
- Esquema y prompt de extraccion ext-v1 versionados (#164). PR [#169](https://github.com/CPH4-Laps/Integrator/pull/169); [#164](https://github.com/CPH4-Laps/Integrator/issues/164).
- Servicios de antivirus aislados con freshclam, clamd y clamav-rest (#39). PR [#198](https://github.com/CPH4-Laps/Integrator/pull/198); [#39](https://github.com/CPH4-Laps/Integrator/issues/39).

### Cambiado

- Workflow 06 usa qwen3.5:4b sin razonamiento (#155). PR [#162](https://github.com/CPH4-Laps/Integrator/pull/162); [#155](https://github.com/CPH4-Laps/Integrator/issues/155).

### Corregido

- Copia y restauracion UTF-8 con backup.ps1 y restore.ps1 (#165). PR [#168](https://github.com/CPH4-Laps/Integrator/pull/168); [#165](https://github.com/CPH4-Laps/Integrator/issues/165).

## [0.0.4] - 2026-10-11

Mecanismo de migraciones con la 001 de adjuntos y lotes, has_attachments y attachments_meta según D2, adjuntos fake por tipo con estado esperado. Hito: Promoción develop → stg con el PR [#202](https://github.com/CPH4-Laps/Integrator/pull/202) (merge b99818f, mismo árbol que este commit).

### Añadido

- Adjuntos fake por tipo con estado esperado (#13). PR [#147](https://github.com/CPH4-Laps/Integrator/pull/147); [#13](https://github.com/CPH4-Laps/Integrator/issues/13), [#14](https://github.com/CPH4-Laps/Integrator/issues/14), [#15](https://github.com/CPH4-Laps/Integrator/issues/15), [#16](https://github.com/CPH4-Laps/Integrator/issues/16).
- Migracion 001 de adjuntos y lotes con mecanismo de migraciones (#35). PR [#167](https://github.com/CPH4-Laps/Integrator/pull/167); [#35](https://github.com/CPH4-Laps/Integrator/issues/35).
- Migraciones incluidas: `001-adjuntos.sql`.

### Cambiado

- Regla de reenvio de ejemplo con dominios example.test (#144). PR [#149](https://github.com/CPH4-Laps/Integrator/pull/149).
- Advertir que docker compose down -v borra los volumenes (#146). PR [#154](https://github.com/CPH4-Laps/Integrator/pull/154); [#146](https://github.com/CPH4-Laps/Integrator/issues/146).
- Limpieza explicita de los datos de 92 (#157). PR [#161](https://github.com/CPH4-Laps/Integrator/pull/161); [#157](https://github.com/CPH4-Laps/Integrator/issues/157).

### Corregido

- has_attachments segun D2 y attachments_meta (#27). PR [#150](https://github.com/CPH4-Laps/Integrator/pull/150); [#27](https://github.com/CPH4-Laps/Integrator/issues/27), [#28](https://github.com/CPH4-Laps/Integrator/issues/28), [#29](https://github.com/CPH4-Laps/Integrator/issues/29).

## [0.0.3] - 2026-10-11

Volumen mail_files para binarios, GPU para Ollama con qwen3.5:4b, spike del trigger de Gmail, generador de correos fake y workflow 92 Cargar correos fake. Hito: Promoción develop → stg con el PR [#158](https://github.com/CPH4-Laps/Integrator/pull/158) (merge 006b93d, mismo árbol que este commit).

### Añadido

- Volumen mail_files para binarios en /home/node/.n8n-files (#31). PR [#142](https://github.com/CPH4-Laps/Integrator/pull/142); [#31](https://github.com/CPH4-Laps/Integrator/issues/31).
- GPU para Ollama y mediciones de qwen3.5:4b (#23). PR [#141](https://github.com/CPH4-Laps/Integrator/pull/141); [#23](https://github.com/CPH4-Laps/Integrator/issues/23), [#24](https://github.com/CPH4-Laps/Integrator/issues/24), [#25](https://github.com/CPH4-Laps/Integrator/issues/25).
- Generador de correos fake y workflow 92 Cargar correos fake (#8). PR [#145](https://github.com/CPH4-Laps/Integrator/pull/145); [#8](https://github.com/CPH4-Laps/Integrator/issues/8), [#9](https://github.com/CPH4-Laps/Integrator/issues/9), [#10](https://github.com/CPH4-Laps/Integrator/issues/10), [#11](https://github.com/CPH4-Laps/Integrator/issues/11).
- Workflows añadidos: `92-cargar-correos-fake`.

### Cambiado

- Salida del trigger de Gmail y regla de has_attachments (#22). PR [#132](https://github.com/CPH4-Laps/Integrator/pull/132); [#22](https://github.com/CPH4-Laps/Integrator/issues/22).

### Corregido

- Cuentas y remitentes de 90 Prueba sin cuentas en example.test (#138). PR [#148](https://github.com/CPH4-Laps/Integrator/pull/148); [#138](https://github.com/CPH4-Laps/Integrator/issues/138).

## [0.0.2] - 2026-10-11

Estrategia de pruebas de QA, plantillas de issue y convención de evidencias (#4). Primera promoción a stg. Hito: Primera promoción develop → stg (merge directo bbe13ad en stg, mismo árbol que este commit).

### Cambiado

- Estrategia de pruebas, plantillas de issue y convención de evidencias (#4). PR [#95](https://github.com/CPH4-Laps/Integrator/pull/95); [#4](https://github.com/CPH4-Laps/Integrator/issues/4), [#5](https://github.com/CPH4-Laps/Integrator/issues/5), [#6](https://github.com/CPH4-Laps/Integrator/issues/6), [#7](https://github.com/CPH4-Laps/Integrator/issues/7).

## [0.0.1] - 2026-10-11

Esqueleto inicial de mailhub: docker-compose con n8n 2.42.6, Postgres 17 y Ollama; ingesta de Gmail y Outlook (01), normalización y guardado (02), reglas (03), ejecutor de acciones (04), servidor MCP (05), asistentes 06 (Ollama) y 07 (Gemini) y la prueba 90 sin cuentas. Hito: Estado inicial del repositorio (commit 0fd4518, también en main), antes de la primera historia.

### Añadido

- `docker-compose.yml` con Postgres 17, n8n 2.42.6 y Ollama; `sql/init.sql` con el esquema `mail` y los roles `mail_app` y `mail_reader`.
- Scripts de puesta en marcha (`bootstrap.ps1`, `new-env.ps1`, `set-mcp-token.ps1`, `add-gemini-credential.ps1`) y `validate-workflows.js`; guía de OAuth en `docs/setup-oauth.md` y plan de adjuntos con IA en `docs/plan-adjuntos-ia.md`.
- Workflows 01 Ingesta de correo, 02 Normalizar y guardar, 03 Reglas, 04 Ejecutor de acciones, 05 Servidor MCP, 06 Asistente local con Ollama, 07 Asistente con Gemini y 90 Prueba sin cuentas.

### Añadido

[Sin publicar]: https://github.com/CPH4-Laps/Integrator/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/CPH4-Laps/Integrator/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.9...v0.1.0
[0.0.9]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.8...v0.0.9
[0.0.8]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.7...v0.0.8
[0.0.7]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.6...v0.0.7
[0.0.6]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/CPH4-Laps/Integrator/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/CPH4-Laps/Integrator/releases/tag/v0.0.1
