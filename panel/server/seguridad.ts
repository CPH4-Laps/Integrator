import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.js';

const hostsLocales = new Set([`127.0.0.1:${config.puertoPublico}`, `localhost:${config.puertoPublico}`]);
const origenesLocales = new Set([...hostsLocales].map((h) => `http://${h}`));
const hostsRemotos = new Set(config.hostsRemotos.filter((h) => !hostsLocales.has(h)));
// El relay de Dev Tunnels reescribe el Origin de su propio host a http(s)://localhost[:puerto]; un Origin ajeno lo deja
// intacto (y se rechaza). Solo se aceptan si la peticion llega por un reenvio de un host de la lista.
const origenesReescritos = new Set([
  ...origenesLocales,
  `https://localhost:${config.puertoPublico}`,
  'http://localhost',
  'https://localhost',
]);
const resumenToken = createHash('sha256').update(config.token).digest();

function primero(valor: string | string[] | undefined): string | undefined {
  const v = Array.isArray(valor) ? valor[0] : valor;
  const p = v?.split(',')[0]?.trim().toLowerCase();
  return p ? p.slice(0, 255) : undefined;
}

export type Acceso = {
  remoto: boolean;
  reenviado: boolean;
  https: boolean;
  // Host que ve el navegador: X-Forwarded-Host si hay reenvio (Dev Tunnels reescribe Host a localhost), si no Host.
  visible: string;
  ipReenviada: string | undefined;
};

// Remoto = llega por un proxy (Dev Tunnels y Tailscale serve fijan X-Forwarded-*, que el cliente no puede quitar)
// o con un Host que no es de loopback. Un navegador local no envia ninguna de esas cabeceras.
export function acceso(req: IncomingMessage): Acceso {
  const h = req.headers;
  const reenviado = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded'].some((k) => h[k] !== undefined);
  const host = (h.host ?? '').toLowerCase();
  const visible = primero(h['x-forwarded-host']) ?? host;
  return {
    remoto: reenviado || !hostsLocales.has(host),
    reenviado,
    https: primero(h['x-forwarded-proto']) === 'https',
    visible,
    ipReenviada: primero(h['x-forwarded-for']),
  };
}

export const CSP_PANEL = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

// Informes HTML: origen opaco (sandbox sin allow-same-origin) y sin red; sus scripts no ven el panel ni su clave.
export const CSP_INFORME = [
  'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox',
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  'img-src data:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function cabecerasComunes(res: ServerResponse, a: Acceso): void {
  if (a.remoto && a.https) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
  res.setHeader('Content-Security-Policy', CSP_PANEL);
}

export type Rechazo = { estado: number; motivo: string };

// Anti DNS rebinding (Host) y anti CSRF (Origin y Sec-Fetch-Site), contra la lista exacta de hosts (PANEL_ALLOWED_HOSTS).
// Sin CORS: ninguna respuesta lleva Access-Control-*.
export function comprobarOrigen(req: IncomingMessage, esEscritura: boolean, a: Acceso): Rechazo | null {
  const host = (req.headers.host ?? '').toLowerCase();
  if (!hostsLocales.has(host) && !hostsRemotos.has(host)) return { estado: 403, motivo: 'host' };
  if (a.reenviado && !hostsRemotos.has(a.visible)) return { estado: 403, motivo: 'reenvio' };
  const sitio = req.headers['sec-fetch-site'];
  if (sitio !== undefined && sitio !== 'same-origin' && sitio !== 'none') return { estado: 403, motivo: 'sitio' };
  const origen = req.headers.origin?.toLowerCase();
  if (origen !== undefined) {
    const valido = a.remoto
      ? origen === `https://${a.visible}` || (a.reenviado && origenesReescritos.has(origen))
      : origenesLocales.has(origen);
    if (!valido) return { estado: 403, motivo: 'origen' };
  }
  if (esEscritura && origen === undefined) return { estado: 403, motivo: 'sin-origen' };
  return null;
}

// Clave en cabecera propia (nunca cookie): un formulario o un <img> de otra web no pueden enviarla.
export function tokenValido(req: IncomingMessage): boolean {
  const recibido = req.headers['x-panel-token'];
  if (typeof recibido !== 'string' || recibido.length === 0 || recibido.length > 256) return false;
  return timingSafeEqual(createHash('sha256').update(recibido).digest(), resumenToken);
}

// Enlaces a informes en remoto: un <a> o una pestana nueva no pueden enviar X-Panel-Token, asi que /api/informes (que si
// la exige) firma cada ruta con la clave y una caducidad corta, y /informes/... solo sirve con esa firma.
const VIGENCIA_FIRMA_S = 900;

function hmacInforme(ruta: string, exp: number): string {
  return createHmac('sha256', config.token).update(`informe\n${exp}\n${ruta}`).digest('base64url');
}

export function firmarInforme(ruta: string): string {
  const exp = Math.floor(Date.now() / 1000) + VIGENCIA_FIRMA_S;
  return `${exp}.${hmacInforme(ruta, exp)}`;
}

export function firmaInformeValida(ruta: string, firma: string | null): boolean {
  const m = firma === null ? null : /^([0-9]{10})\.([A-Za-z0-9_-]{43})$/.exec(firma);
  if (!m) return false;
  const exp = Number(m[1]);
  const ahora = Date.now() / 1000;
  if (exp < ahora || exp > ahora + VIGENCIA_FIRMA_S + 5) return false;
  return timingSafeEqual(Buffer.from(m[2]!), Buffer.from(hmacInforme(ruta, exp)));
}

// Ventana fija de un minuto, en memoria: el panel es de un solo usuario en local.
export class Limite {
  private ventana = 0;
  private cuenta = 0;
  constructor(private readonly maximo: number) {}
  superado(): boolean {
    const minuto = Math.floor(Date.now() / 60_000);
    if (minuto !== this.ventana) {
      this.ventana = minuto;
      this.cuenta = 0;
    }
    return this.cuenta >= this.maximo;
  }
  sumar(): void {
    this.cuenta += 1;
  }
}

// En remoto la auditoria lo dice en las dos columnas: la IP del socket es la del reenvio local, no la del movil.
export function ipCliente(req: IncomingMessage, a: Acceso): string {
  const ip = req.socket.remoteAddress ?? '?';
  return (a.remoto ? `remoto ${a.ipReenviada ?? ip}` : ip).slice(0, 64);
}

export function navegador(req: IncomingMessage, a: Acceso): string {
  const ua = String(req.headers['user-agent'] ?? '?');
  return (a.remoto ? `[remoto ${a.visible}] ${ua}` : ua).replace(/[\r\n]/g, ' ').slice(0, 200);
}

// Solo usuario y dominio abreviados: en remoto el trafico pasa por un tercero (relay o coordinacion).
export function enmascararDireccion(d: unknown): unknown {
  if (typeof d !== 'string') return d;
  const m = /^([^@]{0,2})[^@]*@(.+)$/.exec(d);
  return m ? `${m[1]}…@${m[2]}` : '…';
}

// Carpetas de Outlook (#902): en remoto, de cada nombre de la ruta solo la inicial, y sin el último error.
export function enmascararCarpetas(k: unknown): unknown {
  if (!k || typeof k !== 'object') return k;
  const c = k as Record<string, unknown>;
  const inventario = Array.isArray(c.inventario) ? c.inventario : [];
  return {
    ...c,
    ultimo_error: c.ultimo_error ? '(oculto en el acceso remoto)' : null,
    inventario: inventario.map((f) => {
      const x = (f ?? {}) as Record<string, unknown>;
      const ruta = typeof x.ruta === 'string' ? x.ruta.split('/').map((s) => `${Array.from(s)[0] ?? ''}…`).join('/') : null;
      return { ...x, ruta };
    }),
  };
}
