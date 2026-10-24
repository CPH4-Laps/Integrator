// Enlaces de los informes al correo (#981): los de Gmail y Outlook (que dejan de servir cuando el correo se borra del
// buzon) y los del visor local con otro host pasan a /correo/<id> del panel, con el id interno de mail.emails. Un
// correo sin copia local lleva a /correo/sin-copia, nunca al proveedor. Es una sustitucion de texto: sirve igual para
// HTML, Markdown y las relaciones de un .xlsx, y solo escribe digitos y rutas fijas.
import { escribirZip, leerZip } from './zip.js';

export type Mensaje = { p: 'gmail' | 'outlook'; m: string };
export type Encontrado = Mensaje & { cuenta: string; id: number };
export type Resolver = (mensajes: Mensaje[]) => Promise<Encontrado[]>;

// https://mail.google.com/mail/u/0/?authuser=<cuenta>#all/<id> (y #inbox/, #label/x/...), con o sin /u/N/.
const GMAIL = /https?:\/\/mail\.google\.com\/mail\/(?:u\/[0-9]{1,2}\/)?(?:\?authuser=([^#"'<>\s&]{0,320})(?:&amp;|&)?[^#"'<>\s]*)?#(?:[A-Za-z0-9._%+-]{1,80}\/){1,4}([0-9a-fA-F]{10,24})(?![0-9A-Za-z])/g;
// webLink de Graph (owa/?ItemID=...) y los enlaces nuevos de Outlook en la web (.../id/<id>).
const OUTLOOK = /https?:\/\/outlook\.(?:live|office|office365)\.com\/[^"'<>\s)]*/gi;
// El visor local con cualquier host o puerto de loopback.
const LOCAL = /https?:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?\/correo\/([0-9]{1,18}|sin-copia)(?![0-9A-Za-z-])/g;

function decodificar(t: string): string | null {
  try {
    return decodeURIComponent(t.replace(/&amp;/g, '&'));
  } catch {
    return null;
  }
}

function idOutlook(url: string): string | null {
  const item = /[?&](?:amp;)?ItemID=([^&"'<>\s)#]{1,1024})/i.exec(url)?.[1] ?? /\/id\/([^/?#&"'<>\s)]{1,1024})/i.exec(url)?.[1];
  const m = item ? decodificar(item) : null;
  return m && m.length <= 512 ? m : null;
}

// test() con /g deja lastIndex movido, y matchAll() empieza desde ahi: se deja siempre a 0.
function hay(re: RegExp, texto: string): boolean {
  re.lastIndex = 0;
  const si = re.test(texto);
  re.lastIndex = 0;
  return si;
}

export function tieneEnlaces(texto: string): boolean {
  return hay(GMAIL, texto) || hay(OUTLOOK, texto) || hay(LOCAL, texto);
}

export function mensajesDe(texto: string): Mensaje[] {
  const vistos = new Map<string, Mensaje>();
  for (const m of texto.matchAll(GMAIL)) vistos.set(`gmail ${m[2]!.toLowerCase()}`, { p: 'gmail', m: m[2]!.toLowerCase() });
  for (const m of texto.matchAll(OUTLOOK)) {
    const id = idOutlook(m[0]);
    if (id) vistos.set(`outlook ${id}`, { p: 'outlook', m: id });
  }
  return [...vistos.values()];
}

export type Resultado = { texto: string; cambiados: number; resueltos: number; sinCopia: number; error?: boolean };

// base: '' (relativo al panel que sirve el informe) o http://127.0.0.1:<puerto> (archivo abierto fuera del panel o Excel).
export function sustituir(texto: string, encontrados: Encontrado[] | null, base: string): Resultado {
  const porId = new Map<string, Encontrado[]>();
  for (const e of encontrados ?? []) {
    const k = `${e.p} ${e.p === 'gmail' ? e.m.toLowerCase() : e.m}`;
    porId.set(k, [...(porId.get(k) ?? []), e]);
  }
  const sinCopia = `${base}/correo/sin-copia${encontrados === null ? '?error=1' : ''}`;
  const r: Resultado = { texto, cambiados: 0, resueltos: 0, sinCopia: 0, error: encontrados === null };
  const destino = (k: string, cuenta: string | null): string => {
    const lista = porId.get(k) ?? [];
    const elegido = (cuenta && lista.find((e) => e.cuenta.toLowerCase() === cuenta)) || [...lista].sort((a, b) => a.id - b.id)[0];
    r.cambiados++;
    if (!elegido) {
      r.sinCopia++;
      return sinCopia;
    }
    r.resueltos++;
    return `${base}/correo/${elegido.id}`;
  };
  r.texto = r.texto
    .replace(GMAIL, (_t, cuenta: string | undefined, id: string) => destino(`gmail ${id.toLowerCase()}`, cuenta ? (decodificar(cuenta)?.trim().toLowerCase() ?? null) : null))
    .replace(OUTLOOK, (url: string) => {
      const id = idOutlook(url);
      return id ? destino(`outlook ${id}`, null) : (r.cambiados++, r.sinCopia++, sinCopia);
    })
    .replace(LOCAL, (t: string, id: string) => {
      const nuevo = `${base}/correo/${id}`;
      if (nuevo !== t) r.cambiados++;
      return nuevo;
    });
  return r;
}

// null si el resolver falla (base de datos caida o sin la migracion 065).
async function resolverTodos(textos: string[], resolver: Resolver): Promise<Encontrado[] | null> {
  const mensajes = [...new Map(textos.flatMap(mensajesDe).map((m) => [`${m.p} ${m.m}`, m])).values()];
  const encontrados: Encontrado[] = [];
  try {
    for (let i = 0; i < mensajes.length; i += 5000) encontrados.push(...(await resolver(mensajes.slice(i, i + 5000))));
  } catch {
    return null;
  }
  return encontrados;
}

export async function reescribir(texto: string, resolver: Resolver, base: string): Promise<Resultado> {
  if (!tieneEnlaces(texto)) return { texto, cambiados: 0, resueltos: 0, sinCopia: 0 };
  return sustituir(texto, await resolverTodos([texto], resolver), base);
}

// html y md como texto; xlsx, sus partes XML (los hipervinculos estan en las relaciones de cada hoja). null: sin cambios.
export async function reescribirArchivo(tipo: string, datos: Buffer, resolver: Resolver, base: string): Promise<{ datos: Buffer; r: Resultado } | null> {
  if (tipo === 'html' || tipo === 'md') {
    const r = await reescribir(datos.toString('utf8'), resolver, base);
    return r.cambiados > 0 ? { datos: Buffer.from(r.texto, 'utf8'), r } : null;
  }
  if (tipo !== 'xlsx') return null;
  const entradas = leerZip(datos);
  if (!entradas) return null;
  const partes = entradas.map((e) => (/\.(?:xml|rels)$/i.test(e.nombre) ? e.datos.toString('utf8') : null));
  const conEnlaces = partes.filter((t): t is string => t !== null && tieneEnlaces(t));
  if (conEnlaces.length === 0) return null;
  const encontrados = await resolverTodos(conEnlaces, resolver);
  const total: Resultado = { texto: '', cambiados: 0, resueltos: 0, sinCopia: 0 };
  const nuevas = entradas.map((e, i) => {
    const t = partes[i];
    if (t === null || t === undefined || !tieneEnlaces(t)) return e;
    const r = sustituir(t, encontrados, base);
    total.cambiados += r.cambiados;
    total.resueltos += r.resueltos;
    total.sinCopia += r.sinCopia;
    total.error = total.error || r.error;
    return { nombre: e.nombre, datos: Buffer.from(r.texto, 'utf8') };
  });
  return total.cambiados > 0 ? { datos: escribirZip(nuevas), r: total } : null;
}
