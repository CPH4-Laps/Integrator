# Evidencia issue #396 paso 16
# Comando: Revision estatica del PR #433 e789196 (seguridad del diff, README de #463, APP_MAX_FILE_SIZE)
# Fecha: 2026-10-12 21:57:35 -05:00
# Rama: qa/396-repeticion-evidencias  Commit: bd90eea
# Secretos y correos fuera de example.* enmascarados.

QA #396 / PR #433 - repeticion: revision estatica sobre e789196 fusionado con develop
Arbol: d0340e16ea603de6415c780f59a0baf839202beb = merge de e789196ea4288b0adc0cb8054ab62ca103f32e37 con origin/develop bd90eeaa55990bca8fd6f31894bf66d61ef805ee

## Archivos del PR (develop...e789196)
README.md
docker-compose.pruebas.yml
evidencias/396/20261012-1837-01-probar-entorno-compartido.txt
evidencias/396/20261012-1923-02-medir-efimero-vs-compartido.txt
evidencias/396/20261012-1923-03-probar-10-efimero-salida.txt
evidencias/396/20261012-1930-04-turnos-candado-texto-libre.txt
evidencias/396/20261012-2200-11-probar-entorno-compartido-roles-y-envoltorio.txt
evidencias/396/20261012-2205-12-probar-10-compartido-roles.txt
scripts/turno-prueba.ps1
tests/lib/entorno-compartido.js
tests/lib/medir-entorno-compartido.js
tests/lib/probar-entorno-compartido.js
tests/lib/turnos.js

## Sin .cursor/ ni .env en el diff
(ninguno)

## Commits del PR: sin Co-authored-by ni "Generated with"
(ninguno)

## Posibles secretos en lo añadido (password/token/clave literales)

(es la expresion regular que sustituye los CREATE ROLE de init.sql; no es una clave)

## Ordenes destructivas en el codigo del PR (down -v, volume rm, (ninguna: rg sin coincidencias)

## HALLAZGO (no es criterio de #396; se abre bug): docker-compose.pruebas.yml frente a docker-compose.yml (develop con #395): APP_MAX_FILE_SIZE de clamav-rest
docker-compose.yml:146: # APP_MAX_FILE_SIZE - 1 = 25 MiB exactos, el mismo tope que 08. Solo cuentan los bytes del archivo, no el multipart.
docker-compose.yml:147: APP_MAX_FILE_SIZE: "26214401"
docker-compose.pruebas.yml:112: APP_MAX_FILE_SIZE: "26214400"

## README: textos de #463 y de la configuracion de ClamAV
README.md:324: - **Proyecto aparte del stack real**: `docker-compose.pruebas.yml`, proyecto `mailhub-pruebas`, contenedores `mailhub-pruebas-*`, red interna `mailhub-pruebas-net` (sin salida a Internet) y volúmenes `mailhub-pruebas-postgres` y `mailhub-pruebas-firmas-clamav`. No publica puertos, todos los servicios tienen healthcheck y límite de memoria, y no hay Ollama (la GPU es del stack real). ClamAV y Tika usan las mismas imágenes y los mismos `config/clamav/*.conf` que los perfiles `av` y `tika`. El doble `tests/av/clamav-falso.js` está en el perfil `dobles` (`http://clamav-falso:8080`); como escribe una línea por petición de todas las pruebas, la prueba que cuente peticiones debe seguir usando su propio doble.
README.md:345: `crearBase` devuelve también sus roles (`db.roles.mail_app`, `db.roles.mail_reader` y `db.roles.n8n`, con `usuario` y `clave`) y las cadenas de conexión (`db.url` con `<base>_app` y `db.urlLector`, con el host `postgres` de `mailhub-pruebas-net`). Una prueba que importe sus propias credenciales debe usar esos roles: `mail_app` y `mail_reader` no tienen login. El n8n de prueba se conecta a su base con `<base>_n8n` y trae importadas las credenciales fijas `mailhubPgApp0001` y `mailhubPgRead001` con `<base>_app` y `<base>_reader`. Monta `workflows/` de la rama actual en `/import/workflows` y llega a `postgres`, `clamav-rest` y `tika` por esos nombres. La vida de una base va ligada al proceso que la creó (o al que se indique en `crearBase(nombre, { pidDueno })`): las bases, sus roles y los n8n de pruebas cuyo proceso murió hace más de 10 minutos se recogen en la siguiente `crearBase` o `arrancarN8n` de cualquier prueba, o al momento con `limpiar`.
README.md:347: **Turnos para las pruebas actuales**, sin cambiarlas: `.\scripts\turno-prueba.ps1 -Agente <nombre> -- node tests\tika\probar-10.js --semilla mailhub-prueba-firmas` espera turno, ejecuta el comando, libera el turno aunque falle y devuelve su código de salida. Si la prueba pide turno por su cuenta, reutiliza el del envoltorio. Los candados son `C:\Code\Davi\turnos-prueba\slot-1..3.txt`, con el agente, el PID y la hora. Un candado del envoltorio (lleva `ficha:`) se reclama si pasa de 45 minutos o su PID murió; uno escrito a mano solo por antigüedad (45 minutos). No escribas candados a mano, y menos a nombre de otro agente: usa siempre el envoltorio, que funciona también con la salida redirigida (`2>&1`, `*>` o la consola de un agente). `.\scripts\turno-prueba.ps1 -Estado` muestra quién ocupa cada turno. PowerShell 5.1 quita las comillas dobles de los argumentos que pasa a programas nativos: para `node -e "..."`, usa mejor un archivo `.js`.
README.md:353: | Aplicar cambios del compose o de los `.conf` | `node tests/lib/entorno-compartido.js recrear` (antes espera, hasta 30 minutos, a que no queden n8n de prueba ni bases de procesos vivos; después recrea los servicios que cambien. Una prueba que empiece justo en ese momento puede fallar) |
README.md:355: | Borrar restos de pruebas muertas | `node tests/lib/entorno-compartido.js limpiar` |

## node scripts/validate-workflows.js
ok    92-cargar-correos-fake.json (mhCargaFake00092, 7 nodos)
ok    sin la firma EICAR en 935 archivos del repo
ok    484 evidencias .txt en UTF-8 sin BOM ni mojibake

## node scripts/guardia-eicar.js (si existe)
ok    sin la firma EICAR en 935 archivos
