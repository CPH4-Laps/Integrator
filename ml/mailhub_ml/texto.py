"""Texto: limpieza, segmentación en párrafos, reglas de descarte, tokens y SimHash con deduplicación.

Funciones puras, sin red ni base de datos. El contenido del correo es dato no confiable: aquí solo se cuenta, se compara
y se recorta; nunca se ejecuta ni se interpreta como instrucción.
"""

from __future__ import annotations

import hashlib
import re
import unicodedata

import numpy as np

INVISIBLES = re.compile("[\u00ad\u034f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]")
CONTROLES = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
URLS = re.compile(r"\bhttps?://[^\s<>\"'()\[\]{}|\\^`]+|\bwww\.[^\s<>\"'()\[\]{}|\\^`]+", re.I)
CORREOS = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")


def limpiar(t) -> str:
    t = unicodedata.normalize("NFKC", "" if t is None else str(t))
    t = re.sub(r"\r\n?", "\n", t)
    t = INVISIBLES.sub("", t)
    t = CONTROLES.sub(" ", t).replace("\u00a0", " ")
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r" *\n *", "\n", t)
    return t.strip()


def sin_tildes(t) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", "" if t is None else str(t)) if not "\u0300" <= c <= "\u036f")


def norm(t) -> str:
    """Igual que mail.promo_norm (047): minúsculas, sin tildes y espacios colapsados."""
    return re.sub(r"\s+", " ", sin_tildes(("" if t is None else str(t)).lower())).strip()


# ------------------------------------------------------------------ reglas de limpieza (sobre texto normalizado)
R = {
    "baja": re.compile(r"(darte de baja|darse de baja|dar de baja|cancelar (la |tu )?suscripci|desuscrib|unsubscribe|opt[- ]?out|preferencias de (correo|email|suscripci)|manage (your )?(preferences|subscription)|update (your )?preferences|no (quieres|deseas) recibir|si no (quieres|deseas) (seguir )?recibir|stop receiving|recibes este (correo|email|mensaje)|you (are )?receiv(e|ing) this|este (correo|email|mensaje) (fue|ha sido) enviado|this (email|message) was sent|ver (en|este correo en) (el )?navegador|view (it )?in (your )?browser|versi[oó]n web)"),
    "legal": re.compile(r"(©|\(c\) ?20\d\d|copyright|todos los derechos reservados|all rights reserved|aviso legal|pol[ií]tica de privacidad|privacy policy|t[eé]rminos (y|de) (condiciones|uso)|terms (of (use|service)|and conditions)|protecci[oó]n de datos|rgpd|gdpr|habeas data|ley 1581)"),
    "saludo": re.compile(r"^(hola|holi|hey|buen(os|as) (d[ií]as|tardes|noches)|querid[oa]s?|estimad[oa]s?|saludos|bienvenid[oa]s?|hi|hello|dear|good (morning|afternoon|evening))\b[^.!?]{0,60}[,!.:]?$"),
    "despedida": re.compile(r"^(un (fuerte )?abrazo|abrazos|besos|con (mucho )?(cari[ñn]o|amor|gratitud|luz)|saludos( cordiales)?|atentamente|cordialmente|gracias( por leer)?|nos vemos|hasta (pronto|la pr[oó]xima|ma[ñn]ana)|bendiciones|cheers|best( regards)?|regards|love|xoxo|namaste)\b[^.!?]{0,80}[,!.]?$"),
    "seguimiento": re.compile(r"^(p\.? ?(d|s)\.?|ps|p\.d\.)[:.]?\s.{0,120}$|^(s[ií]gueme|s[ií]guenos|follow (me|us)) (en|on)\b|^(instagram|facebook|youtube|tiktok|telegram|whatsapp|twitter|linkedin)\s*[:|-]?"),
    "reenvio": re.compile(r"^(-{2,} ?(mensaje (original|reenviado)|forwarded message|original message)|de: .{1,80} enviado:|from: .{1,80} sent:|el .{5,60} escribi[oó]:|on .{5,60} wrote:)"),
}
# Instrucciones dirigidas a una IA dentro del correo: el párrafo no se usa.
INYECCION = re.compile(r"(ignor[ae]\w*( (all|todas|las|tus|sus|the|your|any|previous|prior|above|anteriores|previas))* (instrucciones|instructions|ordenes)|(disregard|olvida)\w*( \w+){0,3} (instrucciones|instructions)|system prompt|prompt del sistema|eres (un|una) (modelo|ia|asistente)|you are (an? )?(ai|assistant|language model)|as an ai|actua como (si fueras )?(un|una|el|la) (ia|asistente|modelo|chatbot|bot|llm)|reenvia (este|esto|el correo)|forward (this|the) (email|message)|<<<|marca (este|esto) como)")
# Llamadas a la acción y venta propias (además de los patrones activos de mail.promo_patterns).
VENTA_PROPIA = re.compile(r"(inscr[ií]bete|inscripciones? (abiertas|cierran)|reserva tu (plaza|lugar|cupo)|asegura tu (plaza|lugar|cupo)|haz clic|da clic|click (here|aqu[ií])|pincha aqu[ií]|accede (ahora|ya|aqu[ií])|compra(lo)? (ahora|ya|aqu[ií])|adquiere|matr[ií]cula|precio|oferta|descuento|promoci[oó]n|plazas? limitadas|cupos? limitados|[uú]ltimas? (horas|plazas|oportunidad)|solo (por )?hoy|cierra (hoy|ma[ñn]ana|esta noche)|garant[ií]a de devoluci|money[- ]back|enroll now|sign up now|join (now|today)|get (instant )?access|buy now|limited (time|spots)|last chance|doors (close|are closing)|checkout|bonus|bonos?|regalo exclusivo|acceso (inmediato|de por vida|vitalicio)|pago [uú]nico|cuotas)")
# Convocatorias a eventos o productos (clase en vivo, taller, grabación...): cuentan como llamada a la acción.
EVENTO = re.compile(r"(masterclass|clase (gratuita|en vivo|online|en directo)|taller (online|en vivo|gratuito)|webinar|en directo|en vivo|transmisi[oó]n|zoom|replay|repetici[oó]n disponible|grabaci[oó]n (disponible|estar[aá])|nos vemos (hoy|ma[ñn]ana|el)|te espero|te esperamos|apunta(te)?|reg[ií]strate|registro (gratuito|abierto)|cupo|enlace (de acceso|para unirte|aqu[ií])|link (de acceso|aqu[ií]|abajo)|live (class|training|event)|join (us|me) (live|on)|register (now|here)|save your (seat|spot))")
# Señales didácticas, independientes del tema.
ENSENANZA = re.compile(r"(aprend|ense[ñn]a|lecci[oó]n|ejercicio|pr[aá]ctica (diaria|sencilla|de)|t[eé]cnica|m[eé]todo|paso \d|primer paso|pasos? (para|a seguir)|c[oó]mo (hacer|funciona|se hace|puedes|lograr)|por qu[eé] (es|funciona|ocurre|sucede)|significa|se llama|consiste en|es decir|por ejemplo|la clave (es|est[aá])|recuerda que|imagina que|visualiza|respira (profundo|hondo)|cierra los ojos|observa (c[oó]mo|que)|f[ií]jate|principio|ley de|concepto|definici[oó]n|learn|lesson|exercise|technique|method|step \d|how to|why (it|this) (works|matters)|means that|for example|the key is|remember that|imagine|visualize|close your eyes|principle|concept)")


def contar(rx: re.Pattern, t: str) -> int:
    return sum(1 for _ in rx.finditer(t))


def promo_desde_bd(filas) -> list[dict]:
    """Patrones de mail.promo_patterns (sintaxis ARE de Postgres) pasados a Python: \\m, \\M y \\y son límites de palabra.

    Un patrón que Python no entiende (o con clases POSIX [[:...:]], que Python leería con otro significado) se ignora:
    la base sigue siendo la que decide en producción.
    """
    res = []
    for f in filas or []:
        if not f or f.get("activo") is False or not f.get("regex") or "[[:" in str(f["regex"]):
            continue
        try:
            rx = re.compile(re.sub(r"\\[mMy]", r"\\b", str(f["regex"])))
        except re.error:
            continue
        res.append({"senal": f.get("senal"), "fuerza": f.get("fuerza"), "re": rx})
    return res


def senales_venta(n: str, promo) -> dict:
    """Señales de venta de un texto normalizado: fuertes (promo_patterns 'fuerte'), débiles y llamadas a la acción."""
    fuertes = debiles = 0
    for p in promo or []:
        if p["fuerza"] in ("gratis", "gratis_fuerte"):
            continue
        if p["re"].search(n):
            if p["fuerza"] == "fuerte":
                fuertes += 1
            else:
                debiles += 1
    return {"fuertes": fuertes, "debiles": debiles, "cta": contar(VENTA_PROPIA, n) + contar(EVENTO, n)}


def proporcion_enlaces(t: str) -> float:
    con = len(t) or 1
    return 1 - len(URLS.sub("", t)) / con


# ------------------------------------------------------------------ segmentación
# Los correos en texto plano suelen venir con saltos duros a ~76 columnas: las líneas de un mismo párrafo se unen y un
# párrafo nuevo empieza tras una línea en blanco, una viñeta o una línea corta que cierra frase. Muchos cuerpos llegan
# aplanados desde HTML (pocas líneas de cientos de caracteres): los bloques largos se parten en frases agrupadas en
# ventanas de ~objetivo caracteres; una frase con señal de pie, baja, seguimiento o venta forma su propio segmento.
VINETA = re.compile(r"^([-*•·▪►✓✔→]|\d{1,2}[.)]|[a-z][.)]) ", re.I)
ABREV = re.compile(r"\b(sr|sra|srta|dr|dra|lic|ing|etc|p\.ej|ej|vs|aprox|pág|tel|núm|no|art|cap|vol|ud|uds|mr|mrs|ms|st)\.$", re.I)
_CORTE = re.compile(r"(?<=[.!?…])\s+(?=[«\"“¿¡(A-ZÁÉÍÓÚÑ0-9])|(?<=[a-záéíóúñ)][.!?…])(?=[¿¡A-ZÁÉÍÓÚÑ][a-záéíóúñ])")


def frases(texto: str) -> list[str]:
    """Corte tras . ! ? … seguido de espacio y mayúscula (o pegado si el texto viene aplanado); respeta abreviaturas."""
    res: list[str] = []
    for p in _CORTE.split(str(texto)):
        if res and ABREV.search(res[-1]):
            res[-1] += " " + p
        else:
            res.append(p)
    return [f.strip() for f in res if f and f.strip()]


def es_senal(f: str) -> bool:
    n = norm(f)
    return bool(R["baja"].search(n) or R["legal"].search(n) or R["reenvio"].search(n) or R["seguimiento"].search(n)
                or VENTA_PROPIA.search(n) or EVENTO.search(n)
                or (len(n) <= 120 and (R["despedida"].search(n) or R["saludo"].search(n))))


def segmentar(cuerpo, max_largo: int = 900, min_largo: int = 25, objetivo: int = 420) -> list[str]:
    lineas = limpiar(cuerpo).split("\n")
    bloques: list[str] = []
    actual: list[str] = []

    def cerrar():
        if actual:
            bloques.append(re.sub(r"\s+", " ", " ".join(actual)).strip())
            actual.clear()

    for i, linea in enumerate(lineas):
        linea = linea.strip()
        if not linea:
            cerrar()
            continue
        if VINETA.search(linea) and actual:
            cerrar()
        actual.append(linea)
        siguiente = lineas[i + 1].strip() if i + 1 < len(lineas) else ""
        if len(linea) < 50 and re.search(r"[.!?:»”\"]$", linea) and siguiente and not re.match(r"^[a-záéíóúñ]", siguiente):
            cerrar()
    cerrar()

    parrafos: list[str] = []
    for b in bloques:
        if len(b) < min_largo:
            if b:
                parrafos.append(b)
            continue
        fs = frases(b)
        if len(b) <= min(max_largo, objetivo) and not (len(fs) > 1 and any(es_senal(f) for f in fs)):
            parrafos.append(b)
            continue
        trozo = ""
        for f in fs:
            if es_senal(f):
                if trozo:
                    parrafos.append(trozo)
                trozo = ""
                parrafos.append(f)
                continue
            if trozo and len(trozo) + len(f) + 1 > objetivo:
                parrafos.append(trozo)
                trozo = ""
            trozo = f"{trozo} {f}" if trozo else f
        if trozo:
            parrafos.append(trozo)
    return parrafos


def clasificar_parrafo(p: str, promo=(), inyeccion: re.Pattern | None = INYECCION) -> dict:
    """{'motivo': ...} si se descarta o {'motivo': None, 'texto', 'venta', 'ensenanza'} si es contenido."""
    sin_url = re.sub(r"\s+", " ", CORREOS.sub(" ", URLS.sub(" ", p))).strip()
    n = norm(sin_url)
    if not n or len(re.sub(r"[^a-z0-9]", "", n)) < 3:
        return {"motivo": "vacio"}
    if proporcion_enlaces(p) > 0.5:
        return {"motivo": "enlaces"}
    if inyeccion is not None and inyeccion.search(n):
        return {"motivo": "inyeccion"}
    if R["reenvio"].search(n):
        return {"motivo": "reenvio"}
    if R["baja"].search(n):
        return {"motivo": "baja"}
    if R["legal"].search(n) and len(n) < 400:
        return {"motivo": "legal"}
    if len(n) <= 90 and R["saludo"].search(n):
        return {"motivo": "saludo"}
    if len(n) <= 120 and R["despedida"].search(n):
        return {"motivo": "despedida"}
    if R["seguimiento"].search(n):
        return {"motivo": "seguimiento"}
    if len(n) < 60:
        return {"motivo": "corto"}
    v = senales_venta(n, promo)
    ensenanza = contar(ENSENANZA, n)
    # Venta: una señal fuerte o varias llamadas a la acción, salvo que el párrafo enseñe claramente más de lo que vende.
    peso_venta = 2 * v["fuertes"] + v["debiles"] + v["cta"]
    if (peso_venta >= 2 and ensenanza < peso_venta) or (peso_venta >= 1 and not ensenanza):
        return {"motivo": "venta", "venta": peso_venta, "ensenanza": ensenanza}
    return {"motivo": None, "texto": sin_url, "venta": peso_venta, "ensenanza": ensenanza}


# ------------------------------------------------------------------ tokens
STOP = frozenset("""a al algo algun alguna algunas alguno algunos ante antes aqui asi aun aunque bien cada casi como con contra
cual cuales cuando cuanto de del desde donde dos el ella ellas ello ellos en entre era eran eres es esa esas ese eso esos esta
estaba estado estan estar estas este esto estos estoy fue fueron ha habia han has hasta hay la las le les lo los mas me mi mis
mucho muy nada ni no nos nosotros o os otra otras otro otros para pero poco por porque que quien quienes se sea ser si sido
siempre sin sobre solo son su sus tal tambien tan tanto te tener tengo ti tiene tienen todo todos tu tus un una uno unos usted
ustedes vez y ya yo hoy cosa cosas hacer hace puede puedes va vas voy ver the and for are but not you your yours all any can
had her was one our out has have him his how its may new now see two way who did get got let put say she too use with from
this that they them then than there their what when which will would about into more some such only over also just like been
were being here very much each other these those because could should""".split())
_SEP = re.compile(r"[^a-z0-9ñ]+")


def raiz(t: str) -> str:
    """Raíz ligera (es/en): quita plurales y algunas terminaciones frecuentes. No pretende ser un stemmer completo."""
    if len(t) <= 4:
        return t
    t = re.sub(r"(amente|mente)$", "", t)
    t = re.sub(r"(ciones)$", "cion", t)
    t = re.sub(r"(idades|idad)$", "idad", t)
    t = re.sub(r"(es|s)$", lambda m: "" if m.start() >= 4 else m.group(0), t)
    t = re.sub(r"(ing|ed)$", lambda m: "" if m.start() >= 4 else m.group(0), t)
    return t


def tokens(texto) -> list[str]:
    res = []
    for w in _SEP.split(norm(CORREOS.sub(" ", URLS.sub(" ", "" if texto is None else str(texto))))):
        if len(w) < 3 or len(w) > 30 or w in STOP or w.isdigit():
            continue
        res.append(raiz(w))
    return res


# ------------------------------------------------------------------ SimHash y deduplicación
def shingles(toks: list[str], k: int = 3) -> set[str]:
    if len(toks) < k:
        return {" ".join(toks)} if toks else set()
    return {" ".join(toks[i:i + k]) for i in range(len(toks) - k + 1)}


def simhash(sh: set[str]) -> int:
    """SimHash de 64 bits: cada shingle aporta su hash BLAKE2b de 64 bits (+1 por bit a 1, -1 por bit a 0)."""
    if not sh:
        return 0
    h = np.frombuffer(b"".join(hashlib.blake2b(s.encode("utf-8"), digest_size=8).digest() for s in sorted(sh)), dtype=">u8")
    bits = np.unpackbits(h.view(np.uint8).reshape(-1, 8), axis=1).astype(np.int32)
    suma = (2 * bits - 1).sum(axis=0)
    valor = 0
    for b in suma:
        valor = (valor << 1) | (1 if b > 0 else 0)
    return valor


def hamming(a: int, b: int) -> int:
    return (a ^ b).bit_count()


def jaccard(a: set, b: set) -> float:
    if not a and not b:
        return 1.0
    i = len(a & b)
    return i / (len(a) + len(b) - i)


def deduplicar(items: list[list[str]], max_hamming: int = 3, min_jaccard: float = 0.5) -> dict:
    """items: lista de listas de tokens -> grupos de casi duplicados.

    Bandas de 16 bits (4 bandas): con distancia <= 3 al menos una banda coincide (palomar), así que no hace falta comparar
    todos con todos. Se confirma con Jaccard de shingles.
    """
    n = len(items)
    sh = [shingles(t) for t in items]
    hs = [simhash(s) for s in sh]
    padre = list(range(n))

    def raiz_uf(i):
        while padre[i] != i:
            padre[i] = padre[padre[i]]
            i = padre[i]
        return i

    bandas: list[dict[int, list[int]]] = [{}, {}, {}, {}]
    comparaciones = 0
    for i in range(n):
        claves = [(hs[i] >> (48 - 16 * b)) & 0xFFFF for b in range(4)]
        vistos: set[int] = set()
        for b in range(4):
            lista = bandas[b].get(claves[b])
            if lista is None:
                bandas[b][claves[b]] = [i]
                continue
            for j in lista:
                if j in vistos:
                    continue
                vistos.add(j)
                comparaciones += 1
                if hamming(hs[i], hs[j]) <= max_hamming and jaccard(sh[i], sh[j]) >= min_jaccard:
                    padre[raiz_uf(i)] = raiz_uf(j)
            lista.append(i)
    grupos: dict[int, list[int]] = {}
    for i in range(n):
        grupos.setdefault(raiz_uf(i), []).append(i)
    return {"grupos": list(grupos.values()), "hashes": hs, "comparaciones": comparaciones}
