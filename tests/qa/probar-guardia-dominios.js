// Uso: node tests/qa/probar-guardia-dominios.js
// Prueba scripts/guardia-dominios.js (#561) con workflows y fixtures sintéticos en una carpeta temporal: direcciones y
// Message-ID de example.test, subdominios y otros .test pasan, igual que los cid de Outlook, las claves @odata y las URL;
// news.example (el 90 de antes de #561), dominios reales y .invalid fallan, también las filas de ejemplo de 01 y 04
// fuera de su archivo. Comprueba además el repo, el 90 de develop anterior a #561 y validate-workflows.js. Sin Docker.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const guardia = require('../../scripts/guardia-dominios');

const RAIZ = path.join(__dirname, '..', '..');
let fallos = 0;
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-guardia-dominios-'));
const escribir = (rel, contenido) => {
  const ruta = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, contenido);
};
// Una carpeta por caso, con el archivo en su ruta del repo (las excepciones dependen de ella).
const caso = (nombre, rel, contenido) => {
  const dir = path.join(tmp, nombre);
  escribir(path.join(nombre, rel), contenido);
  return guardia.revisar(dir).hallazgos.map((h) => h.direccion);
};
const codigo = (texto) => JSON.stringify({ id: 'mhPruebaGuardia1', nodes: [{ name: 'Correos', parameters: { jsCode: texto } }] }, null, 2);

try {
  console.log('## Pasan');
  let h = caso('limpio', 'workflows/90-prueba.json', codigo([
    "_account: 'demo.gmail@example.test', internetMessageId: '<demo-2@news.example.test>',",
    "from: { address: 'newsletter@noticias-ficticias.example.test' }, cc: 'otra@dominio.test',",
    "url: 'https://graph.microsoft.com/v1.0/me/messages', next: m['@odata.nextLink'],",
  ].join('\n')));
  ok(h.length === 0, 'example.test, subdominios de example.test, otro .test, URL de una API y claves @odata pasan', h.join(', '));
  h = caso('cid', 'tests/fixtures/spike/outlook.json', '{"contentId": "image001.png@01DC3F00.6A2B1C40", "cid": "logo@01DB0000.FAKE0000"}');
  ok(h.length === 0, 'los cid de Outlook (dominio con números) no cuentan como direcciones', h.join(', '));
  h = caso('ejemplo01', 'workflows/01-ingesta-correo.json', codigo("'Gmail: tu.cuenta@gmail.com', 'Outlook: tu@outlook.com', 'M365: tu@empresa.com'"));
  ok(h.length === 0, 'las filas de ejemplo de 01 pasan en 01 (excepción documentada)', h.join(', '));
  h = caso('ejemplo02', 'workflows/02-normalizar-y-guardar.json', codigo('// Acepta "Nombre <a@b.com>, c@d.com"'));
  ok(h.length === 0, 'el ejemplo de formato del comentario de 02 pasa en 02', h.join(', '));
  h = caso('binario', 'tests/fixtures/adjunto.bin', Buffer.concat([Buffer.from('PK\0\0'), Buffer.from('x@gmail.com')]));
  ok(h.length === 0, 'los binarios no se revisan', h.join(', '));

  console.log('\n## Fallan');
  h = caso('news', 'workflows/90-prueba.json', codigo("internetMessageId: '<demo-2@news.example>', from: 'newsletter@news.example'"));
  ok(h.join(',') === 'demo-2@news.example,newsletter@news.example', 'news.example (reservado, pero no .test) falla en un workflow', h.join(', '));
  h = caso('real', 'tests/fixtures/caso.eml', 'From: Ana <ana@gmail.com>\r\nTo: equipo@empresa.com\r\nMessage-ID: <1@mail.proveedor.es>\r\n');
  ok(h.join(',') === 'ana@gmail.com,equipo@empresa.com,1@mail.proveedor.es', 'dominios reales en un fixture .eml fallan (remitente, destinatario y Message-ID)', h.join(', '));
  h = caso('invalid', 'tests/fixtures/manifiesto.json', '{"remitente": "facturas@proveedor.invalid"}');
  ok(h.join(',') === 'facturas@proveedor.invalid', '.invalid falla en un fixture', h.join(', '));
  h = caso('fuera', 'workflows/05-otro.json', codigo("'tu.cuenta@gmail.com'"));
  ok(h.join(',') === 'tu.cuenta@gmail.com', 'una fila de ejemplo de 01 fuera de 01 y 04 falla', h.join(', '));
  h = caso('mayusculas', 'workflows/90-prueba.json', codigo("'Demo@News.Example'"));
  ok(h.join(',') === 'demo@news.example', 'sin distinguir mayúsculas', h.join(', '));
  const { hallazgos } = guardia.revisar(path.join(tmp, 'news'));
  const m = guardia.mensaje(hallazgos[0]);
  ok(/^workflows\/90-prueba\.json:\d+: demo-2@news\.example no es de un dominio \.test; .*example\.test.*EXCEPCIONES/.test(m),
    'el mensaje da archivo, línea, dirección, la política y cómo añadir una excepción', m);

  console.log('\n## Repo, 90 de develop anterior a #561 y validate-workflows');
  const repo = guardia.revisar();
  ok(repo.hallazgos.length === 0 && repo.revisados > 20, `el repo pasa (${repo.revisados} workflows y fixtures)`, repo.hallazgos.map(guardia.mensaje).join('\n'));
  const antes = spawnSync('git', ['show', '3cce37c:workflows/90-prueba-sin-cuentas.json'], { cwd: RAIZ, encoding: 'utf8' });
  if (antes.status === 0) {
    escribir('develop/workflows/90-prueba-sin-cuentas.json', antes.stdout);
    h = guardia.revisar(path.join(tmp, 'develop')).hallazgos.map((x) => x.direccion);
    ok(h.join(',') === 'demo-2@news.example,newsletter@news.example', `el 90 de develop 3cce37c (antes de #561) falla: ${h.join(', ')}`, h.join(', '));
  } else {
    ok(false, 'git show 3cce37c:workflows/90-prueba-sin-cuentas.json', antes.stderr);
  }
  const cli = spawnSync(process.execPath, [path.join(RAIZ, 'scripts', 'guardia-dominios.js'), path.join(tmp, 'news')], { encoding: 'utf8' });
  ok(cli.status === 1 && (cli.stdout.match(/^ERROR /gm) || []).length === 2, 'la guardia por línea de órdenes sale con 1 y una línea ERROR por dirección', cli.stdout);
  const v = spawnSync(process.execPath, [path.join(RAIZ, 'scripts', 'validate-workflows.js')], { cwd: RAIZ, encoding: 'utf8' });
  ok(v.status === 0 && /ok {4}solo dominios \.test en las direcciones de \d+ workflows y fixtures/.test(v.stdout),
    'validate-workflows.js ejecuta la guardia y pasa', v.stdout.split('\n').filter((l) => /^ERROR|dominios/.test(l)).join('\n'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
process.exitCode = fallos ? 1 : 0;
