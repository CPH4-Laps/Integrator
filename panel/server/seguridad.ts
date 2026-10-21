import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.js';

const hostsValidos = new Set([`127.0.0.1:${config.puertoPublico}`, `localhost:${config.puertoPublico}`]);
const origenesValidos = new Set([...hostsValidos].map((h) => `http://${h}`));
const resumenToken = createHash('sha256').update(config.token).digest();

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

export function cabecerasComunes(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
  res.setHeader('Content-Security-Policy', CSP_PANEL);
}

export type Rechazo = { estado: number; motivo: string };

// Anti DNS rebinding (Host) y anti CSRF (Origin y Sec-Fetch-Site). Sin CORS: ninguna respuesta lleva Access-Control-*.
export function comprobarOrigen(req: IncomingMessage, esEscritura: boolean): Rechazo | null {
  const host = (req.headers.host ?? '').toLowerCase();
  if (!hostsValidos.has(host)) return { estado: 403, motivo: 'host' };
  const sitio = req.headers['sec-fetch-site'];
  if (sitio !== undefined && sitio !== 'same-origin' && sitio !== 'none') return { estado: 403, motivo: 'sitio' };
  const origen = req.headers.origin;
  if (origen !== undefined && !origenesValidos.has(origen.toLowerCase())) return { estado: 403, motivo: 'origen' };
  if (esEscritura && origen === undefined) return { estado: 403, motivo: 'sin-origen' };
  return null;
}

// Clave en cabecera propia (nunca cookie): un formulario o un <img> de otra web no pueden enviarla.
export function tokenValido(req: IncomingMessage): boolean {
  const recibido = req.headers['x-panel-token'];
  if (typeof recibido !== 'string' || recibido.length === 0 || recibido.length > 256) return false;
  return timingSafeEqual(createHash('sha256').update(recibido).digest(), resumenToken);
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

export function ipCliente(req: IncomingMessage): string {
  return (req.socket.remoteAddress ?? '?').slice(0, 64);
}

export function navegador(req: IncomingMessage): string {
  return String(req.headers['user-agent'] ?? '?').replace(/[\r\n]/g, ' ').slice(0, 200);
}
