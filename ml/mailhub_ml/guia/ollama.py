"""Acceso cooperativo al Ollama local para la redacción final de la guía.

El contenedor ml está en la red interna ollama_net y habla directamente con http://ollama:11434, de una petición en una.
Antes de cada petición:
  * cede mientras el lease taxonomia (17), interesantes (16) u orquestador_lotes (13) esté vigente;
  * cede mientras Ollama tenga cargado otro modelo u otro num_ctx (no provoca recargas: mismo modelo y num_ctx 8192
    que 16/17).
El candado C:\\Code\\Davi\\ollama-en-uso.txt lo gestiona scripts\\ml.ps1 en el anfitrión (el contenedor no ve esa
carpeta): espera al de otro proceso no cooperativo vigente y nunca sobrescribe el de un proceso cooperativo.
Solo registra estados y conteos: nunca el contenido.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request


class Cliente:
    def __init__(self, url: str = "http://ollama:11434", modelo: str = "qwen3.5:4b", num_ctx: int = 8192, leases=lambda: {},
                 log=print, pausa_s: float = 8, espera_max_s: float = 6 * 3600, sondeo_s: float = 15, dormir=time.sleep):
        self.url, self.modelo, self.num_ctx, self.leases, self.log = url.rstrip("/"), modelo, num_ctx, leases, log
        self.pausa_s, self.espera_max_s, self.sondeo_s, self.dormir = pausa_s, espera_max_s, sondeo_s, dormir
        self.st = {"peticiones": 0, "esperas": 0, "espera_s": 0.0, "motivos": {}, "tokens": 0, "eval_ns": 0, "cargas": 0, "ms": 0}
        self.ultima_fin = 0.0

    def pedir(self, ruta: str, cuerpo=None, timeout: float = 420) -> dict:
        datos = json.dumps(cuerpo).encode() if cuerpo is not None else None
        req = urllib.request.Request(self.url + ruta, data=datos, method="POST" if cuerpo is not None else "GET",
                                     headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:  # nosemgrep: dynamic-urllib-use-detected (URL fija de la red interna)
                return {"ok": True, "status": r.status, "data": json.loads(r.read().decode("utf-8") or "null")}
        except urllib.error.HTTPError as e:
            return {"ok": False, "status": e.code, "error": e.read()[:200].decode("utf-8", "replace")}
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
            return {"ok": False, "status": 0, "error": str(e)[:200]}

    def motivo(self):
        try:
            lz = self.leases() or {}
        except Exception:  # noqa: BLE001 - cualquier fallo al leer leases = no hay turno
            return "leases_ilegibles"
        if lz.get("taxonomia"):
            return "lease_17"
        if lz.get("interesantes"):
            return "lease_16"
        if lz.get("orquestador_lotes"):
            return "lease_13"
        ps = self.pedir("/api/ps", timeout=30)
        if not ps["ok"]:
            return "ollama_ps_ilegible"
        for m in (ps.get("data") or {}).get("models") or []:
            nombre = m.get("name") or m.get("model")
            if nombre != self.modelo or (m.get("context_length") is not None and m.get("context_length") != self.num_ctx):
                return "otro_modelo_cargado"
        return None

    def esperar_turno(self):
        falta = self.ultima_fin + self.pausa_s - time.monotonic()
        if self.ultima_fin and falta > 0:
            self.dormir(falta)
        t0 = time.monotonic()
        ultimo, ultimo_log = None, 0.0
        while True:
            m = self.motivo()
            if not m:
                break
            if time.monotonic() - t0 > self.espera_max_s:
                raise RuntimeError(f"sin turno en Ollama tras {round(self.espera_max_s / 60)} min ({m})")
            self.st["motivos"][m] = self.st["motivos"].get(m, 0) + 1
            if m != ultimo or time.monotonic() - ultimo_log > 120:
                self.log(f"[turno {time.strftime('%H:%M:%S')}] espero ({m})")
                ultimo, ultimo_log = m, time.monotonic()
            self.dormir(self.sondeo_s)
        espera = time.monotonic() - t0
        if espera > 7:
            self.st["esperas"] += 1
            self.st["espera_s"] += espera
            self.log(f"[turno {time.strftime('%H:%M:%S')}] sigo tras {round(espera)} s")

    def chat(self, sistema: str, usuario: str, esquema: dict, temperature: float = 0.1, num_predict: int = 1400) -> dict:
        """Chat con salida por esquema: think false, sin herramientas, mismo num_ctx que producción."""
        self.esperar_turno()
        t = time.monotonic()
        r = self.pedir("/api/chat", {
            "model": self.modelo, "think": False, "stream": False, "keep_alive": "2m", "format": esquema,
            "messages": [{"role": "system", "content": sistema}, {"role": "user", "content": usuario}],
            "options": {"temperature": temperature, "num_ctx": self.num_ctx, "num_predict": num_predict},
        })
        self.ultima_fin = time.monotonic()
        self.st["peticiones"] += 1
        self.st["ms"] += int((self.ultima_fin - t) * 1000)
        if not r["ok"]:
            return {"ok": False, "error": f"HTTP {r['status']}: {str(r.get('error', ''))[:120]}"}
        d = r.get("data") or {}
        self.st["tokens"] += d.get("eval_count") or 0
        self.st["eval_ns"] += d.get("eval_duration") or 0
        if (d.get("load_duration") or 0) > 2e9:
            self.st["cargas"] += 1
        try:
            contenido = json.loads(str((d.get("message") or {}).get("content") or ""))
        except ValueError:
            contenido = None
        return {"ok": True, "json": contenido, "done": d.get("done_reason"), "tokens": d.get("eval_count") or 0}
