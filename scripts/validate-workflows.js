// Uso: node scripts/validate-workflows.js
// Revisa los JSON de workflows/ antes de importarlos: JSON válido, ids únicos, conexiones a nodos
// existentes, nodos sin entrada (desconectados) y sintaxis del JavaScript de los nodos Code.
// También revisa workflows/pendientes/, que el bootstrap no importa (workflows listos que aún no deben llegar al stack).
// Además falla si algún archivo del repo contiene la firma EICAR completa (scripts/guardia-eicar.js) o si alguna
// evidencia .txt no está en UTF-8 sin BOM o tiene acentos rotos (scripts/guardia-evidencias.js), y si un workflow o
// un fixture tiene una dirección de correo fuera de un dominio .test (scripts/guardia-dominios.js), y si
// config/reglas-correo.json no es válido o no está copiado en 03 Reglas (scripts/reglas-config.js), o si 00 Mailhub Gmail
// completo no coincide con lo que genera scripts/generar-workflow-00.js a partir de los workflows separados.
const fs = require('fs');
const path = require('path');
const guardiaEicar = require('./guardia-eicar');
const guardiaEvidencias = require('./guardia-evidencias');
const guardiaDominios = require('./guardia-dominios');
const reglasConfig = require('./reglas-config');
const workflow00 = require('./generar-workflow-00');

const raiz = path.join(__dirname, '..', 'workflows');
const listar = (sub) => {
  const d = path.join(raiz, sub);
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => path.posix.join(sub, f)) : [];
};
const isTrigger = (type) => /trigger$/i.test(type) || type.endsWith('.manualTrigger');
let problems = 0;
const fail = (file, message) => {
  problems++;
  console.log(`ERROR ${file}: ${message}`);
};

for (const file of [...listar(''), ...listar('pendientes')]) {
  let wf;
  try {
    wf = JSON.parse(fs.readFileSync(path.join(raiz, file), 'utf8'));
  } catch (error) {
    fail(file, `JSON inválido: ${error.message}`);
    continue;
  }

  if (!/^[A-Za-z0-9]{16}$/.test(wf.id || '')) fail(file, `id de workflow inválido: ${wf.id}`);
  const names = new Set(wf.nodes.map((n) => n.name));
  if (names.size !== wf.nodes.length) fail(file, 'hay nombres de nodo duplicados');
  if (new Set(wf.nodes.map((n) => n.id)).size !== wf.nodes.length) fail(file, 'hay ids de nodo duplicados');

  const hasMainInput = new Set();
  const feedsAiNode = new Set();
  for (const [source, outputs] of Object.entries(wf.connections)) {
    if (!names.has(source)) fail(file, `conexión desde un nodo inexistente: ${source}`);
    for (const [type, branches] of Object.entries(outputs)) {
      for (const branch of branches) {
        for (const target of branch || []) {
          if (!names.has(target.node)) fail(file, `conexión hacia un nodo inexistente: ${target.node}`);
          if (type === 'main') hasMainInput.add(target.node);
          else feedsAiNode.add(source);
        }
      }
    }
  }

  for (const node of wf.nodes) {
    const sticky = node.type === 'n8n-nodes-base.stickyNote';
    if (!sticky && !isTrigger(node.type) && !hasMainInput.has(node.name) && !feedsAiNode.has(node.name)) {
      fail(file, `nodo desconectado (sin entrada): ${node.name}`);
    }
    const code = node.parameters && node.parameters.jsCode;
    if (code) {
      try {
        new Function(`return (async () => {\n${code}\n})`);
      } catch (error) {
        fail(file, `JavaScript inválido en "${node.name}": ${error.message}`);
      }
    }
  }

  console.log(`ok    ${file} (${wf.id}, ${wf.nodes.length} nodos)`);
}

const { revisados, hallazgos } = guardiaEicar.revisar();
for (const h of hallazgos) fail('EICAR', guardiaEicar.mensaje(h));
if (!hallazgos.length) console.log(`ok    sin la firma EICAR en ${revisados} archivos del repo`);

const evidencias = guardiaEvidencias.revisar();
for (const h of evidencias.hallazgos) fail('evidencias', guardiaEvidencias.mensaje(h));
if (!evidencias.hallazgos.length) console.log(`ok    ${evidencias.revisados} evidencias .txt en UTF-8 sin BOM ni mojibake`);

const dominios = guardiaDominios.revisar();
for (const h of dominios.hallazgos) fail('dominios', guardiaDominios.mensaje(h));
if (!dominios.hallazgos.length) console.log(`ok    solo dominios .test en las direcciones de ${dominios.revisados} workflows y fixtures`);

const reglas = reglasConfig.revisar();
for (const e of reglas.errores) fail('config/reglas-correo.json', e);
if (reglas.cambia) fail('03-reglas.json', '«Preparar datos» no coincide con config/reglas-correo.json: ejecuta node scripts/reglas-config.js');
if (!reglas.errores.length && !reglas.cambia) console.log('ok    config/reglas-correo.json válido y copiado en «Preparar datos» de 03');

try {
  if (require('./generar-workflow-16').desactualizado()) fail('16-correos-interesantes.json', 'no coincide con su prompt: ejecuta node scripts/generar-workflow-16.js');
  else console.log('ok    16 Correos interesantes coincide con su prompt');
} catch (error) {
  fail('16-correos-interesantes.json', `scripts/generar-workflow-16.js no puede generarlo: ${error.message}`);
}

try {
  // #958: también sistema.txt y esquema.json de su prompt, generados desde taxonomia.json (que tiene que coincidir con 035,
  // y cada etiqueta que propone la IA, con definición, «no» y señales: #965).
  const T17 = require('./generar-workflow-17');
  const mal17 = T17.desactualizados();
  for (const archivo of mal17) fail(archivo, `no coincide con prompts/${T17.VERSION}/taxonomia.json: ejecuta node scripts/generar-workflow-17.js`);
  if (!mal17.length) console.log(`ok    17 Taxonomía de correo y su prompt coinciden con prompts/${T17.VERSION}/taxonomia.json y la migración 035`);
} catch (error) {
  fail('17-taxonomia-ia.json', `scripts/generar-workflow-17.js no puede generarlo: ${error.message}`);
}

try {
  const mal = workflow00.desactualizados();
  for (const archivo of mal) fail(archivo, 'no coincide con los workflows separados: ejecuta node scripts/generar-workflow-00.js');
  if (!mal.length) console.log('ok    00 Mailhub Gmail completo y las plantillas por cuenta (Gmail y Outlook) coinciden con los workflows separados');
} catch (error) {
  fail('00-mailhub-gmail-completo.json', `scripts/generar-workflow-00.js no puede generarlo: ${error.message}`);
}

// Carpetas de Outlook intocables (#902): todo lo que el 00 de Outlook puede pedir a Graph está en la lista blanca.
try {
  const graph = require('./auditar-graph-outlook').auditar();
  for (const f of graph.fallos) fail('00-mailhub-outlook-cuenta.json', f);
  if (!graph.fallos.length) console.log(`ok    00 de Outlook: solo GET, PATCH de categories y masterCategories (${graph.prohibidas} peticiones prohibidas bloqueadas)`);
} catch (error) {
  fail('00-mailhub-outlook-cuenta.json', `scripts/auditar-graph-outlook.js no puede auditarlo: ${error.message}`);
}

process.exit(problems ? 1 : 0);
