from datetime import datetime, timezone

import pytest
from mailhub_ml import etiquetas as E


def f(email_id, etiqueta, fuente, dia=None):
    return {"email_id": email_id, "etiqueta": etiqueta, "fuente": fuente, "detalle": None,
            "fecha": datetime(2026, 10, dia, tzinfo=timezone.utc) if dia else None}


def test_prioridad_usuario_regla_llm():
    r = E.resolver([f(1, "08", "llm", 20), f(1, "03", "regla"), f(1, "05", "usuario", 1), f(2, "08", "llm", 20), f(2, "03", "regla"),
                    f(3, "si", "llm", 1), f(3, "no", "llm", 5)])
    assert r[1]["y"] == "05" and r[1]["fuente"] == "usuario" and r[1]["peso"] == 3.0
    assert r[2]["y"] == "03" and r[2]["fuente"] == "regla" and r[2]["peso"] == 2.0
    assert r[3]["y"] == "no", "misma fuente: manda la más reciente"


def test_pesos_configurables():
    r = E.resolver([f(1, "08", "llm", 2)], {"llm": 0.25})
    assert r[1]["peso"] == 0.25


def test_normalizar_etiqueta():
    assert E.normalizar_etiqueta("tax17", "3") == "03"
    assert E.normalizar_etiqueta("tax17", "08 INFORMACIÓN Y SUSCRIPCIONES/Boletines") == "08"
    assert E.normalizar_etiqueta("tax17", "11") is None
    assert E.normalizar_etiqueta("educativo", "Sí") == "si" and E.normalizar_etiqueta("educativo", "0") == "no"
    assert E.normalizar_etiqueta("tema", "Magia", {"magia"}) == "magia"
    assert E.normalizar_etiqueta("tema", "inventado", {"magia"}) is None


def test_leer_csv_con_descartes():
    texto = "\ufeffemail_id;tarea;etiqueta_propuesta;confianza;etiqueta_correcta\n10;tax17;08;0.41;03\n11;tax17;08;0.42;\nabc;tax17;08;0.5;05\n12;otra;x;0.1;si\n"
    filas, descartes = E.leer_csv(texto)
    assert filas == [{"email_id": 10, "tarea": "tax17", "etiqueta": "03"}]
    assert descartes == {"sin_etiqueta": 1, "email_id_no_valido": 1, "tarea_no_valida": 1}
    filas, _ = E.leer_csv("email_id,etiqueta\n7,si\n", "educativo")
    assert filas == [{"email_id": 7, "tarea": "educativo", "etiqueta": "si"}]
    with pytest.raises(ValueError):
        E.leer_csv("id,valor\n1,2\n")
