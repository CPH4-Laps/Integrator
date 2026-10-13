# Junta las reglas locales (.semgrep/publicas y .semgrep/mailhub) en un solo archivo, sin red y dentro del
# contenedor. Semgrep antepone al id de cada regla la carpeta de su archivo; con un solo archivo en la raíz del
# contenedor los ids quedan como en el YAML y «nosemgrep: <id>» usa el mismo id que muestra el informe.
#   python3 /src/.semgrep/combinar.py /reglas.yml              todas las reglas
#   python3 /src/.semgrep/combinar.py /secretos.yml --secretos  solo publicas/secrets.yml y mailhub/secretos.yml
import os
import sys
from ruamel.yaml import YAML

BASE = os.path.dirname(os.path.abspath(__file__))
SECRETOS = {"publicas/secrets.yml", "mailhub/secretos.yml"}
solo_secretos = "--secretos" in sys.argv[2:]
yaml = YAML(typ="safe")
yaml.width = 4096
reglas, ids = [], {}
for carpeta in ("publicas", "mailhub"):
    for nombre in sorted(os.listdir(os.path.join(BASE, carpeta))):
        archivo = f"{carpeta}/{nombre}"
        if not nombre.endswith(".yml") or (solo_secretos and archivo not in SECRETOS):
            continue
        with open(os.path.join(BASE, carpeta, nombre), encoding="utf-8") as f:
            for r in yaml.load(f)["rules"]:
                if r["id"] in ids:
                    sys.exit(f"Regla duplicada {r['id']} en {archivo} y {ids[r['id']]}")
                ids[r["id"]] = archivo
                reglas.append(r)
with open(sys.argv[1], "w", encoding="utf-8") as f:
    yaml.dump({"rules": reglas}, f)
propias = sum(v.startswith("mailhub/") for v in ids.values())
print(f"Reglas locales en {sys.argv[1]}: {len(reglas)} ({propias} propias)")
