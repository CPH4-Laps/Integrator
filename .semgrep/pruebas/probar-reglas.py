# Prueba las reglas de .semgrep/mailhub/ contra los archivos de .semgrep/pruebas/, sin red (scripts/semgrep.ps1 -Probar).
# Cada «ruleid: <regla>» exige un hallazgo de esa regla en la línea siguiente; cada «ok: <regla>» exige que no lo haya.
# Un hallazgo de una regla propia (mailhub.*) en una línea sin anotación también es un fallo.
import json
import os
import re
import shutil
import subprocess
import sys

DIR = os.path.dirname(os.path.abspath(__file__))
REGLAS = os.path.join(os.path.dirname(DIR), "mailhub")
ANOTACION = re.compile(r"(?://|#|--)\s*(ruleid|ok):\s*([\w.-]+)")

esperados, prohibidos = set(), set()
for nombre in sorted(os.listdir(DIR)):
    ruta = os.path.join(DIR, nombre)
    if nombre.endswith(".py") or not os.path.isfile(ruta):
        continue
    with open(ruta, encoding="utf-8") as f:
        lineas = f.read().split("\n")
    pendientes = []
    for i, linea in enumerate(lineas, start=1):
        m = ANOTACION.search(linea)
        if m:
            pendientes.append(m.groups())
            continue
        for tipo, regla in pendientes:
            (esperados if tipo == "ruleid" else prohibidos).add((nombre, i, regla))
        pendientes = []

COMBINADAS = "/reglas-prueba.yml"
# Fuera del repo: el .semgrepignore del repo excluye .semgrep/.
COPIA = "/tmp/pruebas-reglas"
shutil.rmtree(COPIA, ignore_errors=True)
shutil.copytree(DIR, COPIA)
subprocess.run([sys.executable, os.path.join(os.path.dirname(DIR), "combinar.py"), COMBINADAS], check=True)
salida = subprocess.run(
    ["semgrep", "scan", "--metrics=off", "--disable-version-check", "--oss-only", "--quiet", "--json",
     "--config", COMBINADAS, COPIA],
    capture_output=True, text=True, cwd=COPIA,
)
datos = json.loads(salida.stdout)
for e in datos.get("errors", []):
    print("ERROR de semgrep:", e.get("type"), (e.get("long_msg") or e.get("message") or "")[:600],
          [(s.get("file"), s.get("start", {}).get("line")) for s in e.get("spans") or []])
encontrados = {(os.path.basename(r["path"]), r["start"]["line"], r["check_id"]) for r in datos["results"]}

fallos = 0
for clave in sorted(esperados - encontrados):
    print("FALTA      %s:%d %s" % clave)
    fallos += 1
for clave in sorted(encontrados & prohibidos):
    print("SOBRA (ok) %s:%d %s" % clave)
    fallos += 1
for clave in sorted(encontrados - esperados - prohibidos):
    if clave[2].startswith("mailhub."):
        print("SIN ANOTAR %s:%d %s" % clave)
        fallos += 1
print("Pruebas de reglas: %d casos que deben avisar (ruleid), %d que no (ok), %d fallos" % (len(esperados), len(prohibidos), fallos))
sys.exit(1 if fallos or datos.get("errors") else 0)
