import json

import joblib
import numpy as np
from conftest import PROMO_BD, fila_sintetica
from mailhub_ml.caracteristicas import NOMBRES_SENALES, Extractor
from mailhub_ml.entrenamiento import _y, pesos_clase
from mailhub_ml.modelo import Modelo, cobertura_para_acuerdo, elegir_umbral, metricas, particion

CLASES = [f"{i:02d}" for i in range(1, 11)]


def entrenar(filas, clases=CLASES):
    ext = Extractor(promo=PROMO_BD).ajustar(filas)
    m = Modelo("tax17", clases, ext)
    X, E, tiene = ext.transformar(filas)
    y = m._indices([f["y"] for f in filas])
    w = np.array([f["peso"] for f in filas])
    m.ajustar_sgd(X, y, w)
    m.poner_indice(E, tiene, y, w)
    return m


def test_aprende_un_problema_separable(filas_clasificador):
    fit, cal, val = filas_clasificador[:150], filas_clasificador[150:195], filas_clasificador[195:]
    m = entrenar(fit)
    yc = m._indices([f["y"] for f in cal])
    info = m.calibrar(m.predecir(cal), yc, 0.95)
    assert info["peso_knn"] in (0.0, 0.25, 0.5, 0.75, 1.0) and info["temperatura"] > 0
    P = m.predecir(val)["P"]
    yv = m._indices([f["y"] for f in val])
    assert (P.argmax(axis=1) == yv).mean() >= 0.95
    assert np.allclose(P.sum(axis=1), 1)
    dec = m.decidir(P)
    assert all(d["clase"] in CLASES and 0 <= d["p"] <= 1 and d["margen"] >= 0 for d in dec)


def test_knn_sin_embedding_cae_en_sgd(filas_clasificador):
    m = entrenar(filas_clasificador[:150])
    rng = np.random.default_rng(3)
    sin = [fila_sintetica(9000 + i, "05", rng, con_emb=False) for i in range(5)]
    out = m.predecir(sin)
    assert np.isnan(out["Pknn"]).all() and np.allclose(out["P"], out["Psgd"])


def test_partial_fit_incremental_aprende_lo_nuevo(filas_clasificador):
    """Un dominio nuevo etiquetado por el usuario con otra clase: tras actualizar, el modelo lo sigue."""
    m = entrenar(filas_clasificador[:150])
    rng = np.random.default_rng(5)
    nuevos = [{**fila_sintetica(5000 + i, "08", rng, dom="tienda-nueva.example.test"), "texto": f"pedido enviado seguimiento {i}", "y": "05", "peso": 3.0}
              for i in range(40)]
    antes = (m.predecir(nuevos[30:])["P"].argmax(axis=1) == m._indices(["05"] * 10)).mean()
    X, _, _ = m.extractor.transformar(nuevos[:30])
    m.ajustar_sgd(X, m._indices([f["y"] for f in nuevos[:30]]), np.array([3.0] * 30), epocas=8)
    despues_sgd = (m.predecir(nuevos[30:])["Psgd"].argmax(axis=1) == m._indices(["05"] * 10)).mean()
    assert despues_sgd > antes and despues_sgd >= 0.8


def test_artefacto_ida_y_vuelta(tmp_path, filas_clasificador):
    m = entrenar(filas_clasificador[:150])
    m.entrenados = {f["id"]: f["y"] for f in filas_clasificador[:150]}
    ruta = tmp_path / "tax17-prueba.joblib"
    joblib.dump(m, ruta, compress=3)
    m2 = joblib.load(ruta)
    val = filas_clasificador[195:]
    assert np.allclose(m.predecir(val)["P"], m2.predecir(val)["P"])
    assert m2.extractor.promo_compilado and len(m2.entrenados) == 150


def test_senales_deterministas():
    ext = Extractor(promo=PROMO_BD)
    s = ext.senales({"texto": "50 % de descuento solo por hoy, inscríbete", "lista": True, "etiquetas_proveedor": ["CATEGORY_PROMOTIONS"], "emb": None})
    d = dict(zip(NOMBRES_SENALES, s))
    assert d["venta_fuertes"] > 0 and d["llamadas_accion"] > 0 and d["lista"] == 1 and d["category_promotions"] == 1 and d["sin_embedding"] == 1


def test_metricas_solo_agregados(filas_clasificador):
    m = entrenar(filas_clasificador[:150])
    val = filas_clasificador[195:]
    yv = m._indices([f["y"] for f in val])
    P = m.predecir(val)["P"]
    r = metricas(CLASES, yv, P, 0.9, [f["fuente"] for f in val], m._indices([f["y"] for f in filas_clasificador[:150]]))
    assert set(r["matriz_confusion"]["clases"]) == {"03", "05", "08"}
    assert sum(map(sum, r["matriz_confusion"]["filas_real_columnas_prediccion"])) == len(val)
    assert r["por_fuente"]["llm"]["n"] == len(val) and r["ece"] is not None
    txt = json.dumps(r)
    assert "example.test" not in txt and "mensaje" not in txt


def test_equilibrar_clases(filas_clasificador):
    ys = ["08"] * 100 + ["02"] * 25 + ["07"] * 1
    assert pesos_clase(ys, 0.0) == {"08": 1.0, "02": 1.0, "07": 1.0}
    f = pesos_clase(ys, 0.5)
    assert f["08"] == 1.0 and f["02"] == 2.0 and f["07"] == 10.0, "raíz de la razón, con tope 10"
    assert pesos_clase([], 0.5) == {}
    m = entrenar(filas_clasificador[:150])
    filas = [{"y": "08", "peso": 1.0}, {"y": "02", "peso": 3.0}]
    _, w = _y(m, filas, {"02": 2.0})
    assert w.tolist() == [1.0, 6.0]


def test_umbral_y_particion():
    P = np.array([[0.95, 0.05]] * 40 + [[0.6, 0.4]] * 10)
    y = np.array([0] * 40 + [1] * 10)
    assert elegir_umbral(P, y, 0.95) == 0.65
    assert elegir_umbral(P[30:], y[30:], 0.95) is None, "10 aciertos no bastan para asegurar el 95 % (cota de Wilson)"
    assert cobertura_para_acuerdo(P, y) == {"95": 84.0, "97": 82.0, "98": 80.0, "99": 80.0}
    assert particion(12345) in ("validacion", "calibracion", "entrenamiento")
    assert particion(12345) == particion(12345)
