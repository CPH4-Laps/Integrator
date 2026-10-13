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

mailhub usa [versionado semántico](https://semver.org/lang/es/) y **una versión es un despliegue en el stack real** (proyecto compose `mailhub`): cada vez que se aplica algo en él (migraciones, workflows importados o publicados, contenedores recreados o nuevos), hay una etiqueta anotada `vX.Y.Z` sobre el commit de `develop` desplegado, con su [release en GitHub](https://github.com/CPH4-Laps/Integrator/releases) y su sección en [`CHANGELOG.md`](../CHANGELOG.md). Las promociones `develop` → `stg` y lo fusionado sin desplegar no tienen versión; esperan en `[Sin publicar]`. El archivo [`VERSION`](../VERSION) guarda la última versión desplegada, y `scripts/diagnostico.ps1` la muestra en su cabecera.

- **Qué número.**
  - PARCHE (`0.12.0` → `0.12.1`): el despliegue solo corrige bugs (o endurece la seguridad) sin funcionalidad nueva.
  - MENOR (`0.12.x` → `0.13.0`): el despliegue trae alguna funcionalidad nueva (una historia), con o sin correcciones.
  - `1.0.0`: cuando el uso diario con cuentas reales sea estable.
  - Antes de `1.0.0`, un cambio incompatible (por ejemplo, una migración que obliga a pasos manuales) sube también la MENOR y se avisa en las notas.
  - Si la ventana se cancela o se revierte entera, no hay versión y el número se usa en la siguiente.
- **Qué commit.** El de `develop` que estaba en el checkout del stack al desplegar. Si algo se aplicó desde la rama de un PR antes de fusionarse, la etiqueta va sobre su merge en `develop` (el primer commit de `develop` que lo contiene) y la release lo explica. Cada etiqueta es ancestro de la siguiente en la línea de `develop`.
- **Al terminar cada ventana**, el coordinador (o git-devops a petición suya) crea la etiqueta y la release:
  1. Etiqueta anotada con la hora de fin de la ventana como fecha del etiquetador, y subida de esa sola etiqueta (nunca `git push --tags`):

     ```powershell
     $env:GIT_COMMITTER_DATE = '2026-10-13T11:06:00-05:00'
     git tag -a vX.Y.Z <sha-de-develop-desplegado> -F <mensaje.txt>
     Remove-Item Env:\GIT_COMMITTER_DATE
     git push origin refs/tags/vX.Y.Z:refs/tags/vX.Y.Z
     ```

  2. `gh release create vX.Y.Z --verify-tag --title "vX.Y.Z - <resumen>" --notes-file <notas.md> --latest`. Las notas llevan la ventana y su tipo (PARCHE o MENOR), el commit, lo aplicado en el stack (migraciones con su hora, workflows importados o publicados, contenedores), la copia de seguridad previa (archivo, tamaño y sha256) y los issues resueltos desde la versión anterior con enlace: los `Closes #N` de los PR fusionados en `git log --first-parent vANTERIOR..vX.Y.Z`.
  3. Un PR `chore` hacia `develop` mueve lo desplegado de `[Sin publicar]` a una sección `[X.Y.Z] - AAAA-MM-DD` de `CHANGELOG.md` con la misma información, actualiza `VERSION` y los enlaces de comparación del final. Lo que se fusionó y no se desplegó se queda en `[Sin publicar]`. Hasta el siguiente despliegue, `VERSION` en el checkout del stack muestra la versión anterior; `git describe --tags` en ese checkout da la desplegada.
- **Nunca** se mueve ni se borra una etiqueta publicada, ni se etiquetan `stg`, `main`, `PREproduccion` o `PRD`. Si una versión sale mal, se corrige con la siguiente PARCHE. La única excepción fue la reconstrucción del 13-oct-2026 ([#694](https://github.com/CPH4-Laps/Integrator/issues/694)), aprobada por el usuario, que cambió las etiquetas por promoción (v0.0.1 a v0.1.1) por una por despliegue (v0.1.0 a v0.12.0).
