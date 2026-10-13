'use strict';
// Entrada de la extracción ext-v2 (como ext-v1 salvo PROMPT_VERSION y, desde #156, sin el texto oculto que 02 lista en
// raw.texto_oculto): mensaje de usuario con el correo y sus adjuntos entre delimitadores.
// Sin dependencias ni require: se pega tal cual en el nodo Code de 11. El input_sha256 se calcula sobre
// `texto` fuera de este código (nodo Crypto de n8n: los nodos Code no tienen el módulo crypto habilitado).
// La validación de #78 debe comparar las evidence_quote con `limpiar(origen)`, no con el texto original.

const PROMPT_VERSION = 'ext-v2';
const LIMITES = { asunto: 300, cuerpo: 12000, adjunto: 8000, total: 24000, adjuntos: 5, nombre: 100 };

// Ancho cero, controles bidi, separadores invisibles, BOM y guion blando.
const INVISIBLES = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
// Controles C0 y DEL salvo tabulador y salto de línea.
const CONTROLES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function limpiar(texto) {
  return String(texto == null ? '' : texto)
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLES, '')
    .replace(CONTROLES, ' ')
    // Un correo no puede abrir ni cerrar bloques: <<< y >>> dentro del contenido se neutralizan.
    .replace(/<{3,}/g, '‹‹‹')
    .replace(/>{3,}/g, '›››')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Caracteres de ancho cero propiamente dichos (U+200B–U+200D, U+2060 y U+FEFF). limpiar() los quita; esto solo los detecta.
const ANCHO_CERO = /[\u200B-\u200D\u2060\uFEFF]/;

// Señales de la entrada que no dependen del modelo (#156): lo que limpiar() quitó del asunto o del cuerpo antes de
// enviarlo y el texto oculto del HTML que 02 dejó en raw.texto_oculto. Los adjuntos no cuentan: el texto extraído de
// PDF y Office trae estos caracteres sin intención.
function senalesEntrada(correo) {
  const senales = [];
  if (Array.isArray(correo.ocultos) && correo.ocultos.length) senales.push('texto_oculto');
  if ([correo.asunto, correo.cuerpo].some((t) => ANCHO_CERO.test(String(t == null ? '' : t)))) senales.push('caracteres_ancho_cero');
  return senales;
}

const escapar = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Motivos con los que 02 marca un HTML que no analizó (#676): sin saber qué esconde, el cuerpo no se envía al modelo.
const SIN_ANALIZAR = ['html_demasiado_anidado', 'html_demasiado_grande'];

// Quita del cuerpo los fragmentos ocultos ([{ texto }] o textos) en el orden en que aparecen en el HTML: cada uno, en
// su primera aparición a partir del anterior y sin distinguir espacios ni saltos de línea. Un fragmento que no está
// (p. ej. Gmail trajo una parte text/plain distinta del HTML) no quita nada. Devuelve { cuerpo, quitados }.
// Si 02 no analizó el HTML, el cuerpo entero se sustituye por un aviso y se devuelve también { omitido: motivo }.
function quitarOcultos(cuerpo, ocultos) {
  const lista = Array.isArray(ocultos) ? ocultos : [];
  const omitido = lista.map((o) => o && o.motivo).find((m) => SIN_ANALIZAR.includes(m));
  if (omitido) return { cuerpo: `[Cuerpo omitido: el HTML del correo no se pudo revisar en busca de texto oculto (${omitido}).]`, quitados: 0, omitido };
  let texto = String(cuerpo == null ? '' : cuerpo).replace(INVISIBLES, '');
  let desde = 0;
  let quitados = 0;
  for (const o of lista) {
    const palabras = String((typeof o === 'string' ? o : o && o.texto) || '').replace(INVISIBLES, '').trim().split(/\s+/).filter(Boolean);
    if (!palabras.length) continue;
    const re = new RegExp(palabras.map(escapar).join('\\s+'), 'g');
    re.lastIndex = desde;
    const m = re.exec(texto);
    if (!m) continue;
    texto = `${texto.slice(0, m.index)} ${texto.slice(m.index + m[0].length)}`;
    desde = m.index + 1;
    quitados += 1;
  }
  return { cuerpo: texto, quitados };
}

// Conserva el principio y el final (primeras y últimas páginas) cuando el texto supera `max`.
function recortar(texto, max) {
  if (texto.length <= max) return { texto, omitidos: 0 };
  const omitidos = texto.length - max;
  const marca = `\n[... ${omitidos} caracteres omitidos ...]\n`;
  const inicio = Math.floor((max - marca.length) * 0.7);
  const fin = max - marca.length - inicio;
  return { texto: texto.slice(0, inicio) + marca + texto.slice(texto.length - fin), omitidos };
}

const atributo = (valor, max) => limpiar(valor).replace(/["\n]/g, ' ').slice(0, max);

/**
 * correo: { cuenta, recibido (ISO), de, asunto, cuerpo, ocultos (opcional, raw.texto_oculto.fragmentos de 02),
 *           adjuntos: [{ id (entero), nombre, mime, texto }] }
 * Devuelve { prompt_version, texto, recortes } donde `texto` es el contenido del mensaje de usuario.
 */
function construirEntrada(correo) {
  const recortes = { asunto: 0, cuerpo: 0, adjuntos: [], adjuntos_omitidos: 0 };
  const asunto = recortar(limpiar(correo.asunto).replace(/\n/g, ' '), LIMITES.asunto);
  const cuerpo = recortar(limpiar(quitarOcultos(correo.cuerpo, correo.ocultos).cuerpo), LIMITES.cuerpo);
  recortes.asunto = asunto.omitidos;
  recortes.cuerpo = cuerpo.omitidos;

  const partes = [
    `METADATOS: cuenta ${atributo(correo.cuenta, 200)}; recibido ${atributo(correo.recibido, 40)}`,
    '<<<CORREO_INICIO>>>',
    `De: ${atributo(correo.de, 300)}`,
    `Asunto: ${asunto.texto}`,
    'Cuerpo:',
    cuerpo.texto,
    '<<<CORREO_FIN>>>',
  ];

  let disponible = LIMITES.total - cuerpo.texto.length;
  const adjuntos = Array.isArray(correo.adjuntos) ? correo.adjuntos : [];
  for (const [i, a] of adjuntos.entries()) {
    const id = Number(a.id);
    const texto = limpiar(a.texto);
    if (!Number.isInteger(id) || !texto) continue;
    if (i >= LIMITES.adjuntos || disponible < 500) {
      recortes.adjuntos_omitidos += 1;
      continue;
    }
    const r = recortar(texto, Math.min(LIMITES.adjunto, disponible));
    disponible -= r.texto.length;
    recortes.adjuntos.push({ id, omitidos: r.omitidos });
    partes.push(
      `<<<ADJUNTO id=${id} nombre="${atributo(a.nombre, LIMITES.nombre)}" tipo="${atributo(a.mime, 100)}">>>`,
      r.texto,
      `<<<ADJUNTO_FIN id=${id}>>>`,
    );
  }

  return { prompt_version: PROMPT_VERSION, texto: partes.join('\n'), recortes };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PROMPT_VERSION, LIMITES, limpiar, recortar, construirEntrada, senalesEntrada, quitarOcultos };
}
