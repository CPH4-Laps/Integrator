#!/usr/bin/env node
'use strict';
// Prueba de #974: ejecuta con Node, sin n8n ni base de datos, el código real del nodo Code "Normalizar" de
// workflows/02-normalizar-y-guardar.json (y su copia «02 · Normalizar» de los tres 00) sobre correos fake (example.test)
// con la forma que deja el nodo Gmail de n8n (mailparser): un text/plain vacío o solo de espacios o relleno invisible
// junto al text/html con todo el contenido debe guardar el texto del HTML, y un text/plain con texto no cambia.
//
// Uso:
//   node tests/n8n/probar-cuerpo-solo-html.js                        comprueba el Normalizar del repo
//   node tests/n8n/probar-cuerpo-solo-html.js --base origin/develop  además muestra qué daba el de esa ref de git
// Sale con código 1 si algo no coincide.

const path = require('path');
const { execFileSync } = require('child_process');

const RAIZ = path.join(__dirname, '..', '..');
const WORKFLOW = 'workflows/02-normalizar-y-guardar.json';
const COPIAS = ['workflows/00-mailhub-gmail-completo.json', 'workflows/00-mailhub-gmail-cuenta.json', 'workflows/00-mailhub-outlook-cuenta.json'];

function compilar(workflow, nombre = 'Normalizar') {
  const nodo = workflow.nodes.find((n) => n.name === nombre);
  if (!nodo) throw new Error(`No hay nodo "${nombre}"`);
  const fn = new Function('$input', nodo.parameters.jsCode);
  return (items) => fn({ all: () => structuredClone(items) });
}

const HTML = '<html><body><table><tr><td><p>Lecci&oacute;n fake de la semana</p><p>Texto de prueba #974 en example.test.</p></td></tr></table></body></html>';

function gmail(id, { text, html }) {
  const json = {
    id: `fake-974-${id}`, threadId: `fake-hilo-${id}`, labelIds: ['INBOX', 'UNREAD'], sizeEstimate: 4096,
    subject: `Boletin fake ${id}`, date: '2026-10-24T09:00:00.000Z', messageId: `<${id}@boletin.example.test>`,
    from: { value: [{ address: 'boletin@boletin.example.test', name: 'Boletin Fake' }], text: 'Boletin Fake <boletin@boletin.example.test>' },
    to: { value: [{ address: 'fake.gmail@example.test', name: '' }] },
    headers: { 'content-type': 'content-type: multipart/alternative; boundary="fake"' },
    _provider: 'gmail', _account: 'fake.gmail@example.test', _account_kind: 'personal',
  };
  if (text !== undefined) json.text = text;
  if (html !== undefined) json.html = html;
  return { json };
}

function outlook(id, { contentType, content, bodyPreview }) {
  return {
    json: {
      id: `AAMk-fake-974-${id}`, conversationId: `fake-conv-${id}`, internetMessageId: `<${id}@tienda.example.test>`,
      subject: `Aviso fake ${id}`, bodyPreview, hasAttachments: false, isRead: false, categories: [],
      body: { contentType, content },
      from: { emailAddress: { name: 'Tienda Fake', address: 'ventas@tienda.example.test' } },
      toRecipients: [{ emailAddress: { name: 'Fake', address: 'fake.outlook@example.test' } }],
      receivedDateTime: '2026-10-24T09:00:00Z', _provider: 'outlook', _account: 'fake.outlook@example.test', _account_kind: 'personal',
    },
  };
}

const conTextoDelHtml = (j) => /Texto de prueba #974/.test(j.body_text ?? '') && /Texto de prueba #974/.test(j.snippet ?? '');
const casos = [
  { nombre: 'Gmail: text = "\\n" (text/plain vacío) y el contenido en text/html', item: gmail('salto', { text: '\n', html: HTML }), ok: conTextoDelHtml },
  { nombre: 'Gmail: text = "" y el contenido en text/html', item: gmail('vacio', { text: '', html: HTML }), ok: conTextoDelHtml },
  { nombre: 'Gmail: text solo con espacios, NBSP y relleno invisible (U+034F, U+200C)', item: gmail('relleno', { text: ' \u034F\u00A0\u200C \n\u034F ', html: HTML }), ok: conTextoDelHtml },
  { nombre: 'Gmail: sin text y con text/html (como antes)', item: gmail('solo-html', { html: HTML }), ok: conTextoDelHtml },
  { nombre: 'Gmail: text/plain con texto -> se queda el texto, no el HTML', item: gmail('con-texto', { text: 'Texto plano fake.', html: HTML }),
    ok: (j) => j.body_text === 'Texto plano fake.' && j.snippet === 'Texto plano fake.' },
  { nombre: 'Gmail: text "\\n" y HTML sin texto visible (solo imagen) -> sin texto, sin error', item: gmail('sin-texto', { text: '\n', html: '<img src="https://img.example.test/a.png" alt="">' }),
    ok: (j) => !/\S/.test(j.body_text ?? '') },
  { nombre: 'Gmail: ni text ni html -> body_text null (como antes)', item: gmail('nada', {}), ok: (j) => j.body_text === null },
  { nombre: 'Outlook: HTML sin texto visible y bodyPreview con texto -> se guarda el bodyPreview',
    item: outlook('preview', { contentType: 'html', content: '<p>&nbsp;</p>', bodyPreview: 'Vista previa fake #974' }),
    ok: (j) => j.body_text === 'Vista previa fake #974' && j.snippet === 'Vista previa fake #974' },
  { nombre: 'Outlook: HTML con texto -> el texto del HTML (como antes)',
    item: outlook('html', { contentType: 'html', content: HTML, bodyPreview: 'Lección fake' }),
    ok: (j) => /Texto de prueba #974/.test(j.body_text ?? '') && j.snippet === 'Lección fake' },
];

function argumentoBase(argv) {
  const i = argv.indexOf('--base');
  if (i < 0) return null;
  if (!argv[i + 1]) throw new Error('--base necesita una ref de git, p. ej. origin/develop');
  return argv[i + 1];
}

function main() {
  const base = argumentoBase(process.argv.slice(2));
  const versiones = [['02', compilar(require(path.join(RAIZ, WORKFLOW)))],
    ...COPIAS.map((f) => [path.basename(f, '.json'), compilar(require(path.join(RAIZ, f)), '02 · Normalizar')])];
  const anterior = base ? compilar(JSON.parse(execFileSync('git', ['show', `${base}:${WORKFLOW}`], { cwd: RAIZ, encoding: 'utf8' }))) : null;
  let fallos = 0;
  console.log(`# Prueba de #974: text/plain vacío y cuerpo en HTML (Normalizar de ${WORKFLOW} y de los 00${base ? `; antes: ${base}` : ''})`);
  for (const c of casos) {
    const resultados = versiones.map(([nombre, normalizar]) => {
      try {
        const [{ json }] = normalizar([c.item]);
        return { nombre, ok: c.ok(json), largo: json.body_text == null ? 'null' : json.body_text.length };
      } catch (e) {
        return { nombre, ok: false, largo: `error: ${e.message}` };
      }
    });
    let antes = '';
    if (anterior) {
      try {
        const [{ json }] = anterior([c.item]);
        antes = `; antes: ${c.ok(json) ? 'ok' : 'mal'} (body_text ${json.body_text == null ? 'null' : `${json.body_text.length} car.`})`;
      } catch (e) {
        antes = `; antes: error ${e.message}`;
      }
    }
    const ok = resultados.every((r) => r.ok);
    if (!ok) fallos++;
    const detalle = ok ? `body_text ${resultados[0].largo} car. en 02 y los 3 00` : resultados.filter((r) => !r.ok).map((r) => `${r.nombre}: ${r.largo}`).join(', ');
    console.log(`${ok ? 'ok   ' : 'FALLO'} ${c.nombre}: ${detalle}${antes}`);
  }
  console.log(`\nResultado: ${fallos ? `${fallos} fallos` : 'ok'} (${casos.length} casos)`);
  process.exitCode = fallos ? 1 : 0;
}

main();
