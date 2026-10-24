"""Conexión a Postgres con el rol mail_ml (migración 063): lectura de lo necesario y escritura solo en sus tablas.

La clave llega como secret de compose (/run/secrets/ml_db_password, desde ML_DB_PASSWORD de .env) y nunca se escribe en
la salida. Las órdenes que solo leen abren la sesión en modo READ ONLY.
"""

from __future__ import annotations

import os
from pathlib import Path

import psycopg
from psycopg.rows import dict_row


def _clave() -> str:
    ruta = Path(os.environ.get("ML_DB_PASSWORD_FILE", "/run/secrets/ml_db_password"))
    if ruta.is_file():
        return ruta.read_text(encoding="utf-8").strip()
    clave = os.environ.get("ML_DB_PASSWORD", "")
    if not clave:
        raise SystemExit("falta la clave de mail_ml: ejecuta antes .\\scripts\\ml.ps1 -Preparar")
    return clave


def conectar(solo_lectura: bool = True, timeout_s: int = 900) -> psycopg.Connection:
    con = psycopg.connect(host=os.environ.get("ML_DB_HOST", "postgres"), port=int(os.environ.get("ML_DB_PORT", "5432")),
                          dbname=os.environ.get("ML_DB_NAME", "mailhub"), user=os.environ.get("ML_DB_USER", "mail_ml"),
                          password=_clave(), application_name="mailhub-ml", connect_timeout=15, row_factory=dict_row)
    with con.cursor() as cur:
        cur.execute(f"SET statement_timeout = '{int(timeout_s)}s'")
        if solo_lectura:
            cur.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
    con.commit()
    return con


def filas(con: psycopg.Connection, sql: str, params=None) -> list[dict]:
    with con.cursor() as cur:
        cur.execute(sql, params)
        res = cur.fetchall()
    con.commit()
    return res


def valor(con: psycopg.Connection, sql: str, params=None):
    with con.cursor() as cur:
        cur.execute(sql, params)
        r = cur.fetchone()
    con.commit()
    return None if r is None else next(iter(r.values()))
