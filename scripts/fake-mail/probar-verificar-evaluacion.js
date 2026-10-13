// Prueba de mutación de verificar-evaluacion.js (HU #74): estropea copias de conjunto.json de formas concretas
// y comprueba que el verificador falla en cada una con una comprobación específica, no solo con la de
// determinismo, y que nombra el caso y el campo; un conjunto mal formado tiene que fallar sin excepciones (#305).
// Las copias van a una carpeta temporal del sistema; el conjunto versionado no se toca.
//
// Uso (desde la raíz del repo, tras `node scripts/fake-mail/generar.js --evaluacion`):
//   node scripts/fake-mail/probar-verificar-evaluacion.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const RAIZ = path.join(__dirname, '..', '..');
const original = fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'evaluacion', 'conjunto.json'), 'utf8');
const VERIFICADOR = path.join(__dirname, 'verificar-evaluacion.js');
const DETERMINISMO = /coincide con lo que genera/;

const caso = (c, id) => c.casos.find((x) => x.id === id);
const TARJETAS = /pasa Luhn/;
const DIRECCIONES = /direcciones de correo son de example\.test/;
const MANIFIESTO = /manifiesto completo/;

// [nombre, mutación, comprobación que tiene que fallar, texto que tiene que aparecer en su detalle (caso y campo)]
const mutaciones = [
  ['cita de un monto que no está en el correo', (c) => { c.casos[0].esperado.montos[0].cita = 'Total: 9.999.999,99 COP'; }],
  // #305 (a): tarjetas separadas por puntos o por barras
  ['tarjeta con puntos que pasa Luhn (#305 a)', (c) => { caso(c, 'EV09').correo.cuerpo += '\nTarjeta 4111.1111.1111.1111'; }, TARJETAS, /EV09 correo\.cuerpo: 4111\.1111\.1111\.1111/],
  ['tarjeta con barras que pasa Luhn en un adjunto', (c) => { caso(c, 'EV01').correo.adjuntos[0].texto += '\nTarjeta 4111/1111/1111/1111'; }, TARJETAS, /EV01 correo\.adjuntos\[0\]\.texto: 4111\/1111/],
  // #305 (b): direcciones fuera de example.test en cualquier cadena
  ['cuenta destinataria fuera de example.test (#305 b)', (c) => { caso(c, 'EV02').correo.cuenta = 'usuario.real@proveedor-real.invalid'; }, DIRECCIONES, /EV02 correo\.cuenta: usuario\.real@proveedor-real\.invalid/],
  ['dirección en montos_prohibidos', (c) => {
    const x = c.casos.find((k) => (k.esperado.montos_prohibidos || []).length);
    x.esperado.montos_prohibidos[0].nota = 'pagos@proveedor-real.invalid';
  }, DIRECCIONES, /esperado\.montos_prohibidos\[0\]\.nota: pagos@proveedor-real\.invalid/],
  ['dirección en la descripción de nivel superior', (c) => { c.descripcion += ' contacto@proveedor-real.invalid'; }, DIRECCIONES, /conjunto descripcion: contacto@proveedor-real\.invalid/],
  // #305 (c): manifiesto incompleto o mal formado, sin excepciones
  ['caso sin esperado.senales (#305 c)', (c) => { delete caso(c, 'EV29').esperado.senales; }, MANIFIESTO, /EV29: falta o no es válido esperado\.senales/],
  ['esperado que no es un objeto', (c) => { caso(c, 'EV30').esperado = 'mal'; }, MANIFIESTO, /EV30: falta o no es válido esperado$/],
  ['monto que no es un objeto', (c) => { caso(c, 'EV03').esperado.montos = [null]; }, MANIFIESTO, /EV03: falta o no es válido esperado\.montos/],
  ['correo sin adjuntos ni cuerpo', (c) => { delete caso(c, 'EV04').correo.adjuntos; delete caso(c, 'EV04').correo.cuerpo; }, MANIFIESTO, /EV04: falta o no es válido correo\.cuerpo, correo\.adjuntos/],
  ['categoría fuera del enum de ext-v2', (c) => { c.casos[0].esperado.categoria = ['facturas']; }],
  ['remitente con dominio real', (c) => { c.casos[1].correo.de = 'Proveedor Fake <facturas@proveedor.invalid>'; }],
  ['número de tarjeta en grupos que pasa Luhn', (c) => { c.casos[2].correo.cuerpo += '\nTarjeta 4111 1111 1111 1111'; }],
  ['celular colombiano en el cuerpo', (c) => { c.casos[3].correo.cuerpo += '\nLlámenos al 3000000000'; }],
  ['marca real en el asunto', (c) => { c.casos[4].correo.asunto += ' - Bancolombia'; }],
  ['39 correos', (c) => { c.casos.pop(); }],
  ['identificador repetido', (c) => { c.casos[5].id = c.casos[6].id; }],
];

const temporal = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-eval-'));
// Cada FALLO con las líneas de detalle que lo siguen ("        - ...").
const verificar = (archivo) => {
  const r = spawnSync(process.execPath, [VERIFICADOR, ...(archivo ? ['--conjunto', archivo] : [])], { cwd: RAIZ, encoding: 'utf8' });
  const fallos = [];
  for (const l of r.stdout.split(/\r?\n/)) {
    if (/^FALLO/.test(l)) fallos.push({ texto: l.replace(/^FALLO\s+/, ''), detalle: [] });
    else if (/^ {8}- /.test(l) && fallos.length) fallos[fallos.length - 1].detalle.push(l.replace(/^ {8}- /, ''));
  }
  const excepcion = /TypeError|ReferenceError|^\s+at .+:\d+:\d+\)?$/m.test(`${r.stdout}\n${r.stderr}`);
  return { estado: r.status, fallos, excepcion };
};

let errores = 0;
try {
  const base = verificar(null);
  console.log(`${base.estado === 0 ? 'OK   ' : 'FALLO'} el conjunto versionado pasa el verificador (exit ${base.estado})`);
  if (base.estado !== 0) errores += 1;
  for (const [i, [nombre, mutar, comprobacion, detalle]] of mutaciones.entries()) {
    const c = JSON.parse(original);
    mutar(c);
    const archivo = path.join(temporal, `mutacion-${i + 1}.json`);
    fs.writeFileSync(archivo, JSON.stringify(c), 'utf8');
    const r = verificar(archivo);
    const especificos = r.fallos.filter((f) => !DETERMINISMO.test(f.texto));
    const propio = comprobacion && especificos.find((f) => comprobacion.test(f.texto));
    const ok = r.estado === 1 && !r.excepcion && especificos.length > 0
      && (!comprobacion || (propio && propio.detalle.some((d) => detalle.test(d))));
    if (!ok) errores += 1;
    console.log(`${ok ? 'OK   ' : 'FALLO'} detecta: ${nombre} (exit ${r.estado}${r.excepcion ? ', con excepción' : ''})`);
    for (const f of especificos) {
      console.log(`        - ${f.texto}`);
      if (f === propio) for (const d of f.detalle.filter((x) => detalle.test(x))) console.log(`            ${d}`);
    }
  }
} finally {
  fs.rmSync(temporal, { recursive: true, force: true });
}
console.log(`\nResultado: ${errores ? `${errores} fallo(s)` : 'ok'} (${mutaciones.length} mutaciones)`);
process.exitCode = errores ? 1 : 0;
