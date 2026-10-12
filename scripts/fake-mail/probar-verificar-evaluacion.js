// Prueba de mutación de verificar-evaluacion.js (HU #74): estropea copias de conjunto.json de formas concretas
// y comprueba que el verificador falla en cada una con una comprobación específica, no solo con la de
// determinismo. Las copias van a una carpeta temporal del sistema; el conjunto versionado no se toca.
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

const mutaciones = [
  ['cita de un monto que no está en el correo', (c) => { c.casos[0].esperado.montos[0].cita = 'Total: 9.999.999,99 COP'; }],
  ['categoría fuera del enum de ext-v2', (c) => { c.casos[0].esperado.categoria = ['facturas']; }],
  ['remitente con dominio real', (c) => { c.casos[1].correo.de = 'Proveedor Fake <facturas@proveedor.invalid>'; }],
  ['número de tarjeta en grupos que pasa Luhn', (c) => { c.casos[2].correo.cuerpo += '\nTarjeta 4111 1111 1111 1111'; }],
  ['celular colombiano en el cuerpo', (c) => { c.casos[3].correo.cuerpo += '\nLlámenos al 3000000000'; }],
  ['marca real en el asunto', (c) => { c.casos[4].correo.asunto += ' - Bancolombia'; }],
  ['39 correos', (c) => { c.casos.pop(); }],
  ['identificador repetido', (c) => { c.casos[5].id = c.casos[6].id; }],
];

const temporal = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-eval-'));
const verificar = (archivo) => {
  const r = spawnSync(process.execPath, [VERIFICADOR, ...(archivo ? ['--conjunto', archivo] : [])], { cwd: RAIZ, encoding: 'utf8' });
  return { estado: r.status, fallos: r.stdout.split('\n').filter((l) => /^FALLO/.test(l)).map((l) => l.replace(/^FALLO\s+/, '')) };
};

let errores = 0;
try {
  const base = verificar(null);
  console.log(`${base.estado === 0 ? 'OK   ' : 'FALLO'} el conjunto versionado pasa el verificador (exit ${base.estado})`);
  if (base.estado !== 0) errores += 1;
  for (const [i, [nombre, mutar]] of mutaciones.entries()) {
    const c = JSON.parse(original);
    mutar(c);
    const archivo = path.join(temporal, `mutacion-${i + 1}.json`);
    fs.writeFileSync(archivo, JSON.stringify(c), 'utf8');
    const r = verificar(archivo);
    const especificos = r.fallos.filter((l) => !DETERMINISMO.test(l));
    const ok = r.estado !== 0 && especificos.length > 0;
    if (!ok) errores += 1;
    console.log(`${ok ? 'OK   ' : 'FALLO'} detecta: ${nombre} (exit ${r.estado})`);
    for (const l of especificos) console.log(`        - ${l}`);
  }
} finally {
  fs.rmSync(temporal, { recursive: true, force: true });
}
console.log(`\nResultado: ${errores ? `${errores} fallo(s)` : 'ok'} (${mutaciones.length} mutaciones)`);
process.exitCode = errores ? 1 : 0;
