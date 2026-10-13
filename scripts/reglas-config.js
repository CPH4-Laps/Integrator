// Uso: node scripts/reglas-config.js [--comprobar]
// Copia config/reglas-correo.json (bancos protegidos, redes sociales, apps y la etiqueta Mailhub-revisar de Gmail) en
// el nodo «Preparar datos» de workflows/03-reglas.json, entre las marcas INICIO/FIN CONFIG. Antes valida el archivo:
// solo dominios en ASCII sin etiquetas xn-- (nunca direcciones), sin repetir, los reales sin .test y los de solo_pruebas
// solo .test, y parecidos_legitimos sin ninguna marca dentro.
// Con --comprobar no escribe: falla si el workflow no coincide con el archivo. También lo ejecuta validate-workflows.js.
'use strict';

const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const CONFIG = path.join(RAIZ, 'config', 'reglas-correo.json');
const WORKFLOW = path.join(RAIZ, 'workflows', '03-reglas.json');
const NODO = 'Preparar datos';
const INICIO = '// INICIO CONFIG reglas-correo\n';
const FIN = '// FIN CONFIG reglas-correo';
const DOMINIO = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const ESTADOS = ['confirmado', 'probable'];

function validar(config) {
  const errores = [];
  const vistos = new Map();
  const dominio = (d, donde, dePrueba) => {
    if (typeof d !== 'string' || !DOMINIO.test(d)) errores.push(`${donde}: «${d}» no es un dominio en minúsculas (sin @ ni espacios)`);
    else if (/(^|\.)xn--/.test(d)) errores.push(`${donde}: «${d}» tiene una etiqueta xn--: 03 nunca da confianza a un dominio IDN`);
    else if (dePrueba !== d.endsWith('.test')) errores.push(`${donde}: «${d}» ${dePrueba ? 'debe' : 'no puede'} acabar en .test`);
    if (vistos.has(d)) errores.push(`${donde}: «${d}» ya está en ${vistos.get(d)}`);
    vistos.set(d, donde);
  };
  const bancos = (lista, donde, dePrueba) => {
    if (!Array.isArray(lista)) return errores.push(`${donde}: debe ser una lista`);
    lista.forEach((b, i) => {
      const aqui = `${donde}[${i}] ${b && b.nombre}`;
      if (!b || typeof b.nombre !== 'string' || !b.nombre.trim()) errores.push(`${donde}[${i}]: falta nombre`);
      if (!Array.isArray(b.marcas) || !b.marcas.length || b.marcas.some((m) => !/^[a-z0-9]{4,}$/.test(m))) {
        errores.push(`${aqui}: marcas debe ser una lista de palabras en minúsculas, sin espacios, de 4 letras o más`);
      }
      if (!Array.isArray(b.dominios) || !b.dominios.length) return errores.push(`${aqui}: faltan dominios`);
      for (const d of b.dominios) {
        if (!ESTADOS.includes(d.estado)) errores.push(`${aqui}: estado de «${d.dominio}» debe ser ${ESTADOS.join(' o ')}`);
        dominio(d.dominio, aqui, dePrueba);
      }
    });
  };
  const dominios = (lista, donde, dePrueba) => {
    if (!Array.isArray(lista)) return errores.push(`${donde}: debe ser una lista`);
    lista.forEach((d) => dominio(d, donde, dePrueba));
  };

  if (config.version !== 1) errores.push('version debe ser 1');
  bancos(config.bancos, 'bancos', false);
  dominios(config.redes_sociales, 'redes_sociales', false);
  dominios(config.apps_notificaciones, 'apps_notificaciones', false);
  const pruebas = config.solo_pruebas || {};
  bancos(pruebas.bancos || [], 'solo_pruebas.bancos', true);
  dominios(pruebas.redes_sociales || [], 'solo_pruebas.redes_sociales', true);
  dominios(pruebas.apps_notificaciones || [], 'solo_pruebas.apps_notificaciones', true);
  const todasLasMarcas = [...(config.bancos || []), ...(pruebas.bancos || [])].flatMap((b) => (b && b.marcas) || []);
  const parecidos = config.parecidos_legitimos || [];
  if (!Array.isArray(parecidos)) errores.push('parecidos_legitimos: debe ser una lista');
  else {
    for (const p of parecidos) {
      if (typeof p !== 'string' || !/^[a-z0-9]{3,}$/.test(p)) errores.push(`parecidos_legitimos: «${p}» debe ser una palabra en minúsculas, sin espacios`);
      else if (todasLasMarcas.some((m) => p.includes(m))) errores.push(`parecidos_legitimos: «${p}» contiene una marca de banco`);
    }
  }
  if (typeof config.gmail_etiqueta_revisar !== 'string' || !/^([A-Za-z0-9_]+)?$/.test(config.gmail_etiqueta_revisar)) {
    errores.push('gmail_etiqueta_revisar debe estar vacío o ser un ID de etiqueta de Gmail (Label_...)');
  }
  return errores;
}

// Lo que se copia en el nodo: el archivo sin las notas.
const sinNotas = (valor) => JSON.parse(JSON.stringify(valor, (clave, v) => (clave === 'nota' ? undefined : v)));

function codigoEsperado(codigo, config) {
  const i = codigo.indexOf(INICIO);
  const f = codigo.indexOf(FIN);
  if (i < 0 || f < i) throw new Error(`el nodo «${NODO}» no tiene las marcas INICIO/FIN CONFIG reglas-correo`);
  return `${codigo.slice(0, i + INICIO.length)}const CONFIG = ${JSON.stringify(sinNotas(config), null, 2)};\n${codigo.slice(f)}`;
}

// Devuelve { errores, texto, cambia }: texto es el workflow con la configuración al día.
function revisar() {
  const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  const errores = validar(config);
  const texto = fs.readFileSync(WORKFLOW, 'utf8');
  const nodo = JSON.parse(texto).nodes.find((n) => n.name === NODO);
  if (!nodo) return { errores: [...errores, `workflows/03-reglas.json no tiene el nodo «${NODO}»`], texto, cambia: false };
  if (errores.length) return { errores, texto, cambia: false };
  const actual = nodo.parameters.jsCode;
  let esperado;
  try {
    esperado = codigoEsperado(actual, config);
  } catch (error) {
    return { errores: [error.message], texto, cambia: false };
  }
  if (actual === esperado) return { errores, texto, cambia: false };
  const literal = JSON.stringify(actual);
  if (!texto.includes(literal)) return { errores: [`no encuentro el código de «${NODO}» tal cual en el archivo`], texto, cambia: false };
  return { errores, texto: texto.replace(literal, () => JSON.stringify(esperado)), cambia: true };
}

module.exports = { revisar, validar };

if (require.main === module) {
  const comprobar = process.argv.includes('--comprobar');
  const { errores, texto, cambia } = revisar();
  for (const e of errores) console.log(`ERROR config/reglas-correo.json: ${e}`);
  if (errores.length) process.exit(1);
  if (comprobar) {
    console.log(cambia ? `ERROR «${NODO}» de 03 no coincide con config/reglas-correo.json: ejecuta node scripts/reglas-config.js`
      : `ok    «${NODO}» de 03 coincide con config/reglas-correo.json`);
    process.exit(cambia ? 1 : 0);
  }
  if (cambia) fs.writeFileSync(WORKFLOW, texto);
  console.log(cambia ? `ok    «${NODO}» de workflows/03-reglas.json actualizado` : `ok    «${NODO}» ya estaba al día`);
}
