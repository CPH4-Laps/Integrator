"""Características de un correo para el clasificador:

  * TF-IDF del asunto y el cuerpo limpios (tokens de texto.py) más el dominio del remitente como token. Se usa
    HashingVectorizer (sin vocabulario que crezca) para que el modelo admita entrenamiento incremental (partial_fit);
    el idf se fija en el entrenamiento completo.
  * La media de los embeddings ya guardados en mail.chunks (halfvec(1024), trozos del cuerpo); sin llamadas a Ollama.
  * Señales deterministas: patrones de mail.promo_patterns y llamadas a la acción, señales didácticas, inyección,
    cabeceras de lista (List-Unsubscribe, List-Id, Precedence) y categorías del propio Gmail (CATEGORY_*).
"""

from __future__ import annotations

import math

import numpy as np
from scipy import sparse
from sklearn.feature_extraction.text import HashingVectorizer, TfidfTransformer

from . import texto as T
from .clasico import identidad

DIM_EMB = 1024
CATEGORIAS_GMAIL = ("CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_UPDATES", "CATEGORY_FORUMS", "CATEGORY_PERSONAL")
NOMBRES_SENALES = ("venta_fuertes", "venta_debiles", "llamadas_accion", "ensenanza", "inyeccion", "lista", "masivo",
                   *[c.lower() for c in CATEGORIAS_GMAIL], "outlook", "largo", "sin_embedding")

SQL_CORREOS = """
SELECT e.id, left(coalesce(e.subject, '') || E'\\n' || coalesce(e.body_text, e.snippet, ''), 4000) AS texto,
       lower(split_part(coalesce(e.from_addr, ''), '@', 2)) AS dom, e.provider, e.labels AS etiquetas_proveedor,
       s.lista, s.masivo,
       (SELECT avg(k.embedding::vector)::text FROM mail.chunks k WHERE k.email_id = e.id AND k.source = 'body') AS emb
  FROM mail.emails e
  LEFT JOIN mail.ml_senales(%(ids)s) s ON s.email_id = e.id
 WHERE e.id = ANY(%(ids)s)"""


def leer_correos(con, ids: list[int], lote: int = 500) -> dict[int, dict]:
    from .bd import filas
    res = {}
    ids = sorted(set(int(i) for i in ids))
    for k in range(0, len(ids), lote):
        parte = ids[k:k + lote]
        for f in filas(con, SQL_CORREOS, {"ids": parte}):
            f["emb"] = vector(f["emb"])
            res[f["id"]] = f
    return res


def vector(txt):
    if not txt:
        return None
    v = np.asarray(txt.strip("[]").split(","), dtype=np.float32)
    n = float(np.linalg.norm(v))
    return v / n if n > 0 and v.shape[0] == DIM_EMB else None


class Extractor:
    def __init__(self, n_bits: int = 18, peso_emb: float = 0.6, peso_senales: float = 0.4, promo: list[dict] | None = None):
        self.n_bits, self.peso_emb, self.peso_senales = n_bits, peso_emb, peso_senales
        self.promo = [{"senal": p.get("senal"), "fuerza": p.get("fuerza"), "regex": p.get("regex"), "activo": True} for p in (promo or [])]
        self.hasher = HashingVectorizer(analyzer=identidad, n_features=2 ** n_bits, alternate_sign=False, norm=None, dtype=np.float32)
        self.tfidf = TfidfTransformer(sublinear_tf=True)
        self._promo_c = None

    def __getstate__(self):
        d = dict(self.__dict__)
        d["_promo_c"] = None
        return d

    @property
    def promo_compilado(self):
        if self._promo_c is None:
            self._promo_c = T.promo_desde_bd(self.promo)
        return self._promo_c

    def tokens(self, f: dict) -> list[str]:
        return T.tokens(f.get("texto") or "") + ([f"__dom_{f['dom']}"] if f.get("dom") else [])

    def senales(self, f: dict) -> np.ndarray:
        n = T.norm(f.get("texto") or "")
        v = T.senales_venta(n, self.promo_compilado)
        etq = set(f.get("etiquetas_proveedor") or [])
        return np.array([
            min(v["fuertes"], 4) / 4, min(v["debiles"], 4) / 4, min(v["cta"], 6) / 6, min(T.contar(T.ENSENANZA, n), 6) / 6,
            1.0 if T.INYECCION.search(n) else 0.0, 1.0 if f.get("lista") else 0.0, 1.0 if f.get("masivo") else 0.0,
            *[1.0 if c in etq else 0.0 for c in CATEGORIAS_GMAIL],
            1.0 if f.get("provider") == "outlook" else 0.0, math.log1p(len(f.get("texto") or "")) / math.log1p(4000),
            0.0 if f.get("emb") is not None else 1.0,
        ], dtype=np.float32)

    def ajustar(self, filas: list[dict]) -> "Extractor":
        self.tfidf.fit(self.hasher.transform([self.tokens(f) for f in filas]))
        return self

    def embeddings(self, filas: list[dict]) -> tuple[np.ndarray, np.ndarray]:
        E = np.zeros((len(filas), DIM_EMB), dtype=np.float32)
        tiene = np.zeros(len(filas), dtype=bool)
        for i, f in enumerate(filas):
            if f.get("emb") is not None:
                E[i] = f["emb"]
                tiene[i] = True
        return E, tiene

    def transformar(self, filas: list[dict]):
        """Matriz dispersa [TF-IDF | peso_emb * embedding | peso_senales * señales] y los embeddings para el kNN."""
        Xt = self.tfidf.transform(self.hasher.transform([self.tokens(f) for f in filas]))
        E, tiene = self.embeddings(filas)
        S = np.vstack([self.senales(f) for f in filas]) if filas else np.zeros((0, len(NOMBRES_SENALES)), dtype=np.float32)
        X = sparse.hstack([Xt, sparse.csr_matrix(self.peso_emb * E), sparse.csr_matrix(self.peso_senales * S)], format="csr", dtype=np.float32)
        return X, E, tiene
