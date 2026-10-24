"""Línea de órdenes del contenedor ml. Normalmente se llama con scripts\\ml.ps1 (docker compose run --rm).

  entrenar          entrenamiento completo (una o todas las tareas) y nueva versión en mail.ml_modelos
  actualizar        incremental (partial_fit) con lo nuevo desde la versión activa
  evaluar           validación apartada: acuerdo, por clase, por fuente y matriz de confusión agregada
  predecir          predicciones del modelo activo; con --sombra se guardan en mail.ml_predicciones
  importar-etiquetas  CSV (email_id, etiqueta[, tarea]) -> mail.ml_correcciones
  exportar-dudosos  CSV con los de menor confianza (solo ids, etiqueta propuesta y confianza)
  modelos / activar listar versiones y volver a una anterior
  guia              guía de estudio por párrafos de un tema de una cuenta
La salida son agregados en JSON: nunca asuntos, cuerpos, remitentes ni direcciones.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from . import entrenamiento as EN
from . import etiquetas as E
from . import registro as R
from .bd import conectar


def _log(m):
    print(m, file=sys.stderr, flush=True)


def _salida(obj, ruta: str | None):
    texto = R.resumen_json(obj)
    print(texto, flush=True)
    if ruta:
        nombre = Path(ruta).name
        if not re.fullmatch(r"[A-Za-z0-9._-]{1,120}\.json", nombre):
            raise SystemExit("--salida: solo un nombre de archivo .json")
        destino = EN.dir_intercambio() / nombre
        destino.parent.mkdir(parents=True, exist_ok=True)
        destino.write_text(json.dumps(obj, ensure_ascii=False, indent=2, default=str) + "\n", encoding="utf-8")
        _log(f"métricas: {destino.name}")


def _tareas(v: str) -> list[str]:
    return list(E.TAREAS) if v == "todas" else [v]


def _fuentes(v: str) -> list[str]:
    lista = sorted({x.strip() for x in v.split(",") if x.strip()})
    if not lista or set(lista) - set(E.PRIORIDAD):
        raise argparse.ArgumentTypeError("fuentes válidas: usuario, regla, llm")
    return lista


def _exponente(v: str) -> float:
    x = float(v)
    if not 0.0 <= x <= 1.0:
        raise argparse.ArgumentTypeError("--equilibrar va de 0 a 1")
    return x


def _pesos(a) -> dict:
    return {"usuario": a.peso_usuario, "regla": a.peso_regla, "llm": a.peso_llm}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="mailhub_ml", description="Clasificador clásico entrenable y guía por párrafos (#976)")
    sub = p.add_subparsers(dest="orden", required=True)

    def comunes(s, todas=True):
        s.add_argument("--tarea", choices=[*E.TAREAS, *(["todas"] if todas else [])], required=True)
        s.add_argument("--peso-usuario", type=float, default=E.PESOS["usuario"])
        s.add_argument("--peso-regla", type=float, default=E.PESOS["regla"])
        s.add_argument("--peso-llm", type=float, default=E.PESOS["llm"])
        s.add_argument("--fuentes", type=_fuentes, help="fuentes de etiquetas separadas por comas (usuario,regla,llm); por defecto todas")
        s.add_argument("--salida", help="nombre de un .json en la carpeta de intercambio con las métricas")

    for nombre in ("entrenar", "actualizar"):
        s = sub.add_parser(nombre)
        comunes(s)
        s.add_argument("--objetivo", type=float, default=0.95, help="acuerdo mínimo en calibración para la confianza alta")
        s.add_argument("--equilibrar", type=_exponente, default=None,
                       help="0-1: pondera cada clase por (n mayor / n clase)^E (tope 10) para que las minoritarias no colapsen "
                            "en la mayoritaria; entrenar: 0 por defecto; actualizar: el de la versión activa")
        g = s.add_mutually_exclusive_group()
        g.add_argument("--activar", dest="activar", action="store_const", const=True, default=None)
        g.add_argument("--no-activar", dest="activar", action="store_const", const=False)
    s = sub.add_parser("evaluar")
    comunes(s)
    s.add_argument("--version")
    s = sub.add_parser("predecir")
    comunes(s)
    s.add_argument("--sombra", action="store_true", help="guarda las predicciones en mail.ml_predicciones")
    s.add_argument("--alcance", choices=["clasificados", "sin-etiqueta", "todos"], default="clasificados")
    s.add_argument("--limite", type=int, default=20000)
    s = sub.add_parser("importar-etiquetas")
    s.add_argument("archivo", help="nombre del CSV en la carpeta de intercambio")
    s.add_argument("--tarea", choices=E.TAREAS)
    s = sub.add_parser("exportar-dudosos")
    s.add_argument("--tarea", choices=E.TAREAS, required=True)
    s.add_argument("--n", type=int, default=50)
    s = sub.add_parser("modelos")
    s.add_argument("--tarea", choices=E.TAREAS)
    s = sub.add_parser("activar")
    s.add_argument("version")
    s = sub.add_parser("guia")
    s.add_argument("--cuenta", type=int, required=True)
    s.add_argument("--tema", default="magia")
    s.add_argument("--max-piezas", type=int, default=26)
    s.add_argument("--sin-llm", action="store_true")
    s.add_argument("--prompt", default="gcl-v2")
    s.add_argument("--modelo", default="qwen3.5:4b")
    s.add_argument("--ollama", default="http://ollama:11434")
    s.add_argument("--carpeta", default="/informes")
    s.add_argument("--metricas", help="nombre de un .json en la carpeta de intercambio")
    a = p.parse_args(argv)

    if a.orden == "guia":
        from .guia.main import ejecutar
        a.max_piezas = min(40, max(6, a.max_piezas))
        _salida(ejecutar(a, log=_log), a.metricas)
        return 0
    if a.orden in ("entrenar", "actualizar"):
        con = conectar(solo_lectura=False)
        res = []
        for t in _tareas(a.tarea):
            if a.orden == "entrenar":
                res.append(EN.entrenar(con, t, objetivo=a.objetivo, pesos=_pesos(a), activar=a.activar, fuentes=a.fuentes,
                                       equilibrar=a.equilibrar or 0.0, log=_log))
            else:
                res.append(EN.actualizar(con, t, objetivo=a.objetivo, pesos=_pesos(a), activar=a.activar, fuentes=a.fuentes,
                                         equilibrar=a.equilibrar, log=_log))
        _salida(res if len(res) > 1 else res[0], a.salida)
    elif a.orden == "evaluar":
        con = conectar(solo_lectura=True)
        res = [EN.evaluar(con, t, a.version, pesos=_pesos(a), fuentes=a.fuentes) for t in _tareas(a.tarea)]
        _salida(res if len(res) > 1 else res[0], a.salida)
    elif a.orden == "predecir":
        con = conectar(solo_lectura=not a.sombra)
        res = [EN.predecir(con, t, a.alcance, max(1, min(a.limite, 200000)), a.sombra, log=_log) for t in _tareas(a.tarea)]
        _salida(res if len(res) > 1 else res[0], a.salida)
    elif a.orden == "importar-etiquetas":
        nombre = Path(a.archivo).name
        ruta = EN.dir_intercambio() / nombre
        if not ruta.is_file() or ruta.stat().st_size > 20 * 1024 * 1024:
            raise SystemExit("el CSV no está en la carpeta de intercambio o pasa de 20 MB")
        filas, descartes = E.leer_csv(ruta.read_text(encoding="utf-8-sig", errors="replace"), a.tarea)
        con = conectar(solo_lectura=False)
        st = E.importar(con, filas)
        for k, v in descartes.items():
            st["descartes"][k] = st["descartes"].get(k, 0) + v
        _salida({"orden": "importar-etiquetas", "archivo": nombre, **st}, None)
    elif a.orden == "exportar-dudosos":
        con = conectar(solo_lectura=True)
        _salida(EN.exportar_dudosos(con, a.tarea, max(1, min(a.n, 5000))), None)
    elif a.orden == "modelos":
        con = conectar(solo_lectura=True)
        _salida(R.listar(con, a.tarea), None)
    elif a.orden == "activar":
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,59}", a.version):
            raise SystemExit("versión no válida")
        con = conectar(solo_lectura=False)
        _salida(R.activar(con, a.version), None)
    return 0
