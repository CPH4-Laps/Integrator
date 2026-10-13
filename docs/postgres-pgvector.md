# Postgres con pgvector (#83)

Desde #83 el servicio `postgres` usa `mailhub-postgres:17-pgvector0.8.7`: la misma `postgres:17-alpine` de antes con
[pgvector](https://github.com/pgvector/pgvector) v0.8.7 compilado encima (`docker/postgres/Dockerfile`, opción A de la
sección 3.4 del [plan de adjuntos](plan-adjuntos-ia.md)). `docker compose` la construye la primera vez que la necesita
(unos 30 s; es el único momento en que hace falta Internet). La extensión no se instala en la base hasta la migración
003 (#84, [más abajo](#la-migración-003-mailchunks)).

Las dos imágenes son Postgres 17 sobre Alpine (musl): el directorio de datos y las collations son los mismos, así que el
volumen `pg_data` se reutiliza tal cual, sin volcar ni restaurar. Cambiar de imagen solo recrea el contenedor.

## Pasar un stack existente a la imagen nueva

Con el stack en marcha, desde la raíz del repo:

```powershell
.\scripts\pasar-a-pgvector.ps1
```

El script:

1. Para n8n (si estaba en marcha), para que nadie escriba durante el cambio.
2. Cuenta las filas de todas las tablas de todos los esquemas: `backups\mailhub-<fecha>-antes-de-pgvector-filas.txt`.
3. Hace la copia previa, fuera del volumen, en `backups\`:
   - `mailhub-<fecha>-antes-de-pgvector-cluster.sql`: `pg_dumpall` del cluster entero (roles con sus contraseñas
     cifradas y todas las bases). Sirve para restaurar en un volumen vacío.
   - `mailhub-<fecha>-antes-de-pgvector.sql`: la copia de `scripts\backup.ps1`, que se restaura con `scripts\restore.ps1`.

   Las dos se escriben dentro del contenedor y se sacan con `docker cp`, comparando el sha256 (nunca con `>` en
   PowerShell 5.1, #165).
4. Construye la imagen si falta y recrea `postgres` sobre el mismo volumen. Espera a que esté sano.
5. Vuelve a contar (`...-filas-despues.txt`) y se detiene si algo no coincide. Comprueba que `CREATE EXTENSION vector`
   funciona dentro de una transacción que se deshace.
6. Vuelve a arrancar n8n. Si algo falla, deja n8n parado y dice cómo volver atrás.

Pide confirmación (`-Force` la omite). Guarda también una copia de `.env`: sin la misma `N8N_ENCRYPTION_KEY`, n8n no
descifra sus credenciales. El cambio de imagen no la toca.

Si ejecutas `.\scripts\bootstrap.ps1` o `docker compose up -d` sin pasar antes por el script, compose construye la
imagen y recrea `postgres` sobre el mismo volumen igualmente. No se pierden datos, pero tampoco queda copia previa ni
recuento.

## Volver atrás

### Antes de la migración 003 (la base no tiene la extensión `vector`)

```powershell
.\scripts\pasar-a-pgvector.ps1 -VueltaAtras
```

Hace la misma copia previa y el mismo recuento, y recrea `postgres` con `postgres:17-alpine` sobre el mismo volumen,
usando `docker/postgres/vuelta-atras.yml`. La vuelta atrás dura mientras se use ese archivo: un `docker compose up -d`
normal vuelve a la imagen con pgvector. Para mantenerla hasta resolver el problema, añade a `.env`:

```
COMPOSE_FILE=docker-compose.yml;docker/postgres/vuelta-atras.yml
```

Quítalo para volver a pgvector, con `.\scripts\pasar-a-pgvector.ps1`.

### Después de la migración 003 (la extensión está instalada)

`-VueltaAtras` se niega antes de tocar nada. `postgres:17-alpine` no puede abrir las tablas con columnas `halfvec`, ni
siquiera para hacer una copia. Hay dos caminos:

- **Restaurar la copia previa a la 003.** `migrate.ps1` la guarda en
  `backups\mailhub-<fecha>-antes-de-003-trozos-pgvector.sql`. Ejecuta `.\scripts\restore.ps1 -Path <esa copia>` y
  después `.\scripts\pasar-a-pgvector.ps1 -VueltaAtras`. Se pierde lo posterior a la copia.
- **Deshacer la 003.** Conserva todo menos `mail.chunks`, cuyos trozos y embeddings se regeneran desde los correos y
  adjuntos. Con el stack en marcha:

  ```powershell
  docker compose cp sql/deshacer/003-trozos-pgvector.sql postgres:/tmp/deshacer-003.sql
  docker compose exec -T postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U $POSTGRES_USER -d $POSTGRES_DB -f /tmp/deshacer-003.sql'
  .\scripts\pasar-a-pgvector.ps1 -VueltaAtras
  ```

  [`sql/deshacer/003-trozos-pgvector.sql`](../sql/deshacer/003-trozos-pgvector.sql) borra, en una transacción,
  `mail.chunks`, su trigger, la configuración `mail.es_unaccent`, la extensión `vector` y la fila de la 003 en
  `mail.schema_migrations`. `migrate.ps1` no lo aplica nunca. Para volver a pgvector más tarde basta con
  `.\scripts\pasar-a-pgvector.ps1` y `.\scripts\migrate.ps1`, que aplica otra vez la 003.

### Si el volumen quedara inservible

Nunca ha ocurrido en las pruebas. Como último recurso, la copia `...-cluster.sql` contiene roles y bases, y se
restaura con `psql -X -U <POSTGRES_USER> -d postgres -f <copia>` en un Postgres con el volumen vacío. El único error
esperado es que el superusuario ya existe.

## La migración 003: `mail.chunks`

`sql/migrations/003-trozos-pgvector.sql` (#84) instala `vector` y `unaccent` y crea la tabla de trozos para la
búsqueda semántica (decisiones D17–D20 de #2). Solo SQL: no llama a ningún modelo. Si el servicio sigue con
`postgres:17-alpine`, `migrate.ps1` se detiene en la 003 sin crear nada y pide ejecutar antes `pasar-a-pgvector.ps1`.

- `embedding halfvec(1024)` con índice HNSW `halfvec_cosine_ops` (`qwen3-embedding:0.6b` da 1024 dimensiones).
- `tsv`: `tsvector` generado con `mail.es_unaccent` (la configuración `spanish` con `unaccent` antes del stem), con
  índice GIN. «facturación», «facturacion» y «FACTURACIÓN» encuentran lo mismo.
- `account` y `received_at`, copiados del correo por el trigger `mail.chunks_fill()` (D20), para filtrar sin JOIN. El
  trigger también calcula `content_sha256` e ignora lo que llegue en esas tres columnas.
- `source`: `body`, `attachment` (con `attachment_id`, que debe ser del mismo correo) o `extraction`.
- Clave única `(email_id, source, attachment_id, chunk_index, model)` con `NULLS NOT DISTINCT`: `ON CONFLICT DO
  NOTHING` no duplica un trozo, tampoco los del cuerpo. `content_sha256` + `model` (indexados) permiten a #85 no
  recalcular un embedding que ya existe.
- Borrar un correo o un adjunto borra sus trozos.
- Permisos: `mail_app` lee, inserta y borra (sin `UPDATE`: un trozo cambiado es otro trozo). `mail_reader` no tiene
  ningún permiso sobre la tabla; leerá los resultados mediante las funciones de búsqueda de #86.

`backup.ps1` y `restore.ps1` la copian y restauran como el resto (con la imagen con pgvector). Para quitarla, ver
[Deshacer la 003](#después-de-la-migración-003-la-extensión-está-instalada).

## Cómo está probado

`node tests/sql/probar-pasar-a-pgvector.js` levanta un proyecto efímero `mailhub-prueba-pgv-<hex>` desde el
`docker-compose.yml` real, sin puertos publicados y con un `.env` fake. Comprueba:

- **Base de partida:** el stack actual simulado con `postgres:17-alpine`, migraciones, credenciales de n8n cifradas con
  una clave fake, y 92 y 90 con correos fake `example.test`.
- **Cambio de imagen:** filas y contenido iguales, `CREATE EXTENSION vector` con `halfvec(1024)` y HNSW, las mismas
  credenciales descifradas, y 92 y 90 después del cambio.
- **Restauraciones:** la copia del esquema actual hecha con la imagen vieja, restaurada en la nueva; y la copia del
  cluster, en un volumen vacío.
- **Vuelta atrás:** sin la 003; con la 003 aplicada por `migrate.ps1` y trozos fake (`-VueltaAtras` se niega), y por
  los dos caminos de arriba: la copia previa de `migrate.ps1` y los comandos de «Deshacer la 003», que la prueba lee de
  este documento y ejecuta tal cual. Después la 003 se aplica otra vez.
- **Volumen vacío:** con cada imagen, `init.sql` y `migrate.ps1` (sin la 003) dan el mismo `pg_dump --schema-only`; en
  la imagen nueva, `migrate.ps1` aplica después la 003.

Al terminar borra contenedores, redes y volúmenes del proyecto. Tarda unos 10 minutos.

`node tests/sql/probar-trozos-003.js` prueba la 003 con contenedores sueltos de las dos imágenes: el orden de
aplicación en una base nueva y en una existente (mismo esquema), la negativa con `postgres:17-alpine`, los criterios
de #84 con trozos fake (columnas, índices y planes, acentos, duplicados, permisos y trigger), la copia y restauración
con `backup.ps1` y `restore.ps1`, y el borrado en cascada. Tarda menos de un minuto.

`node tests/sql/probar-migraciones.js`, `probar-extracciones.js` y `probar-alertas-05.js` aplican todas las
migraciones, así que necesitan la imagen del servicio `postgres`. Con el entorno de pruebas único activo
(`ENTORNO-UNICO-ACTIVO.txt`), cada una usa una base propia del Postgres compartido de `mailhub-pruebas`, que arranca
con esa imagen; sin él, o con `--efimero`, un Postgres propio en tmpfs con la misma imagen
(`tests/sql/imagen-postgres.js`, que la construye si falta). `probar-migraciones.js` usa una segunda base propia para
la «Instalación nueva».
