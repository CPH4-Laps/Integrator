#!/usr/bin/env node
'use strict';
// Ejecuta el código real del nodo Code "Normalizar" de workflows/02-normalizar-y-guardar.json con Node, sin n8n
// ni base de datos, sobre todos los escenarios fake (los genera en memoria con la semilla por defecto, también los
// cifrados que nunca se escriben en el disco del host) y compara has_attachments y attachments_meta con
// tests/fixtures/manifiesto.json (HU #27). También lo aplica a la salida real de parseRawEmail del spike #22
// (tests/fixtures/spike-22).
//
// Uso:
//   node scripts/fake-mail/probar-normalizar.js                       comprobación contra el manifiesto
//   node scripts/fake-mail/probar-normalizar.js --base origin/develop  además compara con el Normalizar de esa ref de git
//                                                                       (todo campo distinto de has_attachments y
//                                                                       attachments_meta debe quedar igual)
// Sale con código 1 si algo no coincide.

const path = require('path');
const { execFileSync } = require('child_process');
const { generar, SEMILLA_POR_DEFECTO } = require('./generar');

const RAIZ = path.join(__dirname, '..', '..');
const WORKFLOW = 'workflows/02-normalizar-y-guardar.json';

function codigoNormalizar(workflow) {
  const nodo = workflow.nodes.find((n) => n.name === 'Normalizar');
  if (!nodo) throw new Error(`No hay nodo "Normalizar" en ${WORKFLOW}`);
  return nodo.parameters.jsCode;
}

// Equivalente mínimo del nodo Code (modo "todos los ítems"): $input.all() devuelve los ítems { json, binary }.
function compilar(codigo) {
  const fn = new Function('$input', codigo);
  return (items) => fn({ all: () => structuredClone(items) });
}

function argumentoBase(argv) {
  const i = argv.indexOf('--base');
  if (i < 0) return null;
  if (!argv[i + 1]) throw new Error('--base necesita una ref de git, p. ej. origin/develop');
  return argv[i + 1];
}

const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sinAdjuntos = ({ has_attachments, attachments_meta, ...resto }) => resto;

function main() {
  const base = argumentoBase(process.argv.slice(2));
  const normalizar = compilar(codigoNormalizar(require(path.join(RAIZ, WORKFLOW))));
  const anterior = base
    ? compilar(codigoNormalizar(JSON.parse(execFileSync('git', ['show', `${base}:${WORKFLOW}`], { cwd: RAIZ, encoding: 'utf8' }))))
    : null;

  const { archivos, contenedor, manifiesto } = generar(SEMILLA_POR_DEFECTO);
  const errores = [];
  const cambiosOutlook = [];
  const cambiosGmail = [];
  let revisados = 0;
  let adjuntosRevisados = 0;

  for (const e of manifiesto.escenarios) {
    const relativa = e.archivo.replace(/^contenedor:/, '');
    const item = JSON.parse((e.archivo.startsWith('contenedor:') ? contenedor : archivos).get(relativa));
    const fallo = (mensaje) => errores.push(`${e.id}: ${mensaje}`);
    const [{ json: salida, binary }] = normalizar([item]);
    const esperado = e.esperado;
    revisados++;

    if (salida.has_attachments !== esperado.has_attachments) {
      fallo(`has_attachments ${salida.has_attachments}, esperado ${esperado.has_attachments}`);
    }
    if (!Array.isArray(salida.attachments_meta)) fallo('falta attachments_meta');
    if (!igual(binary, item.binary)) fallo('binary no se conserva tal cual');

    // attachments_meta frente al manifiesto: los adjuntos con clave son los binarios que entregó el trigger.
    const conClave = esperado.adjuntos.filter((a) => a.clave);
    const meta = salida.attachments_meta || [];
    if (meta.length !== conClave.length) fallo(`attachments_meta tiene ${meta.length} elementos, esperado ${conClave.length}`);
    for (const a of conClave) {
      const m = meta.find((x) => x.clave === a.clave);
      if (!m) {
        fallo(`${a.clave} no está en attachments_meta`);
        continue;
      }
      adjuntosRevisados++;
      // En Gmail mailparser sustituye el cid por un data: URI, así que no se puede recuperar (spike #22).
      const cid = e.proveedor === 'gmail' ? null : a.inline ? a.cid : null;
      const debe = { nombre: a.nombre, mime_declarado: a.mime_declarado, bytes: a.bytes, inline: a.inline, cid, es_cuerpo: false };
      for (const [campo, valor] of Object.entries(debe)) {
        if (m[campo] !== valor) fallo(`${a.clave}.${campo} = ${JSON.stringify(m[campo])}, esperado ${JSON.stringify(valor)}`);
      }
    }

    // Gmail sin descarga de adjuntos (01 todavía sin C4, #57): solo queda la cabecera Content-Type.
    if (e.proveedor === 'gmail' && 'has_attachments_sin_descarga' in esperado) {
      const { _attachments_downloaded, ...json } = item.json;
      const [{ json: sinDescarga }] = normalizar([{ json }]);
      if (sinDescarga.has_attachments !== esperado.has_attachments_sin_descarga) {
        fallo(`sin descarga has_attachments ${sinDescarga.has_attachments}, esperado ${esperado.has_attachments_sin_descarga}`);
      }
      if (!igual(sinDescarga.attachments_meta, [])) fallo('sin descarga attachments_meta debería estar vacío');
    }

    if (e.proveedor !== 'gmail') {
      if ('_attachments_downloaded' in (salida.raw || {})) fallo('raw de Outlook incluye _attachments_downloaded');
      // Valor anterior al cambio: hasAttachments de Graph.
      if (salida.has_attachments !== Boolean(item.json.hasAttachments)) {
        cambiosOutlook.push(`${e.id}: hasAttachments=${item.json.hasAttachments} -> ${salida.has_attachments}`);
      }
    }

    if (e.cargas > 1) {
      const salidas = normalizar(Array.from({ length: e.cargas }, () => item));
      if (!salidas.every((s) => igual(s, salidas[0]))) fallo('las cargas repetidas no producen la misma salida');
    }

    if (anterior) {
      const [{ json: antes }] = anterior([item]);
      // _attachments_downloaded es una marca interna de 01 que ya no se guarda en el raw de Outlook.
      if (antes.raw && antes.provider === 'outlook') delete antes.raw._attachments_downloaded;
      if (!igual(sinAdjuntos(salida), sinAdjuntos(antes))) fallo(`campos distintos de has_attachments cambian frente a ${base}`);
      if (e.proveedor === 'gmail' && antes.has_attachments !== salida.has_attachments) {
        cambiosGmail.push(`${e.id}: ${base} ${antes.has_attachments} -> ${salida.has_attachments}`);
      }
    }

    const resumen = meta.map((m) => `${m.nombre ?? m.clave}${m.inline ? ' (inline)' : ''}`).join(', ');
    console.log(`${e.id.padEnd(24)} ${e.proveedor.padEnd(7)} has_attachments=${String(salida.has_attachments).padEnd(5)} meta=${meta.length}${resumen ? `  ${resumen.slice(0, 90)}` : ''}`);
  }

  // Salida real de parseRawEmail (mailparser 3.9.3 en n8n 2.42.6) e items Graph del spike #22.
  const spike = path.join(RAIZ, 'tests', 'fixtures', 'spike-22');
  const salidaSpike = require(path.join(spike, 'salida-parseRawEmail.json'));
  const outlookSpike = require(path.join(spike, 'outlook-graph-fake.json'));
  const manifiestoSpike = require(path.join(spike, 'manifiesto-spike22.json'));
  const cuenta = { _provider: 'gmail', _account: 'fake.gmail@example.test', _account_kind: 'personal' };
  console.log('');
  for (const [id, esperado] of Object.entries(manifiestoSpike.casos)) {
    const caso = salidaSpike.casos[id];
    const json = { ...caso.json_con_descarga, ...cuenta, headers: { 'content-type': caso.content_type_cabecera } };
    const [{ json: con }] = normalizar([{ json: { ...json, _attachments_downloaded: true }, binary: caso.binary_con_descarga }]);
    const [{ json: sin }] = normalizar([{ json, ...(caso.binary_sin_descarga ? { binary: caso.binary_sin_descarga } : {}) }]);
    revisados++;
    if (con.has_attachments !== esperado.con_descarga) errores.push(`spike ${id}: con descarga ${con.has_attachments}, esperado ${esperado.con_descarga}`);
    if (sin.has_attachments !== esperado.sin_descarga) errores.push(`spike ${id}: sin descarga ${sin.has_attachments}, esperado ${esperado.sin_descarga}`);
    console.log(`spike ${id.padEnd(26)} gmail   con_descarga=${String(con.has_attachments).padEnd(5)} sin_descarga=${sin.has_attachments}`);
  }
  for (const [id, esperado] of Object.entries(manifiestoSpike.outlook)) {
    const item = outlookSpike.items[id];
    const [{ json: salida }] = normalizar([{ ...item, json: { ...item.json, _provider: 'outlook', _account: 'fake.outlook@example.test', _account_kind: 'personal' } }]);
    const inline = (salida.attachments_meta || []).filter((a) => a.inline).map((a) => a.nombre);
    revisados++;
    if (salida.has_attachments !== esperado.esperado) errores.push(`spike ${id}: ${salida.has_attachments}, esperado ${esperado.esperado}`);
    if ((esperado.inline_esperados || []).join(',') !== inline.join(',')) errores.push(`spike ${id}: inline ${inline}, esperado ${esperado.inline_esperados || []}`);
    console.log(`spike ${id.padEnd(26)} outlook has_attachments=${String(salida.has_attachments).padEnd(5)} inline=[${inline.join(',')}]`);
  }

  console.log('');
  if (cambiosOutlook.length) {
    console.log('Outlook/M365 con valor distinto del anterior (deliberado, observación de QA en #29):');
    for (const c of cambiosOutlook) console.log(`  ${c}`);
  }
  if (cambiosGmail.length) {
    console.log(`Gmail con valor distinto de ${base} (bug #28 corregido):`);
    for (const c of cambiosGmail) console.log(`  ${c}`);
  }
  if (errores.length) {
    console.log(`\n${errores.length} diferencia(s):`);
    for (const err of errores) console.log(`  ${err}`);
    process.exitCode = 1;
    return;
  }
  console.log(`\nok  ${revisados} casos (escenarios fake y spike #22) y ${adjuntosRevisados} adjuntos coinciden con sus manifiestos${base ? `; sin cambios frente a ${base} fuera de has_attachments y attachments_meta` : ''}.`);
}

main();
