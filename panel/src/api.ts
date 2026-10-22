const CLAVE = 'mailhub-panel-clave';

export class ErrorApi extends Error {
  constructor(
    public readonly estado: number,
    mensaje: string,
  ) {
    super(mensaje);
  }
}

// La clave vive solo en sessionStorage (se borra al cerrar la pestana). scripts\panel.ps1 -Abrir la pasa en el
// fragmento (#clave=...), que el navegador no envia al servidor; aqui se guarda y se quita de la barra de direcciones.
export function tomarClaveDeLaUrl(): void {
  const m = /^#clave=([A-Za-z0-9_-]{32,256})$/.exec(window.location.hash);
  if (m?.[1]) sessionStorage.setItem(CLAVE, m[1]);
  if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
}

export function clave(): string | null {
  return sessionStorage.getItem(CLAVE);
}

export function guardarClave(valor: string): void {
  sessionStorage.setItem(CLAVE, valor.trim());
}

export function olvidarClave(): void {
  sessionStorage.removeItem(CLAVE);
}

// Abierto por un host que no es de loopback (Dev Tunnel o Tailscale): el panel no usa cookies, pero el tunel si
// (su sesion de GitHub). La redireccion a su login no se sigue: la CSP la bloquearia y el error no diria nada.
export const remoto = !['127.0.0.1', 'localhost'].includes(window.location.hostname);
const CADUCADA = 'La sesión del túnel ha caducado: recarga la página (te pedirá iniciar sesión otra vez).';

async function pedir<T>(ruta: string, opciones: RequestInit = {}): Promise<T> {
  const token = clave();
  if (!token) throw new ErrorApi(401, 'Falta la clave del panel');
  let r: Response;
  try {
    r = await fetch(ruta, {
      ...opciones,
      credentials: remoto ? 'same-origin' : 'omit',
      redirect: 'manual',
      cache: 'no-store',
      headers: {
        ...(opciones.headers ?? {}),
        'X-Panel-Token': token,
        ...(remoto ? { 'X-Tunnel-Skip-AntiPhishing-Page': 'true' } : {}),
      },
    });
  } catch {
    throw new ErrorApi(0, remoto ? CADUCADA : 'No se pudo conectar con el panel. ¿Está arrancado el contenedor?');
  }
  const tipo = r.headers.get('content-type') ?? '';
  if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400) || (remoto && tipo.includes('text/html'))) {
    throw new ErrorApi(0, remoto ? CADUCADA : `Respuesta inesperada del panel (HTTP ${r.status})`);
  }
  const cuerpo: unknown = tipo.includes('application/json') ? await r.json().catch(() => null) : null;
  if (!r.ok) {
    const mensaje = (cuerpo as { error?: string } | null)?.error ?? `Error HTTP ${r.status}`;
    if (r.status === 401) olvidarClave();
    throw new ErrorApi(r.status, mensaje);
  }
  return cuerpo as T;
}

export const api = {
  get: <T>(ruta: string) => pedir<T>(ruta),
  post: <T>(ruta: string, cuerpo: unknown) =>
    pedir<T>(ruta, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) }),
};
