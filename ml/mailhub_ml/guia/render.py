"""Render de la guía v2 a Markdown, HTML (escapado) y CSV de flashcards para Anki. Solo para la carpeta local de informes."""

from __future__ import annotations

import os
import re


def md(t) -> str:
    return re.sub(r"([\\`*_{}\[\]<>|#])", r"\\\1", re.sub(r"\s+", " ", "" if t is None else str(t))).strip()


def html(t) -> str:
    return ("" if t is None else str(t)).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;").replace("'", "&#39;")


def csv_campo(t) -> str:
    return '"' + ("" if t is None else str(t)).replace('"', '""') + '"'


# La copia guardada en mailhub (visor /correo/<id> del panel, #981), nunca el correo en Gmail u Outlook: muchos se borran
# del buzón. MAILHUB_PANEL_URL cambia el panel (por defecto el local, puerto 5680).
_PANEL = os.environ.get("MAILHUB_PANEL_URL", "")
PANEL_URL = _PANEL if re.fullmatch(r"https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?", _PANEL) else "http://127.0.0.1:5680"


def enlace_correo(c) -> str | None:
    if c and re.fullmatch(r"[0-9]{1,18}", str(c.get("id") or "")):
        return f"{PANEL_URL}/correo/{c['id']}"
    return None


def minutos(ms) -> str:
    return f"{(ms or 0) / 60000:.1f}"


def render(secciones, res, por_id, comp, fecha_txt, nombre_tema, cuenta, tema, modelo, prompt_version) -> dict:
    titulo = f"Guía de estudio v2 (pipeline clásico): {nombre_tema} · cuenta #{cuenta} ({fecha_txt})"
    nota = (f"Prototipo en sombra (#976): {comp['ahora']['correos']} correos procesados en tu máquina sin enviar nada a la nube. "
            "El grueso lo hace un pipeline clásico en Python (deduplicación, reglas, léxico del tema, agrupación y resumen extractivo); "
            f"el LLM local ({modelo}, prompt {prompt_version}) solo redacta {len(secciones)} secciones a partir de {len(res['piezas'])} piezas. "
            "Cada idea lleva una cita literal verificada: compárala con el correo original.")
    M, H = [f"# {titulo}", "", nota, ""], []
    H.append('<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">')
    H.append(f"<title>{html(titulo)}</title><style>body{{font-family:system-ui,Segoe UI,sans-serif;max-width:1000px;margin:0 auto;padding:1rem 1.5rem;line-height:1.5;color:#1f2328}}"
             "table{border-collapse:collapse;width:100%;margin:.5rem 0}th,td{border:1px solid #d0d7de;padding:.3rem .5rem;text-align:left;vertical-align:top}th{background:#f6f8fa}"
             ".nota{color:#57606a;font-size:.9em}blockquote{border-left:3px solid #d0d7de;margin:.3rem 0;padding:.1rem .8rem;color:#3d444d}section{border-top:1px solid #d0d7de;margin-top:1.5rem}details{margin:.3rem 0}summary{cursor:pointer}"
             f'</style></head><body><h1>{html(titulo)}</h1><p class="nota">{html(nota)}</p>')

    m = res["metricas"]
    a, h = comp["antes"], comp["ahora"]
    tabla = [
        ("Correos del tema en la cuenta", a["correos"], h["correos"]),
        ("Correos enviados al LLM uno a uno", a["correos_llm"], 0),
        ("Llamadas al LLM", a["llamadas"], h["llamadas"]),
        ("Tiempo de LLM (min)", minutos(a["ms_llm"]), minutos(h["ms_llm"])),
        ("Tiempo total del pipeline (min)", a["total_txt"], minutos(h["ms_total"])),
        ("Material útil que llega a la guía", f"{a['utiles']} correos educativos", f"{len(res['piezas'])} piezas de {m.get('correos_en_piezas', 0)} correos"),
        ("Conceptos en la guía", a["conceptos"], m.get("conceptos_en_guia", 0)),
    ]
    M += ["## Comparación con la guía anterior", "", "| Medida | Antes (est-v4 correo a correo) | Ahora (clásico + redacción) |", "|---|---|---|",
          *[f"| {x} | {y} | {z} |" for x, y, z in tabla], ""]
    H.append("<section><h2>Comparación con la guía anterior</h2><table><tr><th>Medida</th><th>Antes (est-v4 correo a correo)</th><th>Ahora (clásico + redacción)</th></tr>")
    H += [f"<tr><td>{html(x)}</td><td>{html(y)}</td><td>{html(z)}</td></tr>" for x, y, z in tabla]
    H.append("</table>")
    embudo = [
        ("Correos tras quitar casi duplicados", f"{m['correos_unicos']} de {m['correos']}"),
        ("Párrafos totales / de contenido / tras dedupe / tras filtros de tema",
         f"{m['parrafos']} / {m['parrafos_contenido']} / {m['parrafos_tras_dedupe']} / {m['parrafos_tras_filtros']}"),
        ("Descartes por motivo", ", ".join(f"{k} {v}" for k, v in sorted(m["motivos_descarte"].items(), key=lambda x: -x[1]))),
        ("Párrafos resueltos sin LLM con confianza alta", f"{m['pct_sin_llm']} %"),
        ("Conceptos detectados / en la guía", f"{m.get('conceptos_detectados', 0)} / {m.get('conceptos_en_guia', 0)}"),
        ("Términos del tema presentes en los párrafos / en las piezas", f"{m.get('terminos_tema_en_parrafos', 0)} / {m.get('terminos_tema_en_piezas', 0)}"),
    ]
    M += ["### Embudo del pipeline", "", "| Paso | Resultado |", "|---|---|", *[f"| {k} | {md(v)} |" for k, v in embudo], ""]
    H.append("<h3>Embudo del pipeline</h3><table><tr><th>Paso</th><th>Resultado</th></tr>")
    H += [f"<tr><td>{html(k)}</td><td>{html(v)}</td></tr>" for k, v in embudo]
    H.append("</table></section>")

    grupos = res["grupos"]
    M += ["## Mapa de conceptos", "", "| # | Concepto | Párrafos | Correos | Piezas |", "|---|---|---|---|---|"]
    M += [f"| {i + 1} | [{md(s['titulo'])}](#concepto-{i + 1}) | {grupos[i]['tam']} | {grupos[i]['correos']} | {len(grupos[i]['piezas'])} |" for i, s in enumerate(secciones)]
    M.append("")
    H.append("<section><h2>Mapa de conceptos</h2><table><tr><th>#</th><th>Concepto</th><th>Párrafos</th><th>Correos</th><th>Piezas</th></tr>")
    H += [f'<tr><td>{i + 1}</td><td><a href="#concepto-{i + 1}">{html(s["titulo"])}</a></td><td>{grupos[i]["tam"]}</td><td>{grupos[i]["correos"]}</td><td>{len(grupos[i]["piezas"])}</td></tr>'
          for i, s in enumerate(secciones)]
    H.append("</table></section>")

    flash = []
    for i, s in enumerate(secciones):
        g = grupos[i]
        M += [f'<a id="concepto-{i + 1}"></a>', f"## {i + 1}. {md(s['titulo'])}", "", f"Términos frecuentes: {md(', '.join(g['terminos']))}.", ""]
        H.append(f'<section id="concepto-{i + 1}"><h2>{i + 1}. {html(s["titulo"])}</h2><p class="nota">Términos frecuentes: {html(", ".join(g["terminos"]))}.</p>')
        if s.get("que_aprender"):
            M += [f"**Qué aprender.** {md(s['que_aprender'])}", ""]
            H.append(f"<p><strong>Qué aprender.</strong> {html(s['que_aprender'])}</p>")
        if s.get("ideas"):
            M += ["**Ideas clave**", "", *[f"- {md(x['idea'])} (pieza {x['pieza']}: «{md(x['cita'])}»)" for x in s["ideas"]], ""]
            H.append("<h3>Ideas clave</h3><ul>")
            H += [f'<li>{html(x["idea"])} <span class="nota">(pieza {x["pieza"]}: «{html(x["cita"])}»)</span></li>' for x in s["ideas"]]
            H.append("</ul>")
        if s.get("ejercicios"):
            M += ["**Práctica**", "", *[f"- {md(x['ejercicio'])} (pieza {x['pieza']})" for x in s["ejercicios"]], ""]
            H.append("<h3>Práctica</h3><ul>")
            H += [f'<li>{html(x["ejercicio"])} <span class="nota">(pieza {x["pieza"]})</span></li>' for x in s["ejercicios"]]
            H.append("</ul>")
        M += ["**Fragmentos representativos** (extraídos tal cual del correo)", ""]
        H.append('<h3>Fragmentos representativos</h3><p class="nota">Extraídos tal cual del correo por centralidad (TextRank).</p>')
        for p in g["piezas"]:
            c = por_id.get(p["correo"])
            url = enlace_correo(c)
            extra = (c or {}).get("fecha", "") + (f", se repite en {p['copias']} correos" if p["copias"] > 1 else "")
            M.append(f"{p['n']}. {md(p['texto'])} ({extra}{f', [correo]({url})' if url else ''})")
            enlace = f', <a href="{html(url)}" rel="noopener noreferrer" target="_blank">correo</a>' if url else ""
            H.append(f'<blockquote><strong>{p["n"]}.</strong> {html(p["texto"])} <span class="nota">({html(extra)}{enlace})</span></blockquote>')
        M.append("")
        if s.get("flashcards"):
            M += ["**Flashcards**", ""]
            for k, x in enumerate(s["flashcards"]):
                M += [f"{k + 1}. {md(x['pregunta'])}", f"   - Respuesta: {md(x['respuesta'])}"]
            M.append("")
            H.append("<h3>Flashcards</h3>")
            H += [f"<details><summary>{html(x['pregunta'])}</summary><p>{html(x['respuesta'])}</p></details>" for x in s["flashcards"]]
            flash += [(x["pregunta"], x["respuesta"], f"mailhub-guia-v2 concepto-{i + 1}") for x in s["flashcards"]]
        H.append("</section>")
    notas = [
        "Cómo se hizo: correos casi idénticos fuera (SimHash + Jaccard); párrafos con saludos, pies, bajas, avisos legales, seguimiento, "
        "reenvíos o venta fuera por reglas (incluidos los patrones de `mail.promo_patterns`); párrafos que se repiten en muchos correos tratados "
        "como plantilla; puntuación por tema con el léxico de `tema-asig-v3` (BM25 + términos) y señales didácticas; k-means sobre TF-IDF para "
        "agrupar conceptos y TextRank para elegir frases.",
        "Lo que escribe el LLM (títulos, «qué aprender», ideas, prácticas y flashcards) es síntesis de un modelo de 4B: verifica cada idea con su cita y el fragmento.",
        "No cambia nada en mailhub: ni etiquetas, ni categorías, ni temas. La base se lee en modo solo lectura.",
        f"Regenerar: `.\\scripts\\guia-clasica.ps1 -Cuenta {cuenta} -Tema {tema}` (con `-SinLlm` solo la parte clásica).",
    ]
    M += ["## Notas y límites", "", *[f"- {n}" for n in notas], ""]
    H.append("<section><h2>Notas y límites</h2><ul>")
    H += ["<li>" + re.sub(r"`([^`]+)`", r"<code>\1</code>", html(n)) + "</li>" for n in notas]
    H.append("</ul></section></body></html>")
    csv_txt = "\n".join(["#separator:comma", "#html:false", "#tags column:3", *[",".join(csv_campo(v) for v in f) for f in flash]]) + "\n"
    return {"md": "\n".join(M), "html": "\n".join(H), "csv": csv_txt}
