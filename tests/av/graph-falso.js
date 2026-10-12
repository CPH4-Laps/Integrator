#!/usr/bin/env node
// Microsoft Graph simulado para tests/av/probar-inline-outlook.js (#127). Corre dentro del contenedor de n8n de un
// proyecto efímero y solo atiende las dos llamadas que hace 01:
//   GET /v1.0/me/messages/{id}/attachments?$select=...      -> lista de adjuntos del escenario
//   GET /v1.0/me/messages/{id}/attachments/{id}/$value      -> contenido de la parte (un archivo del contenedor)
// Los escenarios se leen en cada petición de <escenarios.json>:
//   { "<message id>": { "lista": "error" | [ { id, name, contentType, size?, isInline, contentId, archivo? | estado? } ] } }
// Cada petición se anota en <registro> (una línea JSON). Sin cuentas ni OAuth: no mira ninguna cabecera.
// Uso: node graph-falso.js <puerto> <escenarios.json> <registro> [segundos de vida]
'use strict';

const fs = require('fs');
const http = require('http');

const [puerto, escenarios, registro, vida = '1800'] = process.argv.slice(2);
const json = (res, estado, cuerpo) => {
  res.writeHead(estado, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(cuerpo));
};
const errorGraph = (code, message) => ({ error: { code, message } });

const servidor = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://graph-falso');
  const lista = /^\/v1\.0\/me\/messages\/([^/]+)\/attachments$/.exec(url.pathname);
  const valor = /^\/v1\.0\/me\/messages\/([^/]+)\/attachments\/([^/]+)\/\$value$/.exec(url.pathname);
  const mensaje = decodeURIComponent((lista ?? valor ?? [])[1] ?? '');
  fs.appendFileSync(registro, `${JSON.stringify({ metodo: req.method, tipo: lista ? 'lista' : valor ? 'descarga' : 'otra', mensaje,
    parte: valor ? decodeURIComponent(valor[2]) : null, select: url.searchParams.get('$select') })}\n`);
  let datos = {};
  try { datos = JSON.parse(fs.readFileSync(escenarios, 'utf8')); } catch { datos = {}; }
  const esc = datos[mensaje];
  if (req.method !== 'GET' || (!lista && !valor)) return json(res, 400, errorGraph('BadRequest', 'ruta no simulada'));
  if (!esc) return json(res, 404, errorGraph('ErrorItemNotFound', 'mensaje no simulado'));
  if (lista) {
    if (esc.lista === 'error') return json(res, 500, errorGraph('ErrorInternalServerError', 'fallo simulado de Graph'));
    return json(res, 200, {
      '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata#attachments',
      value: esc.lista.map((p) => ({
        '@odata.type': p.tipo ?? '#microsoft.graph.fileAttachment', id: p.id, name: p.name, contentType: p.contentType,
        size: p.size ?? (p.archivo ? fs.statSync(p.archivo).size : 0), isInline: p.isInline, contentId: p.contentId ?? null,
      })),
    });
  }
  const parte = (Array.isArray(esc.lista) ? esc.lista : []).find((p) => p.id === decodeURIComponent(valor[2]));
  if (!parte || parte.estado) return json(res, parte?.estado ?? 404, errorGraph('ErrorItemNotFound', 'parte no disponible (simulado)'));
  res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
  return fs.createReadStream(parte.archivo).pipe(res);
});
servidor.listen(Number(puerto), '127.0.0.1', () => console.log(`graph-falso en 127.0.0.1:${puerto}`));
setTimeout(() => process.exit(0), Number(vida) * 1000).unref();
