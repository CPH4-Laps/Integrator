// Cliente de clamav-rest que se ejecuta DENTRO de un contenedor de la imagen de n8n conectado a av_net, igual que lo
// hará el workflow 09 (#48). Lo lanza tests/av/probar-antivirus.js; no se ejecuta en Windows: EICAR se compone en
// memoria aquí (scripts/fake-mail/eicar.js) y viaja por la red interna, sin tocar ningún disco.
// Uso: node cliente.js <url-base> casos | lote <n> <concurrencia> | pesado <concurrencia> | caido
// Imprime una línea JSON por resultado.
'use strict';

const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

const FAKE = process.env.FAKE_MAIL || '/s';
if (!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv')) {
  console.error('cliente.js solo se ejecuta dentro de un contenedor');
  process.exit(1);
}
const { firma } = require(path.join(FAKE, 'eicar.js'));
const b = require(path.join(FAKE, 'binarios.js'));

const [base, modo, ...resto] = process.argv.slice(2);
const MIB = 1024 * 1024;

// Contrato fail-closed del workflow 09: un adjunto solo pasa a parseo con success === true e is_infected === false.
// Cualquier otra respuesta (413, 500, timeout, is_infected null, sin conexión) lo deja fuera.
function apto(r) {
  return r.http === 200 && r.cuerpo?.success === true && r.cuerpo?.data?.result?.[0]?.is_infected === false;
}

function virus(r) {
  return (r.cuerpo?.data?.result?.[0]?.viruses || []).join(',');
}

// ZIP con entradas comprimidas (deflate): archivos grandes que ocupan poco por fuera. entradas: [{ nombre, datos }]
function zipDeflate(entradas) {
  const locales = [];
  const centrales = [];
  let posicion = 0;
  for (const e of entradas) {
    const comprimido = zlib.deflateRawSync(e.datos, { level: 9 });
    const n = Buffer.from(e.nombre, 'utf8');
    const crc = b.crc32(e.datos);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comprimido.length, 18); local.writeUInt32LE(e.datos.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(comprimido.length, 20); central.writeUInt32LE(e.datos.length, 24);
    central.writeUInt16LE(n.length, 28); central.writeUInt32LE(posicion, 42);
    locales.push(local, n, comprimido);
    centrales.push(central, n);
    posicion += 30 + n.length + comprimido.length;
  }
  const tamCentral = centrales.reduce((s, x) => s + x.length, 0);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0); fin.writeUInt16LE(entradas.length, 8); fin.writeUInt16LE(entradas.length, 10);
  fin.writeUInt32LE(tamCentral, 12); fin.writeUInt32LE(posicion, 16);
  return Buffer.concat([...locales, ...centrales, fin]);
}

function anidado(niveles) {
  let actual = { nombre: 'nota.txt', datos: Buffer.from('nota fake\n') };
  for (let i = 0; i < niveles; i++) actual = { nombre: `nivel-${i}.zip`, datos: zipDeflate([actual]) };
  return actual.datos;
}

// Bytes deterministas que no comprimen (para que el tamaño enviado sea el real).
function pseudoaleatorio(bytes, semilla = 12345) {
  const out = Buffer.alloc(Math.ceil(bytes / 4) * 4);
  let x = semilla >>> 0;
  for (let i = 0; i < out.length; i += 4) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    out.writeUInt32LE(x, i);
  }
  return out.subarray(0, bytes);
}

const texto = (mib, linea = 'informe fake de example.test\n') => Buffer.alloc(mib * MIB, linea);

const pdf = b.pdfTexto({ lineas: [{ x: 72, y: 760, tam: 14, texto: 'Factura FAC-2026-0001 (ficticia)' },
  { x: 72, y: 740, texto: 'Proveedor: Papeleria Fake, facturas@proveedor.example.test' },
  { x: 72, y: 720, texto: 'Total: 1.234.567,89 COP' }] }, { id: '0'.repeat(32) });

// espera: 'limpio' (apto), /regex/ sobre el nombre del virus (no apto) o un código HTTP (no apto).
const CASOS = {
  'limpio-texto': { espera: 'limpio', crear: () => ({ nombre: 'nota.txt', datos: Buffer.from('Reunion el martes a las 10:00. Saludos, equipo fake de example.test\n') }) },
  'limpio-pdf': { espera: 'limpio', crear: () => ({ nombre: 'factura.pdf', datos: pdf }) },
  'limpio-docx': { espera: 'limpio', crear: () => ({ nombre: 'cotizacion.docx', datos: b.docx(['Cotizacion COT-2026-031 (ficticia)'], [['Concepto', 'Valor'], ['Servicio', '100']]) }) },
  'limpio-zip': { espera: 'limpio', crear: () => ({ nombre: 'factura.zip', datos: b.zip([{ nombre: 'factura.pdf', datos: pdf }]) }) },
  'limpio-24mib': { espera: 'limpio', crear: () => ({ nombre: 'grande.bin', datos: pseudoaleatorio(24 * MIB) }) },
  // 0 bytes: clamav-rest-api responde limpio sin consultar a clamd; no puede contener nada.
  'vacio': { espera: 'limpio', crear: () => ({ nombre: 'vacio.txt', datos: Buffer.alloc(0) }) },
  'eicar-com': { espera: /^Eicar-Test-Signature$/, crear: () => ({ nombre: 'eicar.com', datos: firma() }) },
  'eicar-zip': { espera: /^Eicar-Test-Signature$/, crear: () => ({ nombre: 'eicar.zip', datos: b.zip([{ nombre: 'eicar.com', datos: firma() }]) }) },
  'eicar-zip-deflate': { espera: /^Eicar-Test-Signature$/, crear: () => ({ nombre: 'adjunto.zip', datos: zipDeflate([{ nombre: 'documento.com', datos: firma() }]) }) },
  // Con MaxFileSize 25M clamd recortaba interior.zip (30 MiB) y no veía eicar.com: daba limpio.
  'eicar-tras-30mib-anidado': { espera: /^Eicar-Test-Signature$/, crear: () => ({ nombre: 'paquete.zip',
    datos: zipDeflate([{ nombre: 'interior.zip', datos: b.zip([{ nombre: 'relleno.txt', datos: texto(30) }, { nombre: 'eicar.com', datos: firma() }]) }]) }) },
  'zip-cifrado': { espera: /^Heuristics\.Encrypted\.Zip$/, crear: () => ({ nombre: 'cifrado.zip', datos: b.zip([{ nombre: 'factura.pdf', datos: pdf }], { clave: 'fake1234', relleno: (i) => i * 7 + 1 }) }) },
  'grande-30mb': { espera: 413, crear: () => ({ nombre: 'grande-30mb.bin', datos: pseudoaleatorio(30 * 1000 * 1000) }) },
  'zip-30mib-dentro': { espera: 'limpio', crear: () => ({ nombre: 'informe.zip', datos: zipDeflate([{ nombre: 'informe.txt', datos: texto(30) }]) }) },
  'zip-120mib-dentro': { espera: /^Heuristics\.Limits\.Exceeded\.MaxScanSize$/, crear: () => ({ nombre: 'bomba.zip', datos: zipDeflate([{ nombre: 'ceros.bin', datos: Buffer.alloc(120 * MIB) }]) }) },
  'zip-5x24mib': { espera: /^Heuristics\.Limits\.Exceeded\.MaxScanSize$/, crear: () => ({ nombre: 'partes.zip', datos: zipDeflate(Array.from({ length: 5 }, (_, i) => ({ nombre: `parte-${i}.txt`, datos: texto(24, `parte ${i}\n`) }))) }) },
  'zip-anidado-12': { espera: /^Heuristics\.Limits\.Exceeded\.MaxRecursion$/, crear: () => ({ nombre: 'anidado.zip', datos: anidado(12) }) },
  'zip-1200-archivos': { espera: /^Heuristics\.Limits\.Exceeded\.MaxFiles$/, crear: () => ({ nombre: 'muchos.zip', datos: zipDeflate(Array.from({ length: 1200 }, (_, i) => ({ nombre: `f${i}.txt`, datos: Buffer.from(`archivo ${i}\n`) }))) }) },
};

function cumple(espera, r) {
  if (espera === 'limpio') return apto(r);
  if (apto(r)) return false;
  if (typeof espera === 'number') return r.http === espera;
  return r.http === 200 && espera.test(virus(r));
}

async function escanear({ nombre, datos }) {
  const form = new FormData();
  form.append('FILES', new Blob([datos]), nombre);
  const t = Date.now();
  try {
    const r = await fetch(`${base}/api/v1/scan`, { method: 'POST', body: form, signal: AbortSignal.timeout(150000) });
    const crudo = await r.text();
    let cuerpo = null;
    try { cuerpo = JSON.parse(crudo); } catch { cuerpo = { texto: crudo.slice(0, 200) }; }
    return { http: r.status, ms: Date.now() - t, bytes: datos.length, cuerpo };
  } catch (error) {
    return { http: null, ms: Date.now() - t, bytes: datos.length, error: String(error.cause?.code || error.name || error.message) };
  }
}

async function version() {
  try {
    const r = await fetch(`${base}/api/v1/version`, { signal: AbortSignal.timeout(15000) });
    return { http: r.status, cuerpo: await r.json() };
  } catch (error) {
    return { http: null, error: String(error.cause?.code || error.name || error.message) };
  }
}

function linea(caso, r, extra = {}) {
  const { cuerpo, ...resto } = r;
  console.log(JSON.stringify({ caso, ...resto, apto: apto(r), virus: virus(r) || undefined, ...extra,
    detalle: cuerpo && !cuerpo.data ? cuerpo : undefined }));
}

async function main() {
  if (modo === 'casos') {
    console.log(JSON.stringify({ caso: 'version', ...(await version()) }));
    for (const [caso, { espera, crear }] of Object.entries(CASOS)) {
      const r = await escanear(crear());
      linea(caso, r, { espera: String(espera), cumple: cumple(espera, r) });
    }
  } else if (modo === 'lote') {
    const total = Number(resto[0] || 100);
    const concurrencia = Number(resto[1] || 4);
    const mezcla = ['limpio-pdf', 'limpio-docx', 'limpio-zip', 'limpio-texto', 'eicar-zip'];
    const datos = Object.fromEntries(mezcla.map((c) => [c, CASOS[c].crear()]));
    const tiempos = [];
    let siguiente = 0;
    let fallos = 0;
    const t = Date.now();
    await Promise.all(Array.from({ length: concurrencia }, async () => {
      while (siguiente < total) {
        const caso = mezcla[siguiente++ % mezcla.length];
        const r = await escanear(datos[caso]);
        if (!cumple(CASOS[caso].espera, r)) fallos++;
        tiempos.push(r.ms);
      }
    }));
    tiempos.sort((x, y) => x - y);
    console.log(JSON.stringify({ caso: 'lote', total, concurrencia, fallos, ms_total: Date.now() - t,
      ms_mediana: tiempos[Math.floor(tiempos.length / 2)], ms_p95: tiempos[Math.floor(tiempos.length * 0.95)] }));
  } else if (modo === 'pesado') {
    // Peor caso de memoria: varios ZIP pequeños que clamd descomprime a /tmp (tmpfs, cuenta como RAM) a la vez.
    // Contenido distinto en cada uno: clamd guarda en caché los hashes limpios y no volvería a descomprimirlos.
    const concurrencia = Number(resto[0] || 4);
    const sello = Date.now();
    const archivos = Array.from({ length: concurrencia }, (_, i) => ({ nombre: `informe-${i}.zip`,
      datos: zipDeflate([{ nombre: 'informe.txt', datos: texto(90, `informe ${sello}-${i} fake de example.test\n`) }]) }));
    const t = Date.now();
    const rs = await Promise.all(archivos.map(escanear));
    console.log(JSON.stringify({ caso: 'pesado', concurrencia, ms_total: Date.now() - t,
      resultados: rs.map((r) => ({ http: r.http, ms: r.ms, apto: apto(r), virus: virus(r) || undefined, error: r.error })) }));
  } else if (modo === 'caido') {
    linea('version', await version());
    for (const caso of ['limpio-pdf', 'eicar-com']) linea(caso, await escanear(CASOS[caso].crear()));
  } else {
    console.error('Uso: node cliente.js <url-base> casos | lote <n> <concurrencia> | pesado <concurrencia> | caido');
    process.exit(1);
  }
}

main();
