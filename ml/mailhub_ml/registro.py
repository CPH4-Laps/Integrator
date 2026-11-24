"""Versionado de modelos: fila en mail.ml_modelos (fecha, datos usados, métricas, sha256) y artefacto joblib en la carpeta
local ML_MODELOS_DIR (C:\\Code\\Davi\\ml-mailhub\\modelos en el anfitrión, fuera de git). Antes de cargar un artefacto
se comprueba su sha256 contra la base: un archivo cambiado no se carga.

El artefacto contiene el vocabulario con hash, los pesos y el índice kNN (embeddings y etiquetas de correos): es dato
derivado del correo del usuario y no sale de la máquina.
"""

from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import joblib
from psycopg.types.json import Jsonb

FAMILIA = "cls-v1"
CONSERVAR_ARTEFACTOS = 10


def ahora_local() -> datetime:
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo(os.environ.get("TZ", "America/Bogota")))
    except Exception:  # noqa: BLE001 - sin base de zonas: Bogotá es UTC-5 todo el año
        return datetime.now(timezone(timedelta(hours=-5)))


def dir_modelos() -> Path:
    return Path(os.environ.get("ML_MODELOS_DIR", "/datos/modelos"))


def sha256(ruta: Path) -> str:
    h = hashlib.sha256()
    with ruta.open("rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def nueva_version(tarea: str) -> str:
    return f"{tarea}-{ahora_local().strftime('%Y%m%d-%H%M%S')}"


def guardar(con, modelo, version: str, padre: str | None, datos: dict, parametros: dict, metricas: dict, activar: bool) -> dict:
    carpeta = dir_modelos() / modelo.tarea
    carpeta.mkdir(parents=True, exist_ok=True)
    ruta = carpeta / f"{version}.joblib"
    joblib.dump(modelo, ruta, compress=3)
    firma, tam = sha256(ruta), ruta.stat().st_size
    with con.cursor() as cur:
        cur.execute("""INSERT INTO mail.ml_modelos (version, tarea, familia, padre, artefacto, sha256, bytes, n_entrenamiento,
                              n_calibracion, n_validacion, fuentes, datos_hasta, parametros, metricas)
                       VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                    (version, modelo.tarea, FAMILIA, padre, ruta.name, firma, tam, datos["n_entrenamiento"], datos["n_calibracion"],
                     datos["n_validacion"], Jsonb(datos["fuentes"]), datos.get("datos_hasta"), Jsonb(parametros), Jsonb(metricas)))
        if activar:
            cur.execute("SELECT mail.ml_activar(%s)", (version,))
    con.commit()
    limpiar_artefactos(con, modelo.tarea)
    return {"version": version, "artefacto": ruta.name, "bytes": tam, "sha256": firma, "activo": activar}


def activo(con, tarea: str) -> dict | None:
    from .bd import filas
    r = filas(con, "SELECT * FROM mail.ml_modelos WHERE tarea = %s AND activo", (tarea,))
    return r[0] if r else None


def fila(con, version: str) -> dict | None:
    from .bd import filas
    r = filas(con, "SELECT * FROM mail.ml_modelos WHERE version = %s", (version,))
    return r[0] if r else None


def cargar(con, version: str):
    f = fila(con, version)
    if not f:
        raise SystemExit(f"no existe la versión {version}")
    ruta = dir_modelos() / f["tarea"] / f["artefacto"]
    if not ruta.is_file():
        raise SystemExit(f"falta el artefacto de {version} en la carpeta de modelos")
    if sha256(ruta) != f["sha256"]:
        raise SystemExit(f"el artefacto de {version} no coincide con su sha256 en mail.ml_modelos: no se carga")
    return joblib.load(ruta), f


def activar(con, version: str) -> dict:
    f = fila(con, version)
    if not f:
        raise SystemExit(f"no existe la versión {version}")
    if not (dir_modelos() / f["tarea"] / f["artefacto"]).is_file():
        raise SystemExit(f"falta el artefacto de {version}: no se puede activar")
    with con.cursor() as cur:
        cur.execute("SELECT mail.ml_activar(%s)", (version,))
    con.commit()
    return {"activada": version, "tarea": f["tarea"]}


def listar(con, tarea: str | None = None) -> list[dict]:
    from .bd import filas
    res = []
    for f in filas(con, """SELECT version, tarea, familia, creado, activo, padre, bytes, n_entrenamiento, n_validacion, fuentes,
                                  metricas->'validacion'->>'acuerdo_pct' AS acuerdo_pct,
                                  metricas->'validacion'->>'confianza_alta_cobertura_pct' AS cobertura_pct
                             FROM mail.ml_modelos WHERE %(t)s::text IS NULL OR tarea = %(t)s ORDER BY tarea, creado DESC""", {"t": tarea}):
        f["creado"] = f["creado"].isoformat(timespec="minutes")
        f["artefacto_presente"] = (dir_modelos() / f["tarea"] / f"{f['version']}.joblib").is_file()
        res.append(f)
    return res


def limpiar_artefactos(con, tarea: str) -> int:
    """Borra los artefactos de versiones inactivas más allá de las CONSERVAR_ARTEFACTOS más recientes (la fila queda)."""
    from .bd import filas
    viejas = filas(con, """SELECT artefacto FROM mail.ml_modelos WHERE tarea = %s AND NOT activo
                            ORDER BY creado DESC OFFSET %s""", (tarea, CONSERVAR_ARTEFACTOS))
    n = 0
    for v in viejas:
        ruta = dir_modelos() / tarea / v["artefacto"]
        if ruta.is_file():
            ruta.unlink()
            n += 1
    return n


def resumen_json(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, default=str)
