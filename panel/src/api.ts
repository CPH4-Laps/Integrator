import { aadPeticion, aadRespuesta, cifrar, derivarClaves, descifrar, firmar, hashHex, nuevoNonce, textoFirma, VERSION, type Claves } from './cifrado';

const CLAVE = 'mailhub-panel-clave';

export class ErrorApi extends Error {
  constructor(
    public readonly estado: number,
    mensaje: string,
  ) {
    super(mensaje);
  }
}

// Abierto por un host que no es de loopback (Dev Tunnel o Tailscale): el panel no usa cookies, pero el tunel si
// (su sesion de GitHub). La redireccion a su login no se sigue: la CSP la bloquearia y el error no diria nada.
export const remoto = !['127.0.0.1', 'localhost'].includes(window.location.hostname);
const CADUCADA = 'La sesión del túnel ha caducado: recarga la página (te pedirá iniciar sesión otra vez).';
const CLAVE_INCORRECTA = 'Clave incorrecta o sesión caducada.';

// En local la clave vive en sessionStorage (se borra al cerrar la pestana). scripts\panel.ps1 -Abrir la pasa en el
// fragmento (#clave=...), que el navegador no envia al servidor; aqui se guarda y se quita de la barra de direcciones.
// En remoto (#915) solo en esta variable: nunca se guarda ni se envia; de ella salen las claves de firma y cifrado.
let claveRemota: string | null = null;
let claves: Promise<Claves> | null = null;
let desfaseMs = 0;

export function tomarClaveDeLaUrl(): void {
  const m = /^#clave=([A-Za-z0-9_-]{32,256})$/.exec(window.location.hash);
  if (m?.[1] && !remoto) sessionStorage.setItem(CLAVE, m[1]);
  if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
}

export function clave(): string | null {
  return remoto ? claveRemota : sessionStorage.getItem(CLAVE);
}

export function guardarClave(valor: string): void {
  if (remoto) {
    claveRemota = valor.trim();
    claves = derivarClaves(claveRemota);
  } else {
    sessionStorage.setItem(CLAVE, valor.trim());
  }
}

// Un enlace /correo/<id> de un informe abre una pestana nueva sin clave (sessionStorage es de cada pestana). En local
// la pide a otra pestana abierta del panel por BroadcastChannel, que solo llega a paginas del mismo origen: los informes
// y el visor de informes se sirven con origen opaco (CSP sandbox) y no pueden pedirla ni escucharla. En remoto, nunca.
const CANAL = 'mailhub-panel-sesion';

export function compartirClave(): void {
  if (remoto || typeof BroadcastChannel === 'undefined') return;
  const canal = new BroadcastChannel(CANAL);
  canal.onmessage = (e: MessageEvent) => {
    const valor = sessionStorage.getItem(CLAVE);
    if ((e.data as { tipo?: string } | null)?.tipo === 'pedir' && valor) canal.postMessage({ tipo: 'clave', valor });
  };
}

export function pedirClaveAOtraPestana(ms = 700): Promise<boolean> {
  if (remoto || clave() !== null || typeof BroadcastChannel === 'undefined') return Promise.resolve(clave() !== null);
  return new Promise((resolve) => {
    const canal = new BroadcastChannel(CANAL);
    const fin = (ok: boolean) => {
      window.clearTimeout(espera);
      canal.close();
      resolve(ok);
    };
    const espera = window.setTimeout(() => fin(false), ms);
    canal.onmessage = (e: MessageEvent) => {
      const d = e.data as { tipo?: string; valor?: unknown } | null;
      if (d?.tipo === 'clave' && typeof d.valor === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(d.valor)) {
        sessionStorage.setItem(CLAVE, d.valor);
        fin(true);
      }
    };
    canal.postMessage({ tipo: 'pedir' });
  });
}

// Solo en local: un adjunto limpio como archivo (el servidor lo manda como octet-stream y en remoto responde 403).
export async function descargarAdjunto(correo: number, adjunto: number, nombre: string): Promise<void> {
  const token = clave();
  if (remoto || !token) throw new ErrorApi(403, 'Los adjuntos solo se descargan en local');
  const r = await enviar(`/api/correos/${correo}/adjuntos/${adjunto}`, { method: 'GET', headers: { 'X-Panel-Token': token } });
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: string } | null;
    throw new ErrorApi(r.status, j?.error ?? `Error HTTP ${r.status}`);
  }
  const enlace = document.createElement('a');
  enlace.href = URL.createObjectURL(await r.blob());
  enlace.download = nombre;
  document.body.append(enlace);
  enlace.click();
  enlace.remove();
  setTimeout(() => URL.revokeObjectURL(enlace.href), 60_000);
}

export function olvidarClave(): void {
  claveRemota = null;
  claves = null;
  sessionStorage.removeItem(CLAVE);
}

type Respuesta = { estado: number; ok: boolean; datos: Uint8Array | null; json: unknown };

async function enviar(ruta: string, opciones: RequestInit): Promise<Response> {
  try {
    return await fetch(ruta, {
      ...opciones,
      credentials: remoto ? 'same-origin' : 'omit',
      redirect: 'manual',
      cache: 'no-store',
      headers: { ...(opciones.headers ?? {}), ...(remoto ? { 'X-Tunnel-Skip-AntiPhishing-Page': 'true' } : {}) },
    });
  } catch {
    throw new ErrorApi(0, remoto ? CADUCADA : 'No se pudo conectar con el panel. ¿Está arrancado el contenedor?');
  }
}

function comprobarTunel(r: Response): string {
  const tipo = r.headers.get('content-type') ?? '';
  if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400) || (remoto && tipo.includes('text/html'))) {
    throw new ErrorApi(0, remoto ? CADUCADA : `Respuesta inesperada del panel (HTTP ${r.status})`);
  }
  return tipo;
}

async function pedirLocal(ruta: string, metodo: string, cuerpo: unknown): Promise<Respuesta> {
  const token = clave();
  if (!token) throw new ErrorApi(401, 'Falta la clave del panel');
  const r = await enviar(ruta, {
    method: metodo,
    headers: { 'X-Panel-Token': token, ...(cuerpo === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(cuerpo === undefined ? {} : { body: JSON.stringify(cuerpo) }),
  });
  const tipo = comprobarTunel(r);
  const json: unknown = tipo.includes('application/json') ? await r.json().catch(() => null) : null;
  return { estado: r.status, ok: r.ok, datos: null, json };
}

// Firma la peticion sin la clave (HMAC de metodo, ruta, hora, nonce y hash del cuerpo), cifra el cuerpo y descifra la
// respuesta; una respuesta autenticada sin cifrar se rechaza. Si el reloj del movil no coincide, un reintento.
async function pedirRemoto(ruta: string, metodo: string, cuerpo: unknown, reintento = false): Promise<Respuesta> {
  if (!claves) throw new ErrorApi(401, 'Falta la clave del panel');
  const k = await claves;
  const url = new URL(ruta, window.location.origin);
  const destino = url.pathname + url.search;
  const ts = String(Date.now() + desfaseMs);
  const nonce = nuevoNonce();
  const datos = cuerpo === undefined ? new Uint8Array(0) : await cifrar(k.cifrado, new TextEncoder().encode(JSON.stringify(cuerpo)), aadPeticion(metodo, destino, ts, nonce));
  const firma = await firmar(k.auth, textoFirma(metodo, destino, ts, nonce, await hashHex(datos)));
  const r = await enviar(destino, {
    method: metodo,
    headers: {
      'X-Panel-Ts': ts,
      'X-Panel-Nonce': nonce,
      'X-Panel-Firma': firma,
      ...(cuerpo === undefined ? {} : { 'Content-Type': 'application/octet-stream' }),
    },
    ...(cuerpo === undefined ? {} : { body: datos as BodyInit }),
  });
  const tipo = comprobarTunel(r);
  if (r.headers.get('x-panel-cifrado') !== VERSION) {
    const json = (tipo.includes('application/json') ? await r.json().catch(() => null) : null) as { motivo?: string; ahora?: number; error?: string } | null;
    if (r.status === 401 && json?.motivo === 'reloj' && typeof json.ahora === 'number' && !reintento) {
      desfaseMs = json.ahora - Date.now();
      return pedirRemoto(ruta, metodo, cuerpo, true);
    }
    if (r.status === 401) throw new ErrorApi(401, json?.motivo === 'reloj' ? 'La hora del móvil no coincide con la del PC.' : CLAVE_INCORRECTA);
    if (r.ok) throw new ErrorApi(401, CLAVE_INCORRECTA);
    return { estado: r.status, ok: false, datos: null, json };
  }
  let claro: Uint8Array;
  try {
    claro = await descifrar(k.cifrado, new Uint8Array(await r.arrayBuffer()), aadRespuesta(metodo, destino, ts, nonce));
  } catch {
    throw new ErrorApi(401, CLAVE_INCORRECTA);
  }
  return { estado: r.status, ok: r.ok, datos: claro, json: null };
}

function json(r: Respuesta): unknown {
  if (r.datos === null) return r.json;
  try {
    return JSON.parse(new TextDecoder().decode(r.datos));
  } catch {
    return null;
  }
}

async function pedir<T>(ruta: string, metodo: string, cuerpo?: unknown): Promise<T> {
  const r = remoto ? await pedirRemoto(ruta, metodo, cuerpo) : await pedirLocal(ruta, metodo, cuerpo);
  const valor = json(r);
  if (!r.ok) {
    const mensaje = (valor as { error?: string } | null)?.error ?? `Error HTTP ${r.estado}`;
    if (r.estado === 401) olvidarClave();
    throw new ErrorApi(r.estado, mensaje);
  }
  return valor as T;
}

export const api = {
  get: <T>(ruta: string) => pedir<T>(ruta, 'GET'),
  post: <T>(ruta: string, cuerpo: unknown) => pedir<T>(ruta, 'POST', cuerpo),
  // Solo en remoto: un archivo de Informes descifrado.
  archivo: async (ruta: string): Promise<Uint8Array> => {
    const r = await pedirRemoto('/api/informes/archivo', 'POST', { ruta });
    if (!r.ok || r.datos === null) {
      const mensaje = (json(r) as { error?: string } | null)?.error ?? `Error HTTP ${r.estado}`;
      if (r.estado === 401) olvidarClave();
      throw new ErrorApi(r.estado, mensaje);
    }
    return r.datos;
  },
};
