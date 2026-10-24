"""Del conjunto de correos de un tema a ~20-30 piezas por concepto, sin LLM.

  1. Segmentación en párrafos y limpieza por reglas (saludos, pies, bajas, seguimiento, reenvíos, venta).
  2. Deduplicación de correos casi idénticos por su contenido (SimHash + Jaccard); se queda el más reciente.
  3. Deduplicación de párrafos; los que se repiten en muchos correos son plantilla (firma, biografía, anuncio fijo).
  4. Puntuación por tema (léxico de tema-asig-v3: BM25 + términos) y valor didáctico por reglas.
  5. Agrupación por concepto (k-means esférico sobre TF-IDF) y resumen extractivo (TextRank + MMR).
Función pura: recibe los correos y devuelve piezas, grupos y métricas agregadas (nunca contenido en las métricas).
"""

from __future__ import annotations

import math
import time

from .. import clasico as C
from .. import lexico as L
from .. import texto as T

DEF = dict(max_piezas=26, max_conceptos=8, min_por_concepto=2, max_por_concepto=5, max_candidatos=400, umbral_candidato=0.22,
           umbral_alto=0.45, umbral_bajo=0.15, hamming_correo=3, jaccard_correo=0.7, hamming_parrafo=3, jaccard_parrafo=0.5,
           plantilla_min=4, plantilla_prop=0.35, max_pieza=480)


def _ms(t0: float) -> int:
    return int((time.perf_counter() - t0) * 1000)


def procesar(correos: list[dict], promo=(), temas: list[dict] | None = None, objetivo: str | None = None, **opc) -> dict:
    O = {**DEF, **opc}
    temas = temas if temas is not None else L.cargar_taxonomia()
    t_total = time.perf_counter()
    m: dict = {"correos": len(correos), "tiempos_ms": {}}

    # 1. párrafos y reglas en todos los correos.
    t = time.perf_counter()
    seg = []
    for c in correos:
        ps = [(pos, T.clasificar_parrafo(p, promo)) for pos, p in enumerate(T.segmentar(c.get("cuerpo")))]
        seg.append({"c": c, "ps": ps, "contenido": [r for _, r in ps if not r["motivo"]]})
    m["tiempos_ms"]["segmentar_limpiar"] = _ms(t)

    # 2. correos casi idénticos, comparando solo su contenido (sin saludos, pies ni venta).
    t = time.perf_counter()
    con_contenido = [s for s in seg if s["contenido"]]
    dc = T.deduplicar([T.tokens("\n".join(r["texto"] for r in s["contenido"])) for s in con_contenido],
                      max_hamming=O["hamming_correo"], min_jaccard=O["jaccard_correo"])
    rep_de: dict = {}
    unicos = []
    for g in dc["grupos"]:
        rep = sorted((con_contenido[i] for i in g), key=lambda s: str(s["c"].get("fecha") or ""), reverse=True)[0]
        for i in g:
            rep_de[con_contenido[i]["c"]["id"]] = rep["c"]["id"]
        unicos.append(rep)
    m["correos_sin_contenido"] = len(correos) - len(con_contenido)
    m["correos_unicos"] = len(unicos)
    m["correos_duplicados"] = len(con_contenido) - len(unicos)
    motivos: dict[str, int] = {}
    parrafos = []
    total_parrafos = 0
    for s in unicos:
        total_parrafos += len(s["ps"])
        for pos, r in s["ps"]:
            if r["motivo"]:
                motivos[r["motivo"]] = motivos.get(r["motivo"], 0) + 1
                continue
            parrafos.append({"correo": s["c"]["id"], "pos": pos, "texto": r["texto"], "venta": r["venta"],
                             "ensenanza": r["ensenanza"], "toks": T.tokens(r["texto"])})
    m["parrafos"] = total_parrafos
    m["parrafos_contenido"] = len(parrafos)
    contenido_todos = parrafos
    m["tiempos_ms"]["dedupe_correos"] = _ms(t)

    # 3. párrafos casi idénticos; repetidos en muchos correos = plantilla.
    t = time.perf_counter()
    dp = T.deduplicar([p["toks"] for p in parrafos], max_hamming=O["hamming_parrafo"], min_jaccard=O["jaccard_parrafo"])
    umbral_plantilla = max(O["plantilla_min"], math.ceil(O["plantilla_prop"] * len(unicos)))
    sin_dup = []
    for g in dp["grupos"]:
        distintos = {parrafos[i]["correo"] for i in g}
        if len(distintos) >= umbral_plantilla:
            motivos["plantilla_repetida"] = motivos.get("plantilla_repetida", 0) + len(g)
            continue
        rep = parrafos[g[0]]
        rep["copias"] = len(g)
        rep["correos"] = list(dict.fromkeys(parrafos[i]["correo"] for i in g))
        if len(g) > 1:
            motivos["parrafo_duplicado"] = motivos.get("parrafo_duplicado", 0) + len(g) - 1
        sin_dup.append(rep)
    parrafos = sin_dup
    m["parrafos_tras_dedupe"] = len(parrafos)
    m["comparaciones_simhash"] = dc["comparaciones"] + dp["comparaciones"]
    m["tiempos_ms"]["dedupe_parrafos"] = _ms(t)

    # 4. tema y valor didáctico.
    t = time.perf_counter()
    pt = L.puntuar_temas([p["texto"] for p in parrafos], temas) if parrafos else []
    conf = {"alta_contenido": 0, "alta_descarte": 0, "dudosos": 0}
    quedan = []
    for p, x in zip(parrafos, pt):
        puntos, aciertos = x["puntos"], x["aciertos"]
        obj = (puntos.get(objetivo, 0.0) if objetivo else max([0.0, *puntos.values()]))
        otro = max([0.0, *(v for k, v in puntos.items() if k != objetivo)])
        if objetivo and otro >= 1 and otro >= 2 * obj + 0.5:
            motivos["otro_tema"] = motivos.get("otro_tema", 0) + 1
            continue
        largo = min(len(p["texto"]), 600) / 600
        p["tema"] = obj
        p["aciertos"] = aciertos.get(objetivo, 0) if objetivo else 0
        p["puntuacion"] = 0.45 * min(p["ensenanza"], 4) / 4 + 0.35 * min(obj, 2) / 2 + 0.2 * largo - 0.25 * min(p["venta"], 3) / 3
        if p["puntuacion"] >= O["umbral_alto"]:
            conf["alta_contenido"] += 1
        elif p["puntuacion"] <= O["umbral_bajo"]:
            conf["alta_descarte"] += 1
        else:
            conf["dudosos"] += 1
        quedan.append(p)
    tema = next((x for x in temas if x["id"] == objetivo), None) if objetivo else None
    terminos_objetivo = L.terminos_presentes([p["texto"] for p in quedan], tema)
    m["motivos_descarte"] = motivos
    m["parrafos_tras_filtros"] = len(quedan)
    m["confianza"] = conf
    m["pct_sin_llm"] = round(100 * (conf["alta_contenido"] + conf["alta_descarte"]) / len(quedan), 1) if quedan else 0
    m["tiempos_ms"]["puntuar"] = _ms(t)

    # 5. candidatos, grupos y piezas.
    t = time.perf_counter()
    cand = sorted((p for p in quedan if p["puntuacion"] >= O["umbral_candidato"]), key=lambda p: -p["puntuacion"])[:O["max_candidatos"]]
    m["candidatos"] = len(cand)
    res = {"metricas": m, "grupos": [], "piezas": []}
    etapas = {"contenido": {p["correo"] for p in contenido_todos}, "sin_duplicados": {c for p in parrafos for c in p["correos"]},
              "tema": {c for p in quedan for c in p["correos"]}, "candidato": {c for p in cand for c in p["correos"]}, "pieza": set()}
    if not cand:
        m["tiempo_total_ms"] = _ms(t_total)
        res["etapa"] = _contador_etapas(correos, rep_de, etapas)
        return res
    vec, X = C.tfidf([p["toks"] for p in cand], min_df=2 if len(cand) > 60 else 1, max_df=0.5)
    nombres = vec.get_feature_names_out()
    k = max(2, min(10, round(math.sqrt(len(cand) / 2.5))))
    asign = C.kmeans_esferico(X, min(k, len(cand)))
    por_grupo: dict[int, list[int]] = {}
    for i, g in enumerate(asign):
        por_grupo.setdefault(int(g), []).append(i)
    grupos = []
    for idx in por_grupo.values():
        grupos.append({"idx": idx, "tam": len(idx), "media": sum(cand[i]["puntuacion"] for i in idx) / len(idx),
                       "correos": len({c for i in idx for c in cand[i]["correos"]}), "terminos": C.terminos_centrales(X, idx, nombres)})
    m["conceptos_detectados"] = sum(1 for g in grupos if g["tam"] >= 3)
    grupos = sorted((g for g in grupos if g["tam"] >= 3), key=lambda g: -g["tam"] * g["media"])[:O["max_conceptos"]]
    peso = sum(g["tam"] * g["media"] for g in grupos) or 1
    for g in grupos:
        g["cupo"] = max(O["min_por_concepto"], min(O["max_por_concepto"], round(O["max_piezas"] * g["tam"] * g["media"] / peso)))
    while sum(g["cupo"] for g in grupos) > O["max_piezas"] and any(g["cupo"] > O["min_por_concepto"] for g in grupos):
        min((g for g in grupos if g["cupo"] > O["min_por_concepto"]), key=lambda g: g["tam"] * g["media"])["cupo"] -= 1

    n = 0
    for g in grupos:
        fr = []
        for i in g["idx"]:
            todas = T.frases(cand[i]["texto"])
            for j, f in enumerate(todas):
                if len(f) >= 40:
                    fr.append({"p": cand[i], "f": f, "j": j, "todas": todas})
        lim = fr[:240]
        V = vec.transform([T.tokens(x["f"]) for x in lim]) if lim else None
        tr = C.textrank(V) if lim else []
        # Centralidad (TextRank) x valor del párrafo, con un plus si la propia frase tiene señal didáctica y otro si el
        # párrafo nombra términos del tema.
        didactica = [min(T.contar(T.ENSENANZA, T.norm(x["f"])), 2) for x in lim]
        orden = sorted(range(len(lim)), key=lambda i: -(tr[i] * (0.5 + lim[i]["p"]["puntuacion"]) * (1 + 0.25 * didactica[i])
                                                        * (1.25 if lim[i]["p"]["aciertos"] > 0 else 1.0)))
        elegidas = []
        # MMR: nunca dos frases parecidas (coseno > 0,5) ni dos del mismo párrafo; en la primera pasada, además, un
        # correo distinto por pieza; si el cupo no se llena, la segunda pasada admite repetir correo.
        for distinto_correo in (True, False):
            for i in orden:
                if len(elegidas) >= g["cupo"]:
                    break
                x = lim[i]
                if any(e["i"] == i or (V[e["i"]] @ V[i].T).toarray()[0, 0] > 0.5 or e["x"]["p"] is x["p"]
                       or (distinto_correo and e["x"]["p"]["correo"] == x["p"]["correo"]) for e in elegidas):
                    continue
                texto = x["f"]
                sig = x["todas"][x["j"] + 1] if x["j"] + 1 < len(x["todas"]) else None
                if sig and len(texto) + len(sig) + 1 <= O["max_pieza"]:
                    texto = f"{texto} {sig}"
                elegidas.append({"i": i, "x": x, "texto": texto[:O["max_pieza"]]})
        g["piezas"] = []
        for e in elegidas:
            n += 1
            p = e["x"]["p"]
            nt = T.norm(e["texto"])
            g["piezas"].append({"n": n, "texto": e["texto"], "correo": p["correo"], "correos": p["correos"], "copias": p["copias"],
                                "puntuacion": p["puntuacion"], "venta": T.senales_venta(nt, promo), "ensenanza": T.contar(T.ENSENANZA, nt),
                                "aciertos": p["aciertos"]})
        res["piezas"].extend(g["piezas"])
    res["grupos"] = [{"tam": g["tam"], "correos": g["correos"], "media": g["media"], "terminos": g["terminos"], "piezas": g["piezas"]} for g in grupos]

    en_piezas = L.terminos_presentes([p["texto"] for p in res["piezas"]], tema)
    m["piezas"] = len(res["piezas"])
    m["piezas_con_senal_venta"] = sum(1 for p in res["piezas"] if p["venta"]["fuertes"] + p["venta"]["debiles"] + p["venta"]["cta"] > 0)
    m["piezas_con_senal_didactica"] = sum(1 for p in res["piezas"] if p["ensenanza"] > 0)
    m["piezas_con_termino_tema"] = sum(1 for p in res["piezas"] if p["aciertos"] > 0)
    m["conceptos_en_guia"] = sum(1 for g in res["grupos"] if g["piezas"])
    m["cobertura_conceptos_pct"] = round(100 * m["conceptos_en_guia"] / m["conceptos_detectados"], 1) if m["conceptos_detectados"] else 0
    cubiertos = sum(g["tam"] for g in res["grupos"] if g["piezas"])
    m["cobertura_parrafos_candidatos_pct"] = round(100 * cubiertos / len(cand), 1)
    m["terminos_tema_en_parrafos"] = len(terminos_objetivo)
    m["terminos_tema_en_piezas"] = len(en_piezas)
    m["correos_con_contenido"] = len({c for p in quedan for c in p["correos"]})
    m["correos_en_piezas"] = len({c for p in res["piezas"] for c in p["correos"]})
    m["tiempos_ms"]["agrupar_resumir"] = _ms(t)
    m["tiempo_total_ms"] = _ms(t_total)
    etapas["pieza"] = {c for p in res["piezas"] for c in p["correos"]}
    res["etapa"] = _contador_etapas(correos, rep_de, etapas)
    return res


def _contador_etapas(correos, rep_de, etapas):
    """Hasta qué paso llega cada correo (por su representante tras la deduplicación): solo para contar."""
    por_id = {c["id"]: c for c in correos}

    def contar(ids):
        r = {"total": 0, "vacio": 0, **{k: 0 for k in etapas}}
        for i in ids:
            r["total"] += 1
            c = por_id.get(i)
            if c is not None and len(T.limpiar(c.get("cuerpo"))) < 20:
                r["vacio"] += 1
            rep = rep_de.get(i, i)
            for k, s in etapas.items():
                if rep in s:
                    r[k] += 1
        return r

    return contar
