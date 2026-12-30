import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

const resumenToken = createHash('sha256').update(config.token).digest();

export function tokenValido(cabecera) {
  if (typeof cabecera !== 'string') return false;
  const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(cabecera);
  if (!m) return false;
  const recibido = createHash('sha256').update(m[1]).digest();
  return recibido.length === resumenToken.length && timingSafeEqual(recibido, resumenToken);
}

export function hostLocal(host) {
  const h = String(host || '').toLowerCase();
  return h === `127.0.0.1:${config.puerto}` || h === `localhost:${config.puerto}`
    || h === '127.0.0.1' || h === 'localhost';
}

export function hayReenvio(headers) {
  return ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded'].some((k) => headers[k] !== undefined);
}

export class Limite {
  constructor(maximo, ventanaMs) {
    this.maximo = maximo;
    this.ventanaMs = ventanaMs;
    this.marcas = [];
  }
  superado() {
    const ahora = Date.now();
    this.marcas = this.marcas.filter((t) => ahora - t < this.ventanaMs);
    return this.marcas.length >= this.maximo;
  }
  sumar() {
    this.marcas.push(Date.now());
  }
}

export function tieneAlcance(nombre) {
  return config.scopes.has(nombre);
}
