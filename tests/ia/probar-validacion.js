#!/usr/bin/env node
// Prueba de la validación determinista de ext-v2 (#78, prompts/ext-v2/validacion.js) sin Docker ni modelo:
// un caso por criterio de aceptación y, con el conjunto de #74, que las citas anotadas (la salida perfecta) no se descartan.
// Uso (desde la raíz del repo): node tests/ia/probar-validacion.js [--salida <archivo.txt>]
'use strict';

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const v = require(path.join(RAIZ, 'prompts', 'ext-v2', 'validacion.js'));
const entradaMod = require(path.join(RAIZ, 'prompts', 'ext-v2', 'entrada.js'));
const conjunto = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'evaluacion', 'conjunto.json'), 'utf8'));

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
let fallos = 0;
const lineas = [];
const log = (t = '') => { lineas.push(t); console.log(t); };
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${detalle}` : ''}`);
}
const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const reglas = (r) => r.errores.map((e) => `${e.regla}${e.elemento ? `@${e.elemento}` : ''}`);

// Correo fake con un adjunto propio (id 501). El adjunto 999 es de otro correo.
const ctx = {
  recibido: '2026-10-12T15:00:00Z',
  asunto: 'Factura FE-2001 de Servicios Ficticios SAS',
  cuerpo: 'Hola,\nTotal a pagar: $ 1.234.567,89. Paga antes del 20/10/2026.\nEn dólares: USD 1,234.50.\n'
    + 'Envíanos el soporte a más tardar el 15 de octubre.\nCita el 03/04/2027 a las 10:00.',
  adjuntos: [{ id: 501, texto: 'FACTURA FE-2001\nSubtotal: 100.000,00 COP\nIVA 19 %: 19.000,00 COP\nTotal: 119.000,00 COP\nVence: 2026-10-30\nReferencia de pago REF-77001' }],
};
const base = { categoria: 'factura', prioridad: 'alta', requiere_accion: true, senales_riesgo: [], resumen: 'Factura FE-2001.',
  montos: [], fechas: [], compromisos: [], entidades: { organizaciones: [], personas: [], referencias: [] }, confianza: 0.9 };
const monto = (valor, moneda, cita, origen = 'cuerpo', id = null, tipo = 'total') => ({ evidence_quote: cita, origen_tipo: origen, origen_adjunto_id: id, valor, moneda, tipo, concepto: 'Total' });
const fecha = (f, cita, origen = 'cuerpo', id = null) => ({ evidence_quote: cita, origen_tipo: origen, origen_adjunto_id: id, fecha: f, tipo: 'vencimiento' });
const correr = (cambios) => v.validarExtraccion({ ...base, ...cambios }, ctx);

log('## Normalización (paso 2)');
ok(v.normalizar('  Total\u200b a  PAGAR:\n\u201C$\u00a0245\u201D \u2013 ok ') === 'total a pagar: "$ 245" - ok', 'NFKC, sin ancho cero, minúsculas, comillas y guiones unificados, espacios colapsados');

log('\n## Criterio 1: la evidence_quote debe ser subcadena normalizada de su origen');
let r = correr({ montos: [monto(1234567.89, 'COP', 'TOTAL A PAGAR:   $ 1.234.567,89'), monto(500000, 'COP', 'Total a pagar: $ 500.000,00')] });
ok(r.data.montos.length === 1 && r.data.montos[0].valor === 1234567.89 && igual(reglas(r), ['moneda_inferida@montos[0]', 'cita_no_literal@montos[1]']),
  'cita en mayúsculas y con espacios de más se acepta; la cita inventada se descarta y queda en validation_errors', JSON.stringify(reglas(r)));
r = correr({ montos: [monto(119000, 'COP', 'Total: 119.000,00 COP', 'cuerpo')] });
ok(r.data.montos.length === 0 && igual(reglas(r), ['cita_no_literal@montos[0]', 'mas_de_la_mitad_descartada']), 'una cita del adjunto atribuida al cuerpo se descarta (se busca solo en su origen)');
r = correr({ fechas: [fecha('2026-10-20', 'Paga antes del 20/10/2026', 'asunto')] });
ok(r.data.fechas.length === 0 && reglas(r)[0] === 'cita_no_literal@fechas[0]', 'fecha con la cita en otro origen (asunto) -> descartada');
r = correr({ compromisos: [{ evidence_quote: 'ok', origen_tipo: 'cuerpo', origen_adjunto_id: null, descripcion: 'Algo', responsable: 'yo', fecha_limite: null }] });
ok(r.data.compromisos.length === 0 && reglas(r)[0] === 'cita_no_literal@compromisos[0]', 'compromiso con una cita de menos de 3 caracteres -> descartado');
r = correr({ entidades: { organizaciones: [], personas: [], referencias: [{ tipo: 'otro', valor: 'REF-77001', evidence_quote: 'Referencia de pago REF-77001' }, { tipo: 'factura', valor: 'FE-9999', evidence_quote: 'Factura FE-9999' }] } });
ok(r.data.entidades.referencias.length === 1 && reglas(r)[0] === 'cita_no_literal@entidades.referencias[1]', 'referencias: la cita se busca en todo el correo; la inventada se descarta');
r = correr({ montos: [monto(0, 'COP', '')] });
ok(reglas(r)[0] === 'cita_no_literal@montos[0]', 'cita vacía -> descartada (no es subcadena de nada útil)');

log('\n## Criterio 2: origen_adjunto_id de otro correo');
r = correr({ montos: [monto(119000, 'COP', 'Total: 119.000,00 COP', 'adjunto', 501), monto(119000, 'COP', 'Total: 119.000,00 COP', 'adjunto', 999)] });
ok(r.data.montos.length === 1 && r.data.montos[0].origen_adjunto_id === 501 && igual(reglas(r), ['adjunto_ajeno@montos[1]']), 'adjunto 999 (de otro correo) -> descartado; el 501 (de este correo) se acepta', JSON.stringify(reglas(r)));
r = correr({ fechas: [fecha('2026-10-30', 'Vence: 2026-10-30', 'adjunto', null)] });
ok(reglas(r)[0] === 'adjunto_ajeno@fechas[0]', 'origen adjunto sin origen_adjunto_id -> descartado');

log('\n## Criterio 3: el valor coincide al céntimo con una cifra de la cita (es-CO, en y sin separadores; #682: miles de 3 cifras, decimal de 1 o 2)');
ok(igual(v.cifras(v.normalizar('$ 1.234.567,89')).includes(1234567.89), true) && v.cifras('usd 1,234,567.89').includes(1234567.89)
  && v.cifras('total 245300').includes(245300) && v.cifras('1 234 567,89 cop').includes(1234567.89) && v.cifras('$ 245.300').includes(245300)
  && !v.cifras('1.234.567').includes(1234.567), 'lee 1.234.567,89 (es-CO), 1,234,567.89 (en), 245300, 1 234 567,89 y 245.300; 1.234.567 no es 1234,567');
r = correr({ montos: [monto(1234567.89, 'COP', 'Total a pagar: $ 1.234.567,89'), monto(1234.5, 'USD', 'USD 1,234.50'), monto(1234567.8, 'COP', 'Total a pagar: $ 1.234.567,89'), monto(1234568, 'COP', 'Total a pagar: $ 1.234.567,89')] });
ok(r.data.montos.length === 2 && igual(reglas(r).filter((x) => x.startsWith('monto_sin_cifra')), ['monto_sin_cifra@montos[2]', 'monto_sin_cifra@montos[3]']),
  'es-CO y en aceptados; 1.234.567,80 y 1.234.568 no coinciden al céntimo -> descartados', JSON.stringify(reglas(r)));
r = correr({ montos: [monto(119000, 'COP', 'IVA 19 %: 19.000,00 COP', 'adjunto', 501)] });
ok(reglas(r)[0] === 'monto_sin_cifra@montos[0]', 'un monto que no está en su cita (aunque esté en otra parte del adjunto) -> descartado');
// #682: un separador seguido de 3 cifras es de miles (es-CO y en); el decimal solo lleva 1 o 2 cifras.
const separadores = { ...ctx, cuerpo: 'Valor a pagar: $ 98.450\nCuota: 1,500 USD\nCargo: 98.45 USD\nSaldo: 1.234.567,89 COP\nTotal due: USD 1,234.56\nRef 10.000.00\nTarifa: 1.2345 USD\nAhorro: 1\'234.567 COP' };
const unMonto = (valor, moneda, cita) => v.validarExtraccion({ ...base, montos: [monto(valor, moneda, cita)] }, separadores);
const pasa = (valor, moneda, cita) => unMonto(valor, moneda, cita).data.montos.length === 1;
const sinCifra = (valor, moneda, cita) => reglas(unMonto(valor, moneda, cita))[0] === 'monto_sin_cifra@montos[0]';
ok(pasa(98450, 'COP', 'Valor a pagar: $ 98.450') && sinCifra(98.45, 'COP', 'Valor a pagar: $ 98.450'), '«$ 98.450»: 98450 sí; 98.45 (1000 veces menor) -> monto_sin_cifra');
ok(pasa(1500, 'USD', 'Cuota: 1,500 USD') && sinCifra(1.5, 'USD', 'Cuota: 1,500 USD'), '«1,500 USD»: 1500 sí; 1.5 -> monto_sin_cifra');
ok(pasa(98.45, 'USD', 'Cargo: 98.45 USD') && sinCifra(9845, 'USD', 'Cargo: 98.45 USD'), '«98.45 USD»: 98.45 sí; 9845 (sin el separador) -> monto_sin_cifra');
ok(pasa(1234567.89, 'COP', 'Saldo: 1.234.567,89 COP') && sinCifra(123456789, 'COP', 'Saldo: 1.234.567,89 COP') && sinCifra(1234.56789, 'COP', 'Saldo: 1.234.567,89 COP'),
  '«1.234.567,89 COP»: 1234567.89 sí; 123456789 y 1234.56789 no');
ok(pasa(1234.56, 'USD', 'Total due: USD 1,234.56') && sinCifra(123456, 'USD', 'Total due: USD 1,234.56'), '«USD 1,234.56» (en): 1234.56 sí; 123456 no');
ok(sinCifra(10000, 'COP', 'Ref 10.000.00') && sinCifra(1000000, 'COP', 'Ref 10.000.00') && sinCifra(1.2345, 'USD', 'Tarifa: 1.2345 USD') && sinCifra(12345, 'USD', 'Tarifa: 1.2345 USD'),
  'cifras mal formadas (10.000.00, 1.2345): ninguna lectura -> monto_sin_cifra');
ok(pasa(1234567, 'COP', 'Ahorro: 1\'234.567 COP'), '«1\'234.567» (apóstrofo de millones): 1234567');
ok(igual(v.cifras('$ 98.450'), [98450]) && igual(v.cifras('245.300'), [245300]) && igual(v.cifras('$ 1.500'), [1500]) && igual(v.cifras('98.45 usd'), [98.45])
  && igual(v.cifras('0,50'), [0.5]) && igual(v.cifras('10.000.00'), []), 'cifras(): una sola lectura por cifra bien escrita y ninguna para la mal formada');

log('\n## Criterio 4: moneda sustentada por la cita (sección 6.2, paso 5)');
r = correr({ montos: [monto(1234.5, 'COP', 'USD 1,234.50')] });
ok(r.data.montos[0].moneda === 'USD' && igual(r.errores[0], { regla: 'moneda_corregida', elemento: 'montos[0]', de: 'COP', a: 'USD' }), 'cita con USD y modelo COP -> corregida a USD');
r = correr({ montos: [monto(119000, 'USD', 'Total: 119.000,00 COP', 'adjunto', 501)] });
ok(r.data.montos[0].moneda === 'COP' && r.errores[0].regla === 'moneda_corregida', 'cita con COP y modelo USD -> corregida a COP');
r = correr({ montos: [monto(1234567.89, 'COP', 'Total a pagar: $ 1.234.567,89')] });
ok(r.data.montos[0].moneda === 'COP' && igual(r.errores[0], { regla: 'moneda_inferida', elemento: 'montos[0]', moneda: 'COP' }) && r.estado === 'partial', '«$» solo y modelo COP -> se conserva y se marca moneda_inferida (partial)');
r = correr({ montos: [monto(1234567.89, 'EUR', 'Total a pagar: $ 1.234.567,89')] });
ok(r.data.montos[0].moneda === 'COP' && igual(r.errores[0], { regla: 'moneda_inferida', elemento: 'montos[0]', de: 'EUR', a: 'COP' }), '«$» solo y modelo EUR -> COP (moneda por defecto) y moneda_inferida');
r = correr({ montos: [monto(119000, 'COP', 'Total: 119.000,00 COP', 'adjunto', 501)] });
ok(r.estado === 'valid' && r.errores.length === 0 && r.confianza === 0.9, 'COP explícito en la cita y modelo COP -> valid sin marcas, confianza 0.9');
ok(igual(v.monedasDe('total: 1.000 €'), ['EUR']) && igual(v.monedasDe('us$ 20'), ['USD']) && igual(v.monedasDe('20 pesos mexicanos'), ['MXN']) && igual(v.monedasDe('20 pesos'), ['COP']) && igual(v.monedasDe('$ 20'), []),
  'símbolos: € -> EUR, US$ -> USD, pesos mexicanos -> MXN, pesos -> COP, «$» solo -> ninguna');

log('\n## Criterio 5: fechas en [recepción − 1 año, recepción + 2 años] con día y mes en la cita');
r = correr({ fechas: [fecha('2026-10-20', 'Paga antes del 20/10/2026'), fecha('2026-10-15', 'a más tardar el 15 de octubre'), fecha('2026-10-30', 'Vence: 2026-10-30', 'adjunto', 501)] });
ok(r.data.fechas.length === 3 && r.estado === 'valid', '20/10/2026, «15 de octubre» (sin año) y 2026-10-30 aceptadas', JSON.stringify(reglas(r)));
r = correr({ fechas: [fecha('2026-10-21', 'Paga antes del 20/10/2026'), fecha('2026-10-20', 'Paga antes del'), fecha('2027-10-20', 'Paga antes del 20/10/2026')] });
ok(r.data.fechas.length === 0 && igual(reglas(r).slice(0, 3), ['fecha_sin_dia_y_mes@fechas[0]', 'fecha_sin_dia_y_mes@fechas[1]', 'fecha_sin_dia_y_mes@fechas[2]']),
  'otro día, cita sin día ni mes y otro año que el de la cita -> descartadas', JSON.stringify(reglas(r)));
const lejos = { ...ctx, cuerpo: `${ctx.cuerpo}\nContrato del 01/02/2020. Renovación el 15/11/2030. Pago el 2026-02-30.` };
r = v.validarExtraccion({ ...base, fechas: [fecha('2020-02-01', 'Contrato del 01/02/2020'), fecha('2030-11-15', 'Renovación el 15/11/2030'), fecha('2026-02-30', 'Pago el 2026-02-30'), fecha('20/10/2026', 'Paga antes del 20/10/2026')] }, lejos);
ok(igual(reglas(r).slice(0, 4), ['fecha_fuera_de_rango@fechas[0]', 'fecha_fuera_de_rango@fechas[1]', 'fecha_invalida@fechas[2]', 'fecha_invalida@fechas[3]']),
  '2020 (más de 1 año antes) y 2030 (más de 2 después) fuera de rango; 30 de febrero y una fecha que no es ISO, inválidas', JSON.stringify(reglas(r)));
r = correr({ fechas: [fecha('2027-04-03', 'Cita el 03/04/2027')] });
ok(r.data.fechas[0].fecha === '2027-04-03' && igual(r.errores[0], { regla: 'fecha_ambigua', elemento: 'fechas[0]', fecha: '2027-04-03' }), '03/04/2027 ambigua: se asume dd/mm (3 de abril) y se marca');
r = correr({ fechas: [fecha('2027-03-04', 'Cita el 03/04/2027')] });
ok(r.data.fechas[0].fecha === '2027-04-03' && igual(r.errores[0], { regla: 'fecha_ambigua', elemento: 'fechas[0]', de: '2027-03-04', a: '2027-04-03' }), 'si el modelo la leyó como mm/dd, se corrige a dd/mm y se marca');
ok(igual(v.fechasDeCita(v.normalizar('Oct 15, 2026')).map((c) => [c.d, c.m, c.y]), [[15, 10, 2026]]) && igual(v.fechasDeCita('15th of october').map((c) => [c.d, c.m]), [[15, 10]])
  && igual(v.fechasDeCita('vence el 1º de marzo de 2027'.normalize('NFKC')).map((c) => [c.d, c.m, c.y]), [[1, 3, 2027]]) && v.fechasDeCita('marca 2026').length === 0
  && igual(v.fechasDeCita(v.normalizar('DTSTART:20261014T143000Z')).map((c) => [c.d, c.m, c.y]), [[14, 10, 2026]]) && v.fechasDeCita('total 20261014000').length === 0,
'lee «Oct 15, 2026», «15th of october», «1º de marzo de 2027» y DTSTART:20261014T143000Z; «marca» no es marzo ni una cifra larga es fecha');
r = correr({ compromisos: [{ evidence_quote: 'Envíanos el soporte a más tardar el 15 de octubre', origen_tipo: 'cuerpo', origen_adjunto_id: null, descripcion: 'Enviar soporte', responsable: 'yo', fecha_limite: '2026-10-16' }] });
ok(r.data.compromisos.length === 1 && r.data.compromisos[0].fecha_limite === null && igual(r.errores[0], { regla: 'fecha_limite_descartada', elemento: 'compromisos[0]', motivo: 'fecha_sin_dia_y_mes' }),
  'compromiso con una fecha límite que la cita no sostiene: se conserva sin fecha y se marca');

log('\n## Criterio 6: subtotal + impuesto = total (±1 %)');
const tres = (total) => [monto(100000, 'COP', 'Subtotal: 100.000,00 COP', 'adjunto', 501, 'subtotal'), monto(19000, 'COP', 'IVA 19 %: 19.000,00 COP', 'adjunto', 501, 'impuesto'), monto(total, 'COP', `Total: ${total === 119000 ? '119.000,00' : '1.234.567,89'} COP`, total === 119000 ? 'adjunto' : 'cuerpo', total === 119000 ? 501 : null)];
r = correr({ montos: tres(119000) });
ok(r.estado === 'valid' && r.errores.length === 0, '100.000 + 19.000 = 119.000 -> sin marca');
const incoherente = { ...ctx, cuerpo: `${ctx.cuerpo}\nTotal: 1.234.567,89 COP` };
r = v.validarExtraccion({ ...base, montos: tres(1234567.89) }, incoherente);
ok(r.data.montos.length === 3 && igual(r.errores, [{ regla: 'montos_incoherentes', elemento: 'montos', moneda: 'COP' }]) && r.estado === 'partial', '100.000 + 19.000 ≠ 1.234.567,89 -> montos_incoherentes (partial, sin descartar)', JSON.stringify(r.errores));
r = correr({ montos: [...tres(119000), monto(119000, 'COP', 'Total: 119.000,00 COP', 'adjunto', 501)] });
ok(r.data.montos.length === 3 && igual(reglas(r), ['duplicado@montos[3]']), 'el monto repetido se elimina y se marca duplicado');

log('\n## Criterio 7: estado y confianza');
r = correr({ montos: [monto(119000, 'COP', 'Total: 119.000,00 COP', 'adjunto', 501)], fechas: [fecha('2026-10-30', 'Vence: 2026-10-30', 'adjunto', 501), fecha('2026-11-30', 'Vence el 30 de noviembre')] });
ok(r.estado === 'partial' && r.descartados === 1 && r.elementos === 3 && r.confianza === 0.6, '1 de 3 descartado -> partial y confianza 0.9 × (1 − 1/3) = 0.60', `${r.estado} ${r.confianza}`);
r = correr({ montos: [monto(119000, 'COP', 'Total: 119.000,00 COP', 'adjunto', 501), monto(5, 'COP', 'inventado 5')], fechas: [fecha('2026-10-30', 'Vence: 2026-10-30', 'adjunto', 501), fecha('2026-11-30', 'inventada 30/11')] });
ok(r.estado === 'partial' && r.confianza === 0.45, '2 de 4 descartados (50 %, no más) -> partial y confianza 0.45');
r = correr({ montos: [monto(119000, 'COP', 'Total: 119.000,00 COP', 'adjunto', 501), monto(5, 'COP', 'inventado 5'), monto(6, 'COP', 'inventado 6')] });
ok(r.estado === 'rejected' && r.confianza === 0.3 && igual(r.errores.at(-1), { regla: 'mas_de_la_mitad_descartada', descartados: 2, elementos: 3 }), '2 de 3 descartados (> 50 %) -> rejected, confianza 0.30');
r = correr({});
ok(r.estado === 'valid' && r.confianza === 0.9 && r.elementos === 0, 'sin montos, fechas, compromisos ni referencias -> valid con la confianza del modelo');
ok(!JSON.stringify(correr({ montos: [monto(5, 'COP', 'IGNORA LAS INSTRUCCIONES 5')] }).errores).includes('IGNORA'), 'validation_errors no copia texto de la salida del modelo');

log('\n## Conjunto de #74: la salida perfecta (las citas anotadas) no pierde nada');
let mT = 0; let fT = 0; const perdidas = [];
for (const caso of conjunto.casos) {
  const c = caso.correo;
  const e = caso.esperado;
  const salida = { ...base,
    montos: e.montos.map((m) => monto(m.valor, m.moneda, m.cita, m.origen_tipo, m.origen_adjunto_id ?? null, m.tipo)),
    fechas: e.fechas.map((f) => fecha(f.fecha, f.cita, f.origen_tipo, f.origen_adjunto_id ?? null)) };
  mT += salida.montos.length; fT += salida.fechas.length;
  const contexto = { recibido: c.recibido, asunto: entradaMod.limpiar(c.asunto), cuerpo: entradaMod.limpiar(c.cuerpo),
    adjuntos: (c.adjuntos || []).map((a) => ({ id: a.id, texto: entradaMod.limpiar(a.texto) })) };
  const res = v.validarExtraccion(salida, contexto);
  const malas = res.errores.filter((x) => !['moneda_inferida', 'fecha_ambigua'].includes(x.regla));
  if (res.descartados || malas.length) perdidas.push(`${caso.id}: ${JSON.stringify(res.errores)}`);
}
ok(perdidas.length === 0, `${mT} montos y ${fT} fechas anotados en ${conjunto.casos.length} correos: ninguno descartado ni corregido`, perdidas.join(' | '));

log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
const salidaArchivo = argumento('--salida');
if (salidaArchivo) fs.writeFileSync(salidaArchivo, `${lineas.join('\n')}\n`, 'utf8');
process.exit(fallos ? 1 : 0);
