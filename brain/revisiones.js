import { readFileSync, existsSync } from 'node:fs';
import { config } from './config.js';

let cache = { hasta: 0, mapa: new Map() };

export function decisionesRevision() {
  if (Date.now() < cache.hasta) return cache.mapa;
  const mapa = new Map();
  const ruta = config.revisiones;
  if (ruta && existsSync(ruta)) {
    const txt = readFileSync(ruta, 'utf8');
    for (const linea of txt.split(/\r?\n/)) {
      if (!linea.trim()) continue;
      try {
        const j = JSON.parse(linea);
        const id = Number(j.id);
        const d = j.decision;
        if (Number.isInteger(id) && ['borrable', 'se_queda', 'dudoso', 'pendiente'].includes(d)) {
          mapa.set(id, { decision: d, motivo: typeof j.motivo === 'string' ? j.motivo.slice(0, 500) : null });
        }
      } catch {
        // linea rota: se ignora
      }
    }
  }
  cache = { hasta: Date.now() + 30_000, mapa };
  return mapa;
}

export function aplicarRevisiones(payload, decisionPedida) {
  const mapa = decisionesRevision();
  const lista = Array.isArray(payload.candidates) ? payload.candidates : [];
  const mezclados = lista.map((c) => {
    const r = mapa.get(c.id);
    if (!r) return { ...c, executable: false };
    return { ...c, decision: r.decision, motivo: r.motivo ?? c.motivo, executable: false };
  });
  const filtrados = !decisionPedida || decisionPedida === 'pool'
    ? mezclados
    : mezclados.filter((c) => c.decision === decisionPedida);
  return {
    ...payload,
    candidates: filtrados,
    executable: false,
    delete_mode: 'off',
    revisiones: mapa.size,
  };
}
