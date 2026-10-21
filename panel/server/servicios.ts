import { config } from './config.js';

export type Servicio = { nombre: string; ok: boolean; ms: number | null; detalle: string | null };

// Docker no es accesible desde el contenedor: la senal es indirecta, una peticion GET por la red de compose.
async function sondear(nombre: string, url: string, detalle?: (cuerpo: string) => string | null): Promise<Servicio> {
  const inicio = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: 'error' });
    const cuerpo = (await r.text()).slice(0, 4000);
    const ms = Date.now() - inicio;
    if (!r.ok) return { nombre, ok: false, ms, detalle: `HTTP ${r.status}` };
    return { nombre, ok: true, ms, detalle: detalle ? detalle(cuerpo) : null };
  } catch (e) {
    const err = e as { name?: string; cause?: { code?: string } };
    const motivo = err.name === 'TimeoutError' ? 'sin respuesta en 2,5 s' : err.cause?.code === 'ENOTFOUND' ? 'no esta arrancado' : 'no responde';
    return { nombre, ok: false, ms: null, detalle: motivo };
  }
}

function json<T>(cuerpo: string): T | null {
  try {
    return JSON.parse(cuerpo) as T;
  } catch {
    return null;
  }
}

function version(v: unknown): string | null {
  return typeof v === 'string' ? v.replace(/[^\w .:+-]/g, '').slice(0, 60) : null;
}

export async function sondearServicios(): Promise<Servicio[]> {
  const s = config.servicios;
  const [n8n, ollama, modelos, tika, clamav] = await Promise.all([
    sondear('n8n', `${s.n8n}/healthz/readiness`),
    sondear('Ollama', `${s.ollama}/api/version`, (c) => version(json<{ version?: string }>(c)?.version)),
    sondear('Ollama: modelo cargado', `${s.ollama}/api/ps`, (c) => {
      const m = json<{ models?: { name?: string }[] }>(c)?.models ?? [];
      return m.length ? m.map((x) => version(x.name) ?? '?').join(', ') : 'ninguno (se descarga al minuto sin uso)';
    }),
    sondear('Tika', `${s.tika}/version`, (c) => version(c.trim())),
    sondear('ClamAV (clamav-rest)', `${s.clamav}/api/v1/version`, (c) => {
      const j = json<{ data?: { version?: string } }>(c);
      return version(j?.data?.version);
    }),
  ]);
  return [n8n, ollama, modelos, tika, clamav];
}
