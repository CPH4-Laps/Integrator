import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { aadPeticion, aadRespuesta, cifrar, derivarClaves, descifrar, Nonces, VENTANA_MS, VERSION, verificarPeticion } from './cifrado.js';
import { config } from './config.js';
import { ErrorBd, llamar } from './db.js';
import { leerInforme, listarInformes, permitidoEnRemoto, servirInforme } from './informes.js';
import {
  acceso,
  cabecerasComunes,
  comprobarOrigen,
  CSP_VISOR,
  enmascararCarpetas,
  enmascararDireccion,
  ipCliente,
  Limite,
  navegador,
  tokenValido,
  VISOR_HTML,
  type Acceso,
} from './seguridad.js';
import { sondearServicios } from './servicios.js';

class ErrorHttp extends Error {
  constructor(
    public readonly estado: number,
    mensaje: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(mensaje);
  }
}

// Acceso remoto (#915): la clave del panel no viaja. Cada peticion va firmada con una clave derivada y, una vez
// autenticada, su respuesta (tambien los errores) sale cifrada con AES-256-GCM ligada a esa peticion.
const claves = derivarClaves(config.token);
const nonces = new Nonces(2 * VENTANA_MS, 20_000);
const respuestasCifradas = new WeakMap<ServerResponse, string>();

// Una sola consulta en vuelo por clave y resultado reutilizado unos segundos, tenga el panel una pestana o varias:
// panel.estado() tarda unos segundos y no debe cargar Postgres mas que el propio diagnostico.
class Cache<T> {
  private valor: T | null = null;
  private hasta = 0;
  private enVuelo: Promise<T> | null = null;
  constructor(
    private readonly ms: number,
    private readonly cargar: () => Promise<T>,
  ) {}
  obtener(): Promise<T> {
    if (this.valor !== null && Date.now() < this.hasta) return Promise.resolve(this.valor);
    if (!this.enVuelo) {
      this.enVuelo = this.cargar()
        .then((v) => {
          this.valor = v;
          this.hasta = Date.now() + this.ms;
          return v;
        })
        .finally(() => {
          this.enVuelo = null;
        });
    }
    return this.enVuelo;
  }
  invalidar(): void {
    this.hasta = 0;
  }
}

// Migracion 061: el plan de etiquetas (por encolar y por quitar) cuesta segundos por cuenta. Se calcula aparte, cuenta
// a cuenta y en segundo plano, y el estado usa el ultimo calculado sin esperarlo; sin plan, la tarjeta muestra una raya.
type Plan = { por_encolar: number; por_quitar: number };
class PlanEtiquetas {
  private readonly valores = new Map<number, Plan>();
  private hasta = 0;
  private enVuelo = false;
  constructor(private readonly ms: number) {}
  pedir(ids: number[]): Map<number, Plan> {
    if (!this.enVuelo && Date.now() >= this.hasta && ids.length > 0) {
      this.enVuelo = true;
      void this.cargar(ids).finally(() => {
        this.enVuelo = false;
        this.hasta = Date.now() + this.ms;
      });
    }
    return this.valores;
  }
  private async cargar(ids: number[]): Promise<void> {
    for (const id of ids) {
      try {
        const j = await llamar<Plan | null>('SELECT panel.etiquetas_plan($1::int) AS j', [id]);
        if (j) this.valores.set(id, { por_encolar: j.por_encolar, por_quitar: j.por_quitar });
        else this.valores.delete(id);
      } catch {
        this.valores.delete(id);
      }
    }
  }
}
const planEtiquetas = new PlanEtiquetas(10 * 60_000);

function conPlan(cuentas: unknown): unknown {
  if (!Array.isArray(cuentas)) return cuentas;
  const lista = cuentas as { id: number; etiquetas?: Record<string, unknown> | null }[];
  const plan = planEtiquetas.pedir(lista.filter((c) => c.etiquetas).map((c) => c.id));
  return lista.map((c) => {
    if (!c.etiquetas) return c;
    const p = plan.get(c.id);
    // Con la panel.estado() de antes de 061 los numeros ya vienen dentro.
    return {
      ...c,
      etiquetas: {
        ...c.etiquetas,
        por_encolar: p?.por_encolar ?? c.etiquetas.por_encolar ?? null,
        por_quitar: p?.por_quitar ?? c.etiquetas.por_quitar ?? null,
      },
    };
  });
}

// Migracion 064: panel.totales() recorre las tablas grandes enteras (todos los tiempos). Como el plan de etiquetas, se
// calcula en segundo plano, como mucho una vez cada 5 min, y el estado lleva el ultimo resultado sin esperarlo.
class EnSegundoPlano<T> {
  private valor: T | null = null;
  private hasta = 0;
  private enVuelo = false;
  constructor(
    private readonly ms: number,
    private readonly cargar: () => Promise<T>,
  ) {}
  ultimo(): T | null {
    if (!this.enVuelo && Date.now() >= this.hasta) {
      this.enVuelo = true;
      void this.cargar()
        .then(
          (v) => {
            this.valor = v;
          },
          () => {},
        )
        .finally(() => {
          this.enVuelo = false;
          this.hasta = Date.now() + this.ms;
        });
    }
    return this.valor;
  }
}
const totales = new EnSegundoPlano(5 * 60_000, () =>
  llamar<Record<string, unknown>>('SELECT panel.totales() AS j').catch((e: unknown) => ({
    error: e instanceof ErrorBd ? e.message : 'No disponible',
  })),
);

const cacheEstado = new Cache(60_000, async () => {
  const [bd, servicios, concurrencia, contador, antivirus] = await Promise.all([
    llamar<Record<string, unknown>>('SELECT panel.estado() AS j').then(
      (j) => ({ ok: true as const, j }),
      (e: unknown) => ({ ok: false as const, error: e instanceof ErrorBd ? e.message : 'Base de datos no disponible' }),
    ),
    sondearServicios(),
    // Aparte (migracion 038): si falla, el resto del estado se sigue viendo.
    llamar<Record<string, unknown>>('SELECT panel.concurrencia() AS j').catch((e: unknown) => ({
      error: e instanceof ErrorBd ? e.message : 'No disponible',
    })),
    // Migracion 056: solo numeros; sin ella, el resto del estado se sigue viendo.
    llamar<Record<string, unknown>>('SELECT panel.contador() AS j').catch((e: unknown) => ({
      error: e instanceof ErrorBd ? e.message : 'No disponible',
    })),
    // Migracion 064: solo numeros del antivirus de adjuntos; sin ella, el resto del estado se sigue viendo.
    llamar<Record<string, unknown>>('SELECT panel.antivirus() AS j').catch((e: unknown) => ({
      error: e instanceof ErrorBd ? e.message : 'No disponible',
    })),
  ]);
  const postgres = { nombre: 'Postgres', ok: bd.ok, ms: null, detalle: bd.ok ? null : bd.error };
  if (!bd.ok) return { generado: new Date().toISOString(), error: bd.error, servicios: [postgres, ...servicios] };
  return { ...bd.j, cuentas: conPlan(bd.j.cuentas), concurrencia, contador, antivirus, totales: totales.ultimo(), servicios: [postgres, ...servicios] };
});
const cacheEtiquetas = new Cache(60_000, () => llamar<unknown>('SELECT panel.etiquetas() AS j'));

const fallosToken = new Limite(20);
const escrituras = new Limite(30);

function enviarCifrado(res: ServerResponse, estado: number, datos: Buffer, aad: string): void {
  const cuerpo = cifrar(claves.cifrado, datos, aad);
  res.statusCode = estado;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Panel-Cifrado', VERSION);
  res.setHeader('Content-Length', String(cuerpo.length));
  res.setHeader('Cache-Control', 'no-store');
  res.end(cuerpo);
}

function enviarJson(res: ServerResponse, estado: number, cuerpo: unknown): void {
  const datos = Buffer.from(JSON.stringify(cuerpo));
  const aad = respuestasCifradas.get(res);
  if (aad !== undefined) return enviarCifrado(res, estado, datos, aad);
  res.statusCode = estado;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(datos.length));
  res.setHeader('Cache-Control', 'no-store');
  res.end(datos);
}

function tipoContenido(req: IncomingMessage): string {
  return String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
}

async function leerCuerpo(req: IncomingMessage, maximo: number): Promise<Buffer> {
  const trozos: Buffer[] = [];
  let total = 0;
  for await (const t of req) {
    total += (t as Buffer).length;
    if (total > maximo) throw new ErrorHttp(413, 'Cuerpo demasiado grande');
    trozos.push(t as Buffer);
  }
  return Buffer.concat(trozos);
}

function objetoJson(datos: Buffer): Record<string, unknown> {
  if (datos.length === 0) return {};
  try {
    const v: unknown = JSON.parse(datos.toString('utf8'));
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('no es un objeto');
    return v as Record<string, unknown>;
  } catch {
    throw new ErrorHttp(400, 'JSON no valido');
  }
}

async function leerJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (tipoContenido(req) !== 'application/json') throw new ErrorHttp(415, 'Se espera application/json');
  return objetoJson(await leerCuerpo(req, 4096));
}

const CLAVE_INCORRECTA = 'Clave incorrecta o sesion caducada';

// Peticion remota: firma (HMAC con la clave derivada, ventana de 60 s y nonce de un solo uso) y, en los POST, cuerpo
// cifrado. Devuelve el cuerpo descifrado y deja anotada la AAD con la que se cifra la respuesta.
async function autenticarRemoto(req: IncomingMessage, res: ServerResponse, u: URL, metodo: string): Promise<Record<string, unknown>> {
  if (req.headers['x-panel-token'] !== undefined) {
    throw new ErrorHttp(401, 'En el acceso remoto la clave no se envia: recarga el panel', { motivo: 'clave-en-claro' });
  }
  const ruta = u.pathname + u.search;
  const conCuerpo = metodo === 'POST';
  if (conCuerpo && tipoContenido(req) !== 'application/octet-stream') throw new ErrorHttp(415, 'Se espera un cuerpo cifrado');
  const cuerpo = conCuerpo ? await leerCuerpo(req, 4096 + 28) : Buffer.alloc(0);
  const h = req.headers;
  const v = verificarPeticion(claves, { metodo, ruta, ts: h['x-panel-ts'], nonce: h['x-panel-nonce'], firma: h['x-panel-firma'], cuerpo }, nonces, Date.now());
  if (!v.ok) {
    if (v.motivo === 'lleno') throw new ErrorHttp(429, 'Demasiadas peticiones; espera un minuto');
    if (v.motivo === 'reloj') throw new ErrorHttp(401, 'La hora del dispositivo no coincide con la del PC', { motivo: 'reloj', ahora: Date.now() });
    fallosToken.sumar();
    console.log(JSON.stringify({ nivel: 'aviso', evento: 'firma-remota', motivo: v.motivo }));
    throw new ErrorHttp(401, CLAVE_INCORRECTA);
  }
  respuestasCifradas.set(res, aadRespuesta(metodo, ruta, v.ts, v.nonce));
  if (!conCuerpo || cuerpo.length === 0) return {};
  const claro = descifrar(claves.cifrado, cuerpo, aadPeticion(metodo, ruta, v.ts, v.nonce));
  if (!claro) throw new ErrorHttp(400, 'Cuerpo cifrado no valido');
  return objetoJson(claro);
}

function idCuenta(texto: string | undefined): number {
  if (!texto || !/^[0-9]{1,9}$/.test(texto)) throw new ErrorHttp(400, 'Cuenta no valida');
  return Number(texto);
}

function filtroTexto(u: URL, nombre: string, max: number): string | undefined {
  const v = u.searchParams.get(nombre)?.trim();
  if (!v) return undefined;
  if (v.length > max) throw new ErrorHttp(400, `Filtro ${nombre} demasiado largo`);
  return v;
}

// En remoto, la busqueda y el detalle de correos solo con PANEL_REMOTO_CORREOS=true, y los informes (con su lista
// blanca de informes.ts) solo con PANEL_REMOTO_INFORMES=true; una no abre la otra.
function correosVisibles(a: Acceso): boolean {
  return !a.remoto || config.remotoCorreos;
}

function informesVisibles(a: Acceso): boolean {
  return !a.remoto || config.remotoInformes;
}

// Una linea por archivo pedido en remoto: hora, nombre y resultado, nunca el contenido.
function auditarInformeRemoto(relativa: string, resultado: string, descarga: boolean): void {
  const archivo = relativa.replace(/[^\p{L}\p{N}._/-]/gu, '_').slice(0, 200);
  console.log(JSON.stringify({ t: new Date().toISOString(), nivel: 'info', evento: 'informe-remoto', archivo, resultado, descarga }));
}

function estadoRemoto(estado: Record<string, unknown>, a: Acceso): Record<string, unknown> {
  const modo = { remoto: a.remoto, correos: correosVisibles(a), informes: informesVisibles(a) };
  if (!a.remoto || !Array.isArray(estado.cuentas)) return { ...estado, acceso: modo };
  const cuentas = (estado.cuentas as Record<string, unknown>[]).map((c) => ({
    ...c,
    direccion: enmascararDireccion(c.direccion),
    ...(c.carpetas ? { carpetas: enmascararCarpetas(c.carpetas) } : {}),
  }));
  return { ...estado, cuentas, acceso: modo };
}

// En remoto los archivos de Informes se piden por POST con la ruta dentro del cuerpo cifrado (no viaja en la URL)
// y se devuelven cifrados; el navegador los descifra.
async function archivoRemoto(res: ServerResponse, a: Acceso, cuerpo: Record<string, unknown>): Promise<void> {
  if (!informesVisibles(a)) throw new ErrorHttp(403, 'Los informes no se muestran en el acceso remoto (PANEL_REMOTO_INFORMES=false)');
  const relativa = cuerpo.ruta;
  const descarga = cuerpo.descargar === true;
  if (typeof relativa !== 'string' || relativa.length === 0 || relativa.length > 400) throw new ErrorHttp(400, 'Ruta no valida');
  if (!permitidoEnRemoto(relativa)) {
    auditarInformeRemoto(relativa, 'bloqueado', descarga);
    throw new ErrorHttp(403, 'Este tipo de archivo solo se abre en local');
  }
  const datos = await leerInforme(relativa, descarga);
  auditarInformeRemoto(relativa, datos ? 'servido' : 'no-existe', descarga);
  if (!datos) throw new ErrorHttp(404, 'No existe');
  enviarCifrado(res, 200, datos, respuestasCifradas.get(res)!);
}

// Clasificacion del informe por temas (#925): revisar y corregir el tema de un recurso. Solo en local: en remoto,
// 403 (ni lista ni escritura), tambien con PANEL_REMOTO_INFORMES=true.
async function clasificacion(req: IncomingMessage, res: ServerResponse, u: URL, a: Acceso, metodo: string): Promise<void> {
  if (a.remoto) throw new ErrorHttp(403, 'La clasificacion de temas solo se revisa en local');
  if (u.pathname === '/api/clasificacion/ml' || u.pathname === '/api/clasificacion/ml/corregir') return clasificacionMl(req, res, u, a, metodo);
  if (u.pathname === '/api/clasificacion') {
    if (metodo !== 'GET' && metodo !== 'HEAD') {
      res.setHeader('Allow', 'GET');
      throw new ErrorHttp(405, 'Solo GET');
    }
    const pagina = Number(u.searchParams.get('pagina') ?? '0');
    if (!Number.isInteger(pagina) || pagina < 0 || pagina > 400) throw new ErrorHttp(400, 'Pagina no valida');
    const tema = filtroTexto(u, 'tema', 40);
    if (tema !== undefined && !/^[a-z0-9-]{2,40}$/.test(tema)) throw new ErrorHttp(400, 'Tema no valido');
    const revision = u.searchParams.get('revision') ?? 'todos';
    if (!['todos', 'sin_revisar', 'revisados'].includes(revision)) throw new ErrorHttp(400, 'Filtro no valido');
    const cuenta = u.searchParams.get('cuenta');
    const filtros = { tema, cuenta: cuenta ? String(idCuenta(cuenta)) : undefined, revision, desde_fila: pagina * 25 };
    return enviarJson(res, 200, await llamar('SELECT panel.clasificacion($1::jsonb) AS j', [JSON.stringify(filtros)]));
  }
  if (metodo !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new ErrorHttp(405, 'Solo POST');
  }
  if (escrituras.superado()) throw new ErrorHttp(429, 'Demasiados cambios en un minuto');
  escrituras.sumar();
  const cuerpo = await leerJson(req);
  if (cuerpo.confirmacion !== 'CORREGIR') throw new ErrorHttp(400, 'Falta la confirmacion');
  const correo = typeof cuerpo.correo === 'number' ? String(cuerpo.correo) : cuerpo.correo;
  if (typeof correo !== 'string' || !/^[0-9]{1,18}$/.test(correo)) throw new ErrorHttp(400, 'Correo no valido');
  const tema = cuerpo.tema;
  if (tema !== null && (typeof tema !== 'string' || !/^[a-z0-9-]{2,40}$/.test(tema))) throw new ErrorHttp(400, 'Tema no valido');
  const r = await llamar('SELECT panel.tema_corregir($1::bigint, $2, $3, $4) AS j', [correo, tema, ipCliente(req, a), navegador(req, a)]);
  cacheEstado.invalidar();
  console.log(JSON.stringify({ nivel: 'info', evento: 'control', ruta: '/api/clasificacion/corregir', remoto: false }));
  enviarJson(res, 200, r);
}

// Categoria (01-10) y educativo del clasificador clasico en sombra (#976): ver los dudosos del modelo activo y
// corregirlos para que el siguiente entrenamiento aprenda de ellos. Solo en local (lo comprueba clasificacion()).
async function clasificacionMl(req: IncomingMessage, res: ServerResponse, u: URL, a: Acceso, metodo: string): Promise<void> {
  if (u.pathname === '/api/clasificacion/ml') {
    if (metodo !== 'GET' && metodo !== 'HEAD') {
      res.setHeader('Allow', 'GET');
      throw new ErrorHttp(405, 'Solo GET');
    }
    const pagina = Number(u.searchParams.get('pagina') ?? '0');
    if (!Number.isInteger(pagina) || pagina < 0 || pagina > 400) throw new ErrorHttp(400, 'Pagina no valida');
    const tarea = u.searchParams.get('tarea') ?? 'tax17';
    if (!['tax17', 'educativo'].includes(tarea)) throw new ErrorHttp(400, 'Tarea no valida');
    const vista = u.searchParams.get('vista') ?? 'dudosos';
    if (!['dudosos', 'corregidos', 'todos'].includes(vista)) throw new ErrorHttp(400, 'Vista no valida');
    const cuenta = u.searchParams.get('cuenta');
    const filtros = { tarea, vista, cuenta: cuenta ? String(idCuenta(cuenta)) : undefined, desde_fila: pagina * 25 };
    return enviarJson(res, 200, await llamar('SELECT panel.ml_clasificacion($1::jsonb) AS j', [JSON.stringify(filtros)]));
  }
  if (metodo !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new ErrorHttp(405, 'Solo POST');
  }
  if (escrituras.superado()) throw new ErrorHttp(429, 'Demasiados cambios en un minuto');
  escrituras.sumar();
  const cuerpo = await leerJson(req);
  if (cuerpo.confirmacion !== 'CORREGIR') throw new ErrorHttp(400, 'Falta la confirmacion');
  const correo = typeof cuerpo.correo === 'number' ? String(cuerpo.correo) : cuerpo.correo;
  if (typeof correo !== 'string' || !/^[0-9]{1,18}$/.test(correo)) throw new ErrorHttp(400, 'Correo no valido');
  const tarea = cuerpo.tarea;
  if (tarea !== 'tax17' && tarea !== 'educativo') throw new ErrorHttp(400, 'Tarea no valida');
  const etiqueta = cuerpo.etiqueta;
  const valida = tarea === 'tax17' ? /^(0[1-9]|10)$/ : /^(si|no)$/;
  if (etiqueta !== null && (typeof etiqueta !== 'string' || !valida.test(etiqueta))) throw new ErrorHttp(400, 'Etiqueta no valida');
  const r = await llamar('SELECT panel.ml_corregir($1::bigint, $2, $3, $4, $5) AS j', [correo, tarea, etiqueta, ipCliente(req, a), navegador(req, a)]);
  console.log(JSON.stringify({ nivel: 'info', evento: 'control', ruta: '/api/clasificacion/ml/corregir', remoto: false }));
  enviarJson(res, 200, r);
}

async function api(req: IncomingMessage, res: ServerResponse, u: URL, a: Acceso): Promise<void> {
  const ruta = u.pathname;
  const metodo = req.method ?? 'GET';

  if (fallosToken.superado()) throw new ErrorHttp(429, 'Demasiados intentos con una clave incorrecta; espera un minuto');
  let cuerpoRemoto: Record<string, unknown> | null = null;
  if (a.remoto) {
    cuerpoRemoto = await autenticarRemoto(req, res, u, metodo);
  } else if (!tokenValido(req)) {
    fallosToken.sumar();
    throw new ErrorHttp(401, 'Falta la clave del panel o no es correcta');
  }

  if (ruta === '/api/informes/archivo' && a.remoto && metodo === 'POST') return archivoRemoto(res, a, cuerpoRemoto ?? {});
  if (/^\/api\/clasificacion(\/corregir|\/ml|\/ml\/corregir)?$/.test(ruta)) return clasificacion(req, res, u, a, metodo);

  const control = /^\/api\/(reglas|cuentas\/[0-9]{1,9}\/(papelera|historico\/reintentar))$/.test(ruta);
  if (control) {
    if (metodo !== 'POST') {
      res.setHeader('Allow', 'POST');
      throw new ErrorHttp(405, 'Solo POST');
    }
    if (escrituras.superado()) throw new ErrorHttp(429, 'Demasiados cambios en un minuto');
    escrituras.sumar();
    const cuerpo = cuerpoRemoto ?? (await leerJson(req));
    const ip = ipCliente(req, a);
    const nav = navegador(req, a);
    let r: unknown;
    if (ruta === '/api/reglas') {
      const modo = cuerpo.modo;
      if (modo !== 'pausado' && modo !== 'activo') throw new ErrorHttp(400, 'modo debe ser pausado o activo');
      if (modo === 'activo' && cuerpo.confirmacion !== 'ACTIVAR') throw new ErrorHttp(400, 'Para activar hay que escribir ACTIVAR');
      r = await llamar('SELECT panel.reglas_cambiar($1, $2, $3) AS j', [modo, ip, nav]);
    } else {
      const partes = ruta.split('/');
      const cuenta = idCuenta(partes[3]);
      if (partes[4] === 'papelera') {
        if (typeof cuerpo.activar !== 'boolean') throw new ErrorHttp(400, 'activar debe ser true o false');
        r = await llamar('SELECT panel.papelera_cambiar($1, $2, $3, $4) AS j', [cuenta, cuerpo.activar, ip, nav]);
      } else {
        r = await llamar('SELECT panel.historico_reintentar($1, $2, $3) AS j', [cuenta, ip, nav]);
      }
    }
    cacheEstado.invalidar();
    console.log(JSON.stringify({ nivel: 'info', evento: 'control', ruta: ruta.replace(/[0-9]+/g, 'N'), remoto: a.remoto }));
    enviarJson(res, 200, r);
    return;
  }

  if (metodo !== 'GET' && metodo !== 'HEAD') {
    res.setHeader('Allow', 'GET');
    throw new ErrorHttp(405, 'Solo GET');
  }
  if (ruta === '/api/estado') return enviarJson(res, 200, estadoRemoto(await cacheEstado.obtener(), a));
  if (ruta === '/api/etiquetas') return enviarJson(res, 200, await cacheEtiquetas.obtener());
  if (ruta.startsWith('/api/correos') && !correosVisibles(a)) {
    throw new ErrorHttp(403, 'Los correos no se muestran en el acceso remoto (PANEL_REMOTO_CORREOS=false)');
  }
  if (ruta === '/api/informes') {
    if (!informesVisibles(a)) throw new ErrorHttp(403, 'Los informes no se muestran en el acceso remoto (PANEL_REMOTO_INFORMES=false)');
    return enviarJson(res, 200, await listarInformes(a.remoto));
  }
  if (ruta === '/api/correos') {
    const pagina = Number(u.searchParams.get('pagina') ?? '0');
    if (!Number.isInteger(pagina) || pagina < 0 || pagina > 400) throw new ErrorHttp(400, 'Pagina no valida');
    const cuenta = u.searchParams.get('cuenta');
    const filtros = {
      cuenta: cuenta ? String(idCuenta(cuenta)) : undefined,
      etiqueta: filtroTexto(u, 'etiqueta', 120),
      desde: filtroTexto(u, 'desde', 10),
      hasta: filtroTexto(u, 'hasta', 10),
      q: filtroTexto(u, 'q', 200),
      limite: 25,
      desde_fila: pagina * 25,
    };
    return enviarJson(res, 200, await llamar('SELECT panel.buscar_correos($1::jsonb) AS j', [JSON.stringify(filtros)]));
  }
  const detalle = /^\/api\/correos\/([0-9]{1,18})$/.exec(ruta);
  if (detalle) {
    const correo = await llamar<unknown>('SELECT panel.correo($1::bigint) AS j', [detalle[1]]);
    if (correo === null || correo === undefined) throw new ErrorHttp(404, 'Ese correo no existe');
    return enviarJson(res, 200, correo);
  }
  const adjunto = /^\/api\/correos\/([0-9]{1,18})\/adjuntos\/([0-9]{1,18})$/.exec(ruta);
  if (adjunto) {
    if (a.remoto) throw new ErrorHttp(403, 'Los adjuntos solo se descargan en local');
    return descargarAdjunto(res, adjunto[1]!, adjunto[2]!, metodo === 'HEAD');
  }
  throw new ErrorHttp(404, 'No existe');
}

// Binario de un adjunto limpio (panel.adjunto, migracion 065) del volumen en solo lectura: siempre como descarga y
// como octet-stream, para que el navegador nunca lo interprete; nombre con solo caracteres seguros.
async function descargarAdjunto(res: ServerResponse, correo: string, id: string, soloCabeceras: boolean): Promise<void> {
  const x = await llamar<{ nombre: string | null; ruta: string; bytes: number } | null>('SELECT panel.adjunto($1::bigint, $2::bigint) AS j', [correo, id]);
  if (!x) throw new ErrorHttp(404, 'Ese adjunto no se puede descargar (sin veredicto limpio del antivirus o sin binario guardado)');
  const partes = x.ruta.split('/');
  if (partes.length > 4 || partes.some((p) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(p))) throw new ErrorHttp(404, 'No existe');
  const base = config.adjuntos;
  let archivo: string;
  let bytes: number;
  try {
    archivo = await realpath(path.resolve(base, ...partes));
    const baseReal = await realpath(base);
    const st = await stat(archivo);
    if (!archivo.startsWith(baseReal + path.sep) || !st.isFile() || st.size === 0) throw new Error('fuera');
    bytes = st.size;
  } catch {
    throw new ErrorHttp(404, 'El binario de ese adjunto ya no esta en el disco');
  }
  const nombre = (x.nombre ?? `adjunto-${id}`).replace(/[\r\n"\\/]/g, '_').slice(0, 200);
  const ascii = nombre.replace(/[^A-Za-z0-9._-]/g, '_');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(bytes));
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Cache-Control', 'no-store');
  console.log(JSON.stringify({ nivel: 'info', evento: 'adjunto-descargado', remoto: false }));
  if (soloCabeceras) {
    res.end();
    return;
  }
  await new Promise<void>((resolve) => {
    const flujo = createReadStream(archivo);
    flujo.on('error', () => {
      res.destroy();
      resolve();
    });
    flujo.on('end', () => resolve());
    flujo.pipe(res);
  });
}

const ESTATICOS: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

async function estatico(res: ServerResponse, ruta: string, soloCabeceras: boolean): Promise<boolean> {
  let archivo: string;
  let mime: string;
  let inmutable = false;
  // /correo/<id> es una vista del propio panel (#981): el mismo index.html, sin datos; el correo llega por la API.
  if (ruta === '/' || ruta === '/index.html' || /^\/correo\/(?:[0-9]{1,18}|sin-copia)$/.test(ruta)) {
    archivo = path.join(config.web, 'index.html');
    mime = 'text/html; charset=utf-8';
  } else if (/^\/assets\/[A-Za-z0-9._-]{1,200}$/.test(ruta)) {
    const ext = path.extname(ruta).toLowerCase();
    const tipo = ESTATICOS[ext];
    if (!tipo) return false;
    archivo = path.join(config.web, 'assets', path.basename(ruta));
    mime = tipo;
    inmutable = true;
  } else {
    return false;
  }
  try {
    const st = await stat(archivo);
    if (!st.isFile()) return false;
    res.statusCode = 200;
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', String(st.size));
    res.setHeader('Cache-Control', inmutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    if (soloCabeceras) {
      res.end();
      return true;
    }
    createReadStream(archivo).on('error', () => res.destroy()).pipe(res);
    return true;
  } catch {
    return false;
  }
}

async function atender(req: IncomingMessage, res: ServerResponse, a: Acceso): Promise<void> {
  cabecerasComunes(res, a);
  const metodo = req.method ?? 'GET';
  let u: URL;
  try {
    u = new URL(req.url ?? '/', 'http://panel.invalid');
  } catch {
    throw new ErrorHttp(400, 'URL no valida');
  }
  if (u.pathname === '/healthz' && metodo === 'GET') return enviarJson(res, 200, { ok: true });

  const esApi = u.pathname.startsWith('/api/');
  const rechazo = comprobarOrigen(req, metodo !== 'GET' && metodo !== 'HEAD', a);
  if (rechazo) {
    console.log(JSON.stringify({ nivel: 'aviso', evento: 'rechazo', motivo: rechazo.motivo, remoto: a.remoto }));
    throw new ErrorHttp(rechazo.estado, 'Peticion rechazada: abre el panel en http://127.0.0.1:' + config.puertoPublico + ' o en un host de PANEL_ALLOWED_HOSTS');
  }
  if (esApi) return api(req, res, u, a);

  if (metodo !== 'GET' && metodo !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    throw new ErrorHttp(405, 'Metodo no permitido');
  }
  const soloCabeceras = metodo === 'HEAD';
  if (u.pathname.startsWith('/informes/')) {
    if (!informesVisibles(a)) throw new ErrorHttp(403, 'Los informes no se muestran en el acceso remoto (PANEL_REMOTO_INFORMES=false)');
    let relativa: string;
    try {
      relativa = decodeURIComponent(u.pathname.slice('/informes/'.length));
    } catch {
      throw new ErrorHttp(404, 'No existe');
    }
    const descargar = u.searchParams.has('descargar');
    if (a.remoto) {
      auditarInformeRemoto(relativa, 'sin-cifrar', descargar);
      throw new ErrorHttp(403, 'En el acceso remoto los informes se abren cifrados desde la pestana Informes');
    }
    if (await servirInforme(relativa, descargar, res, soloCabeceras)) return;
    throw new ErrorHttp(404, 'No existe');
  }
  if (u.pathname === '/visor-informe.html') {
    const datos = Buffer.from(VISOR_HTML);
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', CSP_VISOR);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Length', String(datos.length));
    res.setHeader('Cache-Control', 'no-cache');
    res.end(soloCabeceras ? undefined : datos);
    return;
  }
  if (await estatico(res, u.pathname, soloCabeceras)) return;
  throw new ErrorHttp(404, 'No existe');
}

const servidor = http.createServer((req, res) => {
  const inicio = Date.now();
  const a = acceso(req);
  res.on('finish', () => {
    // Sin la query (puede llevar texto de busqueda) ni cabeceras.
    const ruta = (req.url ?? '').split('?')[0]!.replace(/\/[0-9]+(?=\/|$)/g, '/N');
    const esInforme = ruta.startsWith('/informes/');
    console.log(JSON.stringify({ t: new Date().toISOString(), metodo: req.method, ruta: esInforme ? '/informes/...' : ruta.slice(0, 80), estado: res.statusCode, ms: Date.now() - inicio, ...(a.remoto ? { remoto: true } : {}) }));
  });
  atender(req, res, a).catch((e: unknown) => {
    const estado = e instanceof ErrorHttp || e instanceof ErrorBd ? e.estado : 500;
    const mensaje = e instanceof ErrorHttp || e instanceof ErrorBd ? e.message : 'Error interno';
    if (!(e instanceof ErrorHttp || e instanceof ErrorBd)) {
      console.error(JSON.stringify({ nivel: 'error', evento: 'interno', tipo: (e as Error)?.name ?? 'desconocido' }));
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    enviarJson(res, estado, { error: mensaje, ...(e instanceof ErrorHttp ? e.extra : {}) });
  });
});
servidor.requestTimeout = 60_000;
servidor.headersTimeout = 10_000;
servidor.keepAliveTimeout = 5_000;
servidor.maxHeadersCount = 50;
servidor.listen(config.escucha, '0.0.0.0', () => {
  console.log(
    JSON.stringify({
      nivel: 'info',
      evento: 'arranque',
      puerto: config.escucha,
      publico: `127.0.0.1:${config.puertoPublico}`,
      hostsRemotos: config.hostsRemotos.length,
      remotoCorreos: config.remotoCorreos,
      remotoInformes: config.remotoInformes,
    }),
  );
});

for (const senal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(senal, () => {
    servidor.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
