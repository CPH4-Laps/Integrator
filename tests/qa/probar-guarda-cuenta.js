#!/usr/bin/env node
// Prueba de #755 sin Docker: las guardas «Comprobar cuenta» de 00 Mailhub Gmail completo y de 01 Ingesta de correo.
//   1. 00: el generador la pone entre «Cuenta: Gmail» y todo lo demás (02, Después de la ingesta y Comprobar fallos, en
//      ese orden); para con la dirección de ejemplo, con cualquier dominio reservado o sin dirección, y deja pasar los
//      ítems sin cambios con una dirección configurada.
//   2. 01: todas las filas llegan a «Normalizar y guardar» solo a través de ella; para con las direcciones de ejemplo
//      del propio 01 o sin dirección, y deja pasar las cuentas example.test de las pruebas con datos fake.
// Ejecuta el jsCode de cada guarda con un $input como el de n8n (runOnceForAllItems). Solo datos fake.
// Uso: node tests/qa/probar-guarda-cuenta.js
'use strict';

const fs = require('fs');
const path = require('path');
const generador = require('../../scripts/generar-workflow-00');

const RAIZ = path.resolve(__dirname, '..', '..');
let fallos = 0;
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const leer = (archivo) => JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8'));
const destinos = (w, nodo, salida = 0) => (w.connections[nodo]?.main?.[salida] ?? []).map((c) => c.node);
const origenes = (w, nodo) => Object.entries(w.connections)
  .flatMap(([de, s]) => (s.main ?? []).flatMap((rama) => (rama ?? []).filter((c) => c.node === nodo).map(() => de)));

// Ejecuta el código de un nodo Code (modo para todos los ítems). Devuelve { items } o { error }.
function ejecutar(codigo, items) {
  const $input = { all: () => items, first: () => items[0] };
  try {
    return { items: new Function('$input', codigo)($input) };
  } catch (e) {
    return { error: e.message };
  }
}
const item = (cuenta, extra = {}) => ({ json: { _account: cuenta, _provider: 'gmail', _account_kind: 'personal', subject: 'fake', ...extra },
  binary: { attachment_0: { data: 'ZmFrZQ==', mimeType: 'text/plain', fileName: 'fake.txt' } } });

function probar00() {
  console.log('\n## 00 Mailhub Gmail completo');
  ok(!generador.desactualizado(), 'el 00 del repo coincide con lo que genera scripts/generar-workflow-00.js');
  const w = leer('00-mailhub-gmail-completo.json');
  const g = w.nodes.find((n) => n.name === 'Comprobar cuenta');
  ok(!!g && g.type === 'n8n-nodes-base.code' && !g.onError, 'Comprobar cuenta es un nodo Code sin salida de error (un fallo para la ejecución)');
  ok(JSON.stringify(destinos(w, 'Cuenta: Gmail')) === '["Comprobar cuenta"]', 'Cuenta: Gmail solo va a Comprobar cuenta', JSON.stringify(destinos(w, 'Cuenta: Gmail')));
  const orden = destinos(w, 'Comprobar cuenta');
  const pos = new Map(w.nodes.map((n) => [n.name, n.position]));
  const deArribaAbajo = [...orden].sort((a, b) => pos.get(a)[1] - pos.get(b)[1] || pos.get(a)[0] - pos.get(b)[0]);
  ok(JSON.stringify(deArribaAbajo) === JSON.stringify(['02 · Llamado desde ingesta', 'Después de la ingesta', 'Comprobar fallos']),
    'Comprobar cuenta reparte, de arriba abajo, a 02 · Llamado desde ingesta, Después de la ingesta y Comprobar fallos', deArribaAbajo.join(' > '));
  ok(JSON.stringify(origenes(w, '02 · Llamado desde ingesta')) === '["Comprobar cuenta"]', 'a 02 solo se llega a través de Comprobar cuenta',
    origenes(w, '02 · Llamado desde ingesta').join(', '));
  const cuenta = w.nodes.find((n) => n.name === 'Cuenta: Gmail').parameters.assignments.assignments.find((a) => a.name === '_account').value;
  ok(cuenta === 'tu.cuenta@example.test', `el 00 del repo trae la dirección de ejemplo (${cuenta})`);
  const nota = w.nodes.find((n) => n.name === 'Instrucciones').parameters.content;
  ok(/Comprobar cuenta \(#755, #765\)/.test(nota) && /diagnostico\.ps1/.test(nota), 'las instrucciones explican la guarda y el aviso de diagnostico.ps1');

  const codigo = g.parameters.jsCode;
  for (const c of [cuenta, 'TU.CUENTA@EXAMPLE.TEST', 'alguien@correo.example.test', 'a@b.test', 'a@ejemplo.example', 'a@x.invalid', 'a@localhost',
    'a@example.com', 'a@sub.example.org', 'tu.cuenta@gmail.com', 'TU@OUTLOOK.COM', ' tu@empresa.com ', '', '   ', 'sin-arroba', null]) {
    const r = ejecutar(codigo, [item(c)]);
    ok(!!r.error && /No se ha guardado nada/.test(r.error) && !(c && /@/.test(c) && r.error.includes(String(c).trim().toLowerCase().split('@')[0] + '@')),
      `00 para con ${JSON.stringify(c)} (sin repetir la parte local de la dirección)`, r.error ?? JSON.stringify(r.items));
  }
  const r = ejecutar(codigo, [item(cuenta)]);
  ok(/sigue con una dirección de ejemplo \(@example\.test\)/.test(r.error ?? '') && /04 · Por cuenta/.test(r.error ?? ''),
    '00: el error dice qué cambiar (_account y la salida de 04 · Por cuenta)', r.error);
  const buenos = [item('buzon.propio@correo-propio.mailhub'), item('buzon.propio@correo-propio.mailhub', { subject: 'otro' })];
  const pasa = ejecutar(codigo, buenos);
  ok(!pasa.error && pasa.items.length === 2 && pasa.items.every((x, i) => x === buenos[i]),
    '00 deja pasar los ítems sin cambios (con sus binarios) con una dirección de un dominio no reservado', pasa.error);
  const mezcla = ejecutar(codigo, [item('buzon.propio@correo-propio.mailhub'), item(cuenta)]);
  ok(!!mezcla.error, '00 para si cualquier ítem del lote trae la dirección de ejemplo');
}

function probar01() {
  console.log('\n## 01 Ingesta de correo');
  const w = leer('01-ingesta-correo.json');
  const g = w.nodes.find((n) => n.name === 'Comprobar cuenta');
  ok(!!g && g.type === 'n8n-nodes-base.code' && !g.onError, 'Comprobar cuenta es un nodo Code sin salida de error');
  ok(JSON.stringify(origenes(w, 'Normalizar y guardar')) === '["Comprobar cuenta"]' && JSON.stringify(destinos(w, 'Comprobar cuenta')) === '["Normalizar y guardar"]',
    'Normalizar y guardar solo recibe de Comprobar cuenta', origenes(w, 'Normalizar y guardar').join(', '));
  const llegan = origenes(w, 'Comprobar cuenta').sort();
  const esperados = ['Cuenta: tu.cuenta@gmail.com', 'Juntar inline: tu@empresa.com', 'Juntar inline: tu@outlook.com',
    '¿Inline sin descargar? tu@empresa.com', '¿Inline sin descargar? tu@outlook.com'].sort();
  ok(JSON.stringify(llegan) === JSON.stringify(esperados), 'las tres filas llegan a Comprobar cuenta (Gmail directa; Outlook y M365 por sus dos caminos)', llegan.join(', '));
  const nota = w.nodes.find((n) => n.name === 'Instrucciones').parameters.content;
  ok(/`Comprobar cuenta` -> `Normalizar y guardar`/.test(nota) && /#755/.test(nota), 'las instrucciones de 01 mencionan la guarda');

  const codigo = g.parameters.jsCode;
  for (const c of ['tu.cuenta@gmail.com', 'tu@outlook.com', 'TU@EMPRESA.COM', ' tu@outlook.com ', '', 'sin-arroba', null]) {
    const r = ejecutar(codigo, [item(c)]);
    ok(!!r.error && /No se ha guardado nada/.test(r.error), `01 para con ${JSON.stringify(c)}`, r.error ?? 'pasa');
  }
  for (const c of ['fake.outlook@example.test', 'fake.m365@example.test', 'buzon.propio@correo-propio.mailhub']) {
    const items = [item(c)];
    const r = ejecutar(codigo, items);
    ok(!r.error && r.items.length === 1 && r.items[0] === items[0], `01 deja pasar ${c} sin cambios (pruebas fake y cuentas configuradas)`, r.error);
  }
}

probar00();
probar01();
console.log(`\n${fallos ? `${fallos} FALLO(S)` : 'Todo correcto'}`);
process.exitCode = fallos ? 1 : 0;
