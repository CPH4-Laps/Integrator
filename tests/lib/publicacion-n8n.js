// Espera a que n8n tenga publicados de verdad los workflows publicados con "n8n publish:workflow" (#656).
//
// En n8n 2.x, con el servicio de publicación activo (N8N_USE_WORKFLOW_PUBLICATION_SERVICE, true por defecto), el nodo
// Execute Workflow solo ejecuta la versión que figura en workflow_published_version, y "n8n publish:workflow" solo
// cambia active y activeVersionId en workflow_entity. La fila de workflow_published_version la escribe después el n8n
// en marcha: su reconciliador (cada 10 s) ve la diferencia y la encola en workflow_publication_outbox, que se procesa
// enseguida o en la siguiente vuelta (cada 15 s). Hasta entonces, llamar al sub-workflow falla con «Workflow is not
// active and cannot be executed» (si nunca se había publicado) o ejecuta la versión publicada anterior.
//
//   const { esperarPublicacion } = require('../lib/publicacion-n8n');
//   await esperarPublicacion((sql) => valorEnLaBaseDeN8n(sql), ['mhNormalizarGua2', 'mhReglasCorreo03']);
//
// consultar(sql) ejecuta el SQL en la base de n8n (con un rol que lea sus tablas) y devuelve la salida de psql -At.
'use strict';

const TIEMPO_POR_DEFECTO = 120000;
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

const SQL_TABLA = "SELECT to_regclass('workflow_published_version') IS NOT NULL;";

// Por id: si existe, su activeVersionId, la versión de workflow_published_version y el último registro del outbox.
function sqlEstado(ids) {
  return `SELECT coalesce(json_agg(json_build_object('id', i.id, 'existe', w.id IS NOT NULL, 'activa', w."activeVersionId",
  'publicada', pv."publishedVersionId", 'outbox', o.estado) ORDER BY i.id), '[]')
FROM unnest(ARRAY[${ids.map((id) => `'${id}'`).join(', ')}]::varchar[]) AS i(id)
LEFT JOIN workflow_entity w ON w.id = i.id
LEFT JOIN workflow_published_version pv ON pv."workflowId" = i.id
LEFT JOIN LATERAL (SELECT concat_ws(': ', x.status, left(x."errorMessage", 200)) AS estado FROM workflow_publication_outbox x
  WHERE x."workflowId" = i.id ORDER BY x.id DESC LIMIT 1) o ON true;`;
}

const pendientesDe = (estado) => estado.filter((e) => !e.existe || !e.activa || e.publicada !== e.activa);
const describir = (e) => (!e.existe ? `${e.id}: no existe en n8n`
  : !e.activa ? `${e.id}: sin publicar (activeVersionId vacio)`
    : `${e.id}: activeVersionId ${e.activa}, workflow_published_version ${e.publicada || 'sin fila'}, outbox ${e.outbox || 'sin registros'}`);

/**
 * Espera a que cada id tenga en workflow_published_version su activeVersionId (la versión que publicó la CLI), que es
 * lo que el nodo Execute Workflow puede llamar. Falla enseguida si alguno no existe o no está publicado, y con el
 * estado de los pendientes si pasa tiempoMs. Sin workflow_published_version (servicio de publicación desactivado) no
 * espera: n8n llama a la activeVersionId directamente. Devuelve { ms, estado } (estado null si no hay tabla).
 */
async function esperarPublicacion(consultar, ids, { tiempoMs = TIEMPO_POR_DEFECTO, pausaMs = 500 } = {}) {
  const pedidos = [...new Set([].concat(ids || []).map(String))];
  for (const id of pedidos) if (!/^[A-Za-z0-9]{1,36}$/.test(id)) throw new Error(`id de workflow no valido: ${id}`);
  const t = Date.now();
  if (!pedidos.length) return { ms: 0, estado: [] };
  if (String(await consultar(SQL_TABLA)).trim() !== 't') return { ms: Date.now() - t, estado: null };
  for (;;) {
    const estado = JSON.parse(String(await consultar(sqlEstado(pedidos))).trim().split('\n').pop());
    const pendientes = pendientesDe(estado);
    if (!pendientes.length) return { ms: Date.now() - t, estado };
    if (pendientes.some((e) => !e.existe || !e.activa) || Date.now() - t > tiempoMs) {
      throw new Error(`n8n no ha publicado ${pendientes.map((e) => e.id).join(', ')} tras ${((Date.now() - t) / 1000).toFixed(1)} s `
        + `(el nodo Execute Workflow no podria llamarlos): ${pendientes.map(describir).join('; ')}. `
        + 'El n8n de la prueba debe seguir en marcha: es quien escribe workflow_published_version.');
    }
    await dormir(pausaMs);
  }
}

module.exports = { esperarPublicacion, sqlEstado, TIEMPO_POR_DEFECTO };
