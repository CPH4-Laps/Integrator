"""Órdenes de entrenamiento: entrenar, actualizar (incremental), evaluar, predecir en sombra y exportar dudosos.

Solo devuelven agregados (conteos, porcentajes, métricas): nunca asuntos, cuerpos, remitentes ni direcciones.
"""

from __future__ import annotations

import csv
import os
import time
from pathlib import Path

import numpy as np
from psycopg.types.json import Jsonb

from . import caracteristicas as F
from . import etiquetas as E
from . import registro as R
from .bd import filas as leer
from .caracteristicas import Extractor
from .modelo import Modelo, metricas, particion, pct

ALPHAS = (1e-5, 3e-5, 1e-4)
MARGEN_ACTIVAR = 0.5  # puntos: una versión nueva se activa sola si no empeora el acuerdo en validación más que esto
CONSERVAR_PREDICCIONES = 3
TOPE_EQUILIBRAR = 10.0  # ninguna clase pesa más de 10 veces lo que pesa la mayoritaria


def dir_intercambio() -> Path:
    return Path(os.environ.get("ML_INTERCAMBIO_DIR", "/datos/intercambio"))


def preparar(con, tarea: str, pesos=None, versiones_llm=None, fuentes=None) -> tuple[list[dict], list[str], list[dict]]:
    etq = E.cargar(con, tarea, versiones_llm, pesos, fuentes)
    clases = E.clases(con, tarea)
    validas = set(clases)
    correos = F.leer_correos(con, list(etq.keys()))
    filas = []
    for email_id, e in etq.items():
        f = correos.get(email_id)
        if f is None or e["y"] not in validas:
            continue
        f.update(y=e["y"], fuente=e["fuente"], peso=e["peso"], fecha=e["fecha"], parte=particion(email_id))
        filas.append(f)
    filas.sort(key=lambda f: f["id"])
    promo = leer(con, "SELECT senal, fuerza, regex, activo FROM mail.promo_patterns WHERE activo ORDER BY senal")
    return filas, clases, promo


def _partes(filas):
    return ([f for f in filas if f["parte"] == "entrenamiento"], [f for f in filas if f["parte"] == "calibracion"],
            [f for f in filas if f["parte"] == "validacion"])


def _fuentes(filas) -> dict:
    res: dict = {}
    for f in filas:
        d = res.setdefault(f["parte"], {})
        d[f["fuente"]] = d.get(f["fuente"], 0) + 1
    return res


def _datos_hasta(filas):
    fechas = [f["fecha"] for f in filas if f.get("fecha")]
    return max(fechas) if fechas else None


def pesos_clase(ys, exponente: float, tope: float = TOPE_EQUILIBRAR) -> dict:
    """Factor por clase (n de la clase mayor / n de la clase) ^ exponente, con tope. Con exponente 0 todos valen 1."""
    cuentas: dict = {}
    for y in ys:
        cuentas[y] = cuentas.get(y, 0) + 1
    if not cuentas or exponente <= 0:
        return {c: 1.0 for c in cuentas}
    mayor = max(cuentas.values())
    return {c: round(min(tope, (mayor / n) ** exponente), 4) for c, n in cuentas.items()}


def _y(modelo, filas, factores: dict | None = None):
    f_clase = factores or {}
    return (modelo._indices([f["y"] for f in filas]),
            np.array([f["peso"] * f_clase.get(f["y"], 1.0) for f in filas], dtype=np.float64))


def _evaluar_y_calibrar(modelo, cal, val, fit_y, objetivo):
    yc, _ = _y(modelo, cal)
    out_c = modelo.predecir(cal) if cal else None
    cal_info = modelo.calibrar(out_c, yc, objetivo) if cal else {"umbral": None}
    yv, _ = _y(modelo, val)
    out_v = modelo.predecir(val) if val else {"P": np.zeros((0, len(modelo.clases))), "Psgd": None, "Pknn": None, "tiene_emb": np.zeros(0, bool)}
    mv = metricas(modelo.clases, yv, out_v["P"], modelo.umbral, [f["fuente"] for f in val], fit_y)
    if val:
        acc = lambda P, m=None: pct(int(((P.argmax(axis=1) == yv) & (m if m is not None else True)).sum()), int(m.sum()) if m is not None else len(yv))
        tiene = out_v["tiene_emb"]
        mv["acuerdo_sgd_pct"] = acc(out_v["Psgd"])
        mv["acuerdo_knn_pct"] = acc(np.nan_to_num(out_v["Pknn"]), tiene) if tiene.any() else None
        mv["con_embedding"] = int(tiene.sum())
    return cal_info, mv


def _activar_si_no_empeora(con, tarea, acuerdo_nuevo, forzar: bool | None, val=None):
    """Activa la versión nueva si su acuerdo no baja más de MARGEN_ACTIVAR puntos respecto a la activa, medida esta
    sobre la MISMA validación actual (si su artefacto no se puede cargar, con la cifra guardada)."""
    if forzar is not None:
        return forzar, None
    previo = R.activo(con, tarea)
    if previo is None:
        return True, None
    anterior = ((previo.get("metricas") or {}).get("validacion") or {}).get("acuerdo_pct")
    if val:
        try:
            m_prev, _ = R.cargar(con, previo["version"])
            if set(f["y"] for f in val) <= set(m_prev.clases):
                yv = m_prev._indices([f["y"] for f in val])
                anterior = pct(int((m_prev.predecir(val)["P"].argmax(axis=1) == yv).sum()), len(val))
        except SystemExit:
            pass
    if anterior is None or acuerdo_nuevo is None:
        return True, anterior
    return acuerdo_nuevo >= anterior - MARGEN_ACTIVAR, anterior


def entrenar(con, tarea: str, objetivo: float = 0.95, pesos=None, versiones_llm=None, activar: bool | None = None, fuentes=None,
             equilibrar: float = 0.0, log=print) -> dict:
    t0 = time.time()
    filas, clases, promo = preparar(con, tarea, pesos, versiones_llm, fuentes)
    fit, cal, val = _partes(filas)
    log(f"{tarea}: {len(filas)} ejemplos etiquetados (entrenamiento {len(fit)}, calibración {len(cal)}, validación {len(val)})")
    if len(fit) < 30 or len({f['y'] for f in fit}) < 2:
        raise SystemExit(f"{tarea}: hacen falta al menos 30 ejemplos de entrenamiento y 2 clases")
    factores = pesos_clase([f["y"] for f in fit], equilibrar)
    ext = Extractor(promo=promo).ajustar(fit)
    Xf, Ef, tf = ext.transformar(fit)
    Xc, Ec, tc = ext.transformar(cal) if cal else (None, None, None)
    mejor = None
    for alpha in ALPHAS:
        m = Modelo(tarea, clases, ext, alpha=alpha)
        yf, wf = _y(m, fit, factores)
        m.ajustar_sgd(Xf, yf, wf)
        m.poner_indice(Ef, tf, yf, wf)
        if cal:
            yc, _ = _y(m, cal)
            acc = float((m.predecir_mat(Xc, Ec, tc)["P"].argmax(axis=1) == yc).mean())
        else:
            acc = 0.0
        if mejor is None or acc > mejor[0] + 1e-12:
            mejor = (acc, m)
    modelo = mejor[1]
    yf, wf = _y(modelo, fit, factores)
    cal_info, mv = _evaluar_y_calibrar(modelo, cal, val, yf, objetivo)
    modelo.entrenados = {f["id"]: f["y"] for f in fit}
    version = R.nueva_version(tarea)
    act, anterior = _activar_si_no_empeora(con, tarea, mv["acuerdo_pct"], activar, val)
    datos = {"n_entrenamiento": len(fit), "n_calibracion": len(cal), "n_validacion": len(val), "fuentes": _fuentes(filas),
             "datos_hasta": _datos_hasta(filas)}
    parametros = {"alpha": modelo.alpha, "epocas": modelo.epocas, "k": modelo.k, "n_bits": ext.n_bits, "peso_emb": ext.peso_emb,
                  "peso_senales": ext.peso_senales, "pesos_fuente": {**E.PESOS, **(pesos or {})}, "objetivo": objetivo,
                  "versiones_llm": versiones_llm if versiones_llm is not None else E.VERSIONES_LLM[tarea],
                  "fuentes": sorted(fuentes or E.PRIORIDAD), "equilibrar": equilibrar, "factores_clase": factores, **cal_info}
    met = {"validacion": mv, "segundos": round(time.time() - t0, 1)}
    info = R.guardar(con, modelo, version, None, datos, parametros, met, act)
    return {"orden": "entrenar", "tarea": tarea, **info, "acuerdo_anterior_pct": anterior, "datos": datos, "parametros": parametros, "metricas": met}


def actualizar(con, tarea: str, objetivo: float = 0.95, pesos=None, versiones_llm=None, activar: bool | None = None,
               fuentes=None, replay: int = 3, epocas: int = 5, equilibrar: float | None = None, log=print) -> dict:
    t0 = time.time()
    previo = R.activo(con, tarea)
    if previo is None:
        raise SystemExit(f"{tarea}: no hay modelo activo; ejecuta antes entrenar")
    modelo, _ = R.cargar(con, previo["version"])
    fuentes = fuentes or (previo.get("parametros") or {}).get("fuentes")
    if equilibrar is None:
        equilibrar = float((previo.get("parametros") or {}).get("equilibrar") or 0.0)
    filas, clases, _promo = preparar(con, tarea, pesos, versiones_llm, fuentes)
    if set(clases) - set(modelo.clases):
        raise SystemExit(f"{tarea}: hay clases nuevas ({len(set(clases) - set(modelo.clases))}); hace falta entrenar de nuevo")
    fit, cal, val = _partes(filas)
    factores = pesos_clase([f["y"] for f in fit], equilibrar)
    nuevos = [f for f in fit if modelo.entrenados.get(f["id"]) != f["y"]]
    log(f"{tarea}: {len(nuevos)} ejemplos nuevos o con etiqueta cambiada desde {previo['version']}")
    if not nuevos:
        return {"orden": "actualizar", "tarea": tarea, "nada_nuevo": True, "version_activa": previo["version"]}
    conocidos = [f for f in fit if modelo.entrenados.get(f["id"]) == f["y"]]
    rng = np.random.default_rng(len(modelo.entrenados) + len(nuevos))
    repaso = [conocidos[i] for i in rng.permutation(len(conocidos))[:replay * len(nuevos)]] if conocidos else []
    lote = nuevos + repaso
    X, _, _ = modelo.extractor.transformar(lote)
    y, w = _y(modelo, lote, factores)
    modelo.ajustar_sgd(X, y, w, epocas=epocas, semilla=len(modelo.entrenados))
    Ef, tf = modelo.extractor.embeddings(fit)
    yf, wf = _y(modelo, fit, factores)
    modelo.poner_indice(Ef, tf, yf, wf)
    cal_info, mv = _evaluar_y_calibrar(modelo, cal, val, yf, objetivo)
    modelo.entrenados = {f["id"]: f["y"] for f in fit}
    version = R.nueva_version(tarea)
    act, anterior = _activar_si_no_empeora(con, tarea, mv["acuerdo_pct"], activar, val)
    datos = {"n_entrenamiento": len(fit), "n_calibracion": len(cal), "n_validacion": len(val), "fuentes": _fuentes(filas),
             "datos_hasta": _datos_hasta(filas), "nuevos": len(nuevos), "repaso": len(repaso)}
    parametros = {**(previo.get("parametros") or {}), **cal_info, "equilibrar": equilibrar, "factores_clase": factores,
                  "incremental": {"epocas": epocas, "repaso_x": replay}}
    met = {"validacion": mv, "segundos": round(time.time() - t0, 1)}
    info = R.guardar(con, modelo, version, previo["version"], {**datos}, parametros, met, act)
    return {"orden": "actualizar", "tarea": tarea, **info, "padre": previo["version"], "acuerdo_anterior_pct": anterior, "datos": datos, "metricas": met}


def evaluar(con, tarea: str, version: str | None = None, pesos=None, versiones_llm=None, fuentes=None) -> dict:
    f = R.fila(con, version) if version else R.activo(con, tarea)
    if f is None:
        raise SystemExit(f"{tarea}: no hay modelo activo ni versión indicada")
    modelo, _ = R.cargar(con, f["version"])
    filas, _clases, _ = preparar(con, modelo.tarea, pesos, versiones_llm, fuentes or (f.get("parametros") or {}).get("fuentes"))
    fit, _cal, val = _partes(filas)
    yv = modelo._indices([x["y"] for x in val])
    out = modelo.predecir(val) if val else {"P": np.zeros((0, len(modelo.clases)))}
    yf = modelo._indices([x["y"] for x in fit])
    return {"orden": "evaluar", "tarea": modelo.tarea, "version": f["version"], "validacion": metricas(modelo.clases, yv, out["P"], modelo.umbral,
            [x["fuente"] for x in val], yf), "ejemplos_entrenamiento_sin_ver": sum(1 for x in fit if modelo.entrenados.get(x["id"]) != x["y"])}


def _resumir(grupos: dict) -> dict:
    return {k: {"n": v["n"], "acuerdo_pct": pct(v["acuerdo"], v["n"]), "confianza_alta_pct": pct(v["alta"], v["n"]),
                "acuerdo_alta_pct": pct(v["acuerdo_alta"], v["alta"])} for k, v in sorted(grupos.items())}


SQL_ALCANCE = {
    "sin-etiqueta": "SELECT e.id FROM mail.emails e WHERE e.id <> ALL(%(ids)s) ORDER BY e.received_at DESC LIMIT %(limite)s",
    "todos": "SELECT e.id FROM mail.emails e ORDER BY e.received_at DESC LIMIT %(limite)s",
}


def predecir(con, tarea: str, alcance: str = "clasificados", limite: int = 20000, sombra: bool = False, log=print) -> dict:
    t0 = time.time()
    f = R.activo(con, tarea)
    if f is None:
        raise SystemExit(f"{tarea}: no hay modelo activo; ejecuta antes entrenar")
    modelo, _ = R.cargar(con, f["version"])
    etq = E.cargar(con, tarea)
    if alcance == "clasificados":
        ids = sorted(etq.keys())[-limite:]
    else:
        ids = [r["id"] for r in leer(con, SQL_ALCANCE[alcance], {"ids": list(etq.keys()), "limite": limite})]
    st = {"n": 0, "confianza_alta": 0, "con_etiqueta": 0, "acuerdo": 0, "acuerdo_alta": 0, "con_etiqueta_alta": 0, "por_fuente": {},
          "clases_predichas": {}, "particion": {}}
    filas_bd = []
    for a in range(0, len(ids), 500):
        correos = F.leer_correos(con, ids[a:a + 500])
        lote = [correos[i] for i in ids[a:a + 500] if i in correos]
        if not lote:
            continue
        dec = modelo.decidir(modelo.predecir(lote)["P"])
        for c, d in zip(lote, dec):
            st["n"] += 1
            st["clases_predichas"][d["clase"]] = st["clases_predichas"].get(d["clase"], 0) + 1
            st["confianza_alta"] += d["confianza_alta"]
            e = etq.get(c["id"])
            if e is not None:
                ok = d["clase"] == e["y"]
                st["con_etiqueta"] += 1
                st["acuerdo"] += ok
                st["con_etiqueta_alta"] += d["confianza_alta"]
                st["acuerdo_alta"] += ok and d["confianza_alta"]
                for grupo, clave in (("por_fuente", e["fuente"]), ("particion", particion(c["id"]))):
                    g = st[grupo].setdefault(clave, {"n": 0, "acuerdo": 0, "alta": 0, "acuerdo_alta": 0})
                    g["n"] += 1
                    g["acuerdo"] += ok
                    g["alta"] += d["confianza_alta"]
                    g["acuerdo_alta"] += ok and d["confianza_alta"]
            filas_bd.append((c["id"], tarea, f["version"], d["clase"], round(d["p"], 4), round(d["margen"], 4), d["confianza_alta"],
                             e["y"] if e else None, e["fuente"] if e else None))
        log(f"{tarea}: {st['n']} de {len(ids)} correos")
    if sombra and filas_bd:
        with con.cursor() as cur:
            cur.executemany("""INSERT INTO mail.ml_predicciones (email_id, tarea, modelo_version, clase, p, margen, confianza_alta,
                                      etiqueta_actual, fuente_actual)
                               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                               ON CONFLICT (email_id, tarea, modelo_version) DO UPDATE SET clase = EXCLUDED.clase, p = EXCLUDED.p,
                                      margen = EXCLUDED.margen, confianza_alta = EXCLUDED.confianza_alta,
                                      etiqueta_actual = EXCLUDED.etiqueta_actual, fuente_actual = EXCLUDED.fuente_actual, creado = now()""",
                            filas_bd)
            cur.execute("""DELETE FROM mail.ml_predicciones p WHERE p.tarea = %(t)s AND p.modelo_version NOT IN (
                               SELECT m.version FROM mail.ml_modelos m WHERE m.tarea = %(t)s
                                AND (m.activo OR m.version IN (SELECT DISTINCT q.modelo_version FROM mail.ml_predicciones q WHERE q.tarea = %(t)s))
                                ORDER BY m.activo DESC, m.creado DESC LIMIT %(n)s)""", {"t": tarea, "n": CONSERVAR_PREDICCIONES})
        con.commit()
    res = {"orden": "predecir", "tarea": tarea, "version": f["version"], "alcance": alcance, "sombra": sombra, "umbral": modelo.umbral,
           "n": st["n"], "confianza_alta_pct": pct(st["confianza_alta"], st["n"]),
           "acuerdo_con_etiqueta_actual_pct": pct(st["acuerdo"], st["con_etiqueta"]),
           "acuerdo_en_confianza_alta_pct": pct(st["acuerdo_alta"], st["con_etiqueta_alta"]),
           "por_fuente": _resumir(st["por_fuente"]),
           "por_particion": _resumir(st["particion"]),
           "nota": "el acuerdo sobre entrenamiento y calibración es optimista; la cifra honesta es la de validación",
           "clases_predichas": dict(sorted(st["clases_predichas"].items())),
           "guardadas": len(filas_bd) if sombra else 0, "segundos": round(time.time() - t0, 1)}
    if sombra:
        with con.cursor() as cur:
            cur.execute("UPDATE mail.ml_modelos SET metricas = metricas || %s WHERE version = %s",
                        (Jsonb({"sombra": {**{k: res[k] for k in ("alcance", "n", "confianza_alta_pct", "acuerdo_con_etiqueta_actual_pct",
                                                                    "acuerdo_en_confianza_alta_pct", "segundos")},
                                           "validacion": res["por_particion"].get("validacion")}}), f["version"]))
        con.commit()
    return res


def exportar_dudosos(con, tarea: str, n: int = 50) -> dict:
    """CSV con los correos de menor confianza del modelo activo sin corrección del usuario: solo ids, la etiqueta
    propuesta, la confianza y una columna vacía para la etiqueta correcta. Nunca contenido."""
    f = R.activo(con, tarea)
    if f is None:
        raise SystemExit(f"{tarea}: no hay modelo activo")
    filas = leer(con, """SELECT p.email_id, p.clase, p.p FROM mail.ml_predicciones p
                          WHERE p.tarea = %(t)s AND p.modelo_version = %(v)s
                            AND NOT EXISTS (SELECT 1 FROM mail.ml_correcciones c WHERE c.email_id = p.email_id AND c.tarea = %(t)s)
                            AND (%(t)s <> 'tema' OR NOT EXISTS (SELECT 1 FROM mail.tema_correcciones c WHERE c.email_id = p.email_id))
                          ORDER BY p.p, p.margen, p.email_id LIMIT %(n)s""", {"t": tarea, "v": f["version"], "n": n})
    carpeta = dir_intercambio()
    carpeta.mkdir(parents=True, exist_ok=True)
    nombre = f"dudosos-{tarea}-{R.ahora_local().strftime('%Y%m%d-%H%M')}.csv"
    with (carpeta / nombre).open("w", encoding="utf-8", newline="") as h:
        w = csv.writer(h, lineterminator="\n")
        w.writerow(["email_id", "tarea", "etiqueta_propuesta", "confianza", "etiqueta_correcta"])
        for r in filas:
            w.writerow([r["email_id"], tarea, r["clase"], f"{r['p']:.3f}", ""])
    return {"orden": "exportar-dudosos", "tarea": tarea, "version": f["version"], "filas": len(filas), "archivo": nombre}
