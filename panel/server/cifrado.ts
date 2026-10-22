import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

// Cifrado de aplicacion del acceso remoto (#915). Las mismas constantes y textos estan en src/cifrado.ts (WebCrypto);
// test/cifrado.test.ts comprueba que las dos implementaciones coinciden. Cambiar cualquiera exige subir la version.
export const VERSION = 'v1';
const SAL = 'mailhub-panel-e2e-v1';
const INFO_AUTH = 'mailhub-panel auth v1';
const INFO_CIFRADO = 'mailhub-panel cifrado v1';
export const VENTANA_MS = 60_000;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type Claves = { auth: Buffer; cifrado: Buffer };

export function derivarClaves(token: string): Claves {
  const ikm = Buffer.from(token, 'utf8');
  return {
    auth: Buffer.from(hkdfSync('sha256', ikm, SAL, INFO_AUTH, 32)),
    cifrado: Buffer.from(hkdfSync('sha256', ikm, SAL, INFO_CIFRADO, 32)),
  };
}

export function textoFirma(metodo: string, ruta: string, ts: string, nonce: string, hashCuerpo: string): string {
  return [`mailhub-panel ${VERSION} firma`, metodo, ruta, ts, nonce, hashCuerpo].join('\n');
}

export function aadPeticion(metodo: string, ruta: string, ts: string, nonce: string): string {
  return [`mailhub-panel ${VERSION} peticion`, metodo, ruta, ts, nonce].join('\n');
}

export function aadRespuesta(metodo: string, ruta: string, ts: string, nonce: string): string {
  return [`mailhub-panel ${VERSION} respuesta`, metodo, ruta, ts, nonce].join('\n');
}

export function hashHex(datos: Buffer): string {
  return createHash('sha256').update(datos).digest('hex');
}

export function firmar(auth: Buffer, texto: string): string {
  return createHmac('sha256', auth).update(texto, 'utf8').digest('base64url');
}

// iv (12) || texto cifrado || etiqueta GCM (16)
export function cifrar(clave: Buffer, datos: Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const c = createCipheriv('aes-256-gcm', clave, iv, { authTagLength: TAG_BYTES });
  c.setAAD(Buffer.from(aad, 'utf8'));
  const cuerpo = Buffer.concat([c.update(datos), c.final()]);
  return Buffer.concat([iv, cuerpo, c.getAuthTag()]);
}

export function descifrar(clave: Buffer, datos: Buffer, aad: string): Buffer | null {
  if (datos.length < IV_BYTES + TAG_BYTES) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', clave, datos.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    d.setAAD(Buffer.from(aad, 'utf8'));
    d.setAuthTag(datos.subarray(datos.length - TAG_BYTES));
    return Buffer.concat([d.update(datos.subarray(IV_BYTES, datos.length - TAG_BYTES)), d.final()]);
  } catch {
    return null;
  }
}

// Nonces ya usados dentro de la ventana, en memoria. Solo se anotan los de peticiones con firma valida.
export class Nonces {
  private vistos = new Map<string, number>();
  constructor(
    private readonly ttlMs: number,
    private readonly maximo: number,
  ) {}
  registrar(nonce: string, ahora: number): 'ok' | 'repetido' | 'lleno' {
    const hasta = this.vistos.get(nonce);
    if (hasta !== undefined && hasta > ahora) return 'repetido';
    if (this.vistos.size >= this.maximo) {
      for (const [n, h] of this.vistos) if (h <= ahora) this.vistos.delete(n);
      if (this.vistos.size >= this.maximo) return 'lleno';
    }
    this.vistos.set(nonce, ahora + this.ttlMs);
    return 'ok';
  }
}

export type Peticion = { metodo: string; ruta: string; ts: unknown; nonce: unknown; firma: unknown; cuerpo: Buffer };
export type Verificacion = { ok: true; ts: string; nonce: string } | { ok: false; motivo: 'formato' | 'reloj' | 'firma' | 'repetido' | 'lleno' };

export function verificarPeticion(claves: Claves, p: Peticion, nonces: Nonces, ahora: number): Verificacion {
  const { ts, nonce, firma } = p;
  if (typeof ts !== 'string' || !/^[0-9]{13}$/.test(ts)) return { ok: false, motivo: 'formato' };
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(nonce)) return { ok: false, motivo: 'formato' };
  if (typeof firma !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(firma)) return { ok: false, motivo: 'formato' };
  if (Math.abs(ahora - Number(ts)) > VENTANA_MS) return { ok: false, motivo: 'reloj' };
  const esperada = firmar(claves.auth, textoFirma(p.metodo, p.ruta, ts, nonce, hashHex(p.cuerpo)));
  if (!timingSafeEqual(Buffer.from(firma), Buffer.from(esperada))) return { ok: false, motivo: 'firma' };
  const r = nonces.registrar(nonce, ahora);
  if (r !== 'ok') return { ok: false, motivo: r };
  return { ok: true, ts, nonce };
}
