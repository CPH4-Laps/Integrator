// Uso: node scripts/semgrep-informe.js [--mapa mapa.json] <semgrep.json> [<semgrep-tests.json> ...]
// Resume la salida JSON de Semgrep (scripts/semgrep.ps1 y .github/workflows/semgrep.yml):
//   - traduce los archivos extraídos de los nodos (/nodos/...) al workflow y al nodo con mapa.json
//     (scripts/semgrep-extraer-nodos.js) y a la línea del nodo dentro del JSON del workflow;
//   - agrupa por severidad: ERROR (alta o crítica) bloquea, WARNING (media) avisa, INFO solo se lista;
//   - escribe hallazgos.md junto al JSON y, en GitHub Actions, el resumen del job y las anotaciones del PR.
// No imprime las líneas de código del hallazgo (pueden contener un secreto): solo regla, lugar y mensaje.
// Sale con 1 si hay algún hallazgo ERROR y con 2 si Semgrep no pudo cargar las reglas.
'use strict';
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const iMapa = args.indexOf('--mapa');
const rutaMapa = iMapa >= 0 ? args.splice(iMapa, 2)[1] : null;
if (!args.length) {
  console.error('Uso: node scripts/semgrep-informe.js [--mapa mapa.json] <semgrep.json> [...]');
  process.exit(2);
}
const entrada = args[0];
const raiz = path.join(__dirname, '..');
const datos = { results: [], errors: [], version: null };
for (const archivo of args) {
  const d = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  datos.results.push(...(d.results || []));
  datos.errors.push(...(d.errors || []));
  datos.version ??= d.version;
}
const mapa = rutaMapa && fs.existsSync(rutaMapa) ? JSON.parse(fs.readFileSync(rutaMapa, 'utf8')) : {};
// Falsos positivos revisados a mano: equivalen a nosemgrep sin tocar el jsCode de un nodo ({workflow, nodo}) ni un
// archivo que se copia tal cual dentro de un workflow ({archivo, linea}; si la línea cambia, el aviso vuelve a salir).
const excepciones = JSON.parse(fs.readFileSync(path.join(raiz, '.semgrep', 'excepciones.json'), 'utf8')).excepciones;
const usadas = new Set();
const excepcion = (regla, donde) => {
  const i = excepciones.findIndex((e) => e.regla === regla && (e.archivo
    ? e.archivo === donde.archivo && e.linea === donde.linea
    : e.workflow === donde.workflow && e.nodo === donde.nodo));
  if (i >= 0) usadas.add(i);
  return i >= 0 ? excepciones[i] : null;
};

const NIVEL = { ERROR: 'ERROR', CRITICAL: 'ERROR', HIGH: 'ERROR', WARNING: 'WARNING', MEDIUM: 'WARNING', INFO: 'INFO', LOW: 'INFO' };
const lineaDelNodo = (() => {
  const cache = {};
  return (workflow, nodo) => {
    cache[workflow] ??= fs.readFileSync(path.join(raiz, workflow), 'utf8').split('\n');
    const buscado = `"name": ${JSON.stringify(nodo)}`;
    const i = cache[workflow].findIndex((l) => l.includes(buscado));
    return i >= 0 ? i + 1 : 1;
  };
})();

const vistos = new Set();
const hallazgos = [];
const descartados = [];
for (const r of datos.results || []) {
  const nivel = NIVEL[String(r.extra?.severity || '').toUpperCase()] || 'INFO';
  const linea = r.start?.line || 1;
  let lugar = `${r.path}:${linea}`;
  let archivo = r.path;
  let lineaArchivo = linea;
  let exc = excepcion(r.check_id, { archivo: r.path, linea });
  const relativo = r.path.replace(/^\/?nodos\//, '');
  if (relativo !== r.path && mapa[relativo]) {
    const m = mapa[relativo];
    archivo = m.workflow;
    lineaArchivo = lineaDelNodo(m.workflow, m.nodo);
    lugar = `${m.workflow} › nodo «${m.nodo}» › línea ${linea} del ${m.campo === 'query' ? 'SQL' : 'código'}`;
    exc = excepcion(r.check_id, { workflow: m.workflow, nodo: m.nodo });
  }
  const clave = `${r.check_id}|${lugar}`;
  if (vistos.has(clave)) continue;
  vistos.add(clave);
  const mensaje = String(r.extra?.message || '').replace(/\s+/g, ' ').trim();
  (exc ? descartados : hallazgos).push({ nivel, regla: r.check_id, lugar, archivo, lineaArchivo, mensaje, motivo: exc?.motivo });
}
const sinUso = excepciones.filter((_, i) => !usadas.has(i));

const orden = { ERROR: 0, WARNING: 1, INFO: 2 };
hallazgos.sort((a, b) => orden[a.nivel] - orden[b.nivel] || a.lugar.localeCompare(b.lugar) || a.regla.localeCompare(b.regla));
const cuenta = (n) => hallazgos.filter((h) => h.nivel === n).length;
const tipo = (e) => (Array.isArray(e.type) ? e.type[0] : String(e.type || ''));
const errores = datos.errors.filter((e) => !/syntax|PartialParsing|lexical/i.test(tipo(e)));
const avisosParseo = datos.errors.length - errores.length;
const configRota = errores.some((e) => /Invalid|Rule parse|Pattern parse/i.test(tipo(e)) ||
  (/SemgrepError/.test(tipo(e)) && /config|yaml/i.test(String(e.message))));

const corto = (t) => (t.length > 220 ? `${t.slice(0, 217)}...` : t);
const md = [
  '## Semgrep (SAST local, sin red)',
  '',
  `Reglas locales de \`.semgrep/\`; nada se envía fuera. Versión ${datos.version || '?'}.`,
  '',
  `| Severidad | Hallazgos | Efecto |`,
  `|---|---|---|`,
  `| ERROR (alta o crítica) | ${cuenta('ERROR')} | bloquea |`,
  `| WARNING (media) | ${cuenta('WARNING')} | avisa |`,
  `| INFO (baja) | ${cuenta('INFO')} | informa |`,
  `| Descartados en .semgrep/excepciones.json | ${descartados.length} | no cuentan |`,
  '',
];
const celda = (t) => corto(t).replace(/\|/g, '\\|');
if (hallazgos.length) {
  md.push('| Sev | Regla | Lugar | Mensaje |', '|---|---|---|---|');
  for (const h of hallazgos) md.push(`| ${h.nivel} | \`${h.regla}\` | ${h.lugar} | ${celda(h.mensaje)} |`);
  md.push('');
}
if (descartados.length) {
  md.push('<details><summary>Descartados como falso positivo (.semgrep/excepciones.json)</summary>', '');
  md.push('| Sev | Regla | Lugar | Motivo |', '|---|---|---|---|');
  for (const h of descartados) md.push(`| ${h.nivel} | \`${h.regla}\` | ${h.lugar} | ${celda(h.motivo)} |`);
  md.push('', '</details>', '');
}
const dondeExc = (e) => (e.archivo ? `${e.archivo}:${e.linea}` : `${e.workflow} › «${e.nodo}»`);
for (const e of sinUso) md.push(`- Excepción sin uso (bórrala de .semgrep/excepciones.json): \`${e.regla}\` en ${dondeExc(e)}`);
if (avisosParseo) md.push(`Archivos con partes que Semgrep no pudo analizar: ${avisosParseo} (ver semgrep.json, campo errors).`, '');
for (const e of errores) md.push(`- Error de Semgrep: ${tipo(e)}: ${String(e.message || '').replace(/\s+/g, ' ').slice(0, 300)}`);
const texto = md.join('\n') + '\n';
fs.writeFileSync(path.join(path.dirname(entrada), 'hallazgos.md'), texto, 'utf8');

console.log(`Semgrep: ${cuenta('ERROR')} ERROR (bloquea), ${cuenta('WARNING')} WARNING (avisa), ${cuenta('INFO')} INFO; ` +
  `${descartados.length} descartados con motivo en .semgrep/excepciones.json.`);
for (const h of hallazgos) console.log(`${h.nivel.padEnd(7)} ${h.regla}\n        ${h.lugar}\n        ${corto(h.mensaje)}`);
for (const e of sinUso) console.log(`Aviso: excepcion sin uso: ${e.regla} en ${dondeExc(e)}`);
if (avisosParseo) console.log(`Aviso: ${avisosParseo} archivos con partes sin analizar (ver errors en semgrep.json).`);
for (const e of errores) console.log(`Error de Semgrep: ${tipo(e)}: ${String(e.message || '').slice(0, 300)}`);

if (process.env.GITHUB_ACTIONS === 'true') {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, texto, 'utf8');
  const escapar = (t) => String(t).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (const h of hallazgos) {
    if (h.nivel === 'INFO') continue;
    const clase = h.nivel === 'ERROR' ? 'error' : 'warning';
    console.log(`::${clase} file=${escapar(h.archivo)},line=${h.lineaArchivo},title=${escapar(h.regla)}::${escapar(`${h.lugar}: ${h.mensaje}`)}`);
  }
}

process.exit(configRota ? 2 : cuenta('ERROR') ? 1 : 0);
