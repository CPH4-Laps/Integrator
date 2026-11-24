from conftest import BIO, DESPEDIDA, ENSENA, INY, LEGAL, PIE, PROMO_BD, SALUDO, VENTA
from mailhub_ml import texto as T

PROMO = T.promo_desde_bd(PROMO_BD)


def motivo(t):
    return T.clasificar_parrafo(t, PROMO)["motivo"]


def test_segmenta_por_lineas_en_blanco(correos):
    assert len(T.segmentar(correos[0]["cuerpo"])) >= 8


def test_cuerpo_aplanado_se_parte_y_la_venta_queda_aislada(correos):
    segs = T.segmentar(correos[-1]["cuerpo"])
    assert len(segs) >= 4 and any(s.startswith("Inscríbete") for s in segs)


def test_reglas_de_descarte():
    assert motivo(SALUDO) == "saludo"
    assert motivo(DESPEDIDA) == "despedida"
    assert motivo(PIE) == "baja"
    assert motivo(LEGAL) == "legal"
    assert motivo(VENTA) == "venta"
    assert motivo(INY) == "inyeccion"
    assert motivo("P.D.: sígueme en Instagram para más contenido.") == "seguimiento"
    assert all(motivo(t) is None for t in ENSENA)
    assert motivo(BIO) is None or motivo(BIO) in ("corto",)


def test_limites_de_postgres_pasan_a_python():
    assert T.promo_desde_bd([{"senal": "x", "fuerza": "fuerte", "regex": r"\mcupon", "activo": True}])[0]["re"].search("usa el cupon")
    assert T.promo_desde_bd([{"senal": "x", "fuerza": "fuerte", "regex": "[[:alpha:]]+", "activo": True}]) == []
    assert T.promo_desde_bd([{"senal": "x", "fuerza": "fuerte", "regex": "(abc", "activo": True}]) == []


def test_limpiar_quita_invisibles_y_controles():
    assert T.limpiar("a\u200bb\u202ec\x07d") == "abc d"
    assert T.norm("  Árbol   ÑANDÚ ") == "arbol nandu"


def test_simhash_y_deduplicar():
    a, b, c = (T.shingles(T.tokens(x)) for x in (ENSENA[0], ENSENA[0] + " Hoy.", ENSENA[3]))
    assert T.hamming(T.simhash(a), T.simhash(b)) <= 3
    assert T.hamming(T.simhash(a), T.simhash(c)) > 10
    dd = T.deduplicar([T.tokens(ENSENA[0]), T.tokens(ENSENA[0] + " Hoy."), T.tokens(ENSENA[3])])
    assert len(dd["grupos"]) == 2


def test_tokens_sin_urls_ni_correos():
    toks = T.tokens("Visita https://boletin.example.test/x o escribe a ana@example.test sobre meditaciones")
    assert "meditacion" in toks and not any("example" in t for t in toks)
