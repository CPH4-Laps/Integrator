#!/bin/sh
# SAST local de mailhub (#668). Se ejecuta DENTRO de la imagen semgrep/semgrep fijada por digest y SIEMPRE con
# --network none (scripts/semgrep.ps1 y .github/workflows/semgrep.yml):
#   /repo        el repo, montado en solo lectura
#   /nodos-host  el código extraído de los workflows (scripts/semgrep-extraer-nodos.js), solo lectura
#   /salida      resultados: semgrep.json, semgrep-tests.json y semgrep.sarif
# Copia al disco del contenedor solo lo que se analiza: .env, backups/, .cursor/, .git y evidencias/ no entran, y en
# Windows Semgrep no recorre el montaje de Docker Desktop una vez por carpeta (eran minutos por carpeta).
# tests/ (arnés local con datos fake) solo pasa las reglas de secretos; el resto, todas.
set -eu
OBJETIVOS="scripts workflows prompts sql docker config .github docs panel docker-compose.yml docker-compose.pruebas.yml README.md .env.example"
OPCIONES="--metrics=off --disable-version-check --oss-only --no-git-ignore --jobs 4 --timeout 30 --quiet --json"

mkdir -p /trabajo /nodos
cd /repo
copiar=""
for o in $OBJETIVOS tests .semgrepignore; do
  if [ -e "$o" ]; then copiar="$copiar $o"; fi
done
# shellcheck disable=SC2086
tar -cf - --exclude=tests/fixtures/generados --exclude=panel/node_modules --exclude=panel/dist $copiar | tar -xf - -C /trabajo
cp -R /nodos-host/. /nodos/
python3 /repo/.semgrep/combinar.py /reglas.yml
python3 /repo/.semgrep/combinar.py /secretos.yml --secretos

cd /trabajo
analizar=""
for o in $OBJETIVOS; do
  if [ -e "$o" ]; then analizar="$analizar $o"; fi
done
# shellcheck disable=SC2086
semgrep scan $OPCIONES --config /reglas.yml --sarif-output=/salida/semgrep.sarif $analizar /nodos > /salida/semgrep.json
if [ -d tests ]; then
  # shellcheck disable=SC2086
  semgrep scan $OPCIONES --config /secretos.yml tests > /salida/semgrep-tests.json
fi
