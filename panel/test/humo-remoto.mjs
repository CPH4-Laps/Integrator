// Humo del cifrado remoto del panel (#915), sin dependencias y con su propia implementacion del protocolo v1.
// Simula el relay de Dev Tunnels (Host localhost + X-Forwarded-*). Solo imprime codigos HTTP y comprobaciones:
// nunca la clave, el host ni contenido. Uso (PowerShell, sin mostrar la clave):
//   $env:PANEL_TOKEN = <de .env>; $env:HUMO_HOST = <host de PANEL_ALLOWED_HOSTS>; node panel/test/humo-remoto.mjs
// HUMO_URL (http://127.0.0.1:5680), HUMO_PUBLICO (5680) y HUMO_ARCHIVO=1 (descifra un .md de la lista y compara
// su longitud; solo con informes sinteticos) son opcionales.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import http from 'node:http';

const TOKEN = process.env.PANEL_TOKEN ?? '';
const HOST = process.env.HUMO_HOST ?? '';
const BASE = new URL(process.env.HUMO_URL ?? 'http://127.0.0.1:5680');
const PUBLICO = process.env.HUMO_PUBLICO ?? '5680';
if (TOKEN.length < 32 || !HOST) {
  console.error('Faltan PANEL_TOKEN o HUMO_HOST');
  process.exit(2);
}

const derivar = (t, info) => Buffer.from(hkdfSync('sha256', Buffer.from(t), 'mailhub-panel-e2e-v1', info, 32));
const K = { auth: derivar(TOKEN, 'mailhub-panel auth v1'), cifrado: derivar(TOKEN, 'mailhub-panel cifrado v1') };
const linea = (tipo, m, r, ts, n) => [`mailhub-panel v1 ${tipo}`, m, r, ts, n].join('\n');

function cifrar(datos, aad) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', K.cifrado, iv, { authTagLength: 16 }).setAAD(Buffer.from(aad));
  const cuerpo = Buffer.concat([c.update(datos), c.final()]);
  return Buffer.concat([iv, cuerpo, c.getAuthTag()]);
}

function descifrar(datos, aad) {
  try {
    const d = createDecipheriv('aes-256-gcm', K.cifrado, datos.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(aad));
    d.setAuthTag(datos.subarray(datos.length - 16));
    return Buffer.concat([d.update(datos.subarray(12, datos.length - 16)), d.final()]);
  } catch {
    return null;
  }
}

function pedir(metodo, ruta, cabeceras, cuerpo) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: BASE.hostname, port: BASE.port, method: metodo, path: ruta, headers: cabeceras }, (res) => {
      const trozos = [];
      res.on('data', (t) => trozos.push(t));
      res.on('end', () => resolve({ estado: res.statusCode, h: res.headers, cuerpo: Buffer.concat(trozos) }));
    });
    r.on('error', reject);
    r.end(cuerpo);
  });
}

const tunel = { Host: `localhost:${PUBLICO}`, 'X-Forwarded-Host': HOST, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '198.51.100.7' };

function firmada(metodo, ruta, claro, { ts = String(Date.now()), auth = K.auth, alterarCuerpo = false } = {}) {
  const nonce = randomBytes(16).toString('base64url');
  let cuerpo = claro === undefined ? Buffer.alloc(0) : cifrar(Buffer.from(JSON.stringify(claro)), linea('peticion', metodo, ruta, ts, nonce));
  if (alterarCuerpo) cuerpo = Buffer.from(cuerpo.map((b, i) => (i === 14 ? b ^ 1 : b)));
  const hash = createHash('sha256').update(cuerpo).digest('hex');
  const firma = createHmac('sha256', auth).update([`mailhub-panel v1 firma`, metodo, ruta, ts, nonce, hash].join('\n')).digest('base64url');
  const h = { ...tunel, 'X-Panel-Ts': ts, 'X-Panel-Nonce': nonce, 'X-Panel-Firma': firma };
  if (metodo === 'POST') Object.assign(h, { 'Content-Type': 'application/octet-stream', Origin: `https://${HOST}` });
  return { metodo, ruta, h, cuerpo, aad: linea('respuesta', metodo, ruta, ts, nonce) };
}

const enviar = (p) => pedir(p.metodo, p.ruta, p.h, p.cuerpo);
let fallos = 0;
function comprobar(desc, ok, detalle = '') {
  if (!ok) fallos += 1;
  console.log(`${ok ? 'ok   ' : 'FALLO'} ${desc}${detalle ? ` (${detalle})` : ''}`);
}

function cifradaSinJson(r) {
  let esJson = true;
  try {
    JSON.parse(r.cuerpo.toString('utf8'));
  } catch {
    esJson = false;
  }
  return r.h['x-panel-cifrado'] === 'v1' && r.h['content-type'] === 'application/octet-stream' && !esJson && !r.cuerpo.includes(Buffer.from('{"'));
}

const local = await pedir('GET', '/api/estado', { Host: `127.0.0.1:${PUBLICO}`, 'X-Panel-Token': TOKEN });
comprobar('local /api/estado con X-Panel-Token: 200 en JSON sin cifrar', local.estado === 200 && !local.h['x-panel-cifrado'], `HTTP ${local.estado}`);

const sinFirma = await pedir('GET', '/api/estado', tunel);
comprobar('remoto sin firma: 401', sinFirma.estado === 401, `HTTP ${sinFirma.estado}`);
const conToken = await pedir('GET', '/api/estado', { ...tunel, 'X-Panel-Token': TOKEN });
comprobar('remoto con X-Panel-Token (clave en claro): 401', conToken.estado === 401, `HTTP ${conToken.estado}`);

const p = firmada('GET', '/api/estado');
const estado = await enviar(p);
const claroEstado = descifrar(estado.cuerpo, p.aad);
const acceso = claroEstado ? JSON.parse(claroEstado.toString('utf8')).acceso : null;
comprobar('remoto firmado /api/estado: 200 y cuerpo cifrado sin JSON en claro', estado.estado === 200 && cifradaSinJson(estado), `HTTP ${estado.estado}`);
comprobar('se descifra con la clave derivada y la AAD de la peticion', acceso?.remoto === true, `correos=${acceso?.correos} informes=${acceso?.informes}`);
comprobar('con la AAD de otra peticion no se descifra', descifrar(estado.cuerpo, firmada('GET', '/api/estado').aad) === null);

const repetida = await enviar(p);
comprobar('la misma peticion repetida (nonce usado): 401', repetida.estado === 401, `HTTP ${repetida.estado}`);
const vieja = await enviar(firmada('GET', '/api/estado', undefined, { ts: String(Date.now() - 120_000) }));
comprobar('timestamp de hace 2 min: 401 motivo reloj', vieja.estado === 401 && JSON.parse(vieja.cuerpo.toString()).motivo === 'reloj', `HTTP ${vieja.estado}`);
const ajena = await enviar(firmada('GET', '/api/estado', undefined, { auth: derivar('otraClaveSinteticaDePrueba_0123456789abcdef', 'mailhub-panel auth v1') }));
comprobar('HMAC con otra clave: 401', ajena.estado === 401, `HTTP ${ajena.estado}`);

const pi = firmada('GET', '/api/informes');
const informes = await enviar(pi);
if (acceso?.informes) {
  const lista = JSON.parse(descifrar(informes.cuerpo, pi.aad)?.toString('utf8') ?? 'null');
  const porTipo = {};
  for (const a of lista?.archivos ?? []) porTipo[a.tipo] = (porTipo[a.tipo] ?? 0) + 1;
  comprobar('remoto firmado /api/informes: 200 cifrado', informes.estado === 200 && cifradaSinJson(informes) && lista?.remoto === true, `archivos por tipo ${JSON.stringify(porTipo)}`);
  comprobar('la lista remota solo trae html, md, xlsx y csv', Object.keys(porTipo).every((t) => ['html', 'md', 'xlsx', 'csv'].includes(t)));
  const bloqueado = firmada('POST', '/api/informes/archivo', { ruta: 'reglas-remitente-sintetico.csv' });
  const rb = await enviar(bloqueado);
  comprobar('archivo reglas-remitente-*.csv: 403 (cifrado)', rb.estado === 403 && rb.h['x-panel-cifrado'] === 'v1', `HTTP ${rb.estado}`);
  const xml = await enviar(firmada('POST', '/api/informes/archivo', { ruta: 'filtros-gmail-sintetico.xml' }));
  comprobar('archivo filtros-gmail-*.xml: 403', xml.estado === 403, `HTTP ${xml.estado}`);
  const md = (lista?.archivos ?? []).find((a) => a.tipo === 'md');
  if (process.env.HUMO_ARCHIVO === '1' && md) {
    const pa = firmada('POST', '/api/informes/archivo', { ruta: md.ruta });
    const ra = await enviar(pa);
    const claro = descifrar(ra.cuerpo, pa.aad);
    comprobar('archivo .md por POST cifrado: 200 y longitud descifrada = la de la lista', ra.estado === 200 && cifradaSinJson(ra) && claro?.length === md.bytes, `HTTP ${ra.estado}`);
  }
} else {
  comprobar('remoto firmado /api/informes con PANEL_REMOTO_INFORMES=false: 403', informes.estado === 403, `HTTP ${informes.estado}`);
}

const correos = await enviar(firmada('GET', '/api/correos'));
if (acceso?.correos) comprobar('remoto firmado /api/correos con PANEL_REMOTO_CORREOS=true: no 403 y cifrado', correos.estado !== 403 && correos.h['x-panel-cifrado'] === 'v1', `HTTP ${correos.estado}`);
else comprobar('remoto firmado /api/correos: 403 (cifrado)', correos.estado === 403 && correos.h['x-panel-cifrado'] === 'v1', `HTTP ${correos.estado}`);
const alterado = await enviar(firmada('POST', '/api/informes/archivo', { ruta: 'x.md' }, { alterarCuerpo: true }));
comprobar('POST con el cuerpo cifrado alterado (firma valida): 400', alterado.estado === 400, `HTTP ${alterado.estado}`);
const directo = await pedir('GET', '/informes/guia-estudio-sintetica.html', tunel);
comprobar('remoto /informes/... sin cifrar: 403', directo.estado === 403, `HTTP ${directo.estado}`);
const visor = await pedir('GET', '/visor-informe.html', tunel);
const csp = String(visor.h['content-security-policy'] ?? '');
comprobar('visor: 200, CSP sandbox sin allow-same-origin y sin red', visor.estado === 200 && csp.startsWith('sandbox allow-scripts') && !csp.includes('allow-same-origin') && csp.includes("default-src 'none'"), `HTTP ${visor.estado}`);
const panel = await pedir('GET', '/', tunel);
comprobar("CSP del panel: frame-src 'self' y connect-src 'self'", /frame-src 'self'/.test(String(panel.h['content-security-policy'])) && /connect-src 'self'/.test(String(panel.h['content-security-policy'])));

console.log(fallos === 0 ? 'Todo correcto' : `${fallos} comprobaciones fallidas`);
process.exit(fallos === 0 ? 0 : 1);
