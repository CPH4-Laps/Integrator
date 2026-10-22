#!/usr/bin/env node
// Actualiza y publica un workflow con la API pública del servidor n8n en marcha, sin reiniciarlo (#904). Lo ejecuta
// scripts\actualizar-00.ps1 -ViaApi dentro del contenedor de n8n (http://localhost:5678). El servidor vuelve a registrar
// los triggers y schedules del workflow al publicarlo; el staticData no se manda, así que conserva el punto de lectura
// que tiene ahora. Solo imprime códigos HTTP, el id y si queda publicado: nunca la API key, la dirección ni los nodos.
// Uso: node n8n-api-actualizar.js <workflow.json> <archivo-api-key> <id16>
'use strict';

const fs = require('fs');

const [archivo, archivoClave, id] = process.argv.slice(2);
const fallar = (m) => { console.error(`ERROR: ${m}`); process.exit(1); };
if (!/^[A-Za-z0-9]{16}$/.test(id || '')) fallar('id de workflow no valido');
const clave = fs.readFileSync(archivoClave, 'utf8').trim();
if (!clave) fallar('la API key esta vacia');
let w = JSON.parse(fs.readFileSync(archivo, 'utf8').replace(/^\uFEFF/, ''));
if (Array.isArray(w)) w = w[0];
if (w.id !== id) fallar('el workflow no tiene el id pedido');

// Ajustes que admite la API pública; cualquier otro la hace responder 400.
const AJUSTES = ['saveExecutionProgress', 'saveManualExecutions', 'saveDataErrorExecution', 'saveDataSuccessExecution',
  'executionTimeout', 'errorWorkflow', 'timezone', 'executionOrder', 'callerPolicy', 'callerIds'];
const settings = Object.fromEntries(Object.entries(w.settings ?? {}).filter(([k]) => AJUSTES.includes(k)));
const base = `http://localhost:5678/api/v1/workflows/${id}`;
const cabeceras = { 'X-N8N-API-KEY': clave, 'Content-Type': 'application/json', Accept: 'application/json' };
const detalle = async (r) => String(await r.text()).replace(/[^\s@<>"']+@[^\s@<>"']+/g, '<direccion>').replace(/\s+/g, ' ').slice(0, 200);

(async () => {
  const put = await fetch(base, { method: 'PUT', headers: cabeceras,
    body: JSON.stringify({ name: w.name, nodes: w.nodes, connections: w.connections, settings }) });
  if (!put.ok) fallar(`PUT ${put.status}: ${await detalle(put)}`);
  const act = await fetch(`${base}/activate`, { method: 'POST', headers: cabeceras });
  if (!act.ok) fallar(`PUT ${put.status}, POST activate ${act.status}: ${await detalle(act)}`);
  const get = await fetch(base, { headers: cabeceras });
  const estado = get.ok ? await get.json() : {};
  if (!get.ok || estado.active !== true) fallar(`PUT ${put.status}, activate ${act.status}, GET ${get.status}: el workflow no quedo publicado`);
  console.log(`${id} actualizado y publicado por la API (PUT ${put.status}, activate ${act.status}), sin reiniciar n8n.`);
})().catch((e) => fallar(`sin respuesta de la API: ${String(e.message).slice(0, 120)}`));
