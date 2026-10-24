"""Léxico por tema generado solo desde el archivo versionado de la taxonomía (prompts/tema-asig-v3/taxonomia.json, #925).

  * consulta BM25 con los tokens de 'descripcion' (lo positivo del tema);
  * expresiones de 'terminos' (aciertos distintos) y 'terminos_negativos' (anulan el tema), aplicadas al texto en
    minúsculas con y sin tildes, como scripts/temas-asignacion.js.
Nada de esto se aprende de correos reales.
"""

from __future__ import annotations

import json
import os
import re
from collections import Counter
from pathlib import Path

from . import texto as T
from .clasico import Bm25


def dir_prompts() -> Path:
    return Path(os.environ.get("ML_PROMPTS_DIR", "/app/prompts"))


def _compilar(x: str):
    try:
        return re.compile(x, re.I)
    except re.error:
        return None


def cargar_taxonomia(version: str = "tema-asig-v3") -> list[dict]:
    ruta = dir_prompts() / version / "taxonomia.json"
    tax = json.loads(ruta.read_text(encoding="utf-8-sig"))
    temas = []
    for t in tax["temas"]:
        negativos = [n for n in (t.get("terminos_negativos") or []) if _compilar(n)]
        temas.append({
            "id": t["id"], "nombre": t["nombre"],
            "consulta": dict(Counter(T.tokens(t.get("descripcion") or ""))),
            "terminos": [r for r in (_compilar(x) for x in (t.get("terminos") or [])) if r is not None],
            "negativos": _compilar("|".join(negativos)) if negativos else None,
        })
    return temas


def puntuar_temas(textos: list[str], temas: list[dict]) -> list[dict]:
    """Por texto {'puntos': {tema: n}, 'aciertos': {tema: n}}: BM25 de la descripción (escalado al máximo del lote) más
    aciertos distintos de términos; un término negativo deja el tema en 0."""
    bm = Bm25([T.tokens(t) for t in textos])
    por_tema = [bm.puntuar(t["consulta"]) for t in temas]
    maximos = [max(1e-9, float(v.max()) if len(v) else 0.0) for v in por_tema]
    res = []
    for d, txt in enumerate(textos):
        bajo = str(txt).lower()
        sin = T.sin_tildes(bajo)
        puntos, aciertos = {}, {}
        for k, t in enumerate(temas):
            if t["negativos"] is not None and (t["negativos"].search(bajo) or t["negativos"].search(sin)):
                puntos[t["id"]] = 0.0
                aciertos[t["id"]] = 0
                continue
            n = sum(1 for r in t["terminos"] if r.search(bajo) or r.search(sin))
            aciertos[t["id"]] = n
            puntos[t["id"]] = float(por_tema[k][d]) / maximos[k] + min(n, 4) * 0.5
        res.append({"puntos": puntos, "aciertos": aciertos})
    return res


def terminos_presentes(textos, tema: dict | None) -> set[int]:
    """Índices de los términos del tema que aparecen en alguno de los textos."""
    vistos: set[int] = set()
    if not tema:
        return vistos
    for txt in textos:
        bajo = str(txt).lower()
        sin = T.sin_tildes(bajo)
        for k, r in enumerate(tema["terminos"]):
            if r.search(bajo) or r.search(sin):
                vistos.add(k)
    return vistos
