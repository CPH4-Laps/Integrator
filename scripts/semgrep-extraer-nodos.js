// Uso: node scripts/semgrep-extraer-nodos.js [carpeta-salida]
// Extrae a archivos sueltos, para que Semgrep los analice, el código que vive dentro de workflows/**/*.json:
//   - el JavaScript de los nodos Code (jsCode), como <workflow>/<NN>-<nodo>.js, dentro de una función async
//     escrita en la misma línea 1 para que la línea del hallazgo sea la línea del nodo (los nodos usan return
//     y await en el nivel superior);
//   - el SQL de los nodos Postgres cuya consulta es una expresión de n8n (empieza por «=»), como
//     <workflow>/<NN>-<nodo>.consulta.sql, porque ahí un {{ }} se pega al SQL sin parametrizar.
// Escribe mapa.json con el workflow y el nodo de cada archivo; scripts/semgrep-informe.js lo usa para que los
// hallazgos señalen el workflow y el nodo. La salida por defecto es .semgrep-tmp/nodos (ignorada por git) y se
// vacía en cada ejecución.
'use strict';
const fs = require('fs');
const path = require('path');

const raiz = path.join(__dirname, '..');
const dirWorkflows = path.join(raiz, 'workflows');
const salida = path.resolve(process.argv[2] || path.join(raiz, '.semgrep-tmp', 'nodos'));

// Solo se vacía una carpeta llamada «nodos» dentro de un «.semgrep-tmp», para no borrar nada por error.
if (path.basename(salida) !== 'nodos' || path.basename(path.dirname(salida)) !== '.semgrep-tmp') {
  console.error(`Carpeta de salida no permitida: ${salida} (debe ser <algo>/.semgrep-tmp/nodos)`);
  process.exit(2);
}
fs.rmSync(salida, { recursive: true, force: true });
fs.mkdirSync(salida, { recursive: true });

const slug = (texto) =>
  String(texto)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'nodo';

// También las subcarpetas (workflows/pendientes/): aún no se importan, pero se revisan antes de activarlas.
const listar = (dir, prefijo = '') =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listar(path.join(dir, e.name), `${prefijo}${e.name}/`)
      : e.name.endsWith('.json') ? [`${prefijo}${e.name}`] : []);

const mapa = {};
let codigo = 0;
let consultas = 0;
for (const archivo of listar(dirWorkflows).sort()) {
  const wf = JSON.parse(fs.readFileSync(path.join(dirWorkflows, archivo), 'utf8'));
  if (!Array.isArray(wf.nodes)) continue;
  const base = archivo.replace(/\.json$/, '');
  fs.mkdirSync(path.join(salida, base), { recursive: true });
  wf.nodes.forEach((nodo, i) => {
    const p = nodo.parameters || {};
    const nn = String(i + 1).padStart(2, '0');
    let relativo = null;
    let campo = null;
    let contenido = null;
    if (nodo.type === 'n8n-nodes-base.code' && typeof p.jsCode === 'string' && p.language !== 'python') {
      relativo = `${base}/${nn}-${slug(nodo.name)}.js`;
      campo = 'jsCode';
      contenido = `async function __nodoN8n() { ${p.jsCode}\n}\n`;
      codigo++;
    } else if (/^n8n-nodes-base\.postgres(Tool)?$/.test(nodo.type) && typeof p.query === 'string' && p.query.startsWith('=')) {
      relativo = `${base}/${nn}-${slug(nodo.name)}.consulta.sql`;
      campo = 'query';
      contenido = `${p.query}\n`;
      consultas++;
    }
    if (!relativo) return;
    fs.writeFileSync(path.join(salida, relativo), contenido, 'utf8');
    mapa[relativo] = { workflow: `workflows/${archivo}`, workflowId: wf.id, nodo: nodo.name, nodoId: nodo.id, tipo: nodo.type, campo };
  });
}
fs.writeFileSync(path.join(salida, 'mapa.json'), JSON.stringify(mapa, null, 2) + '\n', 'utf8');
console.log(`Extraidos ${codigo} nodos Code y ${consultas} consultas SQL con expresion a ${path.relative(raiz, salida) || salida}`);
