"""Piezas clásicas compartidas: partición estable, TF-IDF, BM25, k-means esférico y TextRank. Deterministas (semilla fija)."""

from __future__ import annotations

import hashlib
import math
from collections import Counter

import numpy as np
from scipy import sparse
from sklearn.cluster import KMeans
from sklearn.feature_extraction.text import TfidfVectorizer

SEMILLA = 972


def cubeta(email_id, sal: str = "val-972") -> int:
    """Partición estable por id (0-99): el mismo correo cae siempre en el mismo lado. Misma fórmula que el prototipo Node."""
    return int(hashlib.sha256(f"{sal}:{email_id}".encode()).hexdigest()[:8], 16) % 100


def identidad(doc):
    return doc


def tfidf(docs: list[list[str]], min_df: int = 2, max_df: float = 0.5, max_features: int | None = 40000):
    """TF-IDF sobre listas de tokens ya calculadas: tf = 1 + log(tf), idf suave y norma L2 (como el prototipo)."""
    n = len(docs)
    vec = TfidfVectorizer(analyzer=identidad, min_df=min(min_df, max(1, n)), max_df=max_df if n > 2 else 1.0,
                          sublinear_tf=True, max_features=max_features, dtype=np.float64)
    try:
        X = vec.fit_transform(docs)
    except ValueError:
        vec = TfidfVectorizer(analyzer=identidad, min_df=1, sublinear_tf=True, dtype=np.float64)
        X = vec.fit_transform(docs)
    return vec, X.tocsr()


class Bm25:
    def __init__(self, docs: list[list[str]], k1: float = 1.2, b: float = 0.75):
        self.k1, self.b, self.n = k1, b, len(docs)
        self.tf = [Counter(d) for d in docs]
        self.largo = [len(d) for d in docs]
        self.medio = (sum(self.largo) / (self.n or 1)) or 1
        self.df: Counter = Counter()
        for m in self.tf:
            self.df.update(m.keys())

    def idf(self, t: str) -> float:
        k = self.df.get(t, 0)
        return math.log(1 + (self.n - k + 0.5) / (k + 0.5))

    def puntuar(self, consulta: dict[str, float]) -> np.ndarray:
        res = np.zeros(self.n)
        for t, w in consulta.items():
            if t not in self.df:
                continue
            idf = self.idf(t)
            for d in range(self.n):
                f = self.tf[d].get(t)
                if f:
                    res[d] += w * idf * (f * (self.k1 + 1)) / (f + self.k1 * (1 - self.b + self.b * self.largo[d] / self.medio))
        return res


def kmeans_esferico(X, k: int, semilla: int = SEMILLA) -> np.ndarray:
    """k-means sobre filas con norma L2 = 1 (equivale al esférico por coseno). n_init fijo y semilla fija."""
    n = X.shape[0]
    if n <= k:
        return np.arange(n)
    km = KMeans(n_clusters=k, n_init=4, max_iter=100, random_state=semilla)
    return km.fit_predict(X)


def textrank(X, amortiguacion: float = 0.85, iteraciones: int = 50, umbral: float = 0.05) -> np.ndarray:
    """Grafo de frases con peso = coseno TF-IDF (solo aristas >= umbral); PageRank por iteración de potencia."""
    n = X.shape[0]
    if not n:
        return np.zeros(0)
    S = (X @ X.T).toarray() if sparse.issparse(X) else np.asarray(X @ X.T)
    np.fill_diagonal(S, 0.0)
    S[S < umbral] = 0.0
    salida = S.sum(axis=1)
    pr = np.full(n, 1.0 / n)
    for _ in range(iteraciones):
        nuevo = np.full(n, (1 - amortiguacion) / n)
        colgantes = salida == 0
        nuevo += amortiguacion * pr[colgantes].sum() / n
        con = ~colgantes
        if con.any():
            nuevo += amortiguacion * ((pr[con] / salida[con]) @ S[con])
        delta = np.abs(nuevo - pr).sum()
        pr = nuevo
        if delta < 1e-8:
            break
    return pr


def terminos_centrales(X, indices, nombres, top: int = 6) -> list[str]:
    """Términos con más peso en el centroide de un grupo: nombre legible del concepto (solo para el informe local)."""
    suma = np.asarray(X[indices].sum(axis=0)).ravel()
    orden = np.argsort(-suma, kind="stable")[:top]
    return [str(nombres[j]) for j in orden if suma[j] > 0]
