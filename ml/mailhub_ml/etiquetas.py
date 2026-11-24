"""Fuentes de etiquetas para entrenar, con prioridad y peso, e importación/exportación de lotes del usuario.

Prioridad (de más a menos): corrección del usuario (panel o CSV; mail.ml_correcciones y, para temas,
mail.tema_correcciones) > regla por remitente (#960, mail.ml_reglas_correos) > etiqueta del LLM (etiqueta débil).
Por correo manda la fuente de más prioridad y, dentro de ella, la más reciente. El peso de cada fuente se usa como
sample_weight al entrenar.
"""

from __future__ import annotations

import csv
import io
import re

TAREAS = ("tax17", "educativo", "tema")
CLASES_FIJAS = {"tax17": [f"{i:02d}" for i in range(1, 11)], "educativo": ["no", "si"]}
PRIORIDAD = {"usuario": 3, "regla": 2, "llm": 1}
PESOS = {"usuario": 3.0, "regla": 2.0, "llm": 1.0}
VERSIONES_LLM = {"tax17": ["tax-v4"], "educativo": ["est-v4", "est-v3", "est-v2"], "tema": []}

SQL_ETIQUETAS = {
    "tax17": """
SELECT c.email_id, c.etiqueta, 'usuario' AS fuente, c.origen AS detalle, c.actualizado AS fecha
  FROM mail.ml_correcciones c WHERE c.tarea = 'tax17'
UNION ALL
SELECT r.email_id, r.categoria, 'regla', 'regla_remitente', NULL FROM mail.ml_reglas_correos() r WHERE r.categoria IS NOT NULL
UNION ALL
SELECT t.email_id, left(t.labels[1], 2), 'llm', t.prompt_version, t.updated_at
  FROM mail.taxonomy_results t
 WHERE t.prompt_version = ANY(%(versiones)s) AND t.status = 'clasificado' AND t.labels[1] ~ '^(0[1-9]|10) '""",
    "educativo": """
SELECT c.email_id, c.etiqueta, 'usuario' AS fuente, c.origen AS detalle, c.actualizado AS fecha
  FROM mail.ml_correcciones c WHERE c.tarea = 'educativo'
UNION ALL
SELECT s.email_id, CASE WHEN s.es_educativo AND NOT s.injection THEN 'si' ELSE 'no' END, 'llm', s.prompt_version, s.updated_at
  FROM mail.study_extractions s WHERE s.status = 'extraido' AND s.prompt_version = ANY(%(versiones)s)""",
    "tema": """
SELECT c.email_id, c.etiqueta, 'usuario' AS fuente, c.origen AS detalle, c.actualizado AS fecha
  FROM mail.ml_correcciones c WHERE c.tarea = 'tema'
UNION ALL
SELECT t.email_id, t.tema_correcto, 'usuario', 'panel_tema', t.actualizado FROM mail.tema_correcciones t
UNION ALL
SELECT r.email_id, r.tema_id, 'regla', 'regla_remitente', NULL FROM mail.ml_reglas_correos() r WHERE r.tema_id IS NOT NULL
UNION ALL
SELECT a.email_id, a.tema_id, 'llm', a.version, a.generado
  FROM mail.tema_asignaciones a WHERE a.posicion = 1 AND a.metodo <> 'regla_remitente'""",
}


def clases(con, tarea: str) -> list[str]:
    if tarea in CLASES_FIJAS:
        return list(CLASES_FIJAS[tarea])
    from .bd import filas
    return [r["tema_id"] for r in filas(con, "SELECT tema_id FROM mail.tema_catalogo ORDER BY tema_id")]


def resolver(filas_etq: list[dict], pesos: dict | None = None) -> dict[int, dict]:
    """email_id -> {'y', 'fuente', 'detalle', 'fecha', 'peso'}: la fuente de más prioridad y, en empate, la más reciente."""
    pesos = {**PESOS, **(pesos or {})}
    res: dict[int, dict] = {}
    for f in filas_etq:
        if not f.get("etiqueta"):
            continue
        clave = (PRIORIDAD[f["fuente"]], f.get("fecha").timestamp() if f.get("fecha") else 0.0)
        actual = res.get(f["email_id"])
        if actual is None or clave > actual["_clave"]:
            res[f["email_id"]] = {"y": f["etiqueta"], "fuente": f["fuente"], "detalle": f.get("detalle"), "fecha": f.get("fecha"),
                                  "peso": float(pesos[f["fuente"]]), "_clave": clave}
    return res


def cargar(con, tarea: str, versiones_llm: list[str] | None = None, pesos: dict | None = None, fuentes=None) -> dict[int, dict]:
    """fuentes: subconjunto de ('usuario', 'regla', 'llm'); por defecto todas."""
    from .bd import filas
    versiones = versiones_llm if versiones_llm is not None else VERSIONES_LLM[tarea]
    permitidas = set(fuentes or PRIORIDAD)
    return resolver([f for f in filas(con, SQL_ETIQUETAS[tarea], {"versiones": versiones}) if f["fuente"] in permitidas], pesos)


# ------------------------------------------------------------------ lotes del usuario
_SI = {"si", "sí", "s", "true", "1", "educativo", "yes"}
_NO = {"no", "n", "false", "0", "no_educativo", "no educativo"}


def normalizar_etiqueta(tarea: str, valor, temas: set[str] | None = None):
    """Etiqueta canónica o None si no es válida para la tarea."""
    v = str(valor or "").strip()
    if not v:
        return None
    if tarea == "tax17":
        m = re.match(r"^(0?[1-9]|10)(\b|\s|$)", v)
        return f"{int(m.group(1)):02d}" if m else None
    if tarea == "educativo":
        b = v.lower()
        return "si" if b in _SI else "no" if b in _NO else None
    if tarea == "tema":
        b = v.lower()
        return b if re.fullmatch(r"[a-z0-9-]{2,40}", b) and (temas is None or b in temas) else None
    return None


def leer_csv(texto: str, tarea_defecto: str | None = None, maximo: int = 10000) -> tuple[list[dict], dict]:
    """Filas {email_id, tarea, etiqueta} de un CSV con cabecera email_id + etiqueta (o etiqueta_correcta) y tarea
    opcional. Devuelve también los descartes por motivo (sin contenido)."""
    descartes: dict[str, int] = {}

    def malo(m):
        descartes[m] = descartes.get(m, 0) + 1

    texto = texto.lstrip("\ufeff")
    try:
        dialecto = csv.Sniffer().sniff(texto[:4096], delimiters=",;\t")
    except csv.Error:
        dialecto = csv.excel
    lector = csv.DictReader(io.StringIO(texto), dialect=dialecto)
    campos = {c.strip().lower(): c for c in (lector.fieldnames or [])}
    if "email_id" not in campos or not ({"etiqueta", "etiqueta_correcta"} & campos.keys()):
        raise ValueError("el CSV necesita las columnas email_id y etiqueta (o etiqueta_correcta)")
    res = []
    for i, f in enumerate(lector):
        if i >= maximo:
            malo("demasiadas_filas")
            break
        etq = (f.get(campos.get("etiqueta_correcta", ""), "") or "").strip() or (f.get(campos.get("etiqueta", ""), "") or "").strip()
        if not etq:
            malo("sin_etiqueta")
            continue
        tarea = (f.get(campos["tarea"], "") or "").strip().lower() if "tarea" in campos else ""
        tarea = tarea or (tarea_defecto or "")
        if tarea not in TAREAS:
            malo("tarea_no_valida")
            continue
        ident = (f.get(campos["email_id"], "") or "").strip()
        if not re.fullmatch(r"[0-9]{1,15}", ident):
            malo("email_id_no_valido")
            continue
        res.append({"email_id": int(ident), "tarea": tarea, "etiqueta": etq})
    return res, descartes


def importar(con, filas_csv: list[dict], origen: str = "csv") -> dict:
    """Valida y guarda en mail.ml_correcciones (una por correo y tarea; repetir la sustituye). Solo devuelve conteos."""
    from .bd import filas
    temas = {r["tema_id"] for r in filas(con, "SELECT tema_id FROM mail.tema_catalogo")}
    ids = sorted({f["email_id"] for f in filas_csv})
    existen = {r["id"] for r in filas(con, "SELECT id FROM mail.emails WHERE id = ANY(%s)", (ids,))} if ids else set()
    st = {"leidas": len(filas_csv), "guardadas": 0, "nuevas": 0, "cambiadas": 0, "iguales": 0, "descartes": {}}

    def malo(m):
        st["descartes"][m] = st["descartes"].get(m, 0) + 1

    validas = {}
    for f in filas_csv:
        if f["email_id"] not in existen:
            malo("correo_inexistente")
            continue
        etq = normalizar_etiqueta(f["tarea"], f["etiqueta"], temas)
        if etq is None:
            malo("etiqueta_no_valida")
            continue
        validas[(f["email_id"], f["tarea"])] = etq
    with con.cursor() as cur:
        for (email_id, tarea), etq in validas.items():
            cur.execute("""INSERT INTO mail.ml_correcciones (email_id, tarea, etiqueta, origen) VALUES (%s, %s, %s, %s)
                           ON CONFLICT (email_id, tarea) DO UPDATE SET etiqueta = EXCLUDED.etiqueta, origen = EXCLUDED.origen,
                                  actualizado = now() WHERE mail.ml_correcciones.etiqueta IS DISTINCT FROM EXCLUDED.etiqueta
                           RETURNING (xmax = 0) AS nueva""", (email_id, tarea, etq, origen))
            r = cur.fetchone()
            if r is None:
                st["iguales"] += 1
            elif r["nueva"]:
                st["nuevas"] += 1
            else:
                st["cambiadas"] += 1
    con.commit()
    st["guardadas"] = st["nuevas"] + st["cambiadas"]
    return st
