'use strict';
// Reenvíos automáticos desactivados por defecto (D35, migración 023, #659). Las pruebas que reenvían los activan en su
// propia base, como haría el usuario con scripts/reenvios.ps1 -Activar, e importan una copia de 03 cuya regla
// reenvio-ejemplo reenvía a contabilidad@example.test, como antes de #659.

const ACTIVAR = `INSERT INTO mail.settings (key, value) VALUES ('forwards_enabled', 'on')
  ON CONFLICT (key) DO UPDATE SET value = 'on', updated_at = now();`;
const DESACTIVAR = `INSERT INTO mail.settings (key, value) VALUES ('forwards_enabled', 'off')
  ON CONFLICT (key) DO UPDATE SET value = 'off', updated_at = now();`;
const MOTIVO = 'bloqueado: reenvíos desactivados (D35)';
const DESTINO = 'contabilidad@example.test';

// Copia del workflow 03 (objeto ya leído) con forward_to = [DESTINO] en "Acciones: reenvio-ejemplo".
function reglasConReenvio(w03) {
  const w = JSON.parse(JSON.stringify(w03));
  const set = w.nodes.find((n) => n.name === 'Acciones: reenvio-ejemplo');
  const campo = set && set.parameters.assignments.assignments.find((a) => a.name === 'forward_to');
  if (!campo) throw new Error('03 sin forward_to en "Acciones: reenvio-ejemplo"');
  campo.value = `={{ ["${DESTINO}"] }}`;
  return w;
}

// 03 como antes de #659 (el que el usuario puede tener aún en su stack): reenvio-ejemplo reenvía y "Construir acciones"
// encola el forward sin mirar forwards_enabled.
function reglasAntiguas(w03) {
  const w = reglasConReenvio(w03);
  const nodo = w.nodes.find((n) => n.name === 'Construir acciones');
  const antes = nodo.parameters.jsCode;
  nodo.parameters.jsCode = antes.replace(' && e.forwards_enabled === true', '');
  if (nodo.parameters.jsCode === antes) throw new Error('03 sin la condición forwards_enabled en "Construir acciones"');
  return w;
}

module.exports = { ACTIVAR, DESACTIVAR, MOTIVO, DESTINO, reglasConReenvio, reglasAntiguas };
