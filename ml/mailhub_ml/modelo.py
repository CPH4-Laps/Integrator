"""Clasificador: regresión logística SGD (admite partial_fit) + kNN por coseno sobre los embeddings, mezclados, con
probabilidades calibradas (temperatura) y umbral de confianza alta elegidos en un tramo de calibración aparte.

Partición estable por hash del id (misma que el prototipo Node): 20 % validación (nunca se entrena con ella) y, del
resto, 25 % de calibración. Todo determinista (semilla fija).
"""

from __future__ import annotations

import math

import numpy as np
from sklearn.linear_model import SGDClassifier

from .caracteristicas import Extractor
from .clasico import SEMILLA, cubeta

REJILLA_UMBRAL = (0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.93, 0.95, 0.97, 0.99)
REJILLA_T = tuple(round(x, 2) for x in np.arange(0.4, 3.01, 0.1))


def particion(email_id) -> str:
    if cubeta(email_id) < 20:
        return "validacion"
    return "calibracion" if cubeta(email_id, "cal-972") < 25 else "entrenamiento"


class Modelo:
    def __init__(self, tarea: str, clases: list[str], extractor: Extractor, alpha: float = 1e-5, epocas: int = 12, k: int = 7):
        self.tarea, self.clases, self.extractor = tarea, list(clases), extractor
        self.alpha, self.epocas, self.k = alpha, epocas, k
        self.sgd = SGDClassifier(loss="log_loss", alpha=alpha, random_state=SEMILLA, average=False, tol=None)
        self.peso_knn, self.temperatura, self.umbral = 0.5, 1.0, None
        self.knn_E = np.zeros((0, 1), dtype=np.float16)
        self.knn_y = np.zeros(0, dtype=np.int16)
        self.knn_w = np.zeros(0, dtype=np.float32)
        self.entrenados: dict[int, str] = {}

    # ------------------------------------------------------------------ entrenamiento
    def _indices(self, ys):
        pos = {c: i for i, c in enumerate(self.clases)}
        return np.array([pos[y] for y in ys], dtype=np.int64)

    def ajustar_sgd(self, X, y_idx, w, epocas: int | None = None, semilla: int = SEMILLA):
        rng = np.random.default_rng(semilla)
        todas = np.arange(len(self.clases))
        for _ in range(epocas or self.epocas):
            orden = rng.permutation(X.shape[0])
            self.sgd.partial_fit(X[orden], y_idx[orden], classes=todas, sample_weight=w[orden])

    def poner_indice(self, E, tiene, y_idx, w):
        self.knn_E = E[tiene].astype(np.float16)
        self.knn_y = y_idx[tiene].astype(np.int16)
        self.knn_w = w[tiene].astype(np.float32)

    # ------------------------------------------------------------------ predicción
    def proba_sgd(self, X) -> np.ndarray:
        P = np.zeros((X.shape[0], len(self.clases)))
        P[:, self.sgd.classes_.astype(int)] = self.sgd.predict_proba(X)
        return P

    def proba_knn(self, E, tiene) -> np.ndarray:
        """Votos ponderados por similitud^4 y peso de la fuente de los k vecinos; NaN si el correo no tiene embedding."""
        K = len(self.clases)
        P = np.full((E.shape[0], K), np.nan)
        if self.knn_E.shape[0] < 10 or not tiene.any():
            return P
        idx = np.where(tiene)[0]
        base = self.knn_E.astype(np.float32)
        for a in range(0, len(idx), 512):
            parte = idx[a:a + 512]
            S = E[parte] @ base.T
            k = min(self.k, S.shape[1])
            vecinos = np.argpartition(-S, k - 1, axis=1)[:, :k]
            for fila, i in enumerate(parte):
                votos = np.full(K, 1e-3)
                for j in vecinos[fila]:
                    votos[self.knn_y[j]] += max(0.0, float(S[fila, j])) ** 4 * float(self.knn_w[j])
                P[i] = votos / votos.sum()
        return P

    @staticmethod
    def mezclar(Psgd, Pknn, peso_knn: float, temperatura: float) -> np.ndarray:
        P = Psgd.copy()
        con = ~np.isnan(Pknn).any(axis=1)
        P[con] = (1 - peso_knn) * Psgd[con] + peso_knn * Pknn[con]
        if temperatura != 1.0:
            L = np.log(np.clip(P, 1e-12, 1)) / temperatura
            L -= L.max(axis=1, keepdims=True)
            P = np.exp(L)
            P /= P.sum(axis=1, keepdims=True)
        return P

    def predecir(self, filas: list[dict]) -> dict:
        return self.predecir_mat(*self.extractor.transformar(filas))

    def predecir_mat(self, X, E, tiene) -> dict:
        Psgd = self.proba_sgd(X)
        Pknn = self.proba_knn(E, tiene)
        P = self.mezclar(Psgd, Pknn, self.peso_knn, self.temperatura)
        return {"P": P, "Psgd": Psgd, "Pknn": Pknn, "tiene_emb": tiene}

    def decidir(self, P) -> list[dict]:
        orden = np.argsort(-P, axis=1)
        res = []
        for i in range(P.shape[0]):
            a, b = orden[i, 0], orden[i, 1] if P.shape[1] > 1 else orden[i, 0]
            p = float(P[i, a])
            res.append({"clase": self.clases[a], "p": p, "margen": p - (float(P[i, b]) if P.shape[1] > 1 else 0.0),
                        "confianza_alta": self.umbral is not None and p >= self.umbral})
        return res

    # ------------------------------------------------------------------ calibración
    def calibrar(self, out_cal: dict, y_idx, objetivo: float) -> dict:
        """Elige el peso del kNN (acuerdo), la temperatura (log-loss) y el umbral (acuerdo >= objetivo) en calibración."""
        if len(y_idx) == 0:
            return {"peso_knn": self.peso_knn, "temperatura": 1.0, "umbral": None}
        mejor = (-1.0, 0.5)
        for peso in (0.0, 0.25, 0.5, 0.75, 1.0):
            acc = float((self.mezclar(out_cal["Psgd"], out_cal["Pknn"], peso, 1.0).argmax(axis=1) == y_idx).mean())
            if acc > mejor[0] + 1e-12:
                mejor = (acc, peso)
        self.peso_knn = mejor[1]
        base = self.mezclar(out_cal["Psgd"], out_cal["Pknn"], self.peso_knn, 1.0)
        mejor_t = (math.inf, 1.0)
        for t in REJILLA_T:
            P = self.mezclar(out_cal["Psgd"], out_cal["Pknn"], self.peso_knn, t)
            nll = float(-np.log(np.clip(P[np.arange(len(y_idx)), y_idx], 1e-12, 1)).mean())
            if nll < mejor_t[0] - 1e-12:
                mejor_t = (nll, t)
        self.temperatura = mejor_t[1]
        P = self.mezclar(out_cal["Psgd"], out_cal["Pknn"], self.peso_knn, self.temperatura)
        self.umbral = elegir_umbral(P, y_idx, objetivo)
        return {"peso_knn": self.peso_knn, "temperatura": self.temperatura, "umbral": self.umbral,
                "ece_sin_calibrar": ece(base, y_idx), "ece_calibrado": ece(P, y_idx)}


def wilson_inferior(aciertos: int, n: int, z: float = 1.0) -> float:
    """Cota inferior de Wilson del acuerdo (z = 1: ~84 % de confianza unilateral). Penaliza los tramos con pocos casos."""
    if n == 0:
        return 0.0
    p = aciertos / n
    return (p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n)


def elegir_umbral(P, y_idx, objetivo: float):
    """El umbral más bajo de la rejilla cuyo tramo en calibración tiene un acuerdo (cota de Wilson) >= objetivo."""
    pmax, pred = P.max(axis=1), P.argmax(axis=1)
    for u in REJILLA_UMBRAL:
        altos = pmax >= u
        n = int(altos.sum())
        if n >= 5 and wilson_inferior(int((pred[altos] == y_idx[altos]).sum()), n) >= objetivo:
            return u
    return None


def cobertura_para_acuerdo(P, y_idx, objetivos=(0.95, 0.97, 0.98, 0.99)) -> dict:
    """Curva riesgo-cobertura descriptiva: la mayor cobertura (ordenando por confianza) con acuerdo >= objetivo."""
    if len(y_idx) == 0:
        return {}
    orden = np.argsort(-P.max(axis=1), kind="stable")
    ok = (P.argmax(axis=1) == y_idx)[orden].astype(float)
    acum = np.cumsum(ok) / np.arange(1, len(ok) + 1)
    res = {}
    for o in objetivos:
        validos = np.where(acum >= o)[0]
        res[f"{int(o * 100)}"] = round(100 * float(validos.max() + 1) / len(ok), 1) if len(validos) else 0.0
    return res


def ece(P, y_idx, bins: int = 10) -> float | None:
    """Error de calibración esperado (10 tramos de la probabilidad máxima)."""
    if len(y_idx) == 0:
        return None
    pmax, pred = P.max(axis=1), P.argmax(axis=1)
    total = 0.0
    for b in range(bins):
        en = (pmax > b / bins) & (pmax <= (b + 1) / bins)
        if en.any():
            total += en.mean() * abs(float((pred[en] == y_idx[en]).mean()) - float(pmax[en].mean()))
    return round(total, 4)


# ------------------------------------------------------------------ métricas (solo agregados)
def pct(a, b):
    return round(100 * a / b, 1) if b else None


def metricas(clases: list[str], y_idx, P, umbral, fuentes=None, entrenamiento_y=None) -> dict:
    n = len(y_idx)
    pred = P.argmax(axis=1) if n else np.zeros(0, dtype=int)
    pmax = P.max(axis=1) if n else np.zeros(0)
    K = len(clases)
    matriz = np.zeros((K, K), dtype=int)
    for a, b in zip(y_idx, pred):
        matriz[a, b] += 1
    por_clase, f1s = {}, []
    for k, c in enumerate(clases):
        tp, fp, fn = int(matriz[k, k]), int(matriz[:, k].sum() - matriz[k, k]), int(matriz[k, :].sum() - matriz[k, k])
        soporte = int(matriz[k, :].sum())
        if soporte == 0 and fp == 0:
            continue
        prec = tp / (tp + fp) if tp + fp else 0.0
        rec = tp / soporte if soporte else 0.0
        f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
        f1s.append(f1)
        por_clase[c] = {"soporte": soporte, "precision": round(prec, 3), "recall": round(rec, 3), "f1": round(f1, 3)}
    acierto = pred == y_idx
    altos = pmax >= umbral if umbral is not None else np.zeros(n, dtype=bool)
    if entrenamiento_y is not None and len(entrenamiento_y):
        mayoritaria = np.bincount(entrenamiento_y, minlength=K).argmax()
        linea_base = pct(int((y_idx == mayoritaria).sum()), n)
    else:
        linea_base = None
    r = {
        "n": n, "acuerdo_pct": pct(int(acierto.sum()), n), "macro_f1": round(float(np.mean(f1s)), 3) if f1s else None,
        "linea_base_mayoritaria_pct": linea_base, "umbral": umbral,
        "confianza_alta_cobertura_pct": pct(int(altos.sum()), n), "confianza_alta_acuerdo_pct": pct(int((acierto & altos).sum()), int(altos.sum())),
        "resto_acuerdo_pct": pct(int((acierto & ~altos).sum()), int((~altos).sum())),
        "umbrales_fijos": [{"umbral": u, "cobertura_pct": pct(int((pmax >= u).sum()), n),
                            "acuerdo_pct": pct(int((acierto & (pmax >= u)).sum()), int((pmax >= u).sum()))} for u in (0.8, 0.9)],
        "ece": ece(P, y_idx), "cobertura_para_acuerdo_pct": cobertura_para_acuerdo(P, y_idx), "por_clase": por_clase,
        "matriz_confusion": {"clases": [c for k, c in enumerate(clases) if matriz[k, :].sum() or matriz[:, k].sum()]},
    }
    usadas = [k for k in range(K) if matriz[k, :].sum() or matriz[:, k].sum()]
    r["matriz_confusion"]["filas_real_columnas_prediccion"] = matriz[np.ix_(usadas, usadas)].tolist()
    if fuentes is not None:
        r["por_fuente"] = {}
        for fu in sorted(set(fuentes)):
            m = np.array([x == fu for x in fuentes])
            r["por_fuente"][fu] = {"n": int(m.sum()), "acuerdo_pct": pct(int((acierto & m).sum()), int(m.sum())),
                                   "confianza_alta_cobertura_pct": pct(int((altos & m).sum()), int(m.sum())),
                                   "confianza_alta_acuerdo_pct": pct(int((acierto & altos & m).sum()), int((altos & m).sum()))}
    return r
