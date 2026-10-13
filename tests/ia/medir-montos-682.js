#!/usr/bin/env node
// #682: métrica de montos de la validación determinista (prompts/ext-v2/validacion.js) con el conjunto de #74, antes
// (--referencia, por defecto 22bd3dc) y ahora. Sin Docker ni modelo: el prompt no cambia, así que se miden las salidas
// que puede dar el modelo para cada monto anotado: la correcta y los errores de escala típicos de leer mal los
// separadores (×1000, ÷1000, ×100, ÷100, ×10, ÷10). Un error de escala solo puede pasar si coincide con otra cifra
// escrita en la misma cita (p. ej. el 19 de «IVA 19 %»): se listan aparte.
//   node tests/ia/medir-montos-682.js [--referencia 22bd3dc] [--salida archivo.txt]
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const RAIZ = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const opcion = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const REFERENCIA = opcion('--referencia', '22bd3dc');
const salida = opcion('--salida', null);
const lineas = [];
const log = (s = '') => { lineas.push(s); console.log(s); };

const cargar = (src) => { const module = { exports: {} }; new Function('module', src)(module); return module.exports; };
const ahora = require(path.join(RAIZ, 'prompts', 'ext-v2', 'validacion.js'));
const antes = cargar(execFileSync('git', ['show', `${REFERENCIA}:prompts/ext-v2/validacion.js`], { cwd: RAIZ, encoding: 'utf8' }));
const entradaMod = require(path.join(RAIZ, 'prompts', 'ext-v2', 'entrada.js'));
const conjunto = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'evaluacion', 'conjunto.json'), 'utf8'));

const base = { categoria: 'factura', prioridad: 'media', requiere_accion: false, senales_riesgo: [], resumen: 'x', montos: [], fechas: [],
  compromisos: [], entidades: { organizaciones: [], personas: [], referencias: [] }, confianza: 0.9 };
const FACTORES = [1000, 1 / 1000, 100, 1 / 100, 10, 1 / 10];
const redondear = (x) => Math.round(x * 100) / 100;
const TRES_CIFRAS = /\d[.,']\d{3}(?![\d])/;

const m = { antes: { ok: 0, err: 0, errAceptados: [] }, ahora: { ok: 0, err: 0, errAceptados: [] } };
let total = 0;
let conTresCifras = 0;
for (const caso of conjunto.casos) {
  const c = caso.correo;
  const ctx = { recibido: c.recibido, asunto: entradaMod.limpiar(c.asunto), cuerpo: entradaMod.limpiar(c.cuerpo),
    adjuntos: (c.adjuntos || []).map((a) => ({ id: a.id, texto: entradaMod.limpiar(a.texto) })) };
  for (const e of caso.esperado.montos) {
    total += 1;
    if (TRES_CIFRAS.test(e.cita)) conTresCifras += 1;
    const salidaCon = (valor) => ({ ...base, montos: [{ evidence_quote: e.cita, origen_tipo: e.origen_tipo, origen_adjunto_id: e.origen_adjunto_id ?? null,
      valor, moneda: e.moneda, tipo: e.tipo, concepto: 'x' }] });
    for (const [nombre, v] of [['antes', antes], ['ahora', ahora]]) {
      if (v.validarExtraccion(salidaCon(e.valor), ctx).data.montos.length === 1) m[nombre].ok += 1;
      for (const f of FACTORES) {
        const malo = redondear(e.valor * f);
        if (malo === e.valor || malo === 0) continue;
        m[nombre].err += 1;
        if (v.validarExtraccion(salidaCon(malo), ctx).data.montos.length === 1) m[nombre].errAceptados.push(`${caso.id} «${e.cita}» ${e.valor} -> ${malo}`);
      }
    }
  }
}
const pct = (a, b) => `${((100 * a) / b).toFixed(1)} %`;
log(`# #682: métrica de montos de la validación determinista con el conjunto de #74 (${conjunto.casos.length} correos, ${total} montos anotados)`);
log(`Referencia «antes»: ${REFERENCIA}. Montos cuya cita tiene un separador seguido de 3 cifras (98.450, 1,500...): ${conTresCifras}.`);
log('\n| Validación | Monto correcto aceptado | Errores de escala aceptados | Precisión de los montos aceptados |');
log('| --- | --- | --- | --- |');
for (const n of ['antes', 'ahora']) {
  const x = m[n];
  log(`| ${n} | ${x.ok}/${total} (${pct(x.ok, total)}) | ${x.errAceptados.length}/${x.err} (${pct(x.errAceptados.length, x.err)}) | ${pct(x.ok, x.ok + x.errAceptados.length)} |`);
}
for (const n of ['antes', 'ahora']) {
  log(`\n## Errores de escala que la validación ${n} acepta (${m[n].errAceptados.length})`);
  for (const l of m[n].errAceptados) log(`- ${l}`);
}
const ev38 = { recibido: '2026-10-13T10:00:00Z', asunto: 'Factura acueducto', cuerpo: 'Valor a pagar: $ 98.450', adjuntos: [] };
const caso38 = (valor) => ({ ...base, montos: [{ evidence_quote: 'Valor a pagar: $ 98.450', origen_tipo: 'cuerpo', origen_adjunto_id: null, valor, moneda: 'COP', tipo: 'total', concepto: 'x' }] });
log('\n## EV38 (salida real de qwen3.5:4b en la evidencia de #682): cita «Valor a pagar: $ 98.450»');
for (const [n, v] of [['antes', antes], ['ahora', ahora]]) {
  const r = (valor) => { const x = v.validarExtraccion(caso38(valor), ev38); return `${x.estado} ${JSON.stringify(x.errores.map((e) => e.regla))}`; };
  log(`- ${n}: valor 98.45 -> ${r(98.45)}; valor 98450 -> ${r(98450)}`);
}
if (salida) fs.writeFileSync(salida, lineas.join('\n') + '\n', 'utf8');
