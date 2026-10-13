# Filtra los paquetes publicos de Semgrep descargados a mano y deja en .semgrep/publicas/ solo las reglas
# que aplican a mailhub. Se ejecuta sin red, dentro de la imagen fijada (ver docs/seguridad-semgrep.md).
#   docker run --rm --network none -v <descargas>:/packs:ro -v <repo>/.semgrep/publicas:/salida \
#     --entrypoint python3 semgrep/semgrep@sha256:<digest> /salida/filtrar.py <fecha>
import sys
from ruamel.yaml import YAML

# p/nodejs y p/sql-injection se revisaron y no aportan: sus reglas de JavaScript son de Express, Knex, MySQL,
# Sequelize o AWS Lambda, o ya estan en javascript-lang-security. La inyeccion SQL la cubre .semgrep/mailhub/.
PAQUETES = [
    ("javascript-lang-security", "https://semgrep.dev/c/r/javascript.lang.security"),
    ("javascript", "https://semgrep.dev/c/p/javascript"),
    ("secrets", "https://semgrep.dev/c/p/secrets"),
    ("command-injection", "https://semgrep.dev/c/p/command-injection"),
    ("insecure-transport", "https://semgrep.dev/c/p/insecure-transport"),
    ("dockerfile", "https://semgrep.dev/c/p/dockerfile"),
    ("docker-compose", "https://semgrep.dev/c/p/docker-compose"),
    ("bash", "https://semgrep.dev/c/r/bash"),
]

LENGUAJES = {"javascript", "js", "typescript", "ts", "regex", "generic", "yaml", "json", "dockerfile", "docker", "bash", "sh"}
# Tecnologias que mailhub no usa: sus reglas no pueden dar hallazgos utiles y solo anaden ruido.
TECNOLOGIAS_FUERA = {
    "express", "aws-lambda", "aws-cdk", "react", "angular", "angularjs", "browser", "knex", "jose", "argon2",
    "deno", "pug", "jade", "dot", "ejs", "nunjucks", "lodash", "handlbars", "handlebars", "mustache", "hogan.js",
    "eta", "squirrelly", "next.js", "terraform", "argo", "sequelize", "mongoose", "mysql", "mysql2",
}

# Reglas revisadas en el primer análisis (#668) que no aportan en mailhub, con el motivo.
REGLAS_FUERA = {
    # XSS de navegador: mailhub no pinta HTML en un navegador. Saltaba con los delimitadores <<<ADJUNTO ...>>> de
    # prompts/ y con el HTML de los correos fake; unknown-value-with-script-tag era además la segunda más lenta.
    "javascript.lang.security.html-in-template-string.html-in-template-string",
    "javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag",
    # Marcan cualquier argumento de función que llegue a fs o a path.join: en los scripts CLI locales son rutas del
    # propio repo o del operador, y los nodos Code no tienen fs. Eran 60 avisos sin ningún caso real y la regla más lenta.
    "javascript.lang.security.audit.detect-non-literal-fs-filename.detect-non-literal-fs-filename",
    "javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal",
}

fecha = sys.argv[1]
yaml = YAML(typ="safe")
yaml.default_flow_style = False
yaml.width = 120
vistas = set()
for nombre, url in PAQUETES:
    with open(f"/packs/{nombre}.yml", encoding="utf-8") as f:
        reglas = yaml.load(f)["rules"]
    quedan = []
    for r in reglas:
        langs = {str(l).lower() for l in r.get("languages", [])}
        techs = {str(t).lower() for t in ((r.get("metadata") or {}).get("technology") or [])}
        if not langs & LENGUAJES or techs & TECNOLOGIAS_FUERA or r["id"] in vistas or r["id"] in REGLAS_FUERA:
            continue
        vistas.add(r["id"])
        quedan.append(r)
    with open(f"/salida/{nombre}.yml", "w", encoding="utf-8", newline="\n") as f:
        f.write(f"# Origen: {url} (descargado el {fecha}). Filtrado con filtrar.py: {len(quedan)} de {len(reglas)} reglas.\n")
        f.write("# Licencia: Semgrep Rules License v1.0 (uso interno). No editar a mano: ajustes en .semgrep/mailhub/.\n")
        yaml.dump({"rules": quedan}, f)
    print(f"{nombre}: {len(quedan)} de {len(reglas)}")
