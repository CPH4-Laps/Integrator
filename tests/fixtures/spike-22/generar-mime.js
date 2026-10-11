'use strict';
// Correos MIME fake (dominio example.test) para el spike #22. Sin dependencias.
// Uso: node tests/fixtures/spike-22/generar-mime.js  -> escribe tests/fixtures/spike-22/eml/*.eml
const fs = require('fs');
const path = require('path');

const CRLF = '\r\n';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const ICS = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//mailhub//fake//ES', 'METHOD:REQUEST',
  'BEGIN:VEVENT', 'UID:fake-evento-1@example.test', 'DTSTART:20261015T150000Z', 'DTEND:20261015T160000Z',
  'SUMMARY:Reunion fake', 'ORGANIZER:mailto:agenda@example.test', 'END:VEVENT', 'END:VCALENDAR',
].join(CRLF);

const b64 = (buf) => buf.toString('base64').replace(/.{1,76}/g, (l) => l + CRLF).trimEnd();

const cabecera = (id, subject, contentType) => [
  'From: "Proveedor Fake" <facturacion@proveedor.example.test>',
  'To: fake.gmail@example.test',
  `Subject: ${subject}`,
  'Date: Thu, 15 Oct 2026 10:00:00 -0500',
  `Message-ID: <${id}@proveedor.example.test>`,
  'MIME-Version: 1.0',
  `Content-Type: ${contentType}`,
].join(CRLF);

const parte = (headers, body) => headers.join(CRLF) + CRLF + CRLF + body;
const multipart = (boundary, partes) => partes.map((p) => `--${boundary}${CRLF}${p}`).join(CRLF) + `${CRLF}--${boundary}--`;

const texto = parte(['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit'], 'Hola, adjuntamos la factura fake FAC-001 por 1.234.567,89 COP.');
const html = parte(['Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: 8bit'], '<p>Hola, adjuntamos la factura fake <b>FAC-001</b>.</p>');
const htmlCid = parte(['Content-Type: text/html; charset=utf-8'], '<p>Logo:</p><img src="cid:logo@example.test" alt="logo">');
const pngInline = parte(['Content-Type: image/png; name="logo.png"', 'Content-Transfer-Encoding: base64', 'Content-ID: <logo@example.test>', 'Content-Disposition: inline; filename="logo.png"'], b64(PNG));
const pngInlineSinCid = parte(['Content-Type: image/png; name="foto.png"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: inline; filename="foto.png"'], b64(PNG));
const pdfAdjunto = parte(['Content-Type: application/pdf; name="factura-fake.pdf"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="factura-fake.pdf"'], b64(PDF));
const icsAlternativa = parte(['Content-Type: text/calendar; charset=utf-8; method=REQUEST', 'Content-Transfer-Encoding: 8bit'], ICS);
const correoAdjunto = parte(['Content-Type: message/rfc822', 'Content-Disposition: attachment; filename="reenviado.eml"'], cabecera('reenviado-1', 'Correo reenviado fake', 'text/plain; charset=utf-8') + CRLF + CRLF + 'Cuerpo del correo reenviado fake.');

const alternativa = (b) => parte([`Content-Type: multipart/alternative; boundary="${b}"`], multipart(b, [texto, html]));
const relacionada = (b) => parte([`Content-Type: multipart/related; boundary="${b}"`], multipart(b, [htmlCid, pngInline]));

const casos = {
  'G1-texto-plano': cabecera('g1', 'G1 texto plano', 'text/plain; charset=utf-8') + CRLF + CRLF + 'Solo texto fake.',
  'G2-alternativa': cabecera('g2', 'G2 texto y html', 'multipart/alternative; boundary="b2"') + CRLF + CRLF + multipart('b2', [texto, html]),
  'G3-mixed-pdf': cabecera('g3', 'G3 factura con PDF', 'multipart/mixed; boundary="b3"') + CRLF + CRLF + multipart('b3', [alternativa('b3a'), pdfAdjunto]),
  'G4-solo-inline-cid': cabecera('g4', 'G4 solo imagen inline', 'multipart/alternative; boundary="b4"') + CRLF + CRLF + multipart('b4', [texto, relacionada('b4r')]),
  'G5-inline-y-pdf': cabecera('g5', 'G5 inline y PDF', 'multipart/mixed; boundary="b5"') + CRLF + CRLF
    + multipart('b5', [parte(['Content-Type: multipart/alternative; boundary="b5a"'], multipart('b5a', [texto, relacionada('b5r')])), pdfAdjunto]),
  'G6-mixed-sin-adjuntos': cabecera('g6', 'G6 mixed sin adjuntos', 'multipart/mixed; boundary="b6"') + CRLF + CRLF + multipart('b6', [texto]),
  'G7-imagen-inline-sin-cid': cabecera('g7', 'G7 foto inline sin cid', 'multipart/mixed; boundary="b7"') + CRLF + CRLF + multipart('b7', [texto, pngInlineSinCid]),
  'G8-invitacion-ics': cabecera('g8', 'G8 invitacion', 'multipart/alternative; boundary="b8"') + CRLF + CRLF + multipart('b8', [texto, icsAlternativa]),
  'G9-correo-adjunto': cabecera('g9', 'G9 correo adjunto', 'multipart/mixed; boundary="b9"') + CRLF + CRLF + multipart('b9', [texto, correoAdjunto]),
};

const dir = path.join(__dirname, 'eml');
fs.mkdirSync(dir, { recursive: true });
for (const [nombre, mime] of Object.entries(casos)) {
  fs.writeFileSync(path.join(dir, `${nombre}.eml`), mime + CRLF, 'utf8');
}
console.log(`${Object.keys(casos).length} correos en ${dir}`);
