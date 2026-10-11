'use strict';
// Ejecuta el parseRawEmail real del trigger de Gmail de n8n sobre los .eml fake.
// Se ejecuta DENTRO de la imagen de n8n (ver docs/spikes/22-trigger-gmail.md):
//   docker run --rm -v "<repo>/tests/fixtures/spike-22:/work" --entrypoint node docker.n8n.io/n8nio/n8n:2.42.6 /work/ejecutar-en-n8n.js
const fs = require('fs');
const path = require('path');

const BASE = '/usr/local/lib/node_modules/n8n/node_modules/.pnpm/n8n-nodes-base@file++++home+runner+_work+n8n+n8n+packages+nodes-base/node_modules/n8n-nodes-base';
const { parseRawEmail } = require(`${BASE}/dist/nodes/Google/Gmail/GenericFunctions.js`);
const { simpleParser } = require(require.resolve('mailparser', { paths: [BASE] }));
const mailparserVersion = require(path.join(path.dirname(require.resolve('mailparser/package.json', { paths: [BASE] })), 'package.json')).version;

// Simula el contexto del nodo: solo lo que usa parseRawEmail.
const contexto = (downloadAttachments) => ({
  getNodeParameter: (nombre, _i, defecto) => (nombre === 'options.downloadAttachments' ? downloadAttachments : defecto),
  helpers: {
    prepareBinaryData: async (buffer, fileName, mimeType) => ({ fileName, mimeType, bytes: buffer.length }),
  },
});

// El html se guarda completo: la regla necesita los data URI de las imagenes inline.
const resumirJson = (json) => ({ ...json });

(async () => {
  const dir = path.join(__dirname, 'eml');
  const salida = { n8n: process.env.N8N_VERSION || '2.42.6', mailparser: mailparserVersion, casos: {} };
  for (const archivo of fs.readdirSync(dir).filter((f) => f.endsWith('.eml')).sort()) {
    const nombre = archivo.replace(/\.eml$/, '');
    const raw = fs.readFileSync(path.join(dir, archivo));
    const messageData = {
      id: `fake-${nombre.toLowerCase()}`,
      threadId: `fake-hilo-${nombre.toLowerCase()}`,
      labelIds: ['INBOX', 'UNREAD'],
      sizeEstimate: raw.length,
      raw: raw.toString('base64url'),
    };
    const sinDescarga = await parseRawEmail.call(contexto(false), messageData, 'attachment_');
    const conDescarga = await parseRawEmail.call(contexto(true), messageData, 'attachment_');
    const parsed = await simpleParser(raw);
    salida.casos[nombre] = {
      claves_json: Object.keys(sinDescarga.json).filter((k) => sinDescarga.json[k] !== undefined).sort(),
      content_type_cabecera: sinDescarga.json.headers['content-type'] ?? null,
      html_tiene_data_uri: /src="data:[^"]+;base64,/i.test(sinDescarga.json.html || ''),
      html_tiene_cid: /src="cid:/i.test(sinDescarga.json.html || ''),
      binary_sin_descarga: sinDescarga.binary ?? null,
      binary_con_descarga: conDescarga.binary ?? null,
      mailparser_attachments_descartados: (parsed.attachments || []).map((a) => ({
        filename: a.filename ?? null,
        contentType: a.contentType,
        contentDisposition: a.contentDisposition,
        related: a.related ?? false,
        cid: a.cid ?? null,
        size: a.size,
      })),
      json_con_descarga: resumirJson(conDescarga.json),
    };
  }
  fs.writeFileSync(path.join(__dirname, 'salida-parseRawEmail.json'), JSON.stringify(salida, null, 2) + '\n');
  console.log(`mailparser ${mailparserVersion}: ${Object.keys(salida.casos).length} casos -> salida-parseRawEmail.json`);
})().catch((e) => { console.error(e); process.exit(1); });
