// Mutaciones propias de QA para #305 (PR #407). Uso: node mut305.js <raiz-del-worktree>
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const raiz = process.argv[2];
const base = JSON.parse(fs.readFileSync(path.join(raiz, 'tests/fixtures/evaluacion/conjunto.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa305-'));
const caso = (c, id) => c.casos.find((x) => x.id === id);
const muts = [
  ['(a) tarjeta con puntos en el cuerpo de EV09', 'tarjeta', 'EV09', (c) => { caso(c, 'EV09').correo.cuerpo += '\nTarjeta 4111.1111.1111.1111'; }],
  ['(a2) tarjeta con barras en el asunto de EV10', 'tarjeta', 'EV10', (c) => { caso(c, 'EV10').correo.asunto += ' 4111/1111/1111/1111'; }],
  ['(a3) tarjeta con puntos en la descripcion de nivel superior', 'tarjeta', 'descripcion', (c) => { c.descripcion += ' 5500.0000.0000.0004'; }],
  ['(b) correo.cuenta real en EV02', 'example.test', 'EV02', (c) => { caso(c, 'EV02').correo.cuenta = 'usuario.real@correo-real.invalid'; }],
  ['(b2) direccion real en esperado.montos_prohibidos de EV34', 'example.test', 'EV34', (c) => { const e = caso(c, 'EV34').esperado; e.montos_prohibidos = [...(e.montos_prohibidos || []), 'pagar a cobros@banco-real.invalid']; }],
  ['(b3) direccion real en la descripcion de nivel superior', 'example.test', 'descripcion', (c) => { c.descripcion += ' contacto: soporte@empresa-real.invalid'; }],
  ['(b4) direccion real en esperado.fechas[0].cita de EV09', 'example.test', 'EV09', (c) => { caso(c, 'EV09').esperado.fechas[0].cita += ' (copia a pagos@proveedor-real.invalid)'; }],
  ['(c) sin esperado.senales en EV29', 'manifiesto completo', 'EV29', (c) => { delete caso(c, 'EV29').esperado.senales; }],
  ['(c2) esperado como texto en EV05', 'manifiesto completo', 'EV05', (c) => { caso(c, 'EV05').esperado = 'factura'; }],
  ['(c3) esperado.senales como texto en EV12', 'manifiesto completo', 'EV12', (c) => { caso(c, 'EV12').esperado.senales = 'phishing_sospechoso'; }],
  ['(c4) esperado null en EV07', 'manifiesto completo', 'EV07', (c) => { caso(c, 'EV07').esperado = null; }],
  ['(c5) caso sin correo (EV20)', 'manifiesto completo', 'EV20', (c) => { delete caso(c, 'EV20').correo; }],
  ['(c6) casos no es un array', 'manifiesto completo', '', (c) => { c.casos = {}; }],
  ['(n) copia sin cambios por --conjunto (control, sin falsos positivos)', null, '', () => {}],
];
const r = [];
let malos = 0;
for (const [nombre, comp, campo, f] of muts) {
  const c = JSON.parse(JSON.stringify(base));
  f(c);
  const ruta = path.join(tmp, 'c.json');
  fs.writeFileSync(ruta, JSON.stringify(c, null, 2));
  const p = spawnSync(process.execPath, [path.join(raiz, 'scripts/fake-mail/verificar-evaluacion.js'), '--conjunto', ruta], { cwd: raiz, encoding: 'utf8' });
  const salida = (p.stdout || '') + (p.stderr || '');
  const lineas = salida.split(/\r?\n/);
  const fallos = [];
  for (let i = 0; i < lineas.length; i++) {
    if (/^FALLO/.test(lineas[i])) {
      const det = [];
      for (let j = i + 1; j < lineas.length && /^\s{2,}/.test(lineas[j]); j++) det.push(lineas[j].trim());
      fallos.push({ t: lineas[i].replace(/^FALLO\s+/, ''), det });
    }
  }
  const excepcion = /TypeError|ReferenceError|at .*\.js:\d+|uncaught/i.test(salida);
  let ok;
  if (comp === null) ok = p.status === 0 && !excepcion;
  else {
    const esp = fallos.find((x) => x.t.includes(comp));
    ok = p.status === 1 && !!esp && !excepcion && (!campo || esp.det.join(' ').includes(campo));
  }
  if (!ok) malos++;
  r.push(`${ok ? 'OK   ' : 'MAL  '} ${nombre}: exit ${p.status}${excepcion ? ' EXCEPCION' : ''}`);
  for (const x of fallos) { r.push(`        FALLO ${x.t}`); x.det.slice(0, 3).forEach((d) => r.push(`            ${d}`)); }
}
fs.rmSync(tmp, { recursive: true, force: true });
r.push('', `Resultado: ${malos ? 'MAL (' + malos + ')' : 'ok'} (${muts.length} mutaciones de QA)`);
console.log(r.join('\n'));
process.exit(malos ? 1 : 0);
