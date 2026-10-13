# Flujo de ramas y versionado

## Ramas

| Rama | Para qué | Quién escribe |
|---|---|---|
| `feat/<N>-...`, `fix/<N>-...`, `chore/<N>-...`, `docs/<N>-...` | Trabajo de una issue, creada desde `origin/develop` | El desarrollador de la issue |
| `develop` | Integración; recibe los PR `Closes #N` | QA fusiona los PR validados |
| `stg` | Promociones de `develop` (PR `develop` → `stg`) | El coordinador |
| `main`, `PREproduccion`, `PRD` | Ramas protegidas de entrega | Nadie desde el flujo diario |

Los PR de trabajo van siempre hacia `develop`, nunca hacia `stg`, `main`, `PREproduccion` ni `PRD`. El stack real (proyecto compose `mailhub`) corre el checkout principal en `develop`, y solo el coordinador despliega en él.

## Versionado

mailhub usa [versionado semántico](https://semver.org/lang/es/) con etiquetas anotadas `vX.Y.Z` sobre commits de `develop`. Cada etiqueta tiene su [release en GitHub](https://github.com/CPH4-Laps/Integrator/releases) y su sección en [`CHANGELOG.md`](../CHANGELOG.md). El archivo [`VERSION`](../VERSION) guarda la versión del código (la de la última etiqueta, que es la desplegada en el stack real), y `scripts/diagnostico.ps1` la muestra en su cabecera.

- **Cuándo.** El coordinador etiqueta en cada despliegue al stack real y en cada promoción `develop` → `stg`. La etiqueta va sobre el commit de `develop` desplegado o promovido (en una promoción, el que se fusiona en `stg`, con el mismo árbol), de modo que cada etiqueta es ancestro de la siguiente.
- **Qué número.**
  - PARCHE (`0.1.1` → `0.1.2`): solo correcciones.
  - MENOR (`0.1.x` → `0.2.0`): alguna funcionalidad nueva, con o sin correcciones.
  - `1.0.0`: cuando el uso diario con cuentas reales sea estable.
  - Antes de `1.0.0`, un cambio incompatible (por ejemplo, una migración que obliga a pasos manuales) sube también la MENOR y se avisa en las notas.
- **Cómo.**
  1. Antes del despliegue o de la promoción, un PR `chore` hacia `develop` mueve lo de `[Sin publicar]` de `CHANGELOG.md` a una sección `[X.Y.Z] - AAAA-MM-DD`, actualiza `VERSION` y los enlaces de comparación del final. Ese commit fusionado es el que se despliega o se promueve.
  2. Después: `git tag -a vX.Y.Z <sha-de-develop> -m "mailhub vX.Y.Z: <resumen>"` y `git push origin vX.Y.Z` (una etiqueta cada vez, nunca `git push --tags`).
  3. `gh release create vX.Y.Z --verify-tag --title "vX.Y.Z - <resumen>" --notes-file <notas.md>` con las historias y bugs, las migraciones y los workflows añadidos o cambiados.
- **Nunca** se mueve ni se borra una etiqueta publicada, ni se etiquetan `stg`, `main`, `PREproduccion` o `PRD`. Si una versión sale mal, se corrige con la siguiente PARCHE.
