# Evidencia issue #163 paso 01
# Comando: CP-146-01 - PR #154 @ 623750c (fusion sin commit con develop 2de5c88)
# Fecha: 2026-10-11 16:13:40 -05:00
# Rama: HEAD  Commit: 2de5c88 (con cambios sin commitear)
# Secretos y correos fuera de example.* enmascarados.

PS> git merge-tree --write-tree origin/develop origin/chore/146-aviso-down-v ; git diff --stat origin/develop...origin/chore/146-aviso-down-v
arbol fusionado=fe1fc9b2d1990de96c0c055506ab681fa7fb3ea9 (exit=0); arbol de trabajo = develop 2de5c88 + 623750c sin commit
 README.md                           |  1 +
 evidencias/146/01-readme-down-v.txt | 15 +++++++++++++++
 2 files changed, 16 insertions(+)

PS> Select-String -Path README.md -Pattern 'down -v' -Encoding UTF8
README.md:180: | Quitar los contenedores | `docker compose down` conserva los datos. **No uses `docker compose down -v`** (ni `docker volume rm mailhub_...`): borra sin aviso los volúmenes `pg_data` (correo unificado), `n8n_data` (workflows, credenciales cifradas y binarios), `mail_files` (adjuntos) y `ollama_data` (modelos descargados). Sin copia de seguridad no se recuperan |

PS> # Paso 3: docker compose --profile ai config --volumes frente a los volumenes que nombra la advertencia
compose (--profile ai): mail_files, n8n_data, ollama_data, pg_data
advertencia: mail_files, n8n_data, ollama_data, pg_data
coinciden: True
docker-compose.yml:
82:volumes:
83:  pg_data:
84:  n8n_data:
85:  mail_files:
86:  ollama_data:

PS> docker volume ls --filter label=com.docker.compose.project=mailhub --format "{{.Name}}"
mailhub_mail_files
mailhub_n8n_data
mailhub_ollama_data
mailhub_pg_data

PS> # Paso 5: down -v / volume rm / prune en README.md y docs/ (arbol fusionado)
README.md:180:| Quitar los contenedores | `docker compose down` conserva los datos. **No uses `docker compose down -v`** (ni `docker volume rm mailhub_...`): borra sin aviso los volúmenes `pg_data` (c ...
-- limpieza de datos de prueba en el README (por SQL; frase de #157 en la linea 81):
64:DELETE FROM mail.actions  WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
65:DELETE FROM mail.emails   WHERE account LIKE 'demo.%@example.test' OR account LIKE 'demo@%';
66:DELETE FROM mail.accounts WHERE address LIKE 'demo.%@example.test' OR address LIKE 'demo@%';
81:Para borrarlos, usa las mismas tres sentencias con `LIKE '%@example.test'` en lugar de `'demo@%'`.

PS> # Paso 6: secretos en las lineas añadidas
rutas .env/.cursor: 0
  AIza = 0
  sk- = 0
  -----BEGIN = 0
  client_secret = [SECRETO-OCULTO]

PS> # Paso 6: CP-31-04 (#111) - "docker compose down" sin -v conserva los datos
PS> # Paso 4a: CreatedAt antes
mailhub_mail_files CreatedAt=2026-10-11T19:39:38Z
360a7d7c64703fe24b66ca42e8b0a7547bdf77740ffc75ce603ecae629042e0b  /home/node/.n8n-files/qa-cp3104.txt
360a7d7c64703fe24b66ca42e8b0a7547bdf77740ffc75ce603ecae629042e0b  /home/node/.n8n-files/qa-cp3104.txt
PS> # Paso 3: docker compose down (SIN -v) + docker compose up -d
360a7d7c64703fe24b66ca42e8b0a7547bdf77740ffc75ce603ecae629042e0b  /home/node/.n8n-files/qa-cp3104.txt
PS> # Paso 4b: CreatedAt despues
mailhub_mail_files CreatedAt=2026-10-11T19:39:38Z
