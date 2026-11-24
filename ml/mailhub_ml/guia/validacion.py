"""Validación determinista de la redacción gcl-vN (la misma para gcl-v1 y gcl-v2: solo cambian prompt y esquema).

Lo que el modelo escribe es inerte: solo texto para la guía local. Cada idea, ejercicio y flashcard debe traer una cita
literal (tras NFKC, sin invisibles, espacios colapsados y minúsculas) de la pieza que dice usar; si no, se descarta. Los
textos se recortan y se les quitan controles y delimitadores.
"""

from __future__ import annotations

import re
import unicodedata

INVISIBLES = re.compile("[\u00ad\u034f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]")
CONTROLES = re.compile("[\x00-\x1f\x7f]")


def normalizar(t) -> str:
    t = INVISIBLES.sub("", unicodedata.normalize("NFKC", "" if t is None else str(t)))
    return re.sub(r"\s+", " ", t).strip().lower()


def corto(t, maximo: int) -> str:
    t = INVISIBLES.sub("", unicodedata.normalize("NFKC", "" if t is None else str(t)))
    t = CONTROLES.sub(" ", t)
    t = re.sub(r"<{2,}|>{2,}", " ", t)
    t = re.sub(r"[<>]", "", t)
    return re.sub(r"\s+", " ", t).strip()[:maximo]


def palabras(t) -> int:
    return len([w for w in normalizar(t).split(" ") if w])


def cita_de(item, piezas: list[dict]):
    """La cita si es literal de la pieza indicada (o, si no, de cualquier pieza del grupo) y tiene 4-25 palabras."""
    if not isinstance(item, dict):
        return None
    c = normalizar(item.get("evidence_quote"))
    if not 4 <= palabras(c) <= 25:
        return None
    propia = next((p for p in piezas if p["n"] == item.get("pieza")), None)
    if propia and c in normalizar(propia["texto"]):
        return {"pieza": propia["n"], "cita": corto(item.get("evidence_quote"), 300)}
    otra = next((p for p in piezas if c in normalizar(p["texto"])), None)
    return {"pieza": otra["n"], "cita": corto(item.get("evidence_quote"), 300)} if otra else None


def validar(salida, piezas: list[dict]) -> dict:
    st = {"ideas": 0, "ideas_descartadas": 0, "ejercicios": 0, "ejercicios_descartados": 0, "flashcards": 0, "flashcards_descartadas": 0}
    s = salida if isinstance(salida, dict) else {}
    if s.get("instrucciones_dirigidas_a_la_ia") is True:
        return {"ok": False, "motivo": "inyeccion", "st": st}

    def lista(arr, campos, maximo):
        res, malos = [], 0
        for x in arr if isinstance(arr, list) else []:
            c = cita_de(x, piezas)
            textos = {k: corto(x.get(k) if isinstance(x, dict) else None, m) for k, m in campos}
            if not c or any(len(textos[k]) < 6 for k, _ in campos):
                malos += 1
                continue
            if any(normalizar(r[campos[0][0]]) == normalizar(textos[campos[0][0]]) for r in res):
                continue
            res.append({**textos, **c})
            if len(res) >= maximo:
                break
        return res, malos

    ideas, mi = lista(s.get("ideas"), [("idea", 300)], 6)
    ejercicios, me = lista(s.get("ejercicios"), [("ejercicio", 300)], 3)
    flashcards, mf = lista(s.get("flashcards"), [("pregunta", 200), ("respuesta", 300)], 4)
    st.update(ideas=len(ideas), ideas_descartadas=mi, ejercicios=len(ejercicios), ejercicios_descartados=me,
              flashcards=len(flashcards), flashcards_descartadas=mf)
    return {"ok": True, "titulo": corto(s.get("titulo"), 70), "que_aprender": corto(s.get("que_aprender"), 500),
            "ideas": ideas, "ejercicios": ejercicios, "flashcards": flashcards, "st": st}
