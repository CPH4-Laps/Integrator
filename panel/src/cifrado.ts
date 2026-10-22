// Cifrado de aplicacion del acceso remoto (#915) con WebCrypto. Las mismas constantes y textos estan en
// server/cifrado.ts (node:crypto); test/cifrado.test.ts comprueba que coinciden. Cambiar cualquiera exige subir la version.
export const VERSION = 'v1';
const SAL = 'mailhub-panel-e2e-v1';
const INFO_AUTH = 'mailhub-panel auth v1';
const INFO_CIFRADO = 'mailhub-panel cifrado v1';
const IV_BYTES = 12;

const utf8 = new TextEncoder();

export type Claves = { auth: CryptoKey; cifrado: CryptoKey };

// Claves no extraibles: el script del panel puede usarlas pero no leerlas.
export async function derivarClaves(token: string): Promise<Claves> {
  const base = await crypto.subtle.importKey('raw', utf8.encode(token), 'HKDF', false, ['deriveKey']);
  const hkdf = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: utf8.encode(SAL), info: utf8.encode(info) });
  const [auth, cifrado] = await Promise.all([
    crypto.subtle.deriveKey(hkdf(INFO_AUTH), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
    crypto.subtle.deriveKey(hkdf(INFO_CIFRADO), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
  ]);
  return { auth, cifrado };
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

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function nuevoNonce(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

export async function hashHex(datos: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', datos as BufferSource));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function firmar(auth: CryptoKey, texto: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', auth, utf8.encode(texto))));
}

// iv (12) || texto cifrado || etiqueta GCM (16)
export async function cifrar(clave: CryptoKey, datos: Uint8Array, aad: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const c = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(aad) }, clave, datos as BufferSource));
  const salida = new Uint8Array(IV_BYTES + c.length);
  salida.set(iv);
  salida.set(c, IV_BYTES);
  return salida;
}

// Lanza si la clave, la AAD o cualquier byte no coinciden.
export async function descifrar(clave: CryptoKey, datos: Uint8Array, aad: string): Promise<Uint8Array> {
  if (datos.length < IV_BYTES + 16) throw new Error('Mensaje cifrado demasiado corto');
  const iv = datos.slice(0, IV_BYTES);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(aad) }, clave, datos.slice(IV_BYTES)));
}
