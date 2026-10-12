# ADR 001: grafo de entidades con tablas relacionales y CTE recursivas en Postgres

- **Estado:** aceptada (spike #90, épica #89). Mantiene la decisión D22 de #2.
- **Fecha:** 12-oct-2026.
- **Afecta a:** #91 (tablas de entidades y menciones) y #92 (consultas por entidad y herramienta MCP).

## Contexto

La Fase 5 (opcional) quiere responder preguntas que cruzan correos («facturas de la empresa X y sus montos por mes», «qué tiene que ver X con Y») a partir de las entidades que ya guarda `mail.extractions`. La pregunta del spike era si basta SQL relacional en Postgres o hace falta un motor de grafos: Apache AGE (extensión de Postgres) o Neo4j (servicio aparte).

Restricciones de mailhub: un solo usuario, Docker local en Windows (WSL2), n8n 2.42.6 y Postgres 17 Alpine con pgvector compilado (#83), la GPU de 6 GB ya ocupada por Ollama, copias con `scripts/backup.ps1` (`pg_dump`) y roles mínimos `mail_app`/`mail_reader`.

## Volumen esperado

Con D9 (últimos 30 días y correos con adjuntos por el LLM) se esperan unos 50–150 correos con extracción al día, es decir, de 20 000 a 55 000 al año. `ext-v2` limita a 5 organizaciones, 5 personas y 5 referencias por correo. Se midió con 30 000 correos (≈ 1 año) y con 300 000 (≈ 10 veces lo esperado).

## Prueba de concepto

[`docs/spikes/90-grafo-entidades-poc.sql`](../spikes/90-grafo-entidades-poc.sql) se ejecuta en un `postgres:17-alpine` efímero (Postgres 17.11, configuración por defecto, `--memory 2g`), con datos fake `example.test` siguiendo una distribución de Zipf (pocas empresas muy frecuentes) y una verdad conocida: 24 facturas de «Proveedor Ficticio S.A.S.» que suman 26 760 000 COP, recordatorios sin monto, una extracción reprocesada, una `rejected` y una cadena de 3 saltos. Modelo: `mail.entities` (tipo, clave normalizada), `mail.entity_mentions` (entidad, correo, extracción, origen, cita) y aristas por co-mención en la vista materializada `mail.entity_edges`.

| Consulta | 30 000 correos | 300 000 correos |
|---|---|---|
| Q1 facturas de X por mes uniendo con `v_montos` | 105–118 ms | 0,77–1,04 s |
| Q1 por `entity_mentions.extraction_id` (sin `v_montos`), empresa más frecuente | 12 ms | 100 ms |
| Q2 entidades relacionadas hasta 2 saltos (CTE recursiva sobre `entity_edges`) | 27 ms | 234 ms |
| Q2 sin vista materializada (sobre `entity_mentions`) | 139 ms | 2,4 s |
| Q3 camino más corto hasta 3 saltos (verdad conocida) | 8 ms | 16 ms |
| Q3 camino entre dos empresas al azar, 3 saltos | 52 ms | 81 ms |
| Q4 empresa → remitentes → sus correos → otras empresas con montos | 141 ms | 1,03 s |
| Q5 hilo de una referencia (factura, recordatorio, entidades y total) | 0,4 ms | 0,4 ms |
| Refresco de `entity_edges` (`CONCURRENTLY`) | 4,4 s | 52–55 s |
| Tamaño de entidades + menciones + aristas | ≈ 40 MB | ≈ 375 MB |

Todas las comprobaciones contra la verdad conocida pasan en los dos volúmenes: «ACME S.A.S.» = «Acme SAS», una sola entidad para las variantes del proveedor, la extracción `rejected` no genera entidades, el total es 26 760 000 COP, el camino más corto tiene 3 saltos y el borrado de un correo arrastra sus menciones.

Hallazgos que cambian el diseño de #91 y #92:

1. `mail.v_montos` calcula la última extracción de **todos** los correos antes de unir (el `DISTINCT ON` no recibe el filtro por `email_id`, ni con `LATERAL`). Las consultas por entidad deben ir por el `extraction_id` que guarda la mención, que es 10 veces más rápido. La subconsulta escalar correlacionada (Q5) sí empuja el filtro.
2. Las aristas precalculadas (vista materializada) hacen la consulta de 2 saltos de 5 a 10 veces más rápida que recorrer las menciones.
3. Las entidades «hub» (las que aparecen en cientos de correos) no deben atravesarse como nodo intermedio: con el umbral `max(200, 1 % de los correos)` la expansión queda acotada.
4. En una CTE recursiva en anchura, `LIMIT 1` sin `ORDER BY` corta la recursión en el primer camino encontrado, que es el más corto.

## Opciones

| Criterio | 1. Tablas + CTE recursivas | 2. Apache AGE | 3. Neo4j Community |
|---|---|---|---|
| Consultas previstas (≤ 3 saltos, agregados por mes) | Cubiertas; < 250 ms con el volumen esperado | Cubiertas con Cypher; los agregados por mes siguen siendo SQL | Cubiertas con Cypher; los montos viven en Postgres, así que hay que copiarlos o cruzar dos bases |
| Servicios y coste operativo | Ninguno nuevo | Ninguno nuevo, pero extensión compilada en la imagen | Servicio JVM nuevo, workflow de sincronización y vigilar la deriva |
| RAM | La de Postgres; sin cambios medibles | Similar a la opción 1 | Por defecto 512 MB de heap + 512 MB de *page cache*, en la práctica ~1,5 GB más |
| Copias de seguridad | `backup.ps1` sin cambios; `pg_dump` incluye los datos de la vista materializada | Cypher falla tras `pg_dump`/restauración porque `ag_graph.graphid` guarda un OID sin traducir ([apache/age#2503](https://github.com/apache/age/issues/2503)); habría que reparar el catálogo tras cada restauración | Community solo hace volcados en frío (`neo4j-admin database dump` con la base parada); como el grafo es derivado, se podría reconstruir |
| Compatibilidad con la imagen de #83 | Total | Para PG17 la última es 1.7.0, etiquetada `rc0` (feb-2026); solo hay paquetes Debian (PGDG), así que en Alpine hay que compilarla (sin probar) | Independiente |
| Seguridad | Roles `mail_app`/`mail_reader`, funciones con `GRANT` como el resto | `LOAD 'age'` y `search_path = ag_catalog` por sesión (un rol sin superusuario necesita `session_preload_libraries` o la librería en `plugins`); `cypher()` recibe la consulta como texto, con riesgo de inyección si se construye con la entrada del MCP | Otro servicio con credenciales, puerto y una segunda copia de datos personales |
| Mantenimiento | Solo SQL y las pruebas `tests/sql/*.js` existentes | Seguir las versiones de AGE en cada salto de Postgres (PG18 aún en preparación para AGE 1.7.x) | Imagen, JVM y CVE adicionales; sincronización Postgres → Neo4j |

## Decisión

**Opción 1.** El grafo de entidades se implementa con tablas relacionales en el esquema `mail`, una vista materializada de aristas por co-mención y CTE recursivas acotadas (máximo 3 saltos, hubs excluidos como intermedios, `LIMIT`). No se añaden extensiones ni servicios a `docker-compose.yml`.

Se descarta AGE por el fallo de restauración con `pg_dump` (rompe `backup.ps1` y la vuelta atrás de #83) y por la compilación sin probar en Alpine de una versión `rc0`. Se descarta Neo4j porque añade un servicio, RAM, sincronización y otra copia de datos personales para unas consultas que Postgres ya resuelve en milisegundos.

## Consecuencias

- #91 crea `mail.entities`, `mail.entity_mentions` (con `extraction_id`), `mail.entity_edges` y `mail.entity_degree`, y la función de normalización. La derivación sustituye las menciones de un correo cuando llega una extracción más reciente y purga las entidades que se quedan sin menciones.
- #92 consulta por `extraction_id` (no une con `v_montos`), recorre `entity_edges` sin atravesar hubs y expone una función `STABLE` con límites para `mail_reader`.
- El refresco de `entity_edges` tarda unos 4 s con el volumen esperado. Se hace al final de cada lote de derivación que haya cambiado algo.

## Cuándo revisar esta decisión

- Q2 por encima de 1 s de p95 con datos reales, o el refresco de aristas por encima de 30 s: primero, aristas incrementales en una tabla mantenida por la derivación.
- Si se necesitan caminos de longitud variable de más de 3 saltos o algoritmos de grafos (centralidad, comunidades), se reevalúa AGE, solo si #2503 está corregido y la compilación en Alpine funciona.

## Fuentes (consultadas el 12-oct-2026)

- Apache AGE, versiones y PG17: <https://github.com/apache/age/releases> · <https://age.apache.org/download/>
- Restauración con `pg_dump`: <https://github.com/apache/age/issues/2503>
- Neo4j, memoria por defecto en Docker: <https://neo4j.com/docs/operations-manual/current/docker/configuration/>
- Neo4j, copia en frío en Community: <https://neo4j.com/docs/operations-manual/current/backup-restore/offline-backup/>
