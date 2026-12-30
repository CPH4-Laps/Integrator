import { createHash } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { ErrorBd, llamar, ping } from './db.js';
import { aplicarRevisiones } from './revisiones.js';
import { hayReenvio, hostLocal, Limite, tieneAlcance, tokenValido } from './seguridad.js';

const limiteGeneral = new Limite(60, 60_000);
const limiteCuerpo = new Limite(10, 60_000);
const TIMEOUT_MS = 20_000;
const TOPE_CUERPO = 20_000;

class ErrorHttp extends Error {
  constructor(estado, mensaje, extra = {}) {
    super(mensaje);
    this.estado = estado;
    this.extra = extra;
  }
}

function problem(res, estado, titulo, detalle, extra = {}) {
  const cuerpo = {
    type: `https://mailhub.local/brain/errors/${estado}`,
    title: titulo,
    status: estado,
    detail: detalle,
    ...extra,
  };
  const json = JSON.stringify(cuerpo);
  res.statusCode = estado;
  res.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(json);
}

function enviarJson(req, res, estado, obj) {
  const json = JSON.stringify(obj);
  const etag = `"${createHash('sha256').update(json).digest('hex').slice(0, 32)}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.headers['if-none-match'] === etag) {
    res.statusCode = 304;
    res.end();
    return;
  }
  res.statusCode = estado;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(json);
}

function cursorCodificar(obj) {
  if (!obj) return null;
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function cursorDecodificar(txt) {
  if (!txt) return {};
  try {
    const j = JSON.parse(Buffer.from(txt, 'base64url').toString('utf8'));
    if (!j || typeof j !== 'object') throw new Error('cursor');
    return j;
  } catch {
    throw new ErrorHttp(400, 'cursor no valido');
  }
}

function entero(u, nombre, min, max, porDefecto) {
  const v = u.searchParams.get(nombre);
  if (v === null || v === '') return porDefecto;
  if (!/^[0-9]{1,9}$/.test(v)) throw new ErrorHttp(400, `${nombre} no valido`);
  const n = Number(v);
  if (n < min || n > max) throw new ErrorHttp(400, `${nombre} fuera de rango`);
  return n;
}

function boolOpcional(u, nombre) {
  const v = u.searchParams.get(nombre);
  if (v === null || v === '') return undefined;
  if (v === 'true' || v === '1') return 'true';
  if (v === 'false' || v === '0') return 'false';
  throw new ErrorHttp(400, `${nombre} debe ser true o false`);
}

function exigirAlcance(nombre) {
  if (!tieneAlcance(nombre)) throw new ErrorHttp(403, `Falta el alcance ${nombre}`);
}

function pareceHtml(texto) {
  return /<\/?[a-z][\s\S]*>/i.test(texto) && /<\/[a-z][a-z0-9]*>/i.test(texto);
}

function aTextoPlano(valor) {
  let t = String(valor ?? '');
  if (!pareceHtml(t)) return t;
  return t
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function recortarCuerpo(j) {
  const plano = aTextoPlano(j.body_text);
  const totalSql = Number.isFinite(Number(j.total)) ? Number(j.total) : plano.length;
  const total = j.truncated ? Math.max(totalSql, plano.length) : plano.length;
  const truncated = Boolean(j.truncated) || plano.length > TOPE_CUERPO;
  return {
    id: j.id,
    account_id: j.account_id,
    body_text: plano.length > TOPE_CUERPO ? plano.slice(0, TOPE_CUERPO) : plano,
    truncated,
    total,
    untrusted: true,
  };
}

async function manejar(req, res) {
  const inicio = Date.now();
  req.setTimeout(TIMEOUT_MS);
  res.setTimeout(TIMEOUT_MS);

  if (hayReenvio(req.headers)) throw new ErrorHttp(403, 'Cabeceras de reenvio no admitidas');
  if (!hostLocal(req.headers.host)) throw new ErrorHttp(403, 'Host no local');

  const metodo = req.method || 'GET';
  if (metodo !== 'GET' && metodo !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    throw new ErrorHttp(405, 'Solo GET');
  }

  const url = new URL(req.url || '/', `http://127.0.0.1:${config.puerto}`);
  const ruta = url.pathname.replace(/\/+$/, '') || '/';

  if (ruta === '/healthz') {
    try {
      await ping();
      return enviarJson(req, res, 200, { ok: true, service: 'mailhub-brain' });
    } catch {
      throw new ErrorHttp(503, 'Base de datos no disponible');
    }
  }

  if (!tokenValido(req.headers.authorization)) throw new ErrorHttp(401, 'Falta el token o no es correcto');

  if (limiteGeneral.superado()) throw new ErrorHttp(429, 'Demasiadas peticiones');
  limiteGeneral.sumar();

  if (ruta === '/v1/meta') {
    exigirAlcance('brain.meta');
    const j = await llamar('SELECT brain.meta() AS j');
    j.body_enabled = config.bodyEnabled;
    return enviarJson(req, res, 200, j);
  }
  if (ruta === '/v1/accounts') {
    exigirAlcance('brain.meta');
    return enviarJson(req, res, 200, await llamar('SELECT brain.accounts() AS j'));
  }
  if (ruta === '/v1/taxonomy') {
    exigirAlcance('brain.meta');
    return enviarJson(req, res, 200, await llamar('SELECT brain.taxonomy() AS j'));
  }
  if (ruta === '/v1/pipeline') {
    exigirAlcance('brain.meta');
    return enviarJson(req, res, 200, await llamar('SELECT brain.pipeline() AS j'));
  }
  if (ruta === '/v1/queues') {
    exigirAlcance('brain.meta');
    return enviarJson(req, res, 200, await llamar('SELECT brain.queues() AS j'));
  }
  if (ruta === '/v1/caps') {
    exigirAlcance('brain.meta');
    return enviarJson(req, res, 200, await llamar('SELECT brain.caps() AS j'));
  }

  if (ruta === '/v1/messages') {
    exigirAlcance('brain.messages');
    const cur = cursorDecodificar(url.searchParams.get('cursor'));
    const p = {
      limit: entero(url, 'limit', 1, 50, 25),
      account_id: url.searchParams.get('account_id') || undefined,
      taxonomy: url.searchParams.get('taxonomy') || undefined,
      tag: url.searchParams.get('tag') || undefined,
      interest: url.searchParams.get('interest') || undefined,
      since: url.searchParams.get('since') || undefined,
      until: url.searchParams.get('until') || undefined,
      unread: boolOpcional(url, 'unread'),
      starred: boolOpcional(url, 'starred'),
      in_mailbox: boolOpcional(url, 'in_mailbox'),
      q: url.searchParams.get('q') || undefined,
      cursor_id: cur.id,
      cursor_received_at: cur.received_at,
    };
    const j = await llamar('SELECT brain.messages($1::jsonb) AS j', [JSON.stringify(p)]);
    return enviarJson(req, res, 200, {
      messages: j.messages,
      next_cursor: cursorCodificar(j.next_cursor),
      limit: j.limit,
    });
  }

  const cuerpo = /^\/v1\/messages\/([0-9]{1,18})\/body$/.exec(ruta);
  if (cuerpo) {
    if (!config.bodyEnabled || !tieneAlcance('brain.body')) {
      throw new ErrorHttp(403, 'El cuerpo esta desactivado (body_enabled=false)');
    }
    if (limiteCuerpo.superado()) throw new ErrorHttp(429, 'Demasiadas peticiones de cuerpo');
    limiteCuerpo.sumar();
    const j = await llamar('SELECT brain.mensaje_cuerpo($1::bigint) AS j', [cuerpo[1]]);
    if (!j) throw new ErrorHttp(404, 'Ese mensaje no existe');
    return enviarJson(req, res, 200, recortarCuerpo(j));
  }

  const detalle = /^\/v1\/messages\/([0-9]{1,18})$/.exec(ruta);
  if (detalle) {
    exigirAlcance('brain.messages');
    const j = await llamar('SELECT brain.message($1::bigint) AS j', [detalle[1]]);
    if (!j) throw new ErrorHttp(404, 'Ese mensaje no existe');
    return enviarJson(req, res, 200, j);
  }

  if (ruta === '/v1/interest') {
    exigirAlcance('brain.messages');
    const cur = cursorDecodificar(url.searchParams.get('cursor'));
    const p = {
      limit: entero(url, 'limit', 1, 50, 25),
      account_id: url.searchParams.get('account_id') || undefined,
      interest: url.searchParams.get('interest') || url.searchParams.get('tag') || undefined,
      cursor_id: cur.id,
    };
    const j = await llamar('SELECT brain.interest($1::jsonb) AS j', [JSON.stringify(p)]);
    return enviarJson(req, res, 200, {
      items: j.items,
      next_cursor: cursorCodificar(j.next_cursor),
      limit: j.limit,
    });
  }

  if (ruta === '/v1/delete-candidates') {
    exigirAlcance('brain.messages');
    const decision = url.searchParams.get('decision') || 'pool';
    if (!['pool', 'pendiente', 'borrable', 'se_queda', 'dudoso'].includes(decision)) {
      throw new ErrorHttp(400, 'decision no valida');
    }
    const cur = cursorDecodificar(url.searchParams.get('cursor'));
    const p = {
      limit: entero(url, 'limit', 1, 50, 25),
      account_id: url.searchParams.get('account_id') || undefined,
      decision: 'pool',
      cursor_id: cur.id,
    };
    const j = await llamar('SELECT brain.delete_candidatos($1::jsonb) AS j', [JSON.stringify(p)]);
    const mezclado = aplicarRevisiones(j, decision);
    return enviarJson(req, res, 200, {
      candidates: mezclado.candidates,
      next_cursor: cursorCodificar(j.next_cursor),
      limit: j.limit,
      source: j.source,
      executable: false,
      delete_mode: 'off',
    });
  }

  throw new ErrorHttp(404, 'No existe');
}

export function crearServidor() {
  return http.createServer((req, res) => {
    const t = setTimeout(() => {
      if (!res.headersSent) problem(res, 504, 'Timeout', 'La peticion tardo demasiado');
    }, TIMEOUT_MS);
    manejar(req, res)
      .catch((e) => {
        if (res.headersSent) return;
        if (e instanceof ErrorHttp) {
          const titulos = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 429: 'Too Many Requests', 503: 'Service Unavailable', 504: 'Gateway Timeout' };
          problem(res, e.estado, titulos[e.estado] || 'Error', e.message, e.extra);
          return;
        }
        if (e instanceof ErrorBd) {
          problem(res, e.estado, 'Error de base de datos', e.message);
          return;
        }
        console.error(JSON.stringify({ nivel: 'error', evento: 'http', codigo: 'interno' }));
        problem(res, 500, 'Internal Server Error', 'Error interno');
      })
      .finally(() => clearTimeout(t));
  });
}

const esPrincipal = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (esPrincipal) {
  const servidor = crearServidor();
  servidor.listen(config.puerto, config.host, () => {
    console.log(JSON.stringify({
      nivel: 'info',
      evento: 'escucha',
      url: `http://${config.host}:${config.puerto}`,
      body_enabled: config.bodyEnabled,
    }));
  });
}
