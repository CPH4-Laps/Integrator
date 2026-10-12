# Postgres con pgvector (#83)

Desde #83 el servicio `postgres` usa `mailhub-postgres:17-pgvector0.8.7`: la misma `postgres:17-alpine` de antes con
[pgvector](https://github.com/pgvector/pgvector) v0.8.7 compilado encima (`docker/postgres/Dockerfile`, opción A de la
sección 3.4 del [plan de adjuntos](plan-adjuntos-ia.md)). `docker compose` la construye la primera vez que la necesita
(unos 30 s; es el único momento en que hace falta Internet). La extensión no se instala en la base hasta la migración
003 (#84).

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

- **Restaurar la copia previa a la 003.** `migrate.ps1` la guarda en `backups\mailhub-<fecha>-antes-de-003-<slug>.sql`.
  Ejecuta `.\scripts\restore.ps1 -Path <esa copia>` y después `.\scripts\pasar-a-pgvector.ps1 -VueltaAtras`. Se pierde
  lo posterior a la copia.
- **Quitar la extensión.** Como superusuario, `DROP EXTENSION vector CASCADE;` borra las columnas `halfvec` y sus
  índices. Los embeddings se regeneran desde el texto. Después, `-VueltaAtras`. Para volver a pgvector más tarde, borra
  también la fila de la 003 en `mail.schema_migrations` y vuelve a aplicarla con `migrate.ps1`.

### Si el volumen quedara inservible

Nunca ha ocurrido en las pruebas. Como último recurso, la copia `...-cluster.sql` contiene roles y bases, y se
restaura con `psql -X -U <POSTGRES_USER> -d postgres -f <copia>` en un Postgres con el volumen vacío. El único error
esperado es que el superusuario ya existe.

## Cómo está probado

`node tests/sql/probar-pasar-a-pgvector.js` levanta un proyecto efímero `mailhub-prueba-pgv-<hex>` desde el
`docker-compose.yml` real, sin puertos publicados y con un `.env` fake. Comprueba:

- **Base de partida:** el stack actual simulado con `postgres:17-alpine`, migraciones, credenciales de n8n cifradas con
  una clave fake, y 92 y 90 con correos fake `example.test`.
- **Cambio de imagen:** filas y contenido iguales, `CREATE EXTENSION vector` con `halfvec(1024)` y HNSW, las mismas
  credenciales descifradas, y 92 y 90 después del cambio.
- **Restauraciones:** la copia del esquema actual hecha con la imagen vieja, restaurada en la nueva; y la copia del
  cluster, en un volumen vacío.
- **Vuelta atrás:** con y sin la extensión instalada, siguiendo los dos caminos de arriba.
- **Volumen vacío:** con cada imagen, `init.sql` y `migrate.ps1` dan el mismo `pg_dump --schema-only`.

Al terminar borra contenedores, redes y volúmenes del proyecto. Tarda unos 10 minutos.
`node tests/sql/probar-migraciones.js` usa la imagen del servicio `postgres` (`tests/sql/imagen-postgres.js`, que la
construye si falta).
