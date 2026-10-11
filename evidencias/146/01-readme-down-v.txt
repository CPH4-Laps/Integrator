# Tarea #146: advertencia de docker compose down -v en el README
# Fecha: 2026-10-11  Rama: chore/146-aviso-down-v

## Select-String -Path README.md -Pattern 'down -v' -Encoding UTF8
README.md:168: | Quitar los contenedores | `docker compose down` conserva los datos. **No uses `docker compose down -v`** (ni `docker volume rm mailhub_...`): borra sin aviso los volúmenes `pg_data` (correo unificado), `n8n_data` (workflows, credenciales cifradas y binarios), `mail_files` (adjuntos) y `ollama_data` (modelos descargados). Sin copia de seguridad no se recuperan |

## Volumenes con nombre de docker-compose.yml (proyecto mailhub)
docker-compose.yml:1: name: mailhub
docker-compose.yml:82: volumes:
docker-compose.yml:83:   pg_data:
docker-compose.yml:84:   n8n_data:
docker-compose.yml:85:   mail_files:
docker-compose.yml:86:   ollama_data:

Los cuatro volumenes del compose aparecen en la advertencia.
