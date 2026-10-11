'use strict';
// Regla propuesta por el spike #22 para has_attachments y attachments_meta (D2).
// Pensada para copiarse al nodo Code "Normalizar" de 02 (sin dependencias).

// mailparser (simpleParser, keepCidLinks=false) sustituye cada src="cid:..." por un data URI
// con la imagen completa. Se cuentan esos data URI por (MIME, bytes) para reconocer los binarios inline.
function dataUrisInline(html) {
  const vistos = [];
  const re = /src\s*=\s*["']?data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)/gi;
  for (const [, mime, b64] of String(html || '').matchAll(re)) {
    const limpio = b64.replace(/\s+/g, '');
    const relleno = limpio.endsWith('==') ? 2 : limpio.endsWith('=') ? 1 : 0;
    vistos.push({ mime: mime.toLowerCase(), bytes: Math.floor((limpio.length * 3) / 4) - relleno });
  }
  return vistos;
}

// m: json del trigger de Gmail (simple: false). binary: item.binary. descargados: true si 01 activó downloadAttachments.
function adjuntosGmail(m, binary, descargados) {
  const pendientes = dataUrisInline(m.html);
  const meta = Object.entries(binary || {}).map(([clave, b]) => {
    const mime = String(b.mimeType || '').toLowerCase();
    const bytes = Number.isFinite(b.bytes) ? b.bytes : null;
    const i = pendientes.findIndex((d) => d.mime === mime && (bytes == null || d.bytes === bytes));
    const inline = i >= 0;
    if (inline) pendientes.splice(i, 1);
    // Una invitación (text/calendar sin nombre dentro de multipart/alternative) es cuerpo, no adjunto.
    const cuerpo = !b.fileName && mime === 'text/calendar';
    return { clave, nombre: b.fileName ?? null, mime_declarado: mime || null, bytes, inline, cid: null, es_cuerpo: cuerpo };
  });
  if (meta.length > 0 || descargados) {
    return { has_attachments: meta.some((a) => !a.inline && !a.es_cuerpo), attachments_meta: meta };
  }
  // Sin binarios (downloadAttachments apagado): solo queda la cabecera de nivel superior.
  const contentType = String(m.headers?.['content-type'] || '');
  return { has_attachments: /^content-type:\s*multipart\/mixed\b/i.test(contentType), attachments_meta: [] };
}

// Outlook/Graph: hasAttachments ya excluye los inline (igual que D2). Los binarios solo llegan si hasAttachments es true.
function adjuntosOutlook(m, binary) {
  const html = String(m.body?.contentType).toLowerCase() === 'html' ? String(m.body?.content || '') : '';
  const meta = Object.entries(binary || {}).map(([clave, b]) => {
    const nombre = b.fileName ?? null;
    // Graph conserva src="cid:<nombre>@..." en el HTML; el binario no trae isInline ni contentId.
    const inline = Boolean(nombre) && html.toLowerCase().includes(`cid:${nombre.toLowerCase()}`);
    return { clave, nombre, mime_declarado: b.mimeType ? String(b.mimeType).toLowerCase() : null, bytes: Number.isFinite(b.bytes) ? b.bytes : null, inline, cid: null, es_cuerpo: false };
  });
  return { has_attachments: Boolean(m.hasAttachments), attachments_meta: meta };
}

module.exports = { adjuntosGmail, adjuntosOutlook, dataUrisInline };
