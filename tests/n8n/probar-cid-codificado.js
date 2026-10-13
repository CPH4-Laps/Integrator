#!/usr/bin/env node
'use strict';
// Prueba de #512: ejecuta con Node, sin n8n ni base de datos, el código real del nodo Code "Normalizar" de
// workflows/02-normalizar-y-guardar.json sobre correos fake de Outlook con hasAttachments = false y comprueba que un
// cid: del html codificado por porcentaje (cid:image001.png%4001DC...) empareja con el contentId de Graph
// (image001.png@01DC...), sin dejar de retener las imágenes que de verdad faltan (inline_sin_obtener).
//
// Uso:
//   node tests/n8n/probar-cid-codificado.js                        comprueba el Normalizar del repo
//   node tests/n8n/probar-cid-codificado.js --base origin/develop  además muestra qué daba el de esa ref de git
// Sale con código 1 si algo no coincide.

const path = require('path');
const { execFileSync } = require('child_process');

const RAIZ = path.join(__dirname, '..', '..');
const WORKFLOW = 'workflows/02-normalizar-y-guardar.json';

function compilar(workflow) {
  const nodo = workflow.nodes.find((n) => n.name === 'Normalizar');
  if (!nodo) throw new Error(`No hay nodo "Normalizar" en ${WORKFLOW}`);
  const fn = new Function('$input', nodo.parameters.jsCode);
  return (items) => fn({ all: () => structuredClone(items) });
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// Correo de Outlook como lo deja 01 tras pedir a Graph las partes inline (#127): _graph_inline y los binarios
// descargados con su clave.
function correo(id, { cids, partes = [], adjuntos = {} }) {
  const binary = {};
  partes.forEach((p, n) => {
    if (p.descargada !== false) binary[`attachment_graph_${n}`] = { fileName: p.nombre, mimeType: 'image/png', data: PNG.toString('base64') };
  });
  Object.assign(binary, adjuntos);
  return {
    json: {
      id: `AAMk-fake-${id}`,
      conversationId: `fake-conv-${id}`,
      internetMessageId: `<${id}@tienda.example.test>`,
      subject: `Prueba #512 ${id}`,
      bodyPreview: 'Texto fake',
      hasAttachments: false,
      isRead: false,
      categories: [],
      body: { contentType: 'html', content: `<p>Hola</p>${cids.map((c) => `<img src="cid:${c}" alt="">`).join('')}` },
      from: { emailAddress: { name: 'Tienda Fake', address: 'ventas@tienda.example.test' } },
      toRecipients: [{ emailAddress: { name: 'Fake', address: 'fake.outlook@example.test' } }],
      receivedDateTime: '2026-10-13T05:00:00Z',
      _provider: 'outlook',
      _account: 'fake.outlook@example.test',
      _account_kind: 'personal',
      _graph_inline: {
        partes: partes.map((p, n) => ({
          clave: `attachment_graph_${n}`, id: `fake-parte-${n}`, nombre: p.nombre, mime: 'image/png', bytes: PNG.length,
          // Como "Partes inline" de 01: quita los <> del contentId de Graph.
          inline: true, cid: String(p.cid).trim().replace(/^<(.*)>$/, '$1'), sin_binario: p.descargada === false ? 'missing_binary' : null,
        })),
        error: null,
      },
    },
    binary,
  };
}

const casos = [
  {
    nombre: 'cid: con la arroba como %40 y contentId de Graph con @ (el caso de #512)',
    item: correo('cid-codificado', { cids: ['image001.png%4001DC3F11.7B3C2D51'], partes: [{ nombre: 'image001.png', cid: 'image001.png@01DC3F11.7B3C2D51' }] }),
    esperado: 0,
  },
  {
    nombre: 'cid: en mayúsculas y contentId con <> (ya emparejaba)',
    item: correo('cid-mayusculas', { cids: ['IMAGE002.PNG@01DC3F11.AAAA0001'], partes: [{ nombre: 'image002.png', cid: '<image002.png@01dc3f11.aaaa0001>' }] }),
    esperado: 0,
  },
  {
    nombre: 'contentId de Graph codificado y cid: del html con @',
    item: correo('graph-codificado', { cids: ['logo@empresa.example.test'], partes: [{ nombre: 'logo.png', cid: 'logo%40empresa.example.test' }] }),
    esperado: 0,
  },
  {
    nombre: 'la misma imagen con y sin codificar y Graph no la devuelve: falta 1 (se sigue reteniendo)',
    item: correo('falta-una', { cids: ['foto512%40example.test', 'foto512@example.test'] }),
    esperado: 1,
  },
  {
    nombre: 'codificación rota (%E0%A4%A): no rompe 02 y, sin parte, se retiene',
    item: correo('codificacion-rota', { cids: ['rota%E0%A4%A@example.test'] }),
    esperado: 1,
  },
  {
    nombre: 'codificación rota que Graph devuelve igual: empareja tal cual',
    item: correo('rota-emparejada', { cids: ['rota%E0%A4%A@example.test'], partes: [{ nombre: 'rota.png', cid: 'rota%E0%A4%A@example.test' }] }),
    esperado: 0,
  },
  {
    nombre: 'una codificada que llega y otra que no: falta 1',
    item: correo('una-de-dos', {
      cids: ['image003.png%4001DC3F11.BBBB0002', 'image004.png%4001DC3F11.BBBB0003'],
      partes: [{ nombre: 'image003.png', cid: 'image003.png@01DC3F11.BBBB0002' }],
    }),
    esperado: 1,
  },
  {
    nombre: 'parte de Graph sin binario (descarga fallida): empareja el cid y 08 la registra unscannable',
    item: correo('sin-binario', { cids: ['image005.png%4001DC3F11.CCCC0004'], partes: [{ nombre: 'image005.png', cid: 'image005.png@01DC3F11.CCCC0004', descargada: false }] }),
    esperado: 0,
  },
];

function argumentoBase(argv) {
  const i = argv.indexOf('--base');
  if (i < 0) return null;
  if (!argv[i + 1]) throw new Error('--base necesita una ref de git, p. ej. origin/develop');
  return argv[i + 1];
}

function main() {
  const base = argumentoBase(process.argv.slice(2));
  const normalizar = compilar(require(path.join(RAIZ, WORKFLOW)));
  const anterior = base
    ? compilar(JSON.parse(execFileSync('git', ['show', `${base}:${WORKFLOW}`], { cwd: RAIZ, encoding: 'utf8' })))
    : null;
  let fallos = 0;
  console.log(`# Prueba de #512: cid: codificado frente al contentId de Graph (Normalizar de ${WORKFLOW}${base ? `; antes: ${base}` : ''})`);
  for (const c of casos) {
    let obtenido;
    let detalle = '';
    try {
      const [{ json }] = normalizar([c.item]);
      obtenido = json.inline_sin_obtener;
      const inline = (json.attachments_meta || []).filter((a) => a.inline).length;
      detalle = `inline_sin_obtener=${obtenido}, ${inline} partes inline`;
    } catch (e) {
      detalle = `error: ${e.message}`;
    }
    let antes = '';
    if (anterior) {
      try {
        antes = `; antes: inline_sin_obtener=${anterior([c.item])[0].json.inline_sin_obtener}`;
      } catch (e) {
        antes = `; antes: error ${e.message}`;
      }
    }
    const ok = obtenido === c.esperado;
    if (!ok) fallos++;
    console.log(`${ok ? 'ok   ' : 'FALLO'} ${c.nombre}: esperado ${c.esperado}, ${detalle}${antes}`);
  }
  console.log(`\nResultado: ${fallos ? `${fallos} fallos` : 'ok'} (${casos.length} casos)`);
  process.exitCode = fallos ? 1 : 0;
}

main();
